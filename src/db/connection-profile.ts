/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Discriminated-union connection profile (`cloud`, `omni` or `sqlite`),
 * Omni endpoint validation (loopback by default, remote only with an explicit opt-in), and two-layer configuration
 * resolution (All-from-Env OR All-from-File for Layer 1 connection identity;
 * per-run target selectors in Layer 2).
 */

import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { globalConfigDir, globalConfigPath } from '../setup/global-config';

/** Backends that talk to Spanner (the SDK-backed ones). */
export type SpannerBackendKind = 'cloud' | 'omni';

/** Every backend a connection profile can select. */
export type ProfileBackendKind = SpannerBackendKind | 'sqlite';

export type SpannerConnectionProfile =
  | {
      readonly backend: 'cloud';
      readonly instance: string;
      readonly project?: string;
    }
  | {
      readonly backend: 'omni';
      readonly endpoint: string;
      readonly project: 'default';
      readonly instance: 'default';
      /** Explicit opt-in: `endpoint` is NOT loopback (plaintext, no auth). Only set when remote. */
      readonly allowRemoteEndpoint?: true;
    }
  | {
      /**
       * Local SQLite; nothing from Google Cloud. The graph stays per project in
       * `.spannercg/spannercg.db`; only the shared registry file is configured
       * here (absolute path).
       */
      readonly backend: 'sqlite';
      readonly registryPath: string;
    };

/** The profiles that talk to Spanner (everything except `sqlite`). */
export type SpannerBackendProfile = Extract<SpannerConnectionProfile, { backend: SpannerBackendKind }>;

export interface ResolvedConnectionProfile {
  readonly profile: SpannerConnectionProfile;
  readonly source: 'env' | 'file';
  readonly registryDatabase?: string;
}

export class SpannerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpannerConfigError';
  }
}

export const DEFAULT_SQLITE_REGISTRY_FILE = 'registry.db';

/** Default SQLite registry location: next to `config.json` (see `globalConfigPath`). */
export function defaultSqlitePaths(env: NodeJS.ProcessEnv = process.env): { registryPath: string } {
  return { registryPath: path.join(globalConfigDir(env), DEFAULT_SQLITE_REGISTRY_FILE) };
}

/** CON, PRN, AUX, NUL, COM1-9, LPT1-9, CONIN$, CONOUT$ — with or without an extension, trailing dots or spaces. */
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3]|conin\$|conout\$)(?:[. ].*)?$/i;

/** Public wrapper: validate a registry file path typed by a user or read from a config file. */
export function validateSqliteRegistryPath(value: string, where: string): string {
  return validateSqlitePath('registry path', value, where);
}

/** Validate a SQLite file path: non-empty, absolute (a relative one would depend on the cwd). */
function validateSqlitePath(label: string, value: string, where: string): string {
  const v = value.trim();
  if (!v) {
    throw new SpannerConfigError(`Invalid SQLite ${label} in ${where}: path is empty.`);
  }
  if (v.includes('\0')) {
    throw new SpannerConfigError(`Invalid SQLite ${label} in ${where}: path contains a NUL byte.`);
  }
  // Network (UNC) and device namespaces: opening them can leak credentials or hit devices.
  if (/^[\\/]{2}/.test(v)) {
    throw new SpannerConfigError(
      `Invalid SQLite ${label} "${v}" in ${where}: network (UNC) and device paths are not allowed; use a local drive path.`
    );
  }
  if (!path.isAbsolute(v)) {
    throw new SpannerConfigError(`Invalid SQLite ${label} "${v}" in ${where}: use an absolute path.`);
  }
  if (process.platform === 'win32') {
    // Alternate data streams ("file.db:stream") and device names ("con:"):
    // the only legal ':' in an absolute Windows path is the drive letter.
    if (v.slice(2).includes(':')) {
      throw new SpannerConfigError(
        `Invalid SQLite ${label} "${v}" in ${where}: ':' is only allowed in the drive letter (no alternate data streams or "con:" style names).`
      );
    }
    // Reserved device names are reserved in EVERY path segment ("nul\\x.db" or
    // "con.d\\x.db" hit the device, not a file).
    const segments = v.slice(2).split(/[\\/]+/).filter(Boolean);
    if (segments.some((seg) => WINDOWS_RESERVED_NAME.test(seg))) {
      throw new SpannerConfigError(`Invalid SQLite ${label} "${v}" in ${where}: reserved device name in the path.`);
    }
  }
  return path.normalize(v);
}

