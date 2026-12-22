/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * PER-171: a non-loopback Omni endpoint is accepted only with an explicit
 * opt-in (`--allow-remote-endpoint`, `allowRemoteEndpoint` in config.json or
 * SPANNERCG_SPANNER_ALLOW_REMOTE_ENDPOINT). Loopback stays the default and
 * 0.0.0.0 / ::, userinfo, paths and https stay refused either way.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  SpannerConfigError,
  fromConnectionProfile,
  parseOmniEndpoint,
  parsePushWorkerProfile,
  resolveConnectionProfile,
  serializePushWorkerProfile,
  toConnectionProfile,
} from '../src/db/connection-profile';
import {
  createSpannerClient,
  __setSpannerModuleForTests,
  ensureOmniHealthy,
} from '../src/db/spanner-client';
import {
  globalConfigPath,
  readGlobalConfig,
  resolveGlobalDefault,
  writeConnectionProfile,
  writeGlobalConfig,
} from '../src/setup/global-config';
import { runOmniSetup, validateSetupFlags, type OmniPrompter } from '../src/setup/omni';

const REMOTE = { allowRemote: true };

describe('parseOmniEndpoint with allowRemote', () => {
  it.each([
    ['10.0.0.5:15000', { host: '10.0.0.5', port: 15000, normalized: '10.0.0.5:15000', remote: true }],
    ['omni.internal.corp', { host: 'omni.internal.corp', port: 15000, normalized: 'omni.internal.corp:15000', remote: true }],
    ['grpc://Omni-1.lan:16000/', { host: 'omni-1.lan', port: 16000, normalized: 'omni-1.lan:16000', remote: true }],
    ['[2001:db8::1]:15000', { host: '2001:db8::1', port: 15000, normalized: '[2001:db8::1]:15000', remote: true }],
    ['[2001:DB8::1]', { host: '2001:db8::1', port: 15000, normalized: '[2001:db8::1]:15000', remote: true }],
  ])('accepts remote %s', (input, expected) => {
    expect(parseOmniEndpoint(input, REMOTE)).toMatchObject(expected);
  });

  it('keeps loopback hosts as not remote even with the opt-in', () => {
    expect(parseOmniEndpoint('localhost:15000', REMOTE).remote).toBe(false);
    expect(parseOmniEndpoint('[::1]:15000', REMOTE)).toMatchObject({ remote: false, normalized: '[::1]:15000' });
  });

  it.each([
    ['0.0.0.0:15000', /is a listen address/],
    ['[::]:15000', /is a listen address/],
    ['0.1.2.3:15000', /not a valid host name/],
    ['255.255.255.255:15000', /not a valid host name/],
    ['999.1.1.1:15000', /not a valid host name/],
    ['bad_host:15000', /not a valid host name/],
    ['-bad.example:15000', /not a valid host name/],
    ['a..b:15000', /not a valid host name/],
    ['2001:db8::1', /in brackets/],
    ['[fe80::1%eth0]:15000', /plain IPv6/],
    ['[not-an-ip]:15000', /not a valid host name/],
    ['https://10.0.0.5:15000', /"https:\/\/" is not supported/],
    ['http://user@10.0.0.5:15000', /URL userinfo/],
    ['10.0.0.5:15000/v1', /paths \(\/\)/],
    ['10.0.0.5:15000?x=1', /queries \(\?\)/],
    ['10.0.0.5:0', /Invalid port "0"/],
    ['10.0.0.5:70000', /Invalid port "70000"/],
    ['ftp://10.0.0.5:15000', /unsupported URL scheme/],
  ])('still refuses %s', (input, pattern) => {
    expect(() => parseOmniEndpoint(input, REMOTE)).toThrow(SpannerConfigError);
    expect(() => parseOmniEndpoint(input, REMOTE)).toThrow(pattern);
  });

  it.each(['10.0.0.5:15000', 'omni.internal.corp:15000', '[2001:db8::1]:15000'])(
    'refuses %s without the opt-in and names the flag and the env var',
    (input) => {
      expect(() => parseOmniEndpoint(input)).toThrow(/--allow-remote-endpoint/);
      expect(() => parseOmniEndpoint(input)).toThrow(/SPANNERCG_SPANNER_ALLOW_REMOTE_ENDPOINT/);
      expect(() => parseOmniEndpoint(input, { allowRemote: false })).toThrow(SpannerConfigError);
    }
  );
});

