/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * `setup` without Google: the sqlite flow, the flag validation and the
 * confirmation shown when a machine leaves the sqlite profile.
 * Pure unit tests: every effect is a fake.
 */
import { describe, it, expect } from 'vitest';
import { runSqliteSetup, confirmLeaveSqlite } from '../src/setup/sqlite';
import { validateSetupFlags, runOmniSetup } from '../src/setup/omni';
import { runSetup } from '../src/setup/wizard';
import { runEngineerSetup, ENGINEER_CANCEL } from '../src/setup/engineer';
import { runInstallerWithOptions, isOnPath } from '../src/installer';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { GlobalSpannerConfig } from '../src/setup/global-config';

const CANCEL = Symbol('cancel');

function prompter(answers: Array<boolean | symbol> = []) {
  const log: string[] = [];
  const queue = [...answers];
  const p = {
    intro: (m: string) => log.push(`intro:${m}`),
    outro: (m: string) => log.push(`outro:${m}`),
    info: (m: string) => log.push(`info:${m}`),
    error: (m: string) => log.push(`error:${m}`),
    note: (m: string, t?: string) => log.push(`note:${t ?? ''}:${m}`),
    text: async () => { throw new Error('unexpected text prompt'); },
    select: async () => { throw new Error('unexpected select prompt'); },
    confirm: async (o: { message: string }) => {
      log.push(`confirm:${o.message}`);
      if (queue.length === 0) throw new Error('unexpected confirm: ' + o.message);
      return queue.shift()!;
    },
    task: async <T,>(_s: string, w: () => Promise<T>) => w(),
  };
  return { p, log };
}

const SQLITE_CFG: GlobalSpannerConfig = { backend: 'sqlite', registryPath: '/data/registry.db' };

describe('validateSetupFlags: sqlite', () => {
  it('accepts --backend sqlite alone and picks the sqlite mode', () => {
    expect(validateSetupFlags({ backend: 'sqlite' })).toEqual({ ok: true, mode: 'sqlite' });
    expect(validateSetupFlags({ backend: ' SQLite ' })).toEqual({ ok: true, mode: 'sqlite' });
  });

  it.each([
    { project: 'p' }, { instance: 'i' }, { provision: true }, { endpoint: 'localhost:15000' }, { registryDb: 'x' },
  ])('rejects sqlite combined with %o', (extra) => {
    const r = validateSetupFlags({ backend: 'sqlite', ...extra });
    expect(r.ok).toBe(false);
  });

  it('names sqlite among the valid backends', () => {
    const r = validateSetupFlags({ backend: 'mysql' });
    expect(r).toMatchObject({ ok: false });
    expect((r as { error: string }).error).toContain('sqlite');
  });
});

describe('runSqliteSetup', () => {
  const base = (over: Partial<Parameters<typeof runSqliteSetup>[0]> = {}) => {
    const { p, log } = prompter();
    const calls = { boot: [] as string[], written: [] as unknown[], agents: [] as boolean[] };
    const deps = {
      prompt: p,
      readConfig: () => ({}) as GlobalSpannerConfig,
      writeProfile: (profile: unknown) => { calls.written.push(profile); return '/cfg/config.json'; },
      bootstrapRegistry: async (path: string) => { calls.boot.push(path); return { repoCount: 0 }; },
      defaultRegistryPath: () => '/cfg/registry.db',
      installAgents: async (u: boolean) => { calls.agents.push(u); },
      nonInteractive: true,
      ...over,
    };
    return { deps, calls, log };
  };

  it('creates the registry, writes the sqlite profile and wires the agents unattended', async () => {
    const { deps, calls, log } = base();
    const r = await runSqliteSetup(deps);
    expect(r.status).toBe('complete');
    expect(calls.boot).toEqual(['/cfg/registry.db']);
    expect(calls.written).toEqual([{ backend: 'sqlite', registryPath: '/cfg/registry.db' }]);
    expect(calls.agents).toEqual([true]);
    const text = log.join('\n');
    expect(text).toContain('Nothing here needs gcloud or Docker');
  });

  it('keeps the registry path already configured', async () => {
    const { deps, calls } = base({ readConfig: () => SQLITE_CFG });
    await runSqliteSetup(deps);
    expect(calls.boot).toEqual(['/data/registry.db']);
  });

  it('does not write anything when the registry cannot be created', async () => {
    const { deps, calls } = base({ bootstrapRegistry: async () => { throw new Error('disk full'); } });
    const r = await runSqliteSetup(deps);
    expect(r.status).toBe('bootstrap-failed');
    expect(calls.written).toEqual([]);
    expect(calls.agents).toEqual([]);
  });

  it('asks before wiring the agents when interactive, and respects "no"', async () => {
    const { p } = prompter([false]);
    const { deps, calls } = base({ prompt: p, nonInteractive: false });
    const r = await runSqliteSetup(deps);
    expect(r.status).toBe('complete');
    expect(calls.agents).toEqual([]);
    expect(calls.written.length).toBe(1);
  });

  it('wires the agents with prompts when interactive and confirmed', async () => {
    const { p } = prompter([true]);
    const { deps, calls } = base({ prompt: p, nonInteractive: false });
    await runSqliteSetup(deps);
    expect(calls.agents).toEqual([false]);
  });

  it('warns when an environment override would hide the saved profile', async () => {
    const { deps, log } = base({ effectiveBackend: () => ({ backend: 'cloud' }) });
    await runSqliteSetup(deps);
    expect(log.some((l) => l.startsWith('error:') && l.includes('overrides'))).toBe(true);
  });

  it('is silent about overrides when the effective profile matches', async () => {
    const { deps, log } = base({ effectiveBackend: () => ({ backend: 'sqlite', registryPath: '/cfg/registry.db' }) });
    await runSqliteSetup(deps);
    expect(log.some((l) => l.includes('overrides'))).toBe(false);
  });

  it('announces the switch away from cloud and leaves remote data alone', async () => {
    const { deps, log } = base({ readConfig: () => ({ backend: 'cloud', project: 'p', instance: 'i' }) });
    await runSqliteSetup(deps);
    expect(log.join('\n')).toContain('remote data is untouched');
  });
});

