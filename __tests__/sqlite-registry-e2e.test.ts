/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * End to end (PER-162): with the `sqlite` profile, `index`/`sync` record each
 * project in the local registry file, and `repos`, `status` (--html,
 * --dashboard, --repo) and `drop-repo` work from that file — never loading the
 * Spanner SDK (a preload makes any require of it throw).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';

const { DatabaseSync } = createRequire(__filename)('node:sqlite');
const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

describe('sqlite profile: registry commands without Spanner', () => {
  let root: string;
  let projA: string;
  let projB: string;
  let registry: string;
  let env: NodeJS.ProcessEnv;
  const children: ChildProcess[] = [];

  const write = (dir: string, rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-sqlite-reg-e2e-'));
    projA = path.join(root, 'proj-a');
    projB = path.join(root, 'proj-b');
    write(projA, 'src/auth.ts', 'export function parseToken(s: string): string { return s.trim(); }\nexport class AuthService { login(u: string) { return parseToken(u); } }\n');
    write(projB, 'src/other.ts', 'export function other() { return 1; }\n');
    registry = path.join(root, 'reg', 'registry.db');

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
      SPANNERCG_SQLITE_REGISTRY: registry,
    };
    for (const k of Object.keys(env)) {
      if (/^(SPANNERCG_(SPANNER_(INSTANCE|PROJECT|ENDPOINT|DATABASE)|REGISTRY_))/.test(k)) delete env[k];
    }
  });

  const stopWorkers = () => {
    for (const c of children) { try { if (c.pid) spawnSync('taskkill', ['/PID', String(c.pid), '/T', '/F']); } catch { /* gone */ } }
    if (process.platform === 'win32') {
      spawnSync('powershell', ['-NoProfile', '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like ('*' + $env:CG_E2E_ROOT + '*') } | ForEach-Object { taskkill /PID $_.ProcessId /T /F | Out-Null }"],
        { env: { ...process.env, CG_E2E_ROOT: root } });
    } else {
      for (const c of children) c.kill('SIGKILL');
      spawnSync('pkill', ['-f', root]);
    }
  };

  afterEach(() => {
    stopWorkers();
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch { /* Windows may still hold a file for a moment; the dir is disposable */ }
  });

  const cli = (args: string[], cwd = root) =>
    spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8', timeout: 60000 });
  const index = (proj: string, extra: string[] = ['--quiet']) => cli(['index', proj, ...extra]);
  const dbOf = (proj: string) => path.join(proj, '.spannercg', 'spannercg.db');
  const reposJson = (): Array<{ repoId: string; rootPath: string | null; graphDatabase: string; languages: string[] | null }> => {
    const r = cli(['repos', '--json']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    return JSON.parse(r.stdout);
  };
  const regRows = (sql: string): Array<Record<string, unknown>> => {
    const db = new DatabaseSync(registry, { readOnly: true });
    try { return db.prepare(sql).all() as Array<Record<string, unknown>>; } finally { db.close(); }
  };

  it('index records each project with its folder; repos lists both (text and --json)', () => {
    expect(index(projA).status).toBe(0);
    expect(index(projB).status).toBe(0);

    const repos = reposJson();
    expect(repos.map((r) => r.repoId).sort()).toEqual(['proj-a', 'proj-b']);
    const a = repos.find((r) => r.repoId === 'proj-a')!;
    expect(path.resolve(a.rootPath!)).toBe(path.resolve(projA));
    expect(path.resolve(a.graphDatabase)).toBe(path.resolve(dbOf(projA)));
    expect(a.languages).toEqual(['typescript']);

    const text = cli(['repos']);
    expect(text.status, text.stdout + text.stderr).toBe(0);
    expect(text.stdout).toContain('proj-a');
    expect(text.stdout).toContain('proj-b');
    expect(text.stderr + text.stdout).not.toMatch(/SPANNER SDK LOADED/);

    // the job ledger was written: one DONE job per repo, epoch 1, writer released
    expect(regRows("SELECT repo_id, state, epoch FROM index_jobs ORDER BY repo_id")).toEqual([
      { repo_id: 'proj-a', state: 'DONE', epoch: 1 },
      { repo_id: 'proj-b', state: 'DONE', epoch: 1 },
    ]);
    expect(regRows('SELECT repo_id, active_job_id, writer_epoch FROM repos ORDER BY repo_id')).toEqual([
      { repo_id: 'proj-a', active_job_id: null, writer_epoch: 1 },
      { repo_id: 'proj-b', active_job_id: null, writer_epoch: 1 },
    ]);
    // the registry is its own file: the projects' graphs did not move into it
    expect(fs.existsSync(dbOf(projA))).toBe(true);
    expect(regRows("SELECT name FROM sqlite_master WHERE name = 'nodes'")).toEqual([]);
  }, 120000);

  it('sync records a second job (epoch 2) and the registry file survives a fresh process', () => {
    expect(index(projA).status).toBe(0);
    write(projA, 'src/extra.ts', 'export const extra = 2;\n');
    const s = cli(['sync', projA, '--quiet']);
    expect(s.status, s.stdout + s.stderr).toBe(0);
    expect(regRows("SELECT kind, epoch, state FROM index_jobs ORDER BY epoch")).toEqual([
      { kind: 'index', epoch: 1, state: 'DONE' },
      { kind: 'sync', epoch: 2, state: 'DONE' },
    ]);
    expect(regRows('SELECT COUNT(*) AS n FROM registry_files')[0]!.n).toBe(2);
  }, 120000);

  it('an explicit SPANNERCG_REGISTRY_REPO_ID names the repo; re-indexing reuses the same repo', () => {
    env.SPANNERCG_REGISTRY_REPO_ID = 'acme/auth';
    expect(index(projA).status).toBe(0);
    delete env.SPANNERCG_REGISTRY_REPO_ID;
    expect(index(projA).status).toBe(0); // folder is known: same repoId, not "proj-a"
    expect(reposJson().map((r) => r.repoId)).toEqual(['acme/auth']);
  }, 120000);

  it('status --html and status --repo read the local registry', () => {
    expect(index(projA).status).toBe(0);
    expect(index(projB).status).toBe(0);
    const out = path.join(root, 'portal.html');
    const h = cli(['status', '--html', out]);
    expect(h.status, h.stdout + h.stderr).toBe(0);
    const html = fs.readFileSync(out, 'utf8');
    expect(html).toContain('proj-a');
    expect(html).toContain('proj-b');
    expect(html).toContain('SQLite');

    const one = cli(['status', '--repo', 'proj-a']);
    expect(one.status, one.stdout + one.stderr).toBe(0);
    expect(one.stdout).toContain('SpannerCG Status — proj-a');
    expect(one.stdout).toContain('Registry file');
    expect(one.stdout).not.toMatch(/GCP project|Spanner instance/);

    const json = cli(['status', '--repo', 'proj-b', '--json']);
    expect(JSON.parse(json.stdout).repo.identity.repoId).toBe('proj-b');
    const miss = cli(['status', '--repo', 'nope']);
    expect(miss.status).toBe(1);
    expect(miss.stderr + miss.stdout).toContain('No repo named "nope"');
  }, 120000);

  it('status --dashboard serves the live page and its state from the registry', async () => {
    expect(index(projA).status).toBe(0);
    const port = await new Promise<number>((resolve) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => { const p = (srv.address() as net.AddressInfo).port; srv.close(() => resolve(p)); });
    });
    const child = spawn(process.execPath, [BIN, 'status', '--dashboard', '--port', String(port)], { cwd: root, env });
    children.push(child);
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const get = (p: string) => new Promise<string>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: p }, (res) => {
        let b = '';
        res.on('data', (d) => (b += d));
        res.on('end', () => resolve(b));
      }).on('error', reject);
    });
    let state = '';
    for (let i = 0; i < 100 && !state; i++) {
      try { state = await get('/api/state.json'); } catch { await new Promise((r) => setTimeout(r, 200)); }
    }
    expect(state, out).not.toBe('');
    const data = JSON.parse(state);
    expect(data.instance.backend).toBe('sqlite');
    expect(data.repos.map((r: { identity: { repoId: string } }) => r.identity.repoId)).toEqual(['proj-a']);
    expect(data.repos[0].scale.nodes).toBeGreaterThan(0);
    expect(await get('/')).toContain('proj-a');
    expect(out).not.toMatch(/SPANNER SDK LOADED/);
  }, 120000);

  it('drop-repo purges the registry rows, keeps the project graph, and never touches Spanner', () => {
    expect(index(projA).status).toBe(0);
    expect(index(projB).status).toBe(0);

    const refuse = cli(['drop-repo', 'proj-a', projA]); // no TTY, no --yes
    expect(refuse.status).toBe(1);
    expect(reposJson().length).toBe(2);

    const d = cli(['drop-repo', 'proj-a', projA, '--yes']);
    expect(d.status, d.stdout + d.stderr).toBe(0);
    expect(d.stdout + d.stderr).not.toMatch(/SPANNER SDK LOADED|No shared instance/);
    expect(reposJson().map((r) => r.repoId)).toEqual(['proj-b']);
    expect(regRows("SELECT COUNT(*) AS n FROM registry_files WHERE repo_id = 'proj-a'")[0]!.n).toBe(0);
    expect(regRows("SELECT COUNT(*) AS n FROM index_jobs WHERE repo_id = 'proj-a'")[0]!.n).toBe(0);
    expect(regRows("SELECT COUNT(*) AS n FROM registry_files WHERE repo_id = 'proj-b'")[0]!.n).toBe(1);
    // the project's own graph is its local index: still there and still answers
    expect(fs.existsSync(dbOf(projA))).toBe(true);
    expect(cli(['query', 'parseToken', '-p', projA]).stdout).toContain('parseToken');

    const again = cli(['drop-repo', 'proj-a', projA, '--yes']);
    expect(again.status).toBe(0);
    expect(again.stdout + again.stderr).toContain('nothing to drop');

    // drop, then index again: the repo comes back
    expect(index(projA).status).toBe(0);
    expect(reposJson().map((r) => r.repoId).sort()).toEqual(['proj-a', 'proj-b']);
  }, 180000);

  it('two folders with the same name, and a moved folder, keep separate registry entries', () => {
    const x = path.join(root, 'x', 'app');
    const y = path.join(root, 'y', 'app');
    write(x, 'src/a.ts', 'export const a = 1;\n');
    write(y, 'src/b.ts', 'export const b = 2;\n');
    expect(index(x).status).toBe(0);
    expect(index(y).status).toBe(0);
    const repos = reposJson();
    expect(repos.length).toBe(2);
    expect(repos.map((r) => r.repoId).sort()[0]).toBe('app');
    expect(repos.map((r) => path.resolve(r.rootPath!)).sort()).toEqual([path.resolve(x), path.resolve(y)].sort());
    expect(regRows('SELECT COUNT(*) AS n FROM registry_files')[0]!.n).toBe(2); // neither wiped the other's receipts

    // move x: old folder gone -> same project, same repo, new folder
    const moved = path.join(root, 'z', 'app');
    fs.mkdirSync(path.dirname(moved), { recursive: true });
    fs.renameSync(x, moved);
    expect(index(moved).status).toBe(0);
    const after = reposJson();
    expect(after.length).toBe(2); // the moved project reused its repo, it did not add one
    expect(path.resolve(after.find((r) => r.repoId === 'app')!.rootPath!)).toBe(path.resolve(moved));
    expect(regRows('SELECT COUNT(*) AS n FROM registry_files')[0]!.n).toBe(2);
  }, 180000);

  it('two same-named folders indexed AT THE SAME TIME, first time: two repos, receipts of both', async () => {
    for (let round = 0; round < 3; round++) {
      const x = path.join(root, `r${round}`, 'x', 'app');
      const y = path.join(root, `r${round}`, 'y', 'app');
      write(x, 'src/a.ts', 'export const a = 1;\n');
      write(y, 'src/b.ts', 'export const b = 2;\n');
      fs.rmSync(registry, { force: true });
      fs.rmSync(registry + '-wal', { force: true });
      fs.rmSync(registry + '-shm', { force: true });
      const run = (p: string) => new Promise<number | null>((resolve) => {
        const c = spawn(process.execPath, [BIN, 'index', p, '--quiet'], { cwd: root, env });
        children.push(c);
        c.on('close', (code) => resolve(code));
      });
      const codes = await Promise.all([run(x), run(y)]);
      expect(codes, `round ${round}`).toEqual([0, 0]);
      const repos = reposJson();
      expect(repos.length, `round ${round}: ${JSON.stringify(repos.map((r) => r.repoId))}`).toBe(2);
      expect(regRows('SELECT COUNT(*) AS n FROM registry_files')[0]!.n).toBe(2);
      expect(regRows("SELECT COUNT(*) AS n FROM index_jobs WHERE state = 'DONE'")[0]!.n).toBe(2);
    }
  }, 240000);

  it('repos marks an entry whose folder no longer exists', () => {
    const gone = path.join(root, 'gone-proj');
    write(gone, 'src/a.ts', 'export const a = 1;\n');
    expect(index(gone).status).toBe(0);
    fs.rmSync(gone, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    const r = cli(['repos']);
    expect(r.stdout).toContain('folder no longer exists');
    expect(reposJson()[0]).toMatchObject({ repoId: 'gone-proj', folderExists: false });
  }, 120000);

  it('a damaged registry file is reported with its path and the way out, not as an unhandled error', () => {
    expect(index(projA).status).toBe(0);
    fs.writeFileSync(registry, 'not a database '.repeat(500));
    for (const args of [['status', '--html', path.join(root, 'p.html')], ['repos'], ['status', '--repo', 'proj-a']]) {
      const r = cli(args);
      expect(r.status, args.join(' ')).toBe(1);
      expect(r.stdout + r.stderr).toMatch(/delete it and run/);
      expect(r.stdout + r.stderr).not.toMatch(/Unhandled|at .*\.js:\d+/);
    }
  }, 120000);

  it('a registry path through a Windows alternate data stream is refused before anything is written', () => {
    if (process.platform !== 'win32') return;
    env.SPANNERCG_SQLITE_REGISTRY = registry + ':stream';
    const r = cli(['repos']);
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toMatch(/':' is only allowed|alternate data streams/);
    expect(fs.existsSync(registry)).toBe(false);
  });
});
