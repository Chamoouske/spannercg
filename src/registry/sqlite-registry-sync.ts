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
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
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

/** A repoId is printed in terminals and used as a key: no control characters,
 *  bounded length. Throws on a bad one (committed or env-pinned). */
export function validateRepoId(id: string, where: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(id) || id.length > 200) {
    throw new Error(`Invalid repoId from ${where}: control characters and ids over 200 characters are not allowed.`);
  }
  return id;
}

function rootKey(p: string): string {
  const n = path.resolve(p);
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

function shortPathHash(p: string): string {
  return createHash('sha1').update(rootKey(p)).digest('hex').slice(0, 8);
}

/**
 * repoId for a project. THE FOLDER IS THE IDENTITY:
 *  1. `SPANNERCG_REGISTRY_REPO_ID` (explicit, always wins);
 *  2. the repo already registered for this folder;
 *  3. else a candidate: committed repoId, git origin slug, folder name. If the
 *     candidate already belongs to ANOTHER folder that still exists, the id gets
 *     a short hash of this folder's path (`<id>-<hash>`), so two projects never
 *     overwrite each other. If the other folder is gone, the project moved and
 *     keeps the id.
 */
export async function deriveSqliteRepoId(
  store: SqliteRegistryStore,
  projectRoot: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  return deriveSqliteRepoIdSync(store, projectRoot, env);
}

/** Synchronous core: run it INSIDE `store.tx` together with the row creation,
 *  so two first-time indexes of same-named folders cannot pick the same id. */
export function deriveSqliteRepoIdSync(
  store: SqliteRegistryStore,
  projectRoot: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const pinned = env.SPANNERCG_REGISTRY_REPO_ID?.trim();
  if (pinned) return validateRepoId(pinned, 'SPANNERCG_REGISTRY_REPO_ID');
  const known = store.findRepoByRootSync(projectRoot);
  if (known) return known.repo_id;

  const committed = readCommittedRepoId(projectRoot);
  let candidate: string;
  if (committed) candidate = validateRepoId(committed, 'spannercg.json');
  else {
    const slug = gitOriginSlug(projectRoot);
    if (slug && !/[\u0000-\u001f\u007f-\u009f]/.test(slug)) candidate = slug;
    else {
      candidate = path.basename(path.resolve(projectRoot)).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
    }
  }
  const owner = store.getRepoSync(candidate);
  if (owner && owner.root_path && rootKey(owner.root_path) !== rootKey(projectRoot) && fs.existsSync(owner.root_path)) {
    return `${candidate}-${shortPathHash(projectRoot)}`;
  }
  return candidate;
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
    const sha = gitHead(projectRoot);
    const info = {
      graphDatabase,
      rootPath: path.resolve(projectRoot),
      languages,
      gitRemote: gitOriginSlug(projectRoot) ?? undefined,
    };
    const pinned = Boolean(process.env.SPANNERCG_REGISTRY_REPO_ID?.trim());
    const ledger = new SqliteJobLedger(store);
    let repoId = '';
    let handle!: import('./job-ledger').JobHandle;
    for (let attempt = 0; ; attempt++) {
      // Choosing the id and creating its row are ONE transaction (two same-named
      // folders indexed at once cannot pick the same id). Before the claim only a
      // MISSING row is created; an existing repo is untouched until this job
      // holds the writer slot (a refused job changes nothing).
      repoId = store.tx(() => {
        const id = deriveSqliteRepoIdSync(store, projectRoot);
        store.createRepoIfMissingSync(id, info);
        return id;
      });
      const claim = await ledger.claim({ repoId, jobId: newJobId(), kind, targetSha: sha, artifactCarried: false });
      if (!claim.claimed) {
        throw new Error(`another indexing run is active on "${repoId}" (${claim.reason}) — wait for it to finish`);
      }
      handle = claim.handle;
      // Claimed: if the row now belongs to ANOTHER folder that still exists (two
      // folders fighting for the id of a moved project), give the slot back and
      // derive again: the other folder keeps the id, this one gets its own.
      const row = store.getRepoSync(repoId);
      const other = row?.root_path && rootKey(row.root_path) !== rootKey(projectRoot) && fs.existsSync(row.root_path);
      if (!pinned && other && attempt < 3) {
        await ledger.fail(handle, { stage: 'IDENTITY', message: `repo id "${repoId}" belongs to ${row!.root_path}` });
        continue;
      }
      break;
    }
    await store.ensureRepo(repoId, info); // claimed: folder, graph, languages may move now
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