describe('confirmLeaveSqlite', () => {
  it('proceeds without asking when the machine is not on sqlite', async () => {
    const { p } = prompter();
    expect(await confirmLeaveSqlite(p, { backend: 'cloud', instance: 'i' }, 'x', false)).toBe('proceed');
  });
  it('only announces the switch when non-interactive', async () => {
    const { p, log } = prompter();
    expect(await confirmLeaveSqlite(p, SQLITE_CFG, 'Google Cloud Spanner', true)).toBe('proceed');
    expect(log.join('\n')).toContain('Switching machine configuration from local files');
  });
  it('asks with "keep" as the default and maps the answers', async () => {
    let initial: boolean | undefined = true;
    const mk = (a: boolean | symbol) => ({
      info: () => undefined,
      confirm: async (o: { initialValue?: boolean }) => { initial = o.initialValue; return a; },
    });
    expect(await confirmLeaveSqlite(mk(true), SQLITE_CFG, 'x', false)).toBe('proceed');
    expect(initial).toBe(false);
    expect(await confirmLeaveSqlite(mk(false), SQLITE_CFG, 'x', false)).toBe('keep');
    expect(await confirmLeaveSqlite(mk(CANCEL), SQLITE_CFG, 'x', false)).toBe('cancel');
  });
});

