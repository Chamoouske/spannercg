/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  DEFAULT_OMNI_ENDPOINT,
  DEFAULT_OMNI_PORT,
  SpannerConfigError,
  resolveConnectionProfile,
  toConnectionProfile,
  fromConnectionProfile,
  isOmniConfig,
  formatSpannerBackendLabel,
  serializePushWorkerProfile,
  parsePushWorkerProfile,
  defaultSqlitePaths,
  assertSqlitePathResolvesLocally,
} from '../src/db/connection-profile';
import { globalConfigDir, writeGlobalConfig, writeConnectionProfile, readGlobalConfig } from '../src/setup/global-config';
import { runEngineerSetup, type EngineerPrompter } from '../src/setup/engineer';

describe('resolveConnectionProfile (2-layer backend resolution)', () => {
  let configHome: string;

  beforeEach(() => {
    configHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-conn-prof-'));
  });

  afterEach(() => {
    fs.rmSync(configHome, { recursive: true, force: true });
  });

  const makeEnv = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
    XDG_CONFIG_HOME: configHome,
    APPDATA: configHome,
    ...extra,
  });

  it('returns null when neither env nor config.json is present', () => {
    expect(resolveConnectionProfile(makeEnv())).toBeNull();
  });

  it('resolves file-only cloud (implicit and explicit backend) and file-only omni', () => {
    const env = makeEnv();
    writeGlobalConfig({ project: 'p1', instance: 'i1', registryDatabase: 'reg-1' }, env);
    expect(resolveConnectionProfile(env)).toEqual({
      source: 'file',
      registryDatabase: 'reg-1',
      profile: { backend: 'cloud', project: 'p1', instance: 'i1' },
    });

    writeConnectionProfile({ backend: 'omni', endpoint: '127.0.0.1:15000', project: 'default', instance: 'default' }, { registryDatabase: 'reg-omni' }, env);
    expect(resolveConnectionProfile(env)).toEqual({
      source: 'file',
      registryDatabase: 'reg-omni',
      profile: { backend: 'omni', endpoint: '127.0.0.1:15000', project: 'default', instance: 'default' },
    });
  });

  it('resolves env-only cloud and env-only omni (with default localhost:15000 when endpoint omitted)', () => {
    expect(
      resolveConnectionProfile(
        makeEnv({
          SPANNERCG_SPANNER_PROJECT: 'env-p',
          SPANNERCG_SPANNER_INSTANCE: 'env-i',
        })
      )
    ).toEqual({
      source: 'env',
      profile: { backend: 'cloud', project: 'env-p', instance: 'env-i' },
    });

    expect(
      resolveConnectionProfile(
        makeEnv({
          SPANNERCG_SPANNER_BACKEND: 'omni',
        })
      )
    ).toEqual({
      source: 'env',
      profile: { backend: 'omni', endpoint: DEFAULT_OMNI_ENDPOINT, project: 'default', instance: 'default' },
    });

    expect(
      resolveConnectionProfile(
        makeEnv({
          SPANNERCG_SPANNER_BACKEND: 'omni',
          SPANNERCG_SPANNER_ENDPOINT: 'http://[::1]:15000/',
          SPANNERCG_SPANNER_PROJECT: 'default',
          SPANNERCG_SPANNER_INSTANCE: 'default',
        })
      )
    ).toEqual({
      source: 'env',
      profile: { backend: 'omni', endpoint: '[::1]:15000', project: 'default', instance: 'default' },
    });
  });

  it('Layer 1 is All-from-Env OR All-from-File — never merges config.json with Layer 1 env vars', () => {
    const envBase = makeEnv();
    // Machine config has omni configured:
    writeConnectionProfile({ backend: 'omni', endpoint: 'localhost:15000', project: 'default', instance: 'default' }, { registryDatabase: 'file-reg' }, envBase);

    // Setting SPANNERCG_SPANNER_INSTANCE in env switches Layer 1 completely to env (cloud) —
    // config.json's backend: 'omni' and endpoint are NOT inherited!
    const res = resolveConnectionProfile(
      makeEnv({
        SPANNERCG_SPANNER_INSTANCE: 'cloud-inst',
        SPANNERCG_SPANNER_PROJECT: 'cloud-proj',
      })
    );
    expect(res).toEqual({
      source: 'env',
      profile: { backend: 'cloud', project: 'cloud-proj', instance: 'cloud-inst' },
    });

    // Conversely, if machine config has cloud configured and env sets SPANNERCG_SPANNER_BACKEND=omni,
    // config.json's project/instance do NOT cause an omni validation failure:
    writeConnectionProfile({ backend: 'cloud', project: 'file-proj', instance: 'file-inst' }, {}, envBase);
    const omniRes = resolveConnectionProfile(
      makeEnv({
        SPANNERCG_SPANNER_BACKEND: 'omni',
      })
    );
    expect(omniRes).toEqual({
      source: 'env',
      profile: { backend: 'omni', endpoint: 'localhost:15000', project: 'default', instance: 'default' },
    });
  });

  it('Layer 2 selectors (SPANNERCG_SPANNER_DATABASE, SPANNERCG_REGISTRY_DATABASE, SPANNERCG_REGISTRY_REPO_ID) work atop file Layer 1 without switching to env', () => {
    const envBase = makeEnv();
    writeConnectionProfile({ backend: 'omni', endpoint: 'localhost:15000', project: 'default', instance: 'default' }, { registryDatabase: 'file-reg' }, envBase);

    const res = resolveConnectionProfile(
      makeEnv({
        SPANNERCG_SPANNER_DATABASE: 'cg-my-repo',
        SPANNERCG_REGISTRY_REPO_ID: 'acme/my-repo',
        SPANNERCG_REGISTRY_DATABASE: 'override-reg',
      })
    );
    expect(res).toEqual({
      source: 'file',
      registryDatabase: 'override-reg',
      profile: { backend: 'omni', endpoint: 'localhost:15000', project: 'default', instance: 'default' },
    });
  });

  describe('fail-closed invalid environment combinations', () => {
    it('rejects SPANNERCG_SPANNER_ENDPOINT without SPANNERCG_SPANNER_BACKEND=omni', () => {
      expect(() =>
        resolveConnectionProfile(
          makeEnv({
            SPANNERCG_SPANNER_ENDPOINT: 'localhost:15000',
          })
        )
      ).toThrow(SpannerConfigError);

      expect(() =>
        resolveConnectionProfile(
          makeEnv({
            SPANNERCG_SPANNER_BACKEND: 'cloud',
            SPANNERCG_SPANNER_INSTANCE: 'inst-1',
            SPANNERCG_SPANNER_ENDPOINT: 'localhost:15000',
          })
        )
      ).toThrow(/requires SPANNERCG_SPANNER_BACKEND=omni/);
    });

    it('rejects SPANNERCG_SPANNER_BACKEND=cloud (orSPANNERCG_SPANNER_PROJECT alone) without SPANNERCG_SPANNER_INSTANCE', () => {
      expect(() =>
        resolveConnectionProfile(
          makeEnv({
            SPANNERCG_SPANNER_BACKEND: 'cloud',
          })
        )
      ).toThrow(/SPANNERCG_SPANNER_INSTANCE is required/);

      expect(() =>
        resolveConnectionProfile(
          makeEnv({
            SPANNERCG_SPANNER_PROJECT: 'proj-only',
          })
        )
      ).toThrow(/SPANNERCG_SPANNER_INSTANCE is required/);
    });

    it('rejects SPANNERCG_SPANNER_BACKEND=omni with non-default project or instance', () => {
      expect(() =>
        resolveConnectionProfile(
          makeEnv({
            SPANNERCG_SPANNER_BACKEND: 'omni',
            SPANNERCG_SPANNER_PROJECT: 'custom-proj',
          })
        )
      ).toThrow(/fixed project "default"/);

      expect(() =>
        resolveConnectionProfile(
          makeEnv({
            SPANNERCG_SPANNER_BACKEND: 'omni',
            SPANNERCG_SPANNER_INSTANCE: 'custom-inst',
          })
        )
      ).toThrow(/fixed instance "default"/);
    });

    it('rejects unknown SPANNERCG_SPANNER_BACKEND values', () => {
      expect(() =>
        resolveConnectionProfile(
          makeEnv({
            SPANNERCG_SPANNER_BACKEND: 'emulator',
          })
        )
      ).toThrow(/Invalid SPANNERCG_SPANNER_BACKEND="emulator"/);
    });

    it('rejects removed SPANNERCG_REGISTRY_{PROJECT,INSTANCE,ENDPOINT} variables', () => {
      for (const removedKey of [
        'SPANNERCG_REGISTRY_PROJECT',
        'SPANNERCG_REGISTRY_INSTANCE',
        'SPANNERCG_REGISTRY_ENDPOINT',
      ]) {
        expect(() =>
          resolveConnectionProfile(
            makeEnv({
              [removedKey]: 'some-value',
            })
          )
        ).toThrow(new RegExp(`${removedKey} has been removed`));
      }
    });
  });

  describe('fail-closed malformed config.json combinations', () => {
    const writeRaw = (obj: object) => {
      const d = path.join(configHome, 'spannercg');
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify(obj));
    };

    it('rejects endpoint in config.json without backend: "omni"', () => {
      writeRaw({ instance: 'i1', endpoint: 'localhost:15000' });
      expect(() => resolveConnectionProfile(makeEnv())).toThrow(/"endpoint" is set without "backend": "omni"/);
    });

    it('rejects unknown backend in config.json', () => {
      writeRaw({ backend: 'postgres', instance: 'i1' });
      expect(() => resolveConnectionProfile(makeEnv())).toThrow(/Invalid backend "postgres"/);
    });

    it('rejects backend: "omni" with non-default project or instance in config.json', () => {
      writeRaw({ backend: 'omni', endpoint: 'localhost:15000', project: 'my-proj' });
      expect(() => resolveConnectionProfile(makeEnv())).toThrow(/must be omitted or "default"/);

      writeRaw({ backend: 'omni', endpoint: 'localhost:15000', instance: 'my-inst' });
      expect(() => resolveConnectionProfile(makeEnv())).toThrow(/must be omitted or "default"/);
    });

    it('rejects backend: "cloud" without instance in config.json', () => {
      writeRaw({ backend: 'cloud', project: 'my-proj' });
      expect(() => resolveConnectionProfile(makeEnv())).toThrow(/"instance" is required/);
    });

    it('emits a warning on stderr and returns null when config.json contains corrupt JSON', () => {
      const d = path.join(configHome, 'spannercg');
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'config.json'), '{not-valid-json');
      const chunks: string[] = [];
      const origWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array) => {
        chunks.push(String(chunk));
        return true;
      }) as typeof process.stderr.write;
      try {
        expect(resolveConnectionProfile(makeEnv())).toBeNull();
        expect(chunks.join('')).toMatch(/Warning:.*corrupt JSON.*config\.json/);
      } finally {
        process.stderr.write = origWrite;
      }
    });
  });
});

