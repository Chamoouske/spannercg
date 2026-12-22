/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * The whole first-use path with no Google at all, in one flow:
 * `setup --backend sqlite` -> `index` -> `query` -> `explore` -> MCP `spannercg_explore`.
 *
 * "No Google" means: no GOOGLE_*, SPANNER*, CLOUDSDK_* variables, PATH holding
 * only node (no gcloud, no docker), a throwaway HOME/APPDATA, no network use,
 * and a preload that makes any `require` of the Spanner SDK throw. The same
 * test runs in CI after `npm ci --omit=optional`, where the SDK is really absent.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, spawnSync, ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

describe('first use without Google: setup, index, search and MCP (sqlite)', () => {
  let root: string;
  let proj: string;
  let env: NodeJS.ProcessEnv;

  const cli = (args: string[], cwd = root) =>
    spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8', timeout: 90000, stdio: ['ignore', 'pipe', 'pipe'] });
  const text = (r: ReturnType<typeof cli>) => r.stdout + r.stderr;

  // Detached `serve --mcp` workers may outlive a command and lock files on Windows.
  const stopWorkers = () => {
    if (process.platform === 'win32') {
      spawnSync('powershell', ['-NoProfile', '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like ('*' + $env:CG_E2E_ROOT + '*') } | ForEach-Object { taskkill /PID $_.ProcessId /T /F | Out-Null }"],
        { env: { ...process.env, CG_E2E_ROOT: root } });
    } else {
      spawnSync('pkill', ['-f', root]);
    }
  };

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-nogoogle-e2e-'));
    proj = path.join(root, 'proj');
    fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'src', 'auth.ts'), 'export function parseToken(s: string): string { return s.trim(); }\nexport class AuthService { login(u: string) { return parseToken(u); } }\n');
    fs.writeFileSync(path.join(proj, 'src', 'run.ts'), "import { AuthService } from './auth';\nexport function run() { return new AuthService().login(' x '); }\n");

    const guard = path.join(root, 'no-spanner.cjs');
    fs.writeFileSync(
      guard,
      `const M = require('module'); const orig = M._load;
M._load = function (req, ...rest) {
  if (/^(@google-cloud\\/spanner|google-gax)(\\/|$)/.test(req)) throw new Error('SPANNER SDK LOADED: ' + req);
  return orig.call(this, req, ...rest);
};\n`
    );
    const home = path.join(root, 'home');
    fs.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true });
    fs.mkdirSync(path.join(home, '.config'), { recursive: true });
    env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      XDG_CONFIG_HOME: path.join(home, '.config'),
      PATH: path.dirname(process.execPath),
      NODE_OPTIONS: `--require ${guard}`,
    };
    for (const k of Object.keys(env)) {
      if (/^(SPANNERCG_|SPANNER|GOOGLE_|CLOUDSDK_|GCLOUD_)/.test(k)) delete env[k];
    }
  });

  afterAll(() => {
    stopWorkers();
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* temp */ }
  });

  it('setup --backend sqlite needs no Google, gcloud or Docker', () => {
    const r = cli(['setup', '--backend', 'sqlite', '--no-agents']);
    expect(r.status, text(r)).toBe(0);
    expect(text(r)).not.toMatch(/SPANNER SDK LOADED|gcloud auth|docker run|terraform/i);
  }, 120000);

  it('index builds the project graph in .spannercg/spannercg.db', () => {
    const r = cli(['index', proj, '--quiet']);
    expect(r.status, text(r)).toBe(0);
    expect(text(r)).not.toMatch(/SPANNER SDK LOADED|No remote backend configured/);
    expect(fs.existsSync(path.join(proj, '.spannercg', 'spannercg.db'))).toBe(true);
  }, 120000);

  it('search finds the symbol, and explore shows its callers', () => {
    const q = cli(['query', 'parseToken', '-p', proj]);
    expect(q.status, text(q)).toBe(0);
    expect(q.stdout).toContain('parseToken');
    expect(q.stdout).toContain('src/auth.ts');
    const c = cli(['callers', 'parseToken', '-p', proj]);
    expect(c.status, text(c)).toBe(0);
    expect(c.stdout).toContain('login');
  }, 120000);

  it('the MCP server answers spannercg_explore', async () => {
    const child = spawn(process.execPath, [BIN, 'serve', '--mcp', '--no-watch'], {
      cwd: proj, env, stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    const messages: Array<Record<string, any>> = [];
    let stderr = '';
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        try { messages.push(JSON.parse(line)); } catch { /* not JSON */ }
      }
    });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    const send = (m: object) => child.stdin.write(JSON.stringify(m) + '\n');
    const waitFor = async (pred: (m: Record<string, any>) => boolean, ms = 30000) => {
      const t0 = Date.now();
      for (;;) {
        const hit = messages.find(pred);
        if (hit) return hit;
        if (Date.now() - t0 > ms) throw new Error(`timeout; stderr=${stderr}; messages=${JSON.stringify(messages)}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    try {
      send({
        jsonrpc: '2.0', id: 0, method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' }, rootUri: `file://${proj.replace(/\\/g, '/')}` },
      });
      await waitFor((m) => m.id === 0 && !!m.result);
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'spannercg_explore', arguments: { query: 'AuthService login', projectPath: proj } } });
      const resp = await waitFor((m) => m.id === 1);
      const out = resp.result.content[0].text as string;
      expect(out).toContain('AuthService');
      expect(out).not.toMatch(/not initialized|SPANNER SDK LOADED/);
      expect(stderr).not.toMatch(/SPANNER SDK LOADED/);
    } finally {
      child.kill('SIGKILL');
    }
  }, 120000);
});
