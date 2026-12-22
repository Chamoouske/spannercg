/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * A cloned repo can ship `.spannercg` as a symlink (a junction on Windows) to a
 * folder outside the repo. Nothing may read or write the graph through it.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getCodeGraphDir, isInitialized, unsafeDataDirReason, removeDirectory } from '../src/directory';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

let root: string;
let proj: string;
let outside: string;

const linkDir = (target: string, p: string) =>
  fs.symlinkSync(target, p, process.platform === 'win32' ? 'junction' : 'dir');

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-symlink-'));
  proj = path.join(root, 'proj');
  outside = path.join(root, 'outside');
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(proj, 'src', 'a.ts'), 'export function hello() { return 1; }\n');
});
afterEach(() => {
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* temp */ }
});

describe('.spannercg as a link', () => {
  it('a normal folder (and an absent one) is fine', () => {
    expect(unsafeDataDirReason(proj)).toBeNull();
    expect(getCodeGraphDir(proj)).toBe(path.join(proj, '.spannercg'));
    fs.mkdirSync(path.join(proj, '.spannercg'));
    expect(unsafeDataDirReason(proj)).toBeNull();
    expect(getCodeGraphDir(proj)).toBe(path.join(proj, '.spannercg'));
  });

  it('a link to a folder outside the repo is refused, and isInitialized says no', () => {
    fs.writeFileSync(path.join(outside, 'spannercg.db'), 'x');
    linkDir(outside, path.join(proj, '.spannercg'));
    expect(unsafeDataDirReason(proj)).toMatch(/symbolic link or junction/);
    expect(() => getCodeGraphDir(proj)).toThrow(/symbolic link or junction/);
    expect(isInitialized(proj)).toBe(false);
  });

  it('a link to a folder INSIDE the repo is refused too', () => {
    fs.mkdirSync(path.join(proj, 'real'));
    linkDir(path.join(proj, 'real'), path.join(proj, '.spannercg'));
    expect(() => getCodeGraphDir(proj)).toThrow(/symbolic link or junction/);
  });

  it('removing the link (uninit) unlinks it and keeps the target', () => {
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'k');
    linkDir(outside, path.join(proj, '.spannercg'));
    removeDirectory(proj);
    expect(fs.existsSync(path.join(proj, '.spannercg'))).toBe(false);
    expect(fs.existsSync(path.join(outside, 'keep.txt'))).toBe(true);
  });

  it.each(['.gitignore', 'errors.log', 'anything.txt'])('a link named %s inside a real .spannercg is refused and nothing is written outside', (name) => {
    fs.mkdirSync(path.join(proj, '.spannercg'));
    const victim = path.join(outside, 'victim.txt');
    fs.writeFileSync(victim, 'original');
    try {
      fs.symlinkSync(victim, path.join(proj, '.spannercg', name), 'file');
    } catch {
      return; // file symlinks need a privilege this machine does not grant
    }
    expect(() => getCodeGraphDir(proj)).toThrow(/symbolic link/);
    expect(isInitialized(proj)).toBe(false);
    expect(fs.readFileSync(victim, 'utf8')).toBe('original');
  });

  it('a symlinked database file inside a real .spannercg is refused', () => {
    fs.mkdirSync(path.join(proj, '.spannercg'));
    fs.writeFileSync(path.join(outside, 'victim.db'), 'x');
    try {
      fs.symlinkSync(path.join(outside, 'victim.db'), path.join(proj, '.spannercg', 'spannercg.db'), 'file');
    } catch {
      return; // file symlinks need a privilege this machine does not grant
    }
    expect(() => getCodeGraphDir(proj)).toThrow(/symbolic link/);
  });
});