const BACKEND_LIST = '"cloud", "omni" or "sqlite"';

export const DEFAULT_OMNI_PORT = 15000;
export const DEFAULT_OMNI_ENDPOINT = `localhost:${DEFAULT_OMNI_PORT}`;

export interface ParsedOmniEndpoint {
  readonly host: string;
  readonly port: number;
  readonly normalized: string;
  /** True when the host is not loopback (only possible with `allowRemote`). */
  readonly remote: boolean;
  readonly portWarning?: string;
  readonly warning?: string;
}

const REMOVED_REGISTRY_ENV_VARS = [
  'SPANNERCG_REGISTRY_PROJECT',
  'SPANNERCG_REGISTRY_INSTANCE',
  'SPANNERCG_REGISTRY_ENDPOINT',
] as const;

function isIpv4Loopback(host: string): boolean {
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  for (let i = 1; i <= 3; i++) {
    const part = m[i]!;
    if (part.length > 1 && part.startsWith('0')) return false;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return false;
  }
  return true;
}

function isIpv6Loopback(host: string): boolean {
  return host === '::1' || /^0(:0){6}:1$/.test(host);
}

function isUnspecifiedListenHost(host: string): boolean {
  return host === '0.0.0.0' || host === '::' || /^0(:0){7}$/.test(host);
}

/** Env var that opts in to a non-loopback Omni endpoint (`1` or `true`). */
export const ALLOW_REMOTE_ENDPOINT_ENV = 'SPANNERCG_SPANNER_ALLOW_REMOTE_ENDPOINT';

export function isAllowRemoteEnv(env: NodeJS.ProcessEnv): boolean {
  const v = env[ALLOW_REMOTE_ENDPOINT_ENV]?.trim().toLowerCase();
  return v === '1' || v === 'true';
}

/** A DNS name (RFC 1123 labels) or a dotted IPv4 that is not a listen/broadcast address. */
function isValidRemoteName(host: string): boolean {
  if (host.length > 253) return false;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const parts = v4.slice(1).map(Number);
    if (parts.some((n) => n > 255)) return false;
    return parts[0] !== 0 && host !== '255.255.255.255';
  }
  return host.split('.').every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l));
}

/**
 * Parse and validate a Spanner Omni gRPC endpoint.
 *
 * Accepts `host:port`, `[ipv6]:port`, bare `host` (default port 15000), and
 * `http://` or `grpc://` prefixes with an optional single trailing `/`.
 * Hosts are restricted to local loopback (`localhost`, `127.0.0.0/8`, or `::1`)
 * unless `opts.allowRemote` is set. Even then the connection is plaintext with
 * no credentials; `0.0.0.0` / `::`, userinfo, paths and `https://` stay refused.
 */
