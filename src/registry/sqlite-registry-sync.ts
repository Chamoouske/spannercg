/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Registry wiring for the sqlite profile (PER-162): which file is the
 * registry, which repoId a project gets, and recording a project in the
 * registry after `index` / `sync` — the SQLite twin of the Spanner claimed
 * push (claim → PUSH_REGISTRY → symbol catalog → commit point), minus the
 * Spanner graph push (the graph already IS the project's local file).
 */
import * as path from 'path';
import { resolveConnectionProfile } from '../db/connection-profile';
import { gitOriginSlug, readCommittedRepoId } from '../db/attach-resolver';
import { gitHead } from '../db/spanner-push';
import type { QueryBuilder } from '../db/queries';
import { pushRegistry, type RegistryPushResult } from './registry-push';
import { SqliteRegistryStore } from './sqlite-registry-store';
import { SqliteJobLedger } from './sqlite-job-ledger';
import { HeartbeatRunner, newJobId } from './job-ledger';

/** The registry file when the machine runs the sqlite profile, else null. */
export function resolveSqliteRegistryPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const resolved = resolveConnectionProfile(env);
  return resolved && resolved.profile.backend === 'sqlite' ? resolved.profile.registryPath : null;
}

/** repoId for a project: env pin, committed repoId, git origin slug, else the
 *  (sanitized) folder name. An already-registered folder keeps its repoId. */
export async function deriveSqliteRepoId(
  store: SqliteRegistryStore,
  projectRoot: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  const pinned = env.SPANNERCG_REGISTRY_REPO_ID?.trim() || readCommittedRepoId(projectRoot);
  if (pinned) return pinned;
  const known = await store.findRepoByRoot(projectRoot);
  if (known) return known.repo_id;
  const slug = gitOriginSlug(projectRoot);
  if (slug) return slug;
  const base = path.basename(path.resolve(projectRoot)).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return base || 'project';
}

export interface SqliteRecordResult {
  repoId: string;
  registry: RegistryPushResult;
}

/** Record the project (folder, languages, head sha, symbol catalog, job
 *  history) in the sqlite registry under a claimed job. Throws when another
 *  live writer holds the repo (the caller reports it). */
export async function recordProjectInSqliteRegistry(opts: {
  registryPath: string;
  projectRoot: string;
  graphDatabase: string;
  raw: Parameters<typeof pushRegistry>[0]['raw'];
  queries: QueryBuilder;
  languages: string[];
  kind: 'index' | 'sync';
}): Promise<SqliteRecordResult> {
  const { registryPath, projectRoot, graphDatabase, raw, queries, languages, kind } = opts;
  const store = SqliteRegistryStore.openOrCreate(registryPath);
  try {
    const repoId = await deriveSqliteRepoId(store, projectRoot);
    const sha = gitHead(projectRoot);
    await store.ensureRepo(repoId, {
      graphDatabase,
      rootPath: path.resolve(projectRoot),
      languages,
      gitRemote: gitOriginSlug(projectRoot) ?? undefined,
    });
    const ledger = new SqliteJobLedger(store);
    const jobId = newJobId();
    const claim = await ledger.claim({ repoId, jobId, kind, targetSha: sha, artifactCarried: false });
    if (!claim.claimed) {
      throw new Error(`another indexing run is active on "${repoId}" (${claim.reason}) — wait for it to finish`);
    }
    const handle = claim.handle;
    const beat = new HeartbeatRunner(ledger, handle);
    beat.start();
    try {
      if (!(await ledger.transition(handle, 'PENDING', 'PUSH_REGISTRY', 'symbol catalog'))) {
        throw new Error('fenced: this job lost the registry claim');
      }
      const registry = await pushRegistry({
        raw, queries, store, repoId, graphDatabase,
        beforeRequest: async () => beat.assertLive(),
      });
      if (!(await ledger.commitPoint(handle, { targetSha: sha, artifactCarried: false }))) {
        throw new Error('fenced: this job lost the registry claim before its commit point');
      }
      return { repoId, registry };
    } catch (err) {
      await ledger.fail(handle, { stage: 'PUSH_REGISTRY', message: err instanceof Error ? err.message : String(err) }).catch(() => false);
      throw err;
    } finally {
      beat.stop();
    }
  } finally {
    await store.close().catch(() => undefined);
  }
}