describe('toConnectionProfile / fromConnectionProfile / push worker serialization', () => {
  it('converts cloud and omni configs to and from SpannerConnectionProfile', () => {
    const cloudCfg = { backend: 'cloud' as const, gcpProjectId: 'p1', instance: 'i1', database: 'db1' };
    const cloudProf = toConnectionProfile(cloudCfg);
    expect(cloudProf).toEqual({ backend: 'cloud', project: 'p1', instance: 'i1' });
    expect(fromConnectionProfile(cloudProf, 'db1')).toEqual({
      backend: 'cloud',
      gcpProjectId: 'p1',
      instance: 'i1',
      database: 'db1',
    });
    expect(isOmniConfig(cloudCfg)).toBe(false);
    expect(formatSpannerBackendLabel(cloudCfg)).toBe('instance i1');

    const omniCfg = {
      backend: 'omni' as const,
      instance: 'default',
      database: 'db1',
      endpoint: 'localhost:15000',
    };
    const omniProf = toConnectionProfile(omniCfg);
    expect(omniProf).toEqual({
      backend: 'omni',
      endpoint: 'localhost:15000',
      project: 'default',
      instance: 'default',
    });
    expect(fromConnectionProfile(omniProf, 'db1')).toEqual({
      backend: 'omni',
      gcpProjectId: 'default',
      instance: 'default',
      database: 'db1',
      endpoint: 'localhost:15000',
    });
    expect(isOmniConfig(omniCfg)).toBe(true);
    expect(formatSpannerBackendLabel(omniCfg)).toBe(`omni @ localhost:${DEFAULT_OMNI_PORT}`);
  });

  it('rejects endpoint without backend: "omni", or with non-default instance/gcpProjectId in toConnectionProfile', () => {
    expect(() =>
      toConnectionProfile({ instance: 'default', endpoint: 'localhost:15000' })
    ).toThrow(/requires backend: "omni"/);
    expect(isOmniConfig({ instance: 'default', endpoint: 'localhost:15000' })).toBe(false);
    expect(() =>
      toConnectionProfile({ backend: 'omni', instance: 'custom-inst', endpoint: 'localhost:15000' })
    ).toThrow(SpannerConfigError);
    expect(() =>
      toConnectionProfile({
        backend: 'omni',
        instance: 'default',
        gcpProjectId: 'custom-proj',
        endpoint: 'localhost:15000',
      })
    ).toThrow(SpannerConfigError);
  });

  it('round-trips serializePushWorkerProfile / parsePushWorkerProfile and rejects invalid payloads', () => {
    const cloudJson = serializePushWorkerProfile({ backend: 'cloud', project: 'p', instance: 'i' });
    expect(parsePushWorkerProfile(cloudJson)).toEqual({ backend: 'cloud', project: 'p', instance: 'i' });

    const omniJson = serializePushWorkerProfile({
      backend: 'omni',
      endpoint: '127.0.0.1:15000',
      project: 'default',
      instance: 'default',
    });
    expect(parsePushWorkerProfile(omniJson)).toEqual({
      backend: 'omni',
      endpoint: '127.0.0.1:15000',
      project: 'default',
      instance: 'default',
    });

    expect(() => parsePushWorkerProfile(undefined)).toThrow(/Missing SPANNERCG_PUSHW_PROFILE/);
    expect(() => parsePushWorkerProfile('{bad json')).toThrow(/Malformed SPANNERCG_PUSHW_PROFILE/);
    expect(() =>
      parsePushWorkerProfile(JSON.stringify({ backend: 'omni', endpoint: '10.0.0.1:15000' }))
    ).toThrow(SpannerConfigError);
    expect(() =>
      parsePushWorkerProfile(JSON.stringify({ backend: 'cloud' }))
    ).toThrow(SpannerConfigError);
  });
});

