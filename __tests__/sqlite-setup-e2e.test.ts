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