describe('index and query through a linked .spannercg', () => {
  const env = (): NodeJS.ProcessEnv => {
    const home = path.join(root, 'home');
    fs.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true });
    const e: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      XDG_CONFIG_HOME: path.join(home, '.config'),
      SPANNERCG_SPANNER_BACKEND: 'sqlite',
      SPANNERCG_SQLITE_REGISTRY: path.join(root, 'registry.db'),
    };
    for (const k of Object.keys(e)) {
      if (/^(SPANNERCG_(SPANNER_(INSTANCE|PROJECT|ENDPOINT|DATABASE)|REGISTRY_))/.test(k)) delete e[k];
    }
    return e;
  };
  const cli = (args: string[]) =>
    spawnSync(process.execPath, [BIN, ...args], { cwd: root, env: env(), encoding: 'utf8', timeout: 60000 });

  it('index refuses with a clear error and writes nothing outside the repo', () => {
    linkDir(outside, path.join(proj, '.spannercg'));
    const r = cli(['index', proj, '--quiet']);
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toMatch(/symbolic link or junction/);
    expect(fs.readdirSync(outside)).toEqual([]);
  }, 120000);

  it('index refuses a link at .spannercg/.gitignore and leaves its target alone', () => {
    fs.mkdirSync(path.join(proj, '.spannercg'));
    const victim = path.join(outside, 'victim.txt');
    fs.writeFileSync(victim, 'original');
    try {
      fs.symlinkSync(victim, path.join(proj, '.spannercg', '.gitignore'), 'file');
    } catch {
      return; // file symlinks need a privilege this machine does not grant
    }
    const r = cli(['index', proj, '--quiet']);
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toMatch(/symbolic link/);
    expect(fs.readFileSync(victim, 'utf8')).toBe('original');
    expect(fs.readdirSync(outside)).toEqual(['victim.txt']);
  }, 120000);

  it('uninit with .spannercg as a link removes the link and keeps its target', () => {
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'k');
    linkDir(outside, path.join(proj, '.spannercg'));
    const r = cli(['uninit', proj, '--force']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout + r.stderr).not.toMatch(/not initialized/);
    expect(fs.existsSync(path.join(proj, '.spannercg'))).toBe(false);
    expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('k');
  }, 120000);

  it('uninit with .spannercg as a dangling link removes the link', () => {
    const gone = path.join(root, 'gone');
    fs.mkdirSync(gone);
    linkDir(gone, path.join(proj, '.spannercg'));
    fs.rmSync(gone, { recursive: true });
    const r = cli(['uninit', proj, '--force']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(() => fs.lstatSync(path.join(proj, '.spannercg'))).toThrow();
  }, 120000);

  it('uninit on a normal project still removes it', () => {
    expect(cli(['index', proj, '--quiet']).status).toBe(0);
    const r = cli(['uninit', proj, '--force']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(path.join(proj, '.spannercg'))).toBe(false);
  }, 120000);

  it('a normal project still indexes and answers', () => {
    const i = cli(['index', proj, '--quiet']);
    expect(i.status, i.stdout + i.stderr).toBe(0);
    expect(fs.existsSync(path.join(proj, '.spannercg', 'spannercg.db'))).toBe(true);
    const q = cli(['query', 'hello', '-p', proj]);
    expect(q.status, q.stdout + q.stderr).toBe(0);
    expect(q.stdout).toContain('hello');
  }, 120000);

  it('query on a repo whose .spannercg is a link to a ready graph does not read it', () => {
    // Build a graph outside, then link to it from a second project.
    const donor = path.join(root, 'donor');
    fs.mkdirSync(path.join(donor, 'src'), { recursive: true });
    fs.writeFileSync(path.join(donor, 'src', 'b.ts'), 'export function secretDonorSymbol() { return 2; }\n');
    expect(cli(['index', donor, '--quiet']).status).toBe(0);
    linkDir(path.join(donor, '.spannercg'), path.join(proj, '.spannercg'));
    const q = cli(['query', 'secretDonorSymbol', '-p', proj]);
    expect(q.stdout).not.toContain('secretDonorSymbol');
  }, 180000);
});
