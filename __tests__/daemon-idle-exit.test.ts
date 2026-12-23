/**
 * A connection that closes before identifying itself is not a client (PER-180):
 * the daemon still exits on its normal idle timeout. A client that never sends a
 * client-hello is served as before.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { decodeLockInfo, getDaemonPidPath } from '../src/mcp/daemon-paths';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
const IDLE_MS = 1_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('daemon idle exit', () => {
  let dir: string;
  let child: ChildProcess;
  let exited: Promise<number | null>;
  let socketPath: string;

  beforeEach(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-mcp-idle-')));
    const cg = CodeGraph.initSync(dir);
    await cg.close();
    child = spawn(process.execPath, [...WASM_RUNTIME_FLAGS, BIN, 'serve', '--mcp', '--path', dir], {
      cwd: dir,
      env: {
        ...process.env,
        SPANNERCG_NO_WATCH: '1',
        SPANNERCG_DAEMON_INTERNAL: '1',
        SPANNERCG_DAEMON_IDLE_TIMEOUT_MS: String(IDLE_MS),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    exited = new Promise((resolve) => child.on('close', resolve));
    await new Promise<void>((resolve) => {
      child.stderr!.on('data', (chunk) => {
        if (String(chunk).includes('Listening on')) resolve();
      });
    });
    socketPath = decodeLockInfo(fs.readFileSync(getDaemonPidPath(dir), 'utf8'))!.socketPath;
  }, 30_000);

  afterEach(() => {
    child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /** Connect and wait for the daemon's hello, which proves it accepted us. */
  async function connect(): Promise<net.Socket> {
    const socket = net.createConnection(socketPath);
    socket.on('error', () => {});
    await new Promise((resolve) => socket.once('data', resolve));
    return socket;
  }

  it.each([
    ['nothing', ''],
    ['half a line', '{"spannercg_cli'],
  ])('exits when the only connection closed after sending %s', async (_name, sent) => {
    const socket = await connect();
    socket.end(sent);
    expect(await Promise.race([exited, sleep(10_000).then(() => 'still running')])).toBe(0);
  }, 30_000);

  it('serves a client without client-hello, and stays up while it is connected', async () => {
    const socket = await connect();
    const reply = new Promise<string>((resolve) => socket.once('data', (d) => resolve(String(d))));
    socket.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'old', version: '0' } },
      }) + '\n',
    );
    expect(JSON.parse((await reply).split('\n')[0]!).id).toBe(1);
    await sleep(IDLE_MS * 3);
    expect(child.exitCode).toBeNull();
    socket.end();
    expect(await exited).toBe(0);
  }, 30_000);
});
