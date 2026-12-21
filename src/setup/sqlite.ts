/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * `spannercg setup --backend sqlite` — local files, no Google Cloud.
 *
 * Needs no `gcloud`, no Docker and no credentials: it creates the machine's
 * single registry file (`registry.db`, next to `config.json`), writes the
 * `{ backend: 'sqlite', registryPath }` profile and wires the MCP server into
 * the coding agents. Each project keeps its own graph in
 * `<project>/.spannercg/spannercg.db`, created later by `spannercg index`.
 *
 * This module stays free of Spanner/gcloud imports on purpose: the sqlite path
 * must work on a machine where the Google SDK is not even loadable.
 */

import { formatSpannerBackendLabel, type SpannerConnectionProfile } from '../db/connection-profile';
import type { GlobalSpannerConfig } from './global-config';

export interface SqlitePrompter {
  intro(msg: string): void;
  outro(msg: string): void;
  info(msg: string): void;
  error(msg: string): void;
  note?(body: string, title?: string): void;
  confirm(opts: { message: string; initialValue?: boolean }): Promise<boolean | symbol>;
  task<T>(start: string, work: () => Promise<T>): Promise<T>;
}

export type LeaveSqliteDecision = 'proceed' | 'keep' | 'cancel';

/**
 * Gate for every setup flow that would replace a sqlite profile with cloud or
 * omni. Interactive: asks, defaulting to "keep". Non-interactive: the explicit
 * flags are the consent, so it only announces the switch.
 * Returns 'proceed' immediately when the machine is not on sqlite.
 */
export async function confirmLeaveSqlite(
  prompt: { info(msg: string): void; confirm(opts: { message: string; initialValue?: boolean }): Promise<boolean | symbol> },
  existing: GlobalSpannerConfig,
  targetLabel: string,
  nonInteractive: boolean | undefined
): Promise<LeaveSqliteDecision> {
  if (existing.backend !== 'sqlite') return 'proceed';
  const current = formatSpannerBackendLabel(existing);
  if (nonInteractive) {
    prompt.info(`Switching machine configuration from local files (${current}) to ${targetLabel}.`);
    return 'proceed';
  }
  prompt.info(`Currently configured for local files (${current}), with no Google Cloud.`);
  const answer = await prompt.confirm({
    message:
      `Switch this machine from local files to ${targetLabel}? ` +
      `Your local registry and project graphs are kept on disk, but stop being used until you switch back.`,
    initialValue: false,
  });
  if (typeof answer === 'symbol') return 'cancel';
  return answer === true ? 'proceed' : 'keep';
}

export interface SqliteSetupDeps {
  prompt: SqlitePrompter;
  readConfig(): GlobalSpannerConfig;
  writeProfile(profile: SpannerConnectionProfile): string;
  /** Create (or open) the registry file; idempotent. Throws on a bad/locked file. */
  bootstrapRegistry(registryPath: string): Promise<{ repoCount: number }>;
  /** The default registry file for this machine (`registry.db` next to config.json). */
  defaultRegistryPath(): string;
  /** Validate a registry path (throws on relative, ADS, device, UNC...). Returns the normalized path. */
  validatePath?(path: string, where: string): string;
  /** `--reconfigure`: ignore the saved registry path and go back to the default. */
  reconfigure?: boolean;
  /** Wire the MCP server into the coding agents. `unattended` = no prompts. */
  installAgents?: (unattended: boolean) => Promise<void>;
  /** After writing, the effective profile (env can override the file); used only to warn. */
  effectiveBackend?: () => { backend: string; registryPath?: string } | null;
  nonInteractive?: boolean;
}

export type SqliteSetupStatus = 'complete' | 'cancelled' | 'bootstrap-failed';

export interface SqliteSetupResult {
  status: SqliteSetupStatus;
  config?: GlobalSpannerConfig;
  configPath?: string;
  registryPath?: string;
  repoCount?: number;
  message?: string;
}

