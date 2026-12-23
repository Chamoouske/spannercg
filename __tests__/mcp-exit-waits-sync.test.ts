/**
 * The MCP server must not exit while a sync is running (PER-178): the run
 * finishes (bounded), the file lock is released, then the process leaves.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { stopDaemonAt } from '../src/mcp/daemon-registry';
import { encodeLockInfo, getDaemonPidPath } from '../src/mcp/daemon-paths';
import { STOP_TIMEOUT_MS } from '../src/mcp/stop-timeout';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
// Enough for the sync to still be running at the signal, far below the 5 s limit.
const FILES = 60;

describe('MCP server exit during a sync', () => {
  let dir: string;
  let child: ChildProcess | undefined;
  const lockFile = () => path.join(dir, '.spannercg', 'spannercg.lock');

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-mcp-exit-'));
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export const x = 1;');
    const cg = CodeGraph.initSync(dir, { config: { include: ['**/*.ts'], exclude: [] } });
    await cg.indexAll();
    await cg.close();
    // New files, so the catch-up sync at server start has work to do.
    for (let i = 0; i < FILES; i++) {
      fs.writeFileSync(path.join(dir, 'src', `f${i}.ts`), `export function late${i}() { return ${i}; }`);
    }
  });

  afterEach(() => {
    child?.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function startAndWaitForSync(env: NodeJS.ProcessEnv) {
    // The flags spawnDetachedDaemon passes: without them the CLI re-execs itself
    // and a signal would reach only the wrapper.
    child = spawn(process.execPath, [...WASM_RUNTIME_FLAGS, BIN, 'serve', '--mcp', '--path', dir], {
      cwd: dir,
      env: { ...process.env, SPANNERCG_NO_WATCH: '1', ...env },
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    const exited = new Promise<number | null>((resolve) => child!.on('close', resolve));
    const deadline = Date.now() + 30_000;
    while (!fs.existsSync(lockFile())) {
      if (Date.now() > deadline) throw new Error('the catch-up sync never started');
      await new Promise((r) => setTimeout(r, 1));
    }
    return { exited };
  }

  async function expectSyncFinished() {
    expect(fs.existsSync(lockFile())).toBe(false);
    const cg = await CodeGraph.open(dir);
    try {
      expect((await cg.getStats()).fileCount).toBe(FILES + 1);
    } finally {
      await cg.close();
    }
  }

  it('direct mode: closing stdin waits for the sync', async () => {
    const { exited } = await startAndWaitForSync({ SPANNERCG_NO_DAEMON: '1' });
    child!.stdin!.end();
    expect(await exited).toBe(0);
    await expectSyncFinished();
  }, 60_000);

  it('daemon: `stop` waits for the sync', async () => {
    const { exited } = await startAndWaitForSync({ SPANNERCG_DAEMON_INTERNAL: '1' });
    expect((await stopDaemonAt(fs.realpathSync(dir))).outcome).toBe('term');
    expect(await exited).toBe(0);
    await expectSyncFinished();
  }, 60_000);

  // Signals are TerminateProcess on Windows: nothing runs, nothing to test.
  it.skipIf(process.platform === 'win32')('daemon on POSIX: SIGTERM waits for the sync', async () => {
    const { exited } = await startAndWaitForSync({ SPANNERCG_DAEMON_INTERNAL: '1' });
    child!.kill('SIGTERM');
    expect(await exited).toBe(0);
    await expectSyncFinished();
  }, 60_000);
});

// A stand-in daemon that takes its time on SIGTERM, so the result does not
// depend on how fast this machine syncs.
describe.skipIf(process.platform === 'win32')('stopping a daemon that is still finishing', () => {
  let root: string;
  let daemon: ChildProcess | undefined;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-mcp-stop-')));
    fs.mkdirSync(path.dirname(getDaemonPidPath(root)), { recursive: true });
  });

  afterEach(() => {
    daemon?.kill('SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  });

  const lock = (pid: number) =>
    encodeLockInfo({ pid, version: 'test', socketPath: path.join(root, 'no.sock'), startedAt: Date.now() });

  async function startDaemon(onSigterm: string) {
    daemon = spawn(
      process.execPath,
      ['-e', `process.on('SIGTERM', () => { ${onSigterm} }); setInterval(() => {}, 1000); console.log('ready');`],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    await new Promise((resolve) => daemon!.stdout!.once('data', resolve));
    fs.writeFileSync(getDaemonPidPath(root), lock(daemon.pid!));
  }

  it('does not force a daemon that uses the whole sync limit', async () => {
    await startDaemon(`setTimeout(() => process.exit(0), ${STOP_TIMEOUT_MS + 200})`);
    expect((await stopDaemonAt(root)).outcome).toBe('term');
  }, 30_000);

  it('keeps the lockfile of a daemon that started during the wait', async () => {
    const successor = lock(process.pid);
    await startDaemon(
      `require('fs').writeFileSync(${JSON.stringify(getDaemonPidPath(root))}, ${JSON.stringify(successor)}); process.exit(0)`,
    );
    await stopDaemonAt(root);
    expect(fs.readFileSync(getDaemonPidPath(root), 'utf8')).toBe(successor);
  }, 30_000);
});