export function parseOmniEndpoint(raw: string, opts?: { allowRemote?: boolean }): ParsedOmniEndpoint {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new SpannerConfigError(
      'Spanner Omni endpoint cannot be empty (expected local host:port, e.g. localhost:15000).'
    );
  }

  let s = raw.trim();

  if (/^https:\/\//i.test(s)) {
    throw new SpannerConfigError(
      `Invalid Spanner Omni endpoint "${raw}": "https://" is not supported for local Spanner Omni (use plaintext loopback host:port, e.g. localhost:15000).`
    );
  }

  if (/^(http|grpc):\/\//i.test(s)) {
    s = s.replace(/^(http|grpc):\/\//i, '');
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    throw new SpannerConfigError(
      `Invalid Spanner Omni endpoint "${raw}": unsupported URL scheme (use host:port, e.g. localhost:15000).`
    );
  }

  if (s.endsWith('/')) {
    s = s.slice(0, -1);
  }

  if (!s || s.includes('@') || s.includes('/') || s.includes('?') || s.includes('#')) {
    throw new SpannerConfigError(
      `Invalid Spanner Omni endpoint "${raw}": URL userinfo (@), paths (/), queries (?), and fragments (#) are not allowed. Use host:port (e.g. localhost:15000).`
    );
  }

  let rawHost: string;
  let portStr: string | undefined;
  let bracketed = false;

  if (s.startsWith('[')) {
    bracketed = true;
    const m = /^\[([^\]]+)\](?::(.*))?$/.exec(s);
    if (!m) {
      throw new SpannerConfigError(
        `Invalid IPv6 Spanner Omni endpoint "${raw}": expected [::1] or [::1]:15000.`
      );
    }
    rawHost = m[1]!.toLowerCase();
    portStr = m[2];
  } else if ((s.match(/:/g) || []).length > 1) {
    rawHost = s.toLowerCase();
    portStr = undefined;
  } else {
    const colonIdx = s.indexOf(':');
    if (colonIdx === -1) {
      rawHost = s.toLowerCase();
      portStr = undefined;
    } else {
      rawHost = s.slice(0, colonIdx).toLowerCase();
      portStr = s.slice(colonIdx + 1);
    }
  }

  if (!rawHost) {
    throw new SpannerConfigError(
      `Invalid Spanner Omni endpoint "${raw}": missing hostname.`
    );
  }

  if (isUnspecifiedListenHost(rawHost)) {
    throw new SpannerConfigError(
      `Invalid Spanner Omni endpoint "${raw}": 0.0.0.0 / :: is a listen address; use 127.0.0.1 or localhost.`
    );
  }

  const isAllowedLoopback =
    rawHost === 'localhost' ||
    isIpv4Loopback(rawHost) ||
    isIpv6Loopback(rawHost);

  if (!isAllowedLoopback) {
    if (!opts?.allowRemote) {
      throw new SpannerConfigError(
        `Invalid Spanner Omni endpoint "${raw}": host "${rawHost}" is not a local loopback address. ` +
        'By default Spanner Omni in SpannerCG connects to localhost, 127.0.0.0/8 or ::1 only. ' +
        'To use another machine, opt in explicitly (spannercg setup --backend omni --endpoint <host:port> --allow-remote-endpoint, ' +
        `or ${ALLOW_REMOTE_ENDPOINT_ENV}=1); the connection is plaintext with no authentication, so use it only on a network you trust. ` +
        'For shared or remote deployments with authentication, use Google Cloud Spanner.'
      );
    }
    if (rawHost.includes(':')) {
      if (!bracketed) {
        throw new SpannerConfigError(
          `Invalid Spanner Omni endpoint "${raw}": write a remote IPv6 address in brackets, e.g. [2001:db8::1]:15000.`
        );
      }
      if (rawHost.includes('%') || !net.isIPv6(rawHost) || /^0(:0){0,7}$/.test(rawHost)) {
        throw new SpannerConfigError(
          `Invalid IPv6 Spanner Omni endpoint "${raw}": expected a plain IPv6 address such as [2001:db8::1]:15000.`
        );
      }
    } else if (bracketed || !isValidRemoteName(rawHost)) {
      throw new SpannerConfigError(
        `Invalid Spanner Omni endpoint "${raw}": "${rawHost}" is not a valid host name or IPv4 address.`
      );
    }
  }

  let port = DEFAULT_OMNI_PORT;
  if (portStr !== undefined) {
    if (!/^\d+$/.test(portStr)) {
      throw new SpannerConfigError(
        `Invalid port "${portStr}" in Spanner Omni endpoint "${raw}": port must be an integer between 1 and 65535.`
      );
    }
    const parsedPort = Number(portStr);
    if (!Number.isInteger(parsedPort) || parsedPort <= 0 || parsedPort > 65535) {
      throw new SpannerConfigError(
        `Invalid port "${portStr}" in Spanner Omni endpoint "${raw}": port must be between 1 and 65535.`
      );
    }
    port = parsedPort;
  }

  const host = isIpv6Loopback(rawHost) ? '::1' : rawHost;
  const normalized = host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;

  let portWarning: string | undefined;
  if (port === 5432) {
    portWarning = "5432 is PGAdapter; use Omni's gRPC port, default 15000.";
  } else if (port === 15026) {
    portWarning = '15026 is the Omni web console; use gRPC port 15000.';
  }

  return {
    host,
    port,
    normalized,
    remote: !isAllowedLoopback,
    ...(portWarning ? { portWarning, warning: portWarning } : {}),
  };
}

