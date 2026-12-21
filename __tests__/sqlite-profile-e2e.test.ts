/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * End to end: with the `sqlite` connection profile the CLI and the MCP server
 * index into, and serve from, the project's own `.spannercg/spannercg.db` —
 * no Spanner SDK, no credentials, no network, no search shim.
 *
 * Every child process runs with a throwaway HOME/APPDATA and a preload that
 * makes any `require` of the Spanner SDK (or google-gax) throw, so a stray
 * Spanner code path fails the test instead of silently needing the cloud.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync, ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';

const { DatabaseSync } = createRequire(__filename)('node:sqlite');

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

describe('sqlite profile: index and serve from the project SQLite file', () => {
  let root: string;
  let projA: string;
  let projB: string;
  let env: NodeJS.ProcessEnv;

  const write = (dir: string, rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-sqlite-e2e-'));
    projA = path.join(root, 'proj-a');
    projB = path.join(root, 'proj-b');
    write(projA, 'src/auth.ts', 'export function parseToken(s: string): string { return s.trim(); }\nexport class AuthService { login(u: string) { return parseToken(u); } }\n');
    write(projA, 'src/run.ts', "import { AuthService } from './auth';\nexport function run() { return new AuthService().login(' x '); }\n");
    write(projB, 'src/other.ts', 'export function other() { return 1; }\n');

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
    env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      XDG_CONFIG_HOME: path.join(home, '.config'),
      NODE_OPTIONS: `--require ${guard}`,
      SPANNERCG_SPANNER_BACKEND: 'sqlite',
      SPANNERCG_SQLITE_REGISTRY: path.join(root, 'graphs', 'registry.db'),
    };
    for (const k of Object.keys(env)) {
      if (/^(SPANNERCG_(SPANNER_(INSTANCE|PROJECT|ENDPOINT|DATABASE)|REGISTRY_))/.test(k)) delete env[k];
    }
  });

  // CLI commands and the MCP launcher leave detached `serve --mcp --path <proj>`
  // workers behind; stop the ones started for this temp dir (found by command
  // line) or Windows keeps the graph files locked.
  const stopWorkers = () => {
    if (process.platform === 'win32') {
      spawnSync('powershell', ['-NoProfile', '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like ('*' + $env:CG_E2E_ROOT + '*') } | ForEach-Object { taskkill /PID $_.ProcessId /T /F | Out-Null }"],
        { env: { ...process.env, CG_E2E_ROOT: root } });
    } else {
      spawnSync('pkill', ['-f', root]);
    }
  };

  afterEach(() => {
    stopWorkers();
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows may still hold the SQLite file for a moment; the temp dir is disposable.
    }
  });

  const cli = (args: string[], cwd = root) =>
    spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8', timeout: 60000 });

  const index = (proj: string) => cli(['index', proj, '--quiet']);

  const dbOf = (proj: string) => path.join(proj, '.spannercg', 'spannercg.db');

  it('index writes the project graph file and query reads it back', () => {
    const r = index(projA);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(dbOf(projA))).toBe(true);
    expect(r.stdout + r.stderr).not.toMatch(/SPANNER SDK LOADED|No remote backend configured/);

    const q = cli(['query', 'parseToken', '-p', projA]);
    expect(q.status, q.stdout + q.stderr).toBe(0);
    expect(q.stdout).toContain('parseToken');
    expect(q.stdout).toContain('src/auth.ts');

    // A real SQLite graph with the native FTS5 table filled.
    const db = new DatabaseSync(dbOf(projA), { readOnly: true });
    try {
      const nodes = db.prepare('SELECT COUNT(*) AS n FROM nodes').get() as { n: number };
      const fts = db.prepare("SELECT COUNT(*) AS n FROM nodes_fts WHERE nodes_fts MATCH 'parseToken'").get() as { n: number };
      expect(nodes.n).toBeGreaterThan(0);
      expect(fts.n).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  }, 120000);

  it('explore and status work from the file alone, and the data survives a fresh process', () => {
    expect(index(projA).status).toBe(0);

    const e = cli(['explore', 'AuthService login', '-p', projA]);
    expect(e.status, e.stdout + e.stderr).toBe(0);
    expect(e.stdout).toContain('AuthService');

    const s = cli(['status', projA]);
    expect(s.status, s.stdout + s.stderr).toBe(0);
    expect(s.stdout).toContain('Files:');
    expect(s.stderr).not.toMatch(/Unhandled|SPANNER SDK LOADED/);

    // Each cli() call is a new process: a later one still finds the data.
    expect(cli(['query', 'AuthService', '-p', projA]).stdout).toContain('AuthService');
  }, 120000);

  it('two projects share the profile, each with its own graph and only its own symbols', () => {
    expect(index(projA).status).toBe(0);
    const b = index(projB);
    expect(b.status, b.stdout + b.stderr).toBe(0);
    expect(fs.existsSync(dbOf(projB))).toBe(true);

    expect(cli(['query', 'parseToken', '-p', projA]).stdout).toContain('parseToken');
    expect(cli(['query', 'other', '-p', projA]).stdout).not.toContain('src/other.ts');
    expect(cli(['query', 'other', '-p', projB]).stdout).toContain('src/other.ts');
    expect(cli(['query', 'parseToken', '-p', projB]).stdout).not.toContain('src/auth.ts');
  }, 120000);

  it('uninit followed by index works again', () => {
    expect(index(projA).status).toBe(0);
    const u = cli(['uninit', projA, '--force']);
    expect(u.status, u.stdout + u.stderr).toBe(0);
    expect(fs.existsSync(dbOf(projA))).toBe(false);
    const r = index(projA);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(cli(['query', 'parseToken', '-p', projA]).stdout).toContain('parseToken');
  }, 120000);

  it('a corrupt graph file is recovered by index', () => {
    expect(index(projA).status).toBe(0);
    fs.writeFileSync(dbOf(projA), 'this is not a sqlite database'.repeat(100));
    for (const ext of ['-wal', '-shm']) fs.rmSync(dbOf(projA) + ext, { force: true });
    const r = index(projA);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(cli(['query', 'parseToken', '-p', projA]).stdout).toContain('parseToken');
  }, 120000);

  it('query and explore give the same output as the local (non-sqlite) index', () => {
    // The same sources in two directories: one indexed with the sqlite profile,
    // one with no profile (today's local index).
    const projLocal = path.join(root, 'proj-local');
    fs.cpSync(projA, projLocal, { recursive: true });
    const localEnv = { ...env };
    for (const k of Object.keys(localEnv)) if (/^SPANNERCG_(SPANNER_BACKEND|SQLITE_)/.test(k)) delete localEnv[k];

    const outputs = (proj: string, e: NodeJS.ProcessEnv) => {
      const run = (args: string[]) => spawnSync(process.execPath, [BIN, ...args], { cwd: root, env: e, encoding: 'utf8', timeout: 60000 });
      expect(run(['index', proj, '--quiet']).status).toBe(0);
      const norm = (t: string) => t.split(proj).join('<P>').split(proj.replace(/\\/g, '/')).join('<P>');
      return [
        run(['query', 'parseToken', '-p', proj]).stdout,
        run(['query', 'AuthService', '-p', proj]).stdout,
        run(['explore', 'AuthService login', '-p', proj]).stdout,
      ].map(norm);
    };
    const local = outputs(projLocal, localEnv);
    const viaSqlite = outputs(projA, env);
    expect(local[0]).toContain('parseToken');
    expect(viaSqlite).toEqual(local);
  }, 180000);

  it('the MCP server answers spannercg_explore from the SQLite file', async () => {
    expect(index(projA).status).toBe(0);
    const child = spawn(process.execPath, [BIN, 'serve', '--mcp', '--no-watch'], {
      cwd: projA,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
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
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' }, rootUri: `file://${projA.replace(/\\/g, '/')}` },
      });
      await waitFor((m) => m.id === 0 && !!m.result);
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'spannercg_explore', arguments: { query: 'AuthService login', projectPath: projA } } });
      const resp = await waitFor((m) => m.id === 1);
      const text = resp.result.content[0].text as string;
      expect(text).toContain('AuthService');
      expect(text).not.toMatch(/not initialized|SPANNER SDK LOADED/);
      expect(stderr).not.toMatch(/SPANNER SDK LOADED/);
    } finally {
      child.kill('SIGKILL');
    }
  }, 120000);

});