export async function runSqliteSetup(deps: SqliteSetupDeps): Promise<SqliteSetupResult> {
  const { prompt } = deps;
  prompt.intro('Configure local files (no Google Cloud)');

  const existing = deps.readConfig();
  const validate = deps.validatePath ?? ((p: string) => p);
  const fallback = deps.defaultRegistryPath();
  let registryPath = fallback;
  const saved = existing.backend === 'sqlite' && !deps.reconfigure ? existing.registryPath : undefined;
  if (saved) {
    try {
      registryPath = validate(saved, 'the saved configuration');
    } catch (err) {
      prompt.info(
        `The saved registry path is not valid (${err instanceof Error ? err.message : String(err)}). Using the default: ${fallback}`
      );
    }
  }
  try {
    registryPath = validate(registryPath, 'the registry path');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    prompt.error(`Cannot use the registry path ${registryPath}: ${message}`);
    return { status: 'bootstrap-failed', registryPath, message };
  }

  if (existing.backend === 'cloud' || existing.backend === 'omni' || (existing.instance && !existing.backend)) {
    prompt.info(
      `Switching machine configuration from ${formatSpannerBackendLabel(existing)} to local files. ` +
      `The remote data is untouched.`
    );
  }

  let repoCount = 0;
  try {
    const res = await prompt.task(`Creating the local registry…`, () => deps.bootstrapRegistry(registryPath));
    repoCount = res.repoCount;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    prompt.error(`Could not create the local registry at ${registryPath}: ${message}`);
    return { status: 'bootstrap-failed', registryPath, message };
  }

  const profile: SpannerConnectionProfile = { backend: 'sqlite', registryPath };
  const configPath = deps.writeProfile(profile);
  prompt.info(
    `Local files ready — registry at ${registryPath} ` +
    `(${repoCount} ${repoCount === 1 ? 'project' : 'projects'}). Saved to ${configPath}.`
  );

  let effective: ReturnType<NonNullable<SqliteSetupDeps['effectiveBackend']>> = null;
  try {
    effective = deps.effectiveBackend?.() ?? null;
  } catch (err) {
    // An invalid environment must not abort after the profile is saved: report it and go on.
    prompt.error(
      `The environment of this shell is invalid and would be rejected by spannercg: ${(err instanceof Error ? err.message : String(err)).replace(/\.+$/, "")}. ` +
      'The saved setup is fine; fix or unset that variable.'
    );
  }
  if (effective && !(effective.backend === 'sqlite' && effective.registryPath === registryPath)) {
    prompt.error(
      'An environment variable (SPANNERCG_SPANNER_BACKEND / SPANNERCG_SQLITE_REGISTRY / SPANNERCG_SPANNER_*) ' +
      'overrides this configuration in the current shell. Unset it for the saved setup to take effect.'
    );
  }

  const note =
    'Each project keeps its graph in <project>/.spannercg/spannercg.db (created by `spannercg index`).\n' +
    'The registry above is the only file shared by the whole machine. Nothing here needs gcloud or Docker.';
  if (prompt.note) prompt.note(note, 'Where things live');
  else prompt.info(note);

  // Wire the MCP into the agents. Interactive: ask first; flags/CI: just do it.
  if (deps.installAgents) {
    if (deps.nonInteractive) {
      await deps.installAgents(true);
    } else {
      const doInstall = await prompt.confirm({
        message: 'Add the spannercg server to your coding agents now?',
        initialValue: true,
      });
      if (typeof doInstall === 'symbol') {
        prompt.outro('Cancelled after saving the local setup. Run `spannercg install` to wire your agents.');
        return { status: 'cancelled', config: { backend: 'sqlite', registryPath }, configPath, registryPath, repoCount };
      }
      if (doInstall === true) await deps.installAgents(false);
    }
  }

  prompt.outro('Ready. Index a repo locally:  cd <repo> && spannercg index');
  return { status: 'complete', config: { backend: 'sqlite', registryPath }, configPath, registryPath, repoCount };
}