/**
 * Resolve the machine/environment Spanner connection profile using the
 * two-layer model:
 *  - Layer 1 (Connection Profile): All-from-Env OR All-from-File, never mixed.
 *  - Layer 2 (Target Selectors): `SPANNERCG_REGISTRY_DATABASE` overrides
 *    `file.registryDatabase`.
 *
 * Throws `SpannerConfigError` on removed `SPANNERCG_REGISTRY_{PROJECT,INSTANCE,ENDPOINT}`
 * variables or invalid/conflicting combinations.
 */
export function resolveConnectionProfile(
  env: NodeJS.ProcessEnv = process.env
): ResolvedConnectionProfile | null {
  for (const key of REMOVED_REGISTRY_ENV_VARS) {
    const val = env[key]?.trim();
    if (val) {
      throw new SpannerConfigError(
        `${key} has been removed. Configure Spanner using the single SPANNERCG_SPANNER_* namespace ` +
        '(SPANNERCG_SPANNER_BACKEND=cloud|omni|sqlite, SPANNERCG_SPANNER_INSTANCE, SPANNERCG_SPANNER_PROJECT, or SPANNERCG_SPANNER_ENDPOINT).'
      );
    }
  }

  const envBackend = env.SPANNERCG_SPANNER_BACKEND?.trim() || undefined;
  const envEndpoint = env.SPANNERCG_SPANNER_ENDPOINT?.trim() || undefined;
  const envProject = env.SPANNERCG_SPANNER_PROJECT?.trim() || undefined;
  const envInstance = env.SPANNERCG_SPANNER_INSTANCE?.trim() || undefined;
  const envRegistryDb = env.SPANNERCG_REGISTRY_DATABASE?.trim() || undefined;
  const envRegistryPath = env.SPANNERCG_SQLITE_REGISTRY?.trim() || undefined;

  const hasLayer1Env = Boolean(
    envBackend || envEndpoint || envProject || envInstance || envRegistryPath
  );

  if (hasLayer1Env) {
    if (envBackend !== undefined && envBackend !== 'cloud' && envBackend !== 'omni' && envBackend !== 'sqlite') {
      throw new SpannerConfigError(
        `Invalid SPANNERCG_SPANNER_BACKEND="${envBackend}": expected ${BACKEND_LIST}.`
      );
    }
    const backend: ProfileBackendKind = envBackend ?? 'cloud';

    if (backend === 'sqlite') {
      if (envProject || envInstance || envEndpoint) {
        throw new SpannerConfigError(
          'SPANNERCG_SPANNER_PROJECT / _INSTANCE / _ENDPOINT cannot be used with SPANNERCG_SPANNER_BACKEND=sqlite.'
        );
      }
      const registryPath = envRegistryPath
        ? validateSqlitePath('registry path', envRegistryPath, 'SPANNERCG_SQLITE_REGISTRY')
        : defaultSqlitePaths(env).registryPath;
      return {
        profile: { backend: 'sqlite', registryPath },
        source: 'env',
        ...(envRegistryDb ? { registryDatabase: envRegistryDb } : {}),
      };
    }
    if (envRegistryPath) {
      throw new SpannerConfigError(
        'SPANNERCG_SQLITE_REGISTRY requires SPANNERCG_SPANNER_BACKEND=sqlite.'
      );
    }

    if (backend === 'omni') {
      if (envProject && envProject !== 'default') {
        throw new SpannerConfigError(
          `SPANNERCG_SPANNER_PROJECT="${envProject}" cannot be used with SPANNERCG_SPANNER_BACKEND=omni (Spanner Omni uses fixed project "default").`
        );
      }
      if (envInstance && envInstance !== 'default') {
        throw new SpannerConfigError(
          `SPANNERCG_SPANNER_INSTANCE="${envInstance}" cannot be used with SPANNERCG_SPANNER_BACKEND=omni (Spanner Omni uses fixed instance "default").`
        );
      }
      const parsed = parseOmniEndpoint(envEndpoint ?? DEFAULT_OMNI_ENDPOINT, { allowRemote: isAllowRemoteEnv(env) });
      return {
        profile: {
          backend: 'omni',
          endpoint: parsed.normalized,
          project: 'default',
          instance: 'default',
          ...(parsed.remote ? { allowRemoteEndpoint: true as const } : {}),
        },
        source: 'env',
        ...(envRegistryDb ? { registryDatabase: envRegistryDb } : {}),
      };
    }

    if (envEndpoint) {
      throw new SpannerConfigError(
        'SPANNERCG_SPANNER_ENDPOINT requires SPANNERCG_SPANNER_BACKEND=omni (Cloud Spanner connects via SPANNERCG_SPANNER_INSTANCE).'
      );
    }
    if (!envInstance) {
      throw new SpannerConfigError(
        'SPANNERCG_SPANNER_INSTANCE is required when configuring Cloud Spanner via environment variables.'
      );
    }
    return {
      profile: {
        backend: 'cloud',
        instance: envInstance,
        ...(envProject ? { project: envProject } : {}),
      },
      source: 'env',
      ...(envRegistryDb ? { registryDatabase: envRegistryDb } : {}),
    };
  }

  // Layer 1 from ~/.config/spannercg/config.json
  const cfgPath = globalConfigPath(env);
  let raw: string;
  try {
    raw = fs.readFileSync(cfgPath, 'utf8');
  } catch {
    return null;
  }
  let rawObj: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      rawObj = parsed as Record<string, unknown>;
    } else {
      process.stderr.write(
        `[spannercg] Warning: ignoring malformed config file at ${cfgPath} (expected a JSON object). Run \`spannercg setup --reconfigure\`.\n`
      );
      return null;
    }
  } catch {
    process.stderr.write(
      `[spannercg] Warning: ignoring corrupt JSON in ${cfgPath}. Run \`spannercg setup --reconfigure\`.\n`
    );
    return null;
  }
  if (!rawObj) return null;

  const rawBackend = typeof rawObj.backend === 'string' ? rawObj.backend.trim() : undefined;
  const rawEndpoint = typeof rawObj.endpoint === 'string' ? rawObj.endpoint.trim() : undefined;
  const rawProject = typeof rawObj.project === 'string' ? rawObj.project.trim() : undefined;
  const rawInstance = typeof rawObj.instance === 'string' ? rawObj.instance.trim() : undefined;
  const fileRegistryDb = typeof rawObj.registryDatabase === 'string' ? rawObj.registryDatabase.trim() : undefined;
  if ('registryPath' in rawObj && (typeof rawObj.registryPath !== 'string' || !rawObj.registryPath.trim())) {
    throw new SpannerConfigError(
      `Invalid "registryPath" in ${cfgPath}: expected a non-empty path string. Run \`spannercg setup --reconfigure\`.`
    );
  }
  const rawRegistryPath = typeof rawObj.registryPath === 'string' ? rawObj.registryPath.trim() : undefined;

  if (!rawBackend && !rawEndpoint && !rawProject && !rawInstance && !rawRegistryPath) {
    return null;
  }

  if (rawBackend !== undefined && rawBackend !== 'cloud' && rawBackend !== 'omni' && rawBackend !== 'sqlite') {
    throw new SpannerConfigError(
      `Invalid backend "${rawBackend}" in ${cfgPath}: expected ${BACKEND_LIST}. Run \`spannercg setup --reconfigure\`.`
    );
  }

  const backend: ProfileBackendKind = rawBackend ?? 'cloud';
  if (backend === 'sqlite') {
    if (rawProject || rawInstance || rawEndpoint) {
      throw new SpannerConfigError(
        `Malformed SQLite config in ${cfgPath}: "project", "instance" and "endpoint" cannot be used with backend "sqlite". Run \`spannercg setup --reconfigure\`.`
      );
    }
    const registryDatabase = envRegistryDb || fileRegistryDb || undefined;
    // A leftover "graphPath" from earlier versions is ignored: the graph is per project.
    const registryPath = rawRegistryPath
      ? validateSqlitePath('registry path', rawRegistryPath, cfgPath)
      : defaultSqlitePaths(env).registryPath;
    return {
      profile: { backend: 'sqlite', registryPath },
      source: 'file',
      ...(registryDatabase ? { registryDatabase } : {}),
    };
  }
  if (rawRegistryPath) {
    throw new SpannerConfigError(
      `Malformed Spanner config in ${cfgPath}: "registryPath" requires "backend": "sqlite". Run \`spannercg setup --reconfigure\`.`
    );
  }
  if (backend === 'omni') {
    if (rawProject && rawProject !== 'default') {
      throw new SpannerConfigError(
        `Malformed Spanner Omni config in ${cfgPath}: project "${rawProject}" must be omitted or "default". Run \`spannercg setup --reconfigure\`.`
      );
    }
    if (rawInstance && rawInstance !== 'default') {
      throw new SpannerConfigError(
        `Malformed Spanner Omni config in ${cfgPath}: instance "${rawInstance}" must be omitted or "default". Run \`spannercg setup --reconfigure\`.`
      );
    }
    const parsed = parseOmniEndpoint(rawEndpoint ?? DEFAULT_OMNI_ENDPOINT, {
      allowRemote: rawObj.allowRemoteEndpoint === true,
    });
    const registryDatabase = envRegistryDb || fileRegistryDb || undefined;
    return {
      profile: {
        backend: 'omni',
        endpoint: parsed.normalized,
        project: 'default',
        instance: 'default',
        ...(parsed.remote ? { allowRemoteEndpoint: true as const } : {}),
      },
      source: 'file',
      ...(registryDatabase ? { registryDatabase } : {}),
    };
  }

  if (rawEndpoint) {
    throw new SpannerConfigError(
      `Malformed Spanner config in ${cfgPath}: "endpoint" is set without "backend": "omni". Run \`spannercg setup --reconfigure\`.`
    );
  }
  if (!rawInstance) {
    throw new SpannerConfigError(
      `Incomplete Cloud Spanner config in ${cfgPath}: "instance" is required. Run \`spannercg setup --reconfigure\`.`
    );
  }
  const registryDatabase = envRegistryDb || fileRegistryDb || undefined;
  return {
    profile: {
      backend: 'cloud',
      instance: rawInstance,
      ...(rawProject ? { project: rawProject } : {}),
    },
    source: 'file',
    ...(registryDatabase ? { registryDatabase } : {}),
  };
}