describe('leaving sqlite from the other setup flows', () => {
  it('cloud wizard: "no" keeps sqlite and never calls gcloud', async () => {
    const { p, log } = prompter([false]);
    let gcloudCalls = 0;
    const gcloud = new Proxy({}, { get: () => () => { gcloudCalls++; return Promise.resolve([]); } });
    let written = 0;
    const r = await runSetup({
      gcloud: gcloud as never,
      prompt: p as never,
      readDefault: () => SQLITE_CFG,
      writeConfig: () => { written++; return '/x'; },
    });
    expect(r.status).toBe('complete');
    expect(gcloudCalls).toBe(0);
    expect(written).toBe(0);
    expect(log.join('\n')).toContain('local files');
  });

  it('cloud wizard: cancel at the question cancels', async () => {
    const { p } = prompter([CANCEL]);
    const r = await runSetup({
      gcloud: {} as never, prompt: p as never, readDefault: () => SQLITE_CFG, writeConfig: () => '/x',
    });
    expect(r.status).toBe('cancelled');
  });

  it('cloud wizard: "yes" goes on to the gcloud credential check', async () => {
    const { p } = prompter([true]);
    let asked = false;
    const gcloud = { activeAccounts: async () => { asked = true; return []; } };
    const r = await runSetup({
      gcloud: gcloud as never, prompt: p as never, readDefault: () => SQLITE_CFG, writeConfig: () => '/x',
    });
    expect(asked).toBe(true);
    expect(r.status).toBe('auth-required');
  });

  it('omni: "no" keeps sqlite without probing the endpoint', async () => {
    const { p } = prompter([false]);
    let probed = false;
    const r = await runOmniSetup({
      prompt: p as never,
      readConfig: () => SQLITE_CFG,
      writeProfile: () => { throw new Error('must not write'); },
      checkHealth: async () => { probed = true; return { ok: true } as never; },
    });
    expect(r.status).toBe('complete');
    expect(probed).toBe(false);
  });

  it('omni: cancel cancels', async () => {
    const { p } = prompter([CANCEL]);
    const r = await runOmniSetup({
      prompt: p as never, readConfig: () => SQLITE_CFG, writeProfile: () => '/x',
    });
    expect(r.status).toBe('cancelled');
  });

  it('connect: "no" keeps sqlite and does not write', async () => {
    const { p } = prompter([false]);
    const r = await runEngineerSetup({
      prompt: p as never,
      readConfig: () => SQLITE_CFG,
      writeConfig: () => { throw new Error('must not write'); },
      activeAccounts: async () => { throw new Error('must not call gcloud'); },
      probe: async () => { throw new Error('must not probe'); },
    });
    expect(r.status).toBe('complete');
    expect(r.config).toEqual(SQLITE_CFG);
  });

  it('connect: cancel cancels', async () => {
    const { p } = prompter([ENGINEER_CANCEL]);
    const r = await runEngineerSetup({
      prompt: p as never, readConfig: () => SQLITE_CFG, writeConfig: () => '/x',
      activeAccounts: async () => [], probe: async () => ({ ok: true, repoCount: 0 }),
    });
    expect(r.status).toBe('cancelled');
  });

  it('connect: "yes" drops the sqlite registry path from the cloud config', async () => {
    const { p } = prompter([true]);
    let saved: GlobalSpannerConfig | undefined;
    await runEngineerSetup({
      prompt: p as never,
      readConfig: () => SQLITE_CFG,
      writeConfig: (c) => { saved = c; return '/x'; },
      activeAccounts: async () => ['me'],
      probe: async () => ({ ok: true, repoCount: 1 }),
      project: 'proj',
      instance: 'inst',
      nonInteractive: false,
    });
    expect(saved).toMatchObject({ backend: 'cloud', project: 'proj', instance: 'inst' });
    expect(saved?.registryPath).toBeUndefined();
  });
});

describe('registry path validation (blocker 3)', () => {
  const mk = (over: Record<string, unknown> = {}) => {
    const { p, log } = prompter();
    const boot: string[] = [];
    const deps = {
      prompt: p, readConfig: () => ({}) as GlobalSpannerConfig,
      writeProfile: () => '/cfg/config.json',
      bootstrapRegistry: async (x: string) => { boot.push(x); return { repoCount: 0 }; },
      defaultRegistryPath: () => '/cfg/registry.db',
      validatePath: (x: string) => { if (!x.startsWith('/')) throw new Error('not absolute: ' + x); return x; },
      nonInteractive: true,
      ...over,
    };
    return { deps: deps as Parameters<typeof runSqliteSetup>[0], boot, log };
  };

  it('an invalid saved path falls back to the default and never touches the bad one', async () => {
    const { deps, boot, log } = mk({ readConfig: () => ({ backend: 'sqlite', registryPath: 'rel/x.db' }) });
    const r = await runSqliteSetup(deps);
    expect(r.status).toBe('complete');
    expect(boot).toEqual(['/cfg/registry.db']);
    expect(log.join('\n')).toContain('saved registry path is not valid');
  });

  it('--reconfigure goes back to the default even when the saved path is valid', async () => {
    const { deps, boot } = mk({ readConfig: () => SQLITE_CFG, reconfigure: true });
    await runSqliteSetup(deps);
    expect(boot).toEqual(['/cfg/registry.db']);
  });

  it('an invalid default fails before any file is created or profile written', async () => {
    let wrote = false;
    const { deps, boot } = mk({ defaultRegistryPath: () => 'rel.db', writeProfile: () => { wrote = true; return ''; } });
    const r = await runSqliteSetup(deps);
    expect(r.status).toBe('bootstrap-failed');
    expect(boot).toEqual([]);
    expect(wrote).toBe(false);
  });

  it('an invalid environment after saving is reported, does not throw, and the agents still get wired', async () => {
    const agents: boolean[] = [];
    const { deps, log } = mk({
      effectiveBackend: () => { throw new Error('Invalid SPANNERCG_SPANNER_BACKEND="x"'); },
      installAgents: async (u: boolean) => { agents.push(u); },
    });
    const r = await runSqliteSetup(deps);
    expect(r.status).toBe('complete');
    expect(agents).toEqual([true]);
    expect(log.join('\n')).toContain('environment of this shell is invalid');
  });
});

