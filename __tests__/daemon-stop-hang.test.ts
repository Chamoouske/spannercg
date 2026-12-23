/**
 * `spannercg stop` must not hang (PER-179): neither on a socket that never
 * connects, nor on a client that connected and stays silent.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { requestStop, stopDaemonAt } from '../src/mcp/daemon-registry';
import { decodeLockInfo, getDaemonPidPath } from '../src/mcp/daemon-paths';
import { STOP_CONNECT_TIMEOUT_MS } from '../src/mcp/stop-timeout';

// A socket that neither connects nor fails can't be produced on demand, so
// `createConnection` hands one out when a test asks for it.
const stuck = vi.hoisted(() => ({ on: false }));
vi.mock('net', async (importOriginal) => {
  const real = await importOriginal<typeof import('net')>();
  return {
    ...real,
    createConnection: (socketPath: string) =>
      stuck.on ? new real.Socket() : real.createConnection(socketPath),
  };
});

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

describe('daemon stop does not hang', () => {
  let dir: string | undefined;
  let child: ChildProcess | undefined;
  let mute: net.Socket | undefined;

  afterEach(() => {
    stuck.on = false;
    mute?.destroy();
    child?.kill('SIGKILL');
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('gives up on a connection that never completes', async () => {
    stuck.on = true;
    const started = Date.now();
    expect(await requestStop('stuck')).toBeNull();
    expect(Date.now() - started).toBeGreaterThanOrEqual(STOP_CONNECT_TIMEOUT_MS - 50);
  }, 10_000);

  it('does not wait for a client that never identified itself', async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-mcp-mute-')));
    const cg = CodeGraph.initSync(dir);
    await cg.close();
    child = spawn(process.execPath, [...WASM_RUNTIME_FLAGS, BIN, 'serve', '--mcp', '--path', dir], {
      cwd: dir,
      env: { ...process.env, SPANNERCG_NO_WATCH: '1', SPANNERCG_DAEMON_INTERNAL: '1' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const exited = new Promise<number | null>((resolve) => child!.on('close', resolve));
    await new Promise<void>((resolve) => {
      child!.stderr!.on('data', (chunk) => {
        if (String(chunk).includes('Listening on')) resolve();
      });
    });

    const socketPath = decodeLockInfo(fs.readFileSync(getDaemonPidPath(dir), 'utf8'))!.socketPath;
    mute = net.createConnection(socketPath);
    mute.on('error', () => {});
    // The daemon's hello proves it accepted the connection.
    await new Promise((resolve) => mute!.once('data', resolve));

    const started = Date.now();
    const dropped = new Promise<number>((resolve) => mute!.on('close', () => resolve(Date.now() - started)));
    expect((await stopDaemonAt(dir)).outcome).toBe('term');
    expect(await exited).toBe(0);
    // Under the 3 s the daemon gives a client to identify itself. Timed on the
    // socket, not on the exit: Windows may take up to 2 s more to drain.
    expect(await dropped).toBeLessThan(2_500);
  }, 30_000);
});