export interface SpannerCoordsLike {
  backend?: ProfileBackendKind | null;
  gcpProjectId?: string | null;
  project?: string | null;
  instance?: string | null;
  endpoint?: string | null;
  /** Opt-in for a non-loopback Omni endpoint. Ignored for a loopback one. */
  allowRemoteEndpoint?: boolean | null;
  registryPath?: string | null;
}

/**
 * Normalize a config/options object into a validated `SpannerConnectionProfile`.
 * `backend` defaults to `'cloud'` when omitted (`'sqlite'` fills a missing registry path with the default); `'omni'` is never inferred from
 * `endpoint` alone (an `endpoint` without `backend: 'omni'` throws `SpannerConfigError`).
 */
export function toConnectionProfile(
  cfg: SpannerCoordsLike & { backend?: SpannerBackendKind | null }
): SpannerBackendProfile;
export function toConnectionProfile(cfg: SpannerCoordsLike): SpannerConnectionProfile;
export function toConnectionProfile(cfg: SpannerCoordsLike): SpannerConnectionProfile {
  const backend: ProfileBackendKind = cfg.backend ?? 'cloud';
  if (backend !== 'cloud' && backend !== 'omni' && backend !== 'sqlite') {
    throw new SpannerConfigError(`Invalid backend "${String(backend)}": expected ${BACKEND_LIST}.`);
  }
  if (backend === 'sqlite') {
    if (cfg.endpoint || cfg.instance || cfg.project || cfg.gcpProjectId) {
      throw new SpannerConfigError('SQLite backend does not take "project", "instance" or "endpoint".');
    }
    const registryPath = cfg.registryPath
      ? validateSqlitePath('registry path', cfg.registryPath, 'profile')
      : defaultSqlitePaths().registryPath;
    return { backend: 'sqlite', registryPath };
  }
  if (cfg.registryPath) {
    throw new SpannerConfigError('"registryPath" requires backend: "sqlite".');
  }
  if (backend === 'cloud' && cfg.endpoint) {
    throw new SpannerConfigError('Spanner "endpoint" requires backend: "omni".');
  }
  if (backend === 'omni') {
    const project = cfg.gcpProjectId ?? cfg.project;
    if (project && project !== 'default') {
      throw new SpannerConfigError(
        `Spanner Omni uses fixed project "default" (received "${project}").`
      );
    }
    if (cfg.instance && cfg.instance !== 'default') {
      throw new SpannerConfigError(
        `Spanner Omni uses fixed instance "default" (received "${cfg.instance}").`
      );
    }
    const parsed = parseOmniEndpoint(cfg.endpoint ?? DEFAULT_OMNI_ENDPOINT, {
      allowRemote: cfg.allowRemoteEndpoint === true,
    });
    return {
      backend: 'omni',
      endpoint: parsed.normalized,
      project: 'default',
      instance: 'default',
      ...(parsed.remote ? { allowRemoteEndpoint: true as const } : {}),
    };
  }
  if (!cfg.instance) {
    throw new SpannerConfigError('Cloud Spanner configuration requires an "instance" id.');
  }
  const project = cfg.gcpProjectId ?? cfg.project;
  return {
    backend: 'cloud',
    instance: cfg.instance,
    ...(project ? { project } : {}),
  };
}