describe('sqlite backend profile', () => {
  let configHome: string;

  beforeEach(() => {
    configHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-sqlite-prof-'));
  });

  afterEach(() => {
    fs.rmSync(configHome, { recursive: true, force: true });
  });

  const makeEnv = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
    XDG_CONFIG_HOME: configHome,
    APPDATA: configHome,
    ...extra,
  });
  const registry = () => path.join(configHome, 'data', 'my-registry.db');

  it('defaults the registry file next to config.json (globalConfigDir)', () => {
    const env = makeEnv();
    const dir = globalConfigDir(env);
    expect(defaultSqlitePaths(env)).toEqual({ registryPath: path.join(dir, 'registry.db') });
  });

  describe('environment', () => {
    it('SPANNERCG_SPANNER_BACKEND=sqlite alone uses the default registry path', () => {
      const env = makeEnv({ SPANNERCG_SPANNER_BACKEND: 'sqlite' });
      expect(resolveConnectionProfile(env)).toEqual({
        source: 'env',
        profile: { backend: 'sqlite', ...defaultSqlitePaths(env) },
      });
    });

    it('reads SPANNERCG_SQLITE_REGISTRY and keeps the registry database selector', () => {
      const env = makeEnv({
        SPANNERCG_SPANNER_BACKEND: 'sqlite',
        SPANNERCG_SQLITE_REGISTRY: registry(),
        SPANNERCG_REGISTRY_DATABASE: 'reg-x',
      });
      expect(resolveConnectionProfile(env)).toEqual({
        source: 'env',
        registryDatabase: 'reg-x',
        profile: { backend: 'sqlite', registryPath: registry() },
      });
    });

    it('rejects Spanner coordinates, paths without the sqlite backend, and relative or empty paths', () => {
      const base = { SPANNERCG_SPANNER_BACKEND: 'sqlite' };
      for (const bad of [
        { SPANNERCG_SPANNER_INSTANCE: 'i1' },
        { SPANNERCG_SPANNER_PROJECT: 'p1' },
        { SPANNERCG_SPANNER_ENDPOINT: 'localhost:15000' },
      ]) {
        expect(() => resolveConnectionProfile(makeEnv({ ...base, ...bad }))).toThrow(/cannot be used with SPANNERCG_SPANNER_BACKEND=sqlite/);
      }
      expect(() => resolveConnectionProfile(makeEnv({ SPANNERCG_SQLITE_REGISTRY: registry() }))).toThrow(/requires SPANNERCG_SPANNER_BACKEND=sqlite/);
      expect(() => resolveConnectionProfile(makeEnv({ SPANNERCG_SPANNER_BACKEND: 'cloud', SPANNERCG_SPANNER_INSTANCE: 'i1', SPANNERCG_SQLITE_REGISTRY: registry() }))).toThrow(/requires SPANNERCG_SPANNER_BACKEND=sqlite/);
      expect(() => resolveConnectionProfile(makeEnv({ ...base, SPANNERCG_SQLITE_REGISTRY: 'registry.db' }))).toThrow(/absolute path/);
    });

    it('an invalid backend now lists sqlite in the error', () => {
      expect(() => resolveConnectionProfile(makeEnv({ SPANNERCG_SPANNER_BACKEND: 'postgres' }))).toThrow(/"cloud", "omni" or "sqlite"/);
    });

    it('cloud and omni env resolution is unchanged', () => {
      expect(resolveConnectionProfile(makeEnv({ SPANNERCG_SPANNER_INSTANCE: 'i1' }))?.profile).toEqual({ backend: 'cloud', instance: 'i1' });
      expect(resolveConnectionProfile(makeEnv({ SPANNERCG_SPANNER_BACKEND: 'omni' }))?.profile).toMatchObject({ backend: 'omni', endpoint: DEFAULT_OMNI_ENDPOINT });
    });
  });

  describe('config.json', () => {
    it('writes and reads back a sqlite profile with the registry database', () => {
      const env = makeEnv();
      writeConnectionProfile({ backend: 'sqlite', registryPath: registry() }, { registryDatabase: 'reg-s' }, env);
      expect(readGlobalConfig(env)).toMatchObject({ backend: 'sqlite', registryPath: registry(), registryDatabase: 'reg-s' });
      expect(resolveConnectionProfile(env)).toEqual({
        source: 'file',
        registryDatabase: 'reg-s',
        profile: { backend: 'sqlite', registryPath: registry() },
      });
    });

    it('uses the default registry path when the file only says backend: sqlite', () => {
      const env = makeEnv();
      writeGlobalConfig({ backend: 'sqlite' }, env);
      expect(resolveConnectionProfile(env)?.profile).toEqual({ backend: 'sqlite', ...defaultSqlitePaths(env) });
    });

    it('switching between backends leaves no stale keys', () => {
      const env = makeEnv();
      writeGlobalConfig({ backend: 'cloud', project: 'p1', instance: 'i1' }, env);
      writeConnectionProfile({ backend: 'sqlite', registryPath: registry() }, undefined, env);
      let raw = JSON.parse(fs.readFileSync(path.join(globalConfigDir(env), 'config.json'), 'utf8'));
      expect(raw).toEqual({ backend: 'sqlite', registryPath: registry() });

      writeConnectionProfile({ backend: 'cloud', project: 'p2', instance: 'i2' }, undefined, env);
      raw = JSON.parse(fs.readFileSync(path.join(globalConfigDir(env), 'config.json'), 'utf8'));
      expect(raw).toEqual({ backend: 'cloud', project: 'p2', instance: 'i2' });

      writeConnectionProfile({ backend: 'sqlite', registryPath: registry() }, undefined, env);
      writeConnectionProfile({ backend: 'omni', endpoint: '127.0.0.1:15000', project: 'default', instance: 'default' }, undefined, env);
      raw = JSON.parse(fs.readFileSync(path.join(globalConfigDir(env), 'config.json'), 'utf8'));
      expect(raw).toEqual({ backend: 'omni', endpoint: '127.0.0.1:15000' });
    });

    it('leaving sqlite for cloud through writeGlobalConfig leaves a valid cloud config', () => {
      const env = makeEnv();
      const rawFile = () => JSON.parse(fs.readFileSync(path.join(globalConfigDir(env), 'config.json'), 'utf8'));
      const toSqlite = () =>
        writeConnectionProfile({ backend: 'sqlite', registryPath: registry() }, { registryDatabase: 'reg-s' }, env);

      // Explicit backend, with the stale keys re-sent in `next` (the `...existing` pattern).
      toSqlite();
      writeGlobalConfig({ ...readGlobalConfig(env), backend: 'cloud', project: 'p1', instance: 'i1' }, env);
      expect(rawFile()).toEqual({ backend: 'cloud', project: 'p1', instance: 'i1', registryDatabase: 'reg-s' });
      expect(resolveConnectionProfile(env)?.profile).toEqual({ backend: 'cloud', project: 'p1', instance: 'i1' });

      // No backend at all (project + instance only), like a plain cloud write.
      toSqlite();
      writeGlobalConfig({ project: 'p2', instance: 'i2' }, env);
      expect(rawFile()).toEqual({ project: 'p2', instance: 'i2', registryDatabase: 'reg-s' });
      expect(resolveConnectionProfile(env)?.profile).toEqual({ backend: 'cloud', project: 'p2', instance: 'i2' });

      // And to omni.
      toSqlite();
      writeGlobalConfig({ ...readGlobalConfig(env), backend: 'omni', endpoint: '127.0.0.1:15000' }, env);
      expect(rawFile()).toEqual({ backend: 'omni', endpoint: '127.0.0.1:15000', registryDatabase: 'reg-s' });
      expect(resolveConnectionProfile(env)?.profile).toMatchObject({ backend: 'omni' });
    });

    it('spannercg connect (runEngineerSetup) over a sqlite config writes a readable cloud config', async () => {
      const env = makeEnv();
      writeConnectionProfile({ backend: 'sqlite', registryPath: registry() }, { registryDatabase: 'reg-s' }, env);
      const prompt: EngineerPrompter = {
        intro: () => {}, outro: () => {}, info: () => {}, error: () => {},
        text: async () => { throw new Error('unexpected prompt'); },
        confirm: async () => { throw new Error('unexpected prompt'); },
        task: async (_s, work) => work(),
      };
      const res = await runEngineerSetup({
        prompt,
        nonInteractive: true,
        project: 'p1',
        instance: 'i1',
        readConfig: () => readGlobalConfig(env),
        writeConfig: (cfg) => writeGlobalConfig(cfg, env),
        activeAccounts: async () => ['dev@acme.com'],
        probe: async () => ({ ok: true, repoCount: 0 }),
      });
      expect(res.status).toBe('complete');
      const raw = JSON.parse(fs.readFileSync(path.join(globalConfigDir(env), 'config.json'), 'utf8'));
            expect(raw).not.toHaveProperty('registryPath');
      expect(resolveConnectionProfile(env)?.profile).toEqual({ backend: 'cloud', project: 'p1', instance: 'i1' });
    });

    it('a leftover graphPath in config.json is ignored (the graph is per project) and dropped on write', () => {
      const env = makeEnv();
      fs.mkdirSync(globalConfigDir(env), { recursive: true });
      fs.writeFileSync(path.join(globalConfigDir(env), 'config.json'), JSON.stringify({ backend: 'sqlite', graphPath: 'relative.db', registryPath: registry() }));
      expect(resolveConnectionProfile(env)?.profile).toEqual({ backend: 'sqlite', registryPath: registry() });
      writeGlobalConfig({ backend: 'sqlite', registryPath: registry() }, env);
      expect(JSON.parse(fs.readFileSync(path.join(globalConfigDir(env), 'config.json'), 'utf8'))).not.toHaveProperty('graphPath');
      expect(() => resolveConnectionProfile(makeEnv({ SPANNERCG_SPANNER_BACKEND: 'sqlite', SPANNERCG_SQLITE_GRAPH: 'whatever' }))).not.toThrow();
    });

    it('registryPath that is blank or not strings in config.json are errors, not the default', () => {
      const env = makeEnv();
      const write = (obj: unknown) => {
        fs.mkdirSync(globalConfigDir(env), { recursive: true });
        fs.writeFileSync(path.join(globalConfigDir(env), 'config.json'), JSON.stringify(obj));
      };
      for (const bad of ['', '   ', 5, null, ['x'], {}]) {
        write({ backend: 'sqlite', registryPath: bad });
        expect(() => resolveConnectionProfile(env)).toThrow(/Invalid "registryPath"/);
      }
    });

    it('fails closed on malformed sqlite config', () => {
      const env = makeEnv();
      const write = (obj: unknown) => {
        fs.mkdirSync(globalConfigDir(env), { recursive: true });
        fs.writeFileSync(path.join(globalConfigDir(env), 'config.json'), JSON.stringify(obj));
      };
      write({ backend: 'sqlite', instance: 'i1' });
      expect(() => resolveConnectionProfile(env)).toThrow(/cannot be used with backend "sqlite"/);
      write({ backend: 'sqlite', endpoint: 'localhost:15000' });
      expect(() => resolveConnectionProfile(env)).toThrow(/cannot be used with backend "sqlite"/);
      write({ backend: 'omni', registryPath: registry() });
      expect(() => resolveConnectionProfile(env)).toThrow(/requires "backend": "sqlite"/);
      write({ backend: 'sqlite', registryPath: 'relative.db' });
      expect(() => resolveConnectionProfile(env)).toThrow(/absolute path/);
      write({ backend: 'mysql' });
      expect(() => resolveConnectionProfile(env)).toThrow(/"cloud", "omni" or "sqlite"/);
    });
  });

  describe('toConnectionProfile / fromConnectionProfile / label / push worker', () => {
    it('builds a sqlite profile, filling the default registry path', () => {
      expect(toConnectionProfile({ backend: 'sqlite', registryPath: registry() })).toEqual({
        backend: 'sqlite',
        registryPath: registry(),
      });
      expect(toConnectionProfile({ backend: 'sqlite' })).toEqual({ backend: 'sqlite', ...defaultSqlitePaths() });
    });

    it('rejects Spanner coordinates on sqlite and sqlite paths on cloud/omni', () => {
      expect(() => toConnectionProfile({ backend: 'sqlite', instance: 'i1' })).toThrow(/does not take/);
      expect(() => toConnectionProfile({ backend: 'sqlite', endpoint: 'localhost:15000' })).toThrow(/does not take/);
      expect(() => toConnectionProfile({ backend: 'cloud', instance: 'i1', registryPath: registry() })).toThrow(/requires backend: "sqlite"/);
      expect(() => toConnectionProfile({ backend: 'omni', registryPath: registry() })).toThrow(/requires backend: "sqlite"/);
      expect(() => toConnectionProfile({ backend: 'nope' as never })).toThrow(/"cloud", "omni" or "sqlite"/);
    });

    it('fromConnectionProfile refuses sqlite (no Spanner coordinates) and keeps cloud/omni', () => {
      expect(() => fromConnectionProfile({ backend: 'sqlite', registryPath: registry() })).toThrow(/no Spanner coordinates/);
      expect(fromConnectionProfile({ backend: 'cloud', instance: 'i1', project: 'p1' }, 'db')).toEqual({
        backend: 'cloud',
        gcpProjectId: 'p1',
        instance: 'i1',
        database: 'db',
      });
    });

    it('labels sqlite profiles and never throws', () => {
      expect(formatSpannerBackendLabel({ backend: 'sqlite', registryPath: registry() })).toBe(`sqlite @ ${registry()}`);
      expect(formatSpannerBackendLabel({ backend: 'sqlite', registryPath: 'relative.db' })).toBe('sqlite @ relative.db');
      expect(formatSpannerBackendLabel({ backend: 'cloud', instance: 'i1' })).toBe('instance i1');
    });

    it('round-trips a sqlite profile through the push worker env', () => {
      const profile = { backend: 'sqlite' as const, registryPath: registry() };
      expect(parsePushWorkerProfile(serializePushWorkerProfile(profile))).toEqual(profile);
      expect(() => parsePushWorkerProfile(JSON.stringify({ backend: 'x' }))).toThrow(/"cloud", "omni" or "sqlite"/);
    });
  });

  describe('PER-161: path hardening and Spanner coordinates', () => {
    it('rejects UNC and device paths for the registry file', () => {
      const base = { SPANNERCG_SPANNER_BACKEND: 'sqlite' };
      for (const bad of ['\\\\server\\share\\r.db', '\\\\?\\C:\\r.db', '\\\\.\\nul', '//server/share/r.db']) {
        expect(() => resolveConnectionProfile(makeEnv({ ...base, SPANNERCG_SQLITE_REGISTRY: bad }))).toThrow(SpannerConfigError);
        expect(() => toConnectionProfile({ backend: 'sqlite', registryPath: bad })).toThrow(SpannerConfigError);
      }
    });

    it.runIf(process.platform === 'win32')('rejects reserved Windows device names', () => {
      const base = { SPANNERCG_SPANNER_BACKEND: 'sqlite' };
      for (const name of ['nul', 'CON', 'com1.db', 'lpt9']) {
        expect(() => resolveConnectionProfile(makeEnv({ ...base, SPANNERCG_SQLITE_REGISTRY: path.join(configHome, name) }))).toThrow(SpannerConfigError);
      }
    });

    it.runIf(process.platform === 'win32')('rejects alternate data streams, "con:" and reserved names in ANY path segment', () => {
      const base = { SPANNERCG_SPANNER_BACKEND: 'sqlite' };
      const bad = [
        path.join(configHome, 'registry.db') + ':stream',
        path.join(configHome, 'registry.db') + ':stream:$DATA',
        'C:\\con:',
        path.join(configHome, 'nul', 'registry.db'),
        path.join(configHome, 'con.d', 'registry.db'),
        path.join(configHome, 'AUX ', 'registry.db'),
        path.join(configHome, 'COM\u00b9', 'registry.db'),
        path.join(configHome, 'CONIN$'),
      ];
      for (const registryPath of bad) {
        expect(() => resolveConnectionProfile(makeEnv({ ...base, SPANNERCG_SQLITE_REGISTRY: registryPath })), registryPath).toThrow(SpannerConfigError);
      }
      // Ordinary names that merely contain a reserved word stay valid.
      expect(resolveConnectionProfile(makeEnv({ ...base, SPANNERCG_SQLITE_REGISTRY: path.join(configHome, 'console', 'auxiliary.db') }))?.profile)
        .toEqual({ backend: 'sqlite', registryPath: path.join(configHome, 'console', 'auxiliary.db') });
    });

    describe('assertSqlitePathResolvesLocally', () => {
      it('rejects a link that lands on a UNC share or a device, even when the text looks local', () => {
        const target = path.join(configHome, 'linked', 'registry.db');
        expect(() => assertSqlitePathResolvesLocally(target, { realpath: () => '\\\\fileserver\\share\\dir' })).toThrow(/UNC|network/);
        expect(() => assertSqlitePathResolvesLocally(target, { realpath: () => '//server/share/x' })).toThrow(SpannerConfigError);
        expect(() => assertSqlitePathResolvesLocally(target, { realpath: () => '\\\\.\\PhysicalDrive0' })).toThrow(SpannerConfigError);
      });

      it('accepts local targets, including the \\\\?\\C: long-path form and a file that does not exist yet', () => {
        const target = path.join(configHome, 'sub', 'registry.db');
        expect(() => assertSqlitePathResolvesLocally(target, { realpath: () => configHome })).not.toThrow();
        expect(() => assertSqlitePathResolvesLocally(target, { realpath: () => '\\\\?\\C:\\data' })).not.toThrow();
        expect(() => assertSqlitePathResolvesLocally(target)).not.toThrow();
      });

      it('walks up to the deepest existing ancestor', () => {
        const seen: string[] = [];
        const existing = path.join(configHome, 'sub');
        assertSqlitePathResolvesLocally(path.join(existing, 'a', 'b', 'registry.db'), {
          realpath: (p) => { seen.push(p); if (p === existing) return existing; throw new Error('ENOENT'); },
        });
        expect(seen[seen.length - 1]).toBe(existing);
      });

      it('refuses a dangling link (target does not resolve) instead of walking up to the parent', () => {
        const target = path.join(configHome, 'offline-share', 'registry.db');
        const calls: string[] = [];
        expect(() => assertSqlitePathResolvesLocally(target, {
          realpath: (p) => { calls.push(p); throw new Error('ENOENT'); },
          lstat: (p) => (p === path.join(configHome, 'offline-share') ? {} : null),
        })).toThrow(/does not resolve/);
        // a plain missing path (no entry at all) still walks up and passes
        expect(() => assertSqlitePathResolvesLocally(target, {
          realpath: (p) => { if (p === configHome) return configHome; throw new Error('ENOENT'); },
          lstat: () => null,
        })).not.toThrow();
      });

      it('refuses a REAL dangling link when the OS lets us create one', () => {
        const link = path.join(configHome, 'dangling');
        try {
          fs.symlinkSync(path.join(configHome, 'nowhere-at-all'), link, 'junction');
        } catch {
          return; // no privilege to create links here: the injected cases above cover the logic
        }
        expect(() => assertSqlitePathResolvesLocally(path.join(link, 'registry.db'))).toThrow(SpannerConfigError);
      });

      it('rejects a path that exists but is not a regular file', () => {
        expect(() => assertSqlitePathResolvesLocally(configHome)).toThrow(/not a regular file/);
        expect(() => assertSqlitePathResolvesLocally(path.join(configHome, 'x.db'), { stat: () => ({ isFile: () => false }) })).toThrow(SpannerConfigError);
      });

      it('rejects a REAL symlink to a UNC path when the OS lets us create one', () => {
        const link = path.join(configHome, 'unclink');
        try {
          fs.symlinkSync('\\\\localhost\\c$', link, 'junction');
        } catch {
          return; // no privilege to create links here: the injected-realpath cases above cover the logic
        }
        let real = '';
        try { real = fs.realpathSync.native(link); } catch { return; }
        if (!/^[\\/]{2}/.test(real)) return;
        expect(() => assertSqlitePathResolvesLocally(path.join(link, 'registry.db'))).toThrow(SpannerConfigError);
      });
    });

    it('a sqlite profile hides itself from the Spanner coordinate resolvers', async () => {
      const { resolveRegistryCoords } = await import('../src/db/attach-resolver');
      const { envSpannerBackendConfig, envRegistryBackendConfig } = await import('../src/db/spanner-config');
      const env = makeEnv({ SPANNERCG_SPANNER_BACKEND: 'sqlite', SPANNERCG_SPANNER_DATABASE: 'db', SPANNERCG_REGISTRY_REPO_ID: 'r' });
      expect(envSpannerBackendConfig(env)).toBeNull();
      expect(envRegistryBackendConfig(env)).toBeNull();
      expect(resolveRegistryCoords(env)).toBeNull();
    });
  });
});