describe('profiles carry the opt-in only when the endpoint is remote', () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-remote-ep-'));
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });
  const env = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
    XDG_CONFIG_HOME: home,
    APPDATA: home,
    ...extra,
  });

  it('toConnectionProfile: remote needs the flag; the flag is dropped for loopback', () => {
    expect(() => toConnectionProfile({ backend: 'omni', endpoint: '10.0.0.5:15000' })).toThrow(/--allow-remote-endpoint/);
    expect(toConnectionProfile({ backend: 'omni', endpoint: '10.0.0.5:15000', allowRemoteEndpoint: true })).toEqual({
      backend: 'omni',
      endpoint: '10.0.0.5:15000',
      project: 'default',
      instance: 'default',
      allowRemoteEndpoint: true,
    });
    expect(toConnectionProfile({ backend: 'omni', endpoint: 'localhost:15000', allowRemoteEndpoint: true })).toEqual({
      backend: 'omni',
      endpoint: 'localhost:15000',
      project: 'default',
      instance: 'default',
    });
  });

  it('survives the flat-coordinates round trip and the push-worker JSON round trip', () => {
    const profile = toConnectionProfile({ backend: 'omni', endpoint: '10.0.0.5:15000', allowRemoteEndpoint: true });
    if (profile.backend !== 'omni') throw new Error('expected omni');
    const flat = fromConnectionProfile(profile);
    expect(flat.allowRemoteEndpoint).toBe(true);
    expect(toConnectionProfile(flat)).toEqual(profile);
    expect(parsePushWorkerProfile(serializePushWorkerProfile(profile))).toEqual(profile);
    // A worker payload that lost the flag must not smuggle a remote host in.
    const stripped = JSON.parse(serializePushWorkerProfile(profile)) as Record<string, unknown>;
    delete stripped.allowRemoteEndpoint;
    expect(() => parsePushWorkerProfile(JSON.stringify(stripped))).toThrow(/--allow-remote-endpoint/);
  });

  it('config.json: remote endpoint resolves only with allowRemoteEndpoint: true', () => {
    const e = env();
    writeGlobalConfig({ backend: 'omni', endpoint: '10.0.0.5:15000' }, e);
    expect(() => resolveConnectionProfile(e)).toThrow(/--allow-remote-endpoint/);
    writeGlobalConfig({ backend: 'omni', endpoint: '10.0.0.5:15000', allowRemoteEndpoint: true }, e);
    expect(resolveConnectionProfile(e)?.profile).toEqual({
      backend: 'omni',
      endpoint: '10.0.0.5:15000',
      project: 'default',
      instance: 'default',
      allowRemoteEndpoint: true,
    });
    // Only a literal `true` counts.
    const p = globalConfigPath(e);
    fs.writeFileSync(p, JSON.stringify({ backend: 'omni', endpoint: '10.0.0.5:15000', allowRemoteEndpoint: 'yes' }));
    expect(() => resolveConnectionProfile(e)).toThrow(SpannerConfigError);
  });

  it('env: needs SPANNERCG_SPANNER_ALLOW_REMOTE_ENDPOINT; the file opt-in does not cover an env endpoint', () => {
    const base = { SPANNERCG_SPANNER_BACKEND: 'omni', SPANNERCG_SPANNER_ENDPOINT: '10.0.0.5:15000' };
    expect(() => resolveConnectionProfile(env(base))).toThrow(/--allow-remote-endpoint/);
    expect(() => resolveConnectionProfile(env({ ...base, SPANNERCG_SPANNER_ALLOW_REMOTE_ENDPOINT: '0' }))).toThrow(SpannerConfigError);
    for (const v of ['1', 'true', 'TRUE']) {
      expect(resolveConnectionProfile(env({ ...base, SPANNERCG_SPANNER_ALLOW_REMOTE_ENDPOINT: v }))?.profile).toMatchObject({
        endpoint: '10.0.0.5:15000',
        allowRemoteEndpoint: true,
      });
    }
    const e = env(base);
    writeGlobalConfig({ backend: 'omni', endpoint: '10.9.9.9:15000', allowRemoteEndpoint: true }, e);
    expect(() => resolveConnectionProfile(e)).toThrow(SpannerConfigError);
    expect(resolveGlobalDefault(e).allowRemoteEndpoint).toBeUndefined();
  });

  it('writeConnectionProfile persists the opt-in; switching to cloud, sqlite, or another omni write drops it', () => {
    const e = env();
    const remote = toConnectionProfile({ backend: 'omni', endpoint: '10.0.0.5:15000', allowRemoteEndpoint: true });
    writeConnectionProfile(remote, { registryDatabase: 'reg' }, e);
    expect(readGlobalConfig(e)).toMatchObject({ backend: 'omni', endpoint: '10.0.0.5:15000', allowRemoteEndpoint: true });

    writeConnectionProfile(toConnectionProfile({ backend: 'omni', endpoint: 'localhost:15000' }), undefined, e);
    expect(readGlobalConfig(e).allowRemoteEndpoint).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(globalConfigPath(e), 'utf8'))).not.toHaveProperty('allowRemoteEndpoint');

    writeConnectionProfile(remote, undefined, e);
    writeConnectionProfile({ backend: 'cloud', project: 'p', instance: 'i' }, undefined, e);
    expect(JSON.parse(fs.readFileSync(globalConfigPath(e), 'utf8'))).not.toHaveProperty('allowRemoteEndpoint');

    writeConnectionProfile(remote, undefined, e);
    writeConnectionProfile({ backend: 'sqlite', registryPath: path.join(home, 'r.db') }, undefined, e);
    expect(JSON.parse(fs.readFileSync(globalConfigPath(e), 'utf8'))).not.toHaveProperty('allowRemoteEndpoint');
  });
});