/**
 * Convert a `SpannerConnectionProfile` into the flat coordinate fields used by
 * `SpannerBackendConfig`, `RegistryConfig`, and `SpannerStoreOptions`.
 */
export function fromConnectionProfile(
  profile: SpannerConnectionProfile,
  database?: string
): {
  backend: SpannerBackendKind;
  gcpProjectId?: string;
  instance: string;
  database?: string;
  endpoint?: string;
  allowRemoteEndpoint?: true;
} {
  if (profile.backend === 'sqlite') {
    throw new SpannerConfigError(
      'A "sqlite" profile has no Spanner coordinates (project/instance/endpoint); use its registryPath.'
    );
  }
  if (profile.backend === 'omni') {
    return {
      backend: 'omni',
      gcpProjectId: 'default',
      instance: 'default',
      ...(database !== undefined ? { database } : {}),
      endpoint: profile.endpoint,
      ...(profile.allowRemoteEndpoint ? { allowRemoteEndpoint: true as const } : {}),
    };
  }
  return {
    backend: 'cloud',
    ...(profile.project ? { gcpProjectId: profile.project } : {}),
    instance: profile.instance,
    ...(database !== undefined ? { database } : {}),
  };
}

/**
 * Narrow whether a coordinate/config object targets local Spanner Omni.
 * Requires explicit `backend === 'omni'`.
 */
