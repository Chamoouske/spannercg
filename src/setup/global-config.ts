/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Global (machine-level) spannercg configuration — THE source of Spanner
 * coordinates on this machine.
 *
 * Repos commit no cloud details: a committed `spannercg.json` carries only
 * the repo's name (`repoId`) and corpus settings. Which project/instance
 * every command talks to comes from env (`SPANNERCG_*`) or this file, written
 * by `spannercg setup` / `spannercg connect`; a repo's graph database is
 * looked up in the shared registry by repoId (attach-resolver.ts). Losing
 * this file costs nothing durable — re-run `spannercg setup`/`connect`.
 *
 * Precedence when resolving the effective default (highest wins):
 *   env (SPANNERCG_SPANNER_PROJECT / _INSTANCE / _DATABASE) → this file.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { backupWithoutOverwrite, parseJsonText } from '../utils/json-file';
import { isAllowRemoteEnv, type ProfileBackendKind, type SpannerConnectionProfile } from '../db/connection-profile';

export interface GlobalSpannerConfig {
  backend?: ProfileBackendKind;
  project?: string;
  instance?: string;
  /** The shared registry database name (design default when absent). */
  registryDatabase?: string;
  /** Local Spanner Omni endpoint (host:port on loopback, e.g. localhost:15000).
   *  Absent for Google Cloud Spanner via ADC. Coordinates only; NEVER credentials. */
  endpoint?: string;
  /** Explicit opt-in for a non-loopback `endpoint` (plaintext, no auth). Only with `backend: 'omni'`. */
  allowRemoteEndpoint?: boolean;
  /** SQLite registry file (absolute path); only with `backend: 'sqlite'`. */
  registryPath?: string;
}

/** Resolve the config directory: `%APPDATA%\spannercg` on Windows, else
 *  `$XDG_CONFIG_HOME/spannercg` (default `~/.config/spannercg`). */
export function globalConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === 'win32') {
    const base = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(base, 'spannercg');
  }
  const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'spannercg');
}

export function globalConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(globalConfigDir(env), 'config.json');
}

/** Read the on-disk default (no env overlay). Returns {} when absent/corrupt —
 *  a missing convenience cache is never an error, though corrupt JSON emits a warning. */
export function readGlobalConfig(env: NodeJS.ProcessEnv = process.env): GlobalSpannerConfig {
  const cfgPath = globalConfigPath(env);
  let raw: string;
  try {
    raw = fs.readFileSync(cfgPath, 'utf8');
  } catch {
    return {};
  }
  try {
    const parsed = parseJsonText(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const c = parsed as Record<string, unknown>;
      return {
        backend: c.backend === 'cloud' || c.backend === 'omni' || c.backend === 'sqlite' ? c.backend : undefined,
        project: typeof c.project === 'string' ? c.project : undefined,
        instance: typeof c.instance === 'string' ? c.instance : undefined,
        registryDatabase: typeof c.registryDatabase === 'string' ? c.registryDatabase : undefined,
        endpoint: typeof c.endpoint === 'string' ? c.endpoint : undefined,
        allowRemoteEndpoint: c.allowRemoteEndpoint === true ? true : undefined,
        registryPath: typeof c.registryPath === 'string' ? c.registryPath : undefined,
      };
    }
    process.stderr.write(`[spannercg] Warning: ignoring malformed config file at ${cfgPath} (expected a JSON object).\n`);
  } catch {
    process.stderr.write(`[spannercg] Warning: ignoring corrupt JSON in ${cfgPath}.\n`);
  }
  return {};
}

/** Persist the default, creating the config dir. Merges over any existing
 *  file so an unrelated field a future version adds is preserved, while
 *  clearing stale connection keys when switching between `cloud` and `omni`. */