describe('createSpannerClient with a remote endpoint', () => {
  afterEach(() => __setSpannerModuleForTests(null));

  it('passes the remote host and bracketed IPv6 to the SDK, and refuses it without the opt-in', () => {
    const seen: Array<Record<string, unknown>> = [];
    class FakeSpanner {
      constructor(opts?: Record<string, unknown>) {
        seen.push(opts ?? {});
      }
      instance() {
        return {};
      }
      close() {}
    }
    __setSpannerModuleForTests({ Spanner: FakeSpanner as never, MutationGroup: class {} as never });

    createSpannerClient({ backend: 'omni', endpoint: 'omni.lan:16000', allowRemoteEndpoint: true });
    createSpannerClient({ backend: 'omni', endpoint: '[2001:db8::1]:15000', allowRemoteEndpoint: true });
    expect(seen[0]).toMatchObject({ apiEndpoint: 'omni.lan', port: 16000 });
    expect(seen[1]).toMatchObject({ apiEndpoint: '[2001:db8::1]', port: 15000 });
    expect(() => createSpannerClient({ backend: 'omni', endpoint: 'omni.lan:16000' })).toThrow(/--allow-remote-endpoint/);
    expect(seen).toHaveLength(2);
  });

  it('health probe reaches the network for a remote host only with the opt-in', async () => {
    // 192.0.2.0/24 is TEST-NET-1: never answers. With the opt-in the probe runs and fails as a
    // connection problem; without it the host is refused before any network use.
    const withFlag = await ensureOmniHealthy('192.0.2.1:15000', { timeoutMs: 200, allowRemote: true }).catch((e) => e);
    expect(withFlag).toBeInstanceOf(Error);
    expect(withFlag).not.toBeInstanceOf(SpannerConfigError);
    await expect(ensureOmniHealthy('192.0.2.1:15000', { timeoutMs: 200 })).rejects.toBeInstanceOf(SpannerConfigError);
  });
});