export function isOmniConfig(cfg: SpannerCoordsLike | null | undefined): boolean {
  return Boolean(cfg && cfg.backend === 'omni');
}

/**
 * Format a human-readable backend label:
 * - Omni: `omni @ localhost:15000`
 * - SQLite: `sqlite @ <graph path>`
 * - Cloud: `instance <id>` (or just `<id>` when `bareInstance` is set)
 * Never throws when called from error-reporting paths.
 */
export function formatSpannerBackendLabel(
  cfgOrProfile: SpannerConnectionProfile | SpannerCoordsLike | null | undefined,
  opts?: { bareInstance?: boolean }
): string {
  if (!cfgOrProfile) return 'unknown Spanner backend';
  try {
    const profile = toConnectionProfile(cfgOrProfile);
    if (profile.backend === 'sqlite') {
      return `sqlite @ ${profile.registryPath}`;
    }
    if (profile.backend === 'omni') {
      return `omni @ ${profile.endpoint}`;
    }
    return opts?.bareInstance ? profile.instance : `instance ${profile.instance}`;
  } catch {
    const raw = cfgOrProfile as SpannerCoordsLike;
    if (raw.backend === 'sqlite') {
      return `sqlite @ ${raw.registryPath || 'default path'}`;
    }
    if (raw.backend === 'omni' || raw.endpoint) {
      return `omni @ ${raw.endpoint || DEFAULT_OMNI_ENDPOINT}`;
    }
    const inst = raw.instance || 'unknown';
    return opts?.bareInstance ? inst : `instance ${inst}`;
  }
}