export function writeGlobalConfig(next: GlobalSpannerConfig, env: NodeJS.ProcessEnv = process.env): string {
  const dir = globalConfigDir(env);
  fs.mkdirSync(dir, { recursive: true });
  // Merge over the RAW file (not the allowlisted read) so a field a future
  // version adds survives a round-trip through an older binary.
  let rawExisting: Record<string, unknown> = {};
  let existingText: string | null = null;
  try {
    existingText = fs.readFileSync(globalConfigPath(env), 'utf8');
  } catch { /* absent: start fresh */ }
  if (existingText !== null) {
    let usable = false;
    try {
      const parsed = parseJsonText(existingText) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rawExisting = parsed as Record<string, unknown>;
        usable = true;
      }
    } catch { /* corrupt: copy it below */ }
    if (!usable) {
      // About to replace a file we could not read: keep a copy first.
      const saved = backupWithoutOverwrite(globalConfigPath(env));
      process.stderr.write(`[spannercg] Warning: ${globalConfigPath(env)} was unreadable and will be replaced.${saved ? ` A copy was saved to ${saved}.` : ''}\n`);
    }
  }

  // Switch-safe cleanup: switching to omni drops cloud project/instance;
  // switching to cloud (or writing a cloud instance without endpoint) drops
  // any stale omni endpoint/backend and clears project if explicitly omitted.
  if (next.backend === 'sqlite') {
    delete rawExisting.project;
    delete rawExisting.instance;
    delete rawExisting.endpoint;
    delete rawExisting.allowRemoteEndpoint;
    delete rawExisting.graphPath; // leftover from earlier versions: the graph is per project
  } else if (next.backend === 'omni') {
    delete rawExisting.project;
    delete rawExisting.instance;
    delete rawExisting.graphPath;
    delete rawExisting.registryPath;
    // The opt-in belongs to one endpoint: a new omni write never inherits it.
    delete rawExisting.allowRemoteEndpoint;
  } else if (next.backend === 'cloud' || (next.instance !== undefined && next.endpoint === undefined)) {
    delete rawExisting.endpoint;
    delete rawExisting.allowRemoteEndpoint;
    delete rawExisting.graphPath;
    delete rawExisting.registryPath;
    if ('project' in next && next.project === undefined) {
      delete rawExisting.project;
    }
    if ((rawExisting.backend === 'omni' || rawExisting.backend === 'sqlite') && next.backend === undefined) {
      delete rawExisting.backend;
    }
  }

  const merged: Record<string, unknown> = { ...rawExisting, ...next };
  // Final cleanup by the backend that will actually be on disk: `next` may
  // carry stale keys (e.g. built from `...existing`) that the pre-merge
  // cleanup above cannot remove.
  if (merged.backend === 'sqlite') {
    delete merged.project;
    delete merged.instance;
    delete merged.endpoint;
    delete merged.allowRemoteEndpoint;
    delete merged.graphPath;
  } else if (merged.backend === 'cloud' || merged.backend === 'omni') {
    delete merged.graphPath;
    delete merged.registryPath;
    if (merged.backend === 'cloud') delete merged.allowRemoteEndpoint;
  }
  // Drop undefined so the file stays clean.
  const clean = Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== undefined));
  const p = globalConfigPath(env);
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, p);
  return p;
}

/**
 * Switch-safe persistence of a `SpannerConnectionProfile`: replaces the entire
 * connection block (`backend`, `project`, `instance`, `endpoint`) atomically
 * while preserving `registryDatabase` and any future unknown keys.
 * Delegates to `writeGlobalConfig` as the single config-writing implementation.
 */
export function writeConnectionProfile(
  profile: SpannerConnectionProfile,
  opts?: { registryDatabase?: string },
  env: NodeJS.ProcessEnv = process.env
): string {
  const regOpt = opts?.registryDatabase !== undefined ? { registryDatabase: opts.registryDatabase } : {};
  if (profile.backend === 'sqlite') {
    return writeGlobalConfig(
      {
        backend: 'sqlite',
        registryPath: profile.registryPath,
        ...regOpt,
      },
      env
    );
  }
  if (profile.backend === 'omni') {
    return writeGlobalConfig(
      {
        backend: 'omni',
        endpoint: profile.endpoint,
        ...(profile.allowRemoteEndpoint ? { allowRemoteEndpoint: true } : {}),
        ...regOpt,
      },
      env
    );
  }
  return writeGlobalConfig(
    {
      backend: 'cloud',
      project: profile.project,
      instance: profile.instance,
      ...regOpt,
    },
    env
  );
}

/** The effective default the wizard pre-fills from: env overrides the file,
 *  matching the precedence spanner-config.ts uses for a repo's own config. */
export function resolveGlobalDefault(env: NodeJS.ProcessEnv = process.env): GlobalSpannerConfig {
  const file = readGlobalConfig(env);
  const envBackend = env.SPANNERCG_SPANNER_BACKEND?.trim();
  const hasEnvCloud = Boolean(env.SPANNERCG_SPANNER_INSTANCE || env.SPANNERCG_SPANNER_PROJECT);
  const backend: ProfileBackendKind | undefined =
    envBackend === 'cloud' || envBackend === 'omni' || envBackend === 'sqlite'
      ? envBackend
      : hasEnvCloud
        ? 'cloud'
        : file.backend;
  return {
    backend,
    project: env.SPANNERCG_SPANNER_PROJECT ?? file.project,
    instance: env.SPANNERCG_SPANNER_INSTANCE ?? file.instance,
    registryDatabase: env.SPANNERCG_REGISTRY_DATABASE ?? file.registryDatabase,
    endpoint: env.SPANNERCG_SPANNER_ENDPOINT ?? file.endpoint,
    // The opt-in follows the endpoint it was given for: an env endpoint is
    // allowed only by the env opt-in, never by the file's.
    allowRemoteEndpoint: env.SPANNERCG_SPANNER_ENDPOINT
      ? isAllowRemoteEnv(env) || undefined
      : file.allowRemoteEndpoint,
    registryPath: env.SPANNERCG_SQLITE_REGISTRY ?? file.registryPath,
  };
}