// With `yes` and a named target the installer asks nothing, so every prompt call
// can be a no-op. (The real library is loaded by a dynamic import that vitest
// cannot run on every Node version.)
const quietPrompts: any = new Proxy(function () { /* callable */ }, {
  get: () => quietPrompts,
  apply: () => quietPrompts,
});

describe('installer without the Google npm package (blockers 1 and 2)', () => {
  it('installCli:false never runs npm, writes no allow rule and no hook', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-inst-'));
    const home = path.join(root, 'home');
    const bin = path.join(root, 'bin');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(bin, { recursive: true });
    const marker = path.join(root, 'npm-ran.txt');
    // A fake npm that records any call.
    fs.writeFileSync(path.join(bin, 'npm.cmd'), `@echo off\r\necho ran>"${marker}"\r\n`);
    fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\necho ran > "${marker}"\n`, { mode: 0o755 });
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PATH: process.env.PATH };
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.PATH = bin + path.delimiter + (process.env.PATH ?? '');
    try {
      await runInstallerWithOptions({ prompts: quietPrompts, yes: true, autoAllow: false, promptHook: 'leave', installCli: false, target: 'claude', location: 'global' });
      expect(fs.existsSync(marker)).toBe(false);
      const claudeJson = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
      expect(claudeJson.mcpServers?.spannercg).toBeTruthy();
      const settingsPath = path.join(home, '.claude', 'settings.json');
      const settings = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, 'utf8') : '';
      expect(settings).not.toContain('mcp__spannercg__');
      expect(settings).not.toContain('UserPromptSubmit');
      expect(settings).not.toContain('prompt-hook');
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30000);
});

describe('isOnPath starts no process', () => {
  it('finds an executable in PATH by walking directories, and ignores the current directory', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-path-'));
    const bin = path.join(root, 'bin');
    const cwdDir = path.join(root, 'cwd');
    fs.mkdirSync(bin); fs.mkdirSync(cwdDir);
    const name = 'cg-fake-tool';
    const file = process.platform === 'win32' ? name + '.cmd' : name;
    fs.writeFileSync(path.join(bin, file), '@echo off\r\n', { mode: 0o755 });
    // A planted where.cmd / where in the cwd must never run.
    const marker = path.join(root, 'where-ran.txt');
    fs.writeFileSync(path.join(cwdDir, 'where.cmd'), `@echo off\r\necho ran>"${marker}"\r\n`);
    fs.writeFileSync(path.join(cwdDir, 'where'), `#!/bin/sh\necho ran > "${marker}"\n`, { mode: 0o755 });
    const prevCwd = process.cwd();
    const prevNd = process.env.NoDefaultCurrentDirectoryInExePath;
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    try {
      process.chdir(cwdDir);
      const env = { ...process.env, PATH: bin };
      expect(isOnPath(name, env)).toBe(true);
      expect(isOnPath('cg-not-there', env)).toBe(false);
      expect(isOnPath(name, { ...process.env, PATH: '' })).toBe(false);
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      process.chdir(prevCwd);
      if (prevNd !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = prevNd;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the sqlite setup leaves the prompt hook as the user chose', () => {
  const hookState = async (preInstall: boolean) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-hook-'));
    const home = path.join(root, 'home');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = home; process.env.USERPROFILE = home;
    try {
      if (preInstall) await runInstallerWithOptions({ prompts: quietPrompts, yes: true, target: 'claude', location: 'global' });
      await runInstallerWithOptions({ prompts: quietPrompts, yes: true, autoAllow: false, promptHook: 'leave', installCli: false, target: 'claude', location: 'global' });
      const f = path.join(home, '.claude', 'settings.json');
      const text = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
      return { hook: /prompt-hook/.test(text), allow: text.includes('mcp__spannercg__') };
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
  it('keeps a hook accepted earlier with `spannercg install`', async () => {
    expect((await hookState(true)).hook).toBe(true);
  }, 30000);
  it('adds no hook and no allow rule on a fresh machine', async () => {
    expect(await hookState(false)).toEqual({ hook: false, allow: false });
  }, 30000);
});