describe('setup flag validation', () => {
  it('accepts a remote endpoint only with --allow-remote-endpoint', () => {
    const bad = validateSetupFlags({ backend: 'omni', endpoint: '10.0.0.5:15000' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toMatch(/--allow-remote-endpoint/);
    expect(validateSetupFlags({ backend: 'omni', endpoint: '10.0.0.5:15000', allowRemoteEndpoint: true })).toEqual({
      ok: true,
      mode: 'omni',
    });
  });

  it.each([
    [{ allowRemoteEndpoint: true }],
    [{ backend: 'cloud', project: 'p', instance: 'i', allowRemoteEndpoint: true }],
    [{ backend: 'sqlite', allowRemoteEndpoint: true }],
  ])('rejects --allow-remote-endpoint outside Omni: %j', (flags) => {
    const r = validateSetupFlags(flags);
    expect(r.ok).toBe(false);
  });

  it('still refuses 0.0.0.0 with the opt-in', () => {
    const r = validateSetupFlags({ backend: 'omni', endpoint: '0.0.0.0:15000', allowRemoteEndpoint: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/listen address/);
  });
});

function makePrompter() {
  const log: string[] = [];
  const prompt: OmniPrompter = {
    intro: (m) => log.push(`intro:${m}`),
    outro: (m) => log.push(`outro:${m}`),
    info: (m) => log.push(`info:${m}`),
    error: (m) => log.push(`error:${m}`),
    note: (b, t) => log.push(`note:${t ?? ''}:${b}`),
    text: async () => {
      throw new Error('unexpected text prompt');
    },
    confirm: async () => {
      throw new Error('unexpected confirm prompt');
    },
    task: async (_s, work) => work(),
  };
  return { prompt, log };
}

describe('runOmniSetup with a remote endpoint', () => {
  it('without the flag: invalid-endpoint, no probe, nothing written', async () => {
    const { prompt, log } = makePrompter();
    let probed = false;
    const written: unknown[] = [];
    const res = await runOmniSetup({
      prompt,
      nonInteractive: true,
      endpoint: '10.0.0.5:15000',
      readConfig: () => ({}),
      writeProfile: (p) => (written.push(p), '/cfg'),
      checkHealth: async (ep) => ((probed = true), { ok: true, status: 'SERVING', endpoint: ep }),
    });
    expect(res.status).toBe('invalid-endpoint');
    expect(probed).toBe(false);
    expect(written).toHaveLength(0);
    expect(log.join('\n')).toMatch(/--allow-remote-endpoint/);
  });

  it('with the flag: warns (plaintext, no auth), probes with allowRemote, bootstraps and persists the opt-in', async () => {
    const { prompt, log } = makePrompter();
    const probes: unknown[] = [];
    const written: Array<{ profile: unknown }> = [];
    const boot: unknown[] = [];
    const res = await runOmniSetup({
      prompt,
      nonInteractive: true,
      endpoint: 'Omni.LAN:16000',
      allowRemoteEndpoint: true,
      readConfig: () => ({}),
      writeProfile: (profile) => (written.push({ profile }), '/cfg'),
      checkHealth: async (ep, opts) => (probes.push([ep, opts]), { ok: true, status: 'SERVING', endpoint: ep }),
      bootstrapRegistry: async (c) => (boot.push(c), { repoCount: 0 }),
    });
    expect(res.status).toBe('complete');
    expect(res.endpoint).toBe('omni.lan:16000');
    expect(res.config).toMatchObject({ allowRemoteEndpoint: true });
    expect(probes).toEqual([['omni.lan:16000', { allowRemote: true }]]);
    expect(boot).toEqual([
      { backend: 'omni', instance: 'default', database: 'codegraph-registry', endpoint: 'omni.lan:16000', allowRemoteEndpoint: true },
    ]);
    expect(written[0]!.profile).toEqual({
      backend: 'omni',
      endpoint: 'omni.lan:16000',
      project: 'default',
      instance: 'default',
      allowRemoteEndpoint: true,
    });
    expect(log.join('\n')).toMatch(/plaintext.*no authentication/);
  });

  it('unreachable remote host: no local docker advice, nothing written', async () => {
    const { prompt, log } = makePrompter();
    const written: unknown[] = [];
    const res = await runOmniSetup({
      prompt,
      nonInteractive: true,
      endpoint: '10.0.0.5:15000',
      allowRemoteEndpoint: true,
      readConfig: () => ({}),
      writeProfile: (p) => (written.push(p), '/cfg'),
      checkHealth: async (ep) => ({ ok: false, status: 'ERROR', code: 'ECONNREFUSED', endpoint: ep, message: 'refused' }),
    });
    expect(res.status).toBe('unreachable');
    expect(res.dockerCommand).toBeUndefined();
    expect(written).toHaveLength(0);
    expect(log.join('\n')).not.toContain('docker run');
  });

  it('a saved opt-in covers only the SAME saved endpoint, not a new one', async () => {
    const saved = { backend: 'omni' as const, endpoint: '10.0.0.5:15000', allowRemoteEndpoint: true };
    const ok = await runOmniSetup({
      prompt: makePrompter().prompt,
      nonInteractive: true,
      readConfig: () => saved,
      writeProfile: () => '/cfg',
      checkHealth: async (ep) => ({ ok: true, status: 'SERVING', endpoint: ep }),
      bootstrapRegistry: async () => ({ repoCount: 0 }),
    });
    expect(ok.status).toBe('complete');

    const other = await runOmniSetup({
      prompt: makePrompter().prompt,
      nonInteractive: true,
      endpoint: '10.9.9.9:15000',
      readConfig: () => saved,
      writeProfile: () => '/cfg',
      checkHealth: async (ep) => ({ ok: true, status: 'SERVING', endpoint: ep }),
    });
    expect(other.status).toBe('invalid-endpoint');
  });

  it('a loopback endpoint with the flag saves no opt-in', async () => {
    const written: unknown[] = [];
    const res = await runOmniSetup({
      prompt: makePrompter().prompt,
      nonInteractive: true,
      endpoint: 'localhost:15000',
      allowRemoteEndpoint: true,
      readConfig: () => ({}),
      writeProfile: (p) => (written.push(p), '/cfg'),
      checkHealth: async (ep) => ({ ok: true, status: 'SERVING', endpoint: ep }),
      bootstrapRegistry: async () => ({ repoCount: 0 }),
    });
    expect(res.status).toBe('complete');
    expect(written[0]).not.toHaveProperty('allowRemoteEndpoint');
    expect(res.config).not.toHaveProperty('allowRemoteEndpoint');
  });
});
