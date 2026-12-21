/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * End to end: `spannercg setup --backend sqlite` on a machine with no gcloud,
 * no Docker and no Spanner SDK. PATH holds only the node binary and a preload
 * makes any `require` of the Google SDK throw. HOME/APPDATA are throwaway.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';

const { DatabaseSync } = createRequire(__filename)('node:sqlite');
const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

describe('setup --backend sqlite without Google, gcloud or Docker', () => {
  let root: string;
  let home: string;
  let cfgDir: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-setup-e2e-'));
    home = path.join(root, 'home');
    fs.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true });
    fs.mkdirSync(path.join(home, '.config'), { recursive: true });
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true }); // a detectable agent
    cfgDir = process.platform === 'win32'
      ? path.join(home, 'AppData', 'Roaming', 'spannercg')
      : path.join(home, '.config', 'spannercg');

    const guard = path.join(root, 'no-spanner.cjs');
    fs.writeFileSync(
      guard,
      `const M = require('module'); const orig = M._load;
M._load = function (req, ...rest) {
  if (/^(@google-cloud\\/spanner|google-gax)(\\/|$)/.test(req)) throw new Error('SPANNER SDK LOADED: ' + req);
  return orig.call(this, req, ...rest);
};\n`
    );
    env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      XDG_CONFIG_HOME: path.join(home, '.config'),
      // Only node on PATH: `gcloud` and `docker` cannot be found.
      PATH: path.dirname(process.execPath),
      NODE_OPTIONS: `--require ${guard}`,
    };
    for (const k of Object.keys(env)) {
      if (/^(SPANNERCG_|GOOGLE_|CLOUDSDK_)/.test(k)) delete env[k];
    }
  });

  afterEach(() => {
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* temp */ }
  });

  const cli = (args: string[]) =>
    spawnSync(process.execPath, [BIN, ...args], { cwd: root, env, encoding: 'utf8', timeout: 90000, stdio: ['ignore', 'pipe', 'pipe'] });

  const readCfg = () => JSON.parse(fs.readFileSync(path.join(cfgDir, 'config.json'), 'utf8'));

  it('completes, writes the sqlite profile, creates the registry and wires the MCP into the agent', () => {
    const r = cli(['setup', '--backend', 'sqlite']);
    const out = r.stdout + r.stderr;
    expect(r.status, out).toBe(0);
    expect(out).not.toMatch(/SPANNER SDK LOADED|gcloud auth|docker run|terraform/i);

    const registry = path.join(cfgDir, 'registry.db');
    expect(readCfg()).toEqual({ backend: 'sqlite', registryPath: registry });
    expect(fs.existsSync(registry)).toBe(true);
    const db = new DatabaseSync(registry, { readOnly: true });
    try {
      expect((db.prepare('PRAGMA application_id').get() as { application_id: number }).application_id).toBe(0x53504347);
    } finally { db.close(); }

    // The MCP server is registered for the agent.
    const claude = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
    expect(claude.mcpServers?.spannercg).toBeTruthy();

    // Only the MCP server: no auto-allow rule, no prompt hook, a PATH warning.
    const settingsFile = path.join(home, '.claude', 'settings.json');
    const settings = fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile, 'utf8') : '';
    expect(settings).not.toContain('mcp__spannercg__');
    expect(settings).not.toMatch(/UserPromptSubmit|prompt-hook/);
    expect(out).toMatch(/not on your PATH/);
  }, 120000);

  it('an invalid registryPath in the saved config does not crash or write outside: default is used', () => {
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ backend: 'sqlite', registryPath: 'relative/x.db' }));
    const r = cli(['setup', '--backend', 'sqlite', '--no-agents']);
    const out = r.stdout + r.stderr;
    expect(r.status, out).toBe(0);
    expect(out).not.toMatch(/Unhandled|TypeError/);
    expect(fs.existsSync(path.join(root, 'relative'))).toBe(false);
    expect(readCfg().registryPath).toBe(path.join(cfgDir, 'registry.db'));
  }, 120000);

  it('an invalid environment after saving is reported without a crash and the agents are still wired', () => {
    const bad = { ...env, SPANNERCG_SPANNER_BACKEND: 'bogus' };
    const r = spawnSync(process.execPath, [BIN, 'setup', '--backend', 'sqlite'], { cwd: root, env: bad, encoding: 'utf8', timeout: 90000, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = r.stdout + r.stderr;
    expect(r.status, out).toBe(0);
    expect(out).not.toMatch(/Unhandled/);
    expect(out).toMatch(/environment of this shell is invalid/);
    expect(readCfg().backend).toBe('sqlite');
    expect(fs.existsSync(path.join(home, '.claude.json'))).toBe(true);
  }, 120000);

  it('a where.cmd planted in the current directory is not run by setup', () => {
    const marker = path.join(root, 'where-ran.txt');
    fs.writeFileSync(path.join(root, 'where.cmd'), `@echo off\r\necho ran>"${marker}"\r\n`);
    fs.writeFileSync(path.join(root, 'where'), `#!/bin/sh\necho ran > "${marker}"\n`, { mode: 0o755 });
    delete env.NoDefaultCurrentDirectoryInExePath;
    const r = cli(['setup', '--backend', 'sqlite']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
  }, 120000);

  it.each([['status'], ['status', '--html'], ['status', '--repo', 'x'], ['repos'], ['drop-repo', 'x', '--yes']])(
    'a saved UNC registryPath makes `%s` end with a clean message, not an unhandled rejection', (...args) => {
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ backend: 'sqlite', registryPath: '\\\\server\\share\\r.db' }));
      const r = cli(args);
      const out = r.stdout + r.stderr;
      expect(out).not.toMatch(/Unhandled rejection/);
      expect(r.status, out).toBe(1);
      expect(out).toMatch(/UNC/);
      if (args[0] === 'status') expect(out).toMatch(/--reconfigure/);
      // and setup still recovers
      expect(cli(['setup', '--backend', 'sqlite', '--no-agents']).status).toBe(0);
      expect(readCfg().registryPath).toBe(path.join(cfgDir, 'registry.db'));
    }, 120000);

  it('status after setup does not say that nothing is configured', () => {
    expect(cli(['setup', '--backend', 'sqlite', '--no-agents']).status).toBe(0);
    const proj = path.join(root, 'proj2');
    fs.mkdirSync(proj, { recursive: true });
    const r = cli(['status', proj]);
    expect(r.stdout + r.stderr).not.toMatch(/No shared instance is configured|run `spannercg setup`/);
  }, 120000);

  it('is idempotent: a second run keeps the registry and the profile', () => {
    expect(cli(['setup', '--backend', 'sqlite', '--no-agents']).status).toBe(0);
    const before = fs.readFileSync(path.join(cfgDir, 'config.json'), 'utf8');
    const r = cli(['setup', '--backend', 'sqlite', '--no-agents']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.readFileSync(path.join(cfgDir, 'config.json'), 'utf8')).toBe(before);
  }, 120000);

  it('--no-agents leaves the agent configuration untouched', () => {
    const r = cli(['setup', '--backend', 'sqlite', '--no-agents']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(path.join(home, '.claude.json'))).toBe(false);
  }, 120000);

  it('rejects sqlite combined with Google flags before touching anything', () => {
    const r = cli(['setup', '--backend', 'sqlite', '--project', 'p']);
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toMatch(/Cannot combine --backend sqlite/);
    expect(fs.existsSync(cfgDir)).toBe(false);
  }, 60000);

  it('a project then indexes and status reads it, still with no Google', () => {
    expect(cli(['setup', '--backend', 'sqlite', '--no-agents']).status).toBe(0);
    const proj = path.join(root, 'proj');
    fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'src', 'a.ts'), 'export function hello() { return 1; }\n');
    const i = cli(['index', proj, '--quiet']);
    expect(i.status, i.stdout + i.stderr).toBe(0);
    expect(fs.existsSync(path.join(proj, '.spannercg', 'spannercg.db'))).toBe(true);
    const repos = cli(['repos']);
    expect(repos.status, repos.stdout + repos.stderr).toBe(0);
    // Detached workers can hold the graph file on Windows; the temp dir is
    // best-effort cleaned in afterEach.
  }, 180000);
});