/**
 * Serialize a `SpannerConnectionProfile` for child push workers (`SPANNERCG_PUSHW_PROFILE`).
 */
export function serializePushWorkerProfile(profile: SpannerConnectionProfile): string {
  const validated = toConnectionProfile(profile);
  return JSON.stringify(validated);
}

/**
 * Parse and validate `SPANNERCG_PUSHW_PROFILE` in a forked push worker.
 */
export function parsePushWorkerProfile(raw: string | undefined): SpannerConnectionProfile {
  if (!raw || !raw.trim()) {
    throw new SpannerConfigError('Missing SPANNERCG_PUSHW_PROFILE in push worker environment.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new SpannerConfigError(
      `Malformed SPANNERCG_PUSHW_PROFILE JSON: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SpannerConfigError('Invalid SPANNERCG_PUSHW_PROFILE payload: expected a JSON object.');
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.backend !== 'cloud' && obj.backend !== 'omni' && obj.backend !== 'sqlite') {
    throw new SpannerConfigError(
      `Invalid backend in SPANNERCG_PUSHW_PROFILE: expected ${BACKEND_LIST}, got "${String(obj.backend)}".`
    );
  }
  return toConnectionProfile({
    backend: obj.backend,
    project: typeof obj.project === 'string' ? obj.project : undefined,
    instance: typeof obj.instance === 'string' ? obj.instance : undefined,
    endpoint: typeof obj.endpoint === 'string' ? obj.endpoint : undefined,
    allowRemoteEndpoint: obj.allowRemoteEndpoint === true,
    registryPath: typeof obj.registryPath === 'string' ? obj.registryPath : undefined,
  });
}

/**
 * Re-check a SQLite file path against what it REALLY points to: a symlink (or
 * junction) in the path can lead to a network share (UNC) or a device even
 * when the text of the path is a plain local one. Resolves the deepest
 * existing ancestor (the file itself may not exist yet) and rejects UNC and
 * device targets and, when the file exists, anything that is not a regular
 * file. `realpath` and `stat` are injectable for tests.
 */
export function assertSqlitePathResolvesLocally(
  filePath: string,
  deps: {
    realpath?: (p: string) => string;
    stat?: (p: string) => { isFile(): boolean } | null;
    /** Does the item exist as a link/entry itself, even when its target does not resolve? */
    lstat?: (p: string) => unknown | null;
  } = {}
): void {
  const realpath = deps.realpath ?? ((p: string) => fs.realpathSync.native(p));
  const stat = deps.stat ?? ((p: string) => { try { return fs.statSync(p); } catch { return null; } });
  const lstat = deps.lstat ?? ((p: string) => { try { return fs.lstatSync(p); } catch { return null; } });
  let probe = path.resolve(filePath);
  let resolved: string | null = null;
  for (;;) {
    try { resolved = realpath(probe); break; } catch {
      // realpath fails for a path that does not exist yet (fine: try the parent)
      // AND for a dangling link, e.g. one to an offline UNC share. An entry that
      // exists but does not resolve is the second case: refuse it. Resolve once
      // more first: another process may have just created it.
      if (lstat(probe)) {
        try { resolved = realpath(probe); break; } catch {
          throw new SpannerConfigError(
            `SQLite path "${filePath}" goes through "${probe}", a link that does not resolve (a network share that is offline, or a missing target): refusing it.`
          );
        }
      }
    }
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (resolved && /^[\\/]{2}(?!\?[\\/][A-Za-z]:)/.test(resolved)) {
    throw new SpannerConfigError(
      `SQLite path "${filePath}" resolves to "${resolved}": network (UNC) and device targets are not allowed, even through a link.`
    );
  }
  const st = stat(filePath);
  if (st && !st.isFile()) {
    throw new SpannerConfigError(`SQLite path "${filePath}" exists but is not a regular file.`);
  }
}
