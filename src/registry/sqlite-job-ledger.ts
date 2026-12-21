/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * SqliteJobLedger — the `writer_epoch` ledger of PER-162 on SQLite, same API
 * and semantics as the Spanner `JobLedger` (claim / fastForwardEpoch /
 * transition / heartbeat / persistPlannedFiles / fail / commitPoint). Every
 * write is ONE `BEGIN IMMEDIATE` transaction predicated on state and epoch; a
 * failed predicate is the order to stop (`false`, never an exception).
 * Staleness is judged against the application clock (`Date.now()`), since a
 * SQLite file has no server clock.
 */
import * as os from 'os';
import type { SqliteRegistryStore } from './sqlite-registry-store';
import type { ClaimResult, JobHandle } from './job-ledger';
import { DEFAULT_JOB_TTL_MS } from './job-ledger';

const ACTIVE_STATES = ['PENDING', 'HYDRATING', 'EXTRACTING', 'RESOLVING', 'PUSH_GRAPH', 'PUSH_REGISTRY'];
const TERMINAL_STATES = ['DONE', 'FAILED', 'ABANDONED'];

const nowIso = (): string => new Date().toISOString();

export class SqliteJobLedger {
  constructor(
    private readonly store: SqliteRegistryStore,
    private readonly ttlMs = Math.max(5_000, Number(process.env.SPANNERCG_JOB_TTL_MS ?? DEFAULT_JOB_TTL_MS))
  ) {}

  private nextSeq(repoId: string, jobId: string): number {
    const r = this.store.db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM job_events WHERE repo_id = ? AND job_id = ?').get(repoId, jobId);
    return Number(r.m) + 1;
  }

  private addEvent(repoId: string, jobId: string, from: string | null, to: string, detail: string | null): void {
    this.store.db.prepare(
      'INSERT INTO job_events (repo_id, job_id, seq, at_time, from_state, to_state, detail) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(repoId, jobId, this.nextSeq(repoId, jobId), nowIso(), from, to, detail);
  }

  async claim(opts: {
    repoId: string;
    jobId: string;
    kind: 'index' | 'sync';
    targetSha: string | null;
    artifactCarried: boolean;
    artifactUri?: string;
    corpusHash?: string;
  }): Promise<ClaimResult> {
    const { repoId, jobId, kind, targetSha, artifactCarried, artifactUri, corpusHash } = opts;
    const ttlMs = this.ttlMs;
    const db = this.store.db;
    return this.store.tx<ClaimResult>(() => {
      const repo = db.prepare('SELECT writer_epoch, active_job_id, artifact_policy FROM repos WHERE repo_id = ?').get(repoId);
      if (!repo) throw new Error(`repo '${repoId}' is not registered (ensureRepo first)`);
      if (repo.artifact_policy === 'required' && !artifactCarried) return { claimed: false, reason: 'artifact-required' };

      let plannedHeal: string[] = [];
      if (repo.active_job_id) {
        const active = db.prepare('SELECT state, epoch, heartbeat_at FROM index_jobs WHERE repo_id = ? AND job_id = ?')
          .get(repoId, repo.active_job_id);
        const terminal = !active || TERMINAL_STATES.includes(active.state);
        if (!terminal) {
          const ageMs = active.heartbeat_at ? Date.now() - Date.parse(active.heartbeat_at) : null;
          const fresh = ageMs !== null && ageMs < ttlMs;
          if (fresh) {
            if (repo.active_job_id === jobId) {
              return { claimed: true, adopted: true, plannedHeal: [], handle: { repoId, jobId, epoch: Number(active.epoch), ttlMs } };
            }
            return { claimed: false, reason: 'writer-active' };
          }
          plannedHeal = db.prepare('SELECT file_path FROM job_planned_files WHERE repo_id = ? AND job_id = ? ORDER BY seq')
            .all(repoId, repo.active_job_id).map((r) => r.file_path as string);
          db.prepare("UPDATE index_jobs SET state = 'ABANDONED', finished_at = ? WHERE repo_id = ? AND job_id = ?")
            .run(nowIso(), repoId, repo.active_job_id);
          this.addEvent(repoId, repo.active_job_id, active.state, 'ABANDONED',
            `takeover by ${jobId} (heartbeat age ${ageMs}ms > ttl ${ttlMs}ms)`);
        }
      }

      const epoch = Number(repo.writer_epoch) + 1;
      const t = nowIso();
      db.prepare(
        `INSERT INTO index_jobs (repo_id, job_id, epoch, kind, target_sha, corpus_hash, state, artifact_uri, worker, heartbeat_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?)`
      ).run(repoId, jobId, epoch, kind, targetSha ?? '', corpusHash ?? null, artifactUri ?? null,
        `${os.hostname()}:pid${process.pid}`, t, t);
      this.addEvent(repoId, jobId, null, 'PENDING', kind);
      db.prepare('UPDATE repos SET writer_epoch = ?, active_job_id = ?, updated_at = ? WHERE repo_id = ?')
        .run(epoch, jobId, t, repoId);
      return { claimed: true, adopted: false, plannedHeal, handle: { repoId, jobId, epoch, ttlMs } };
    });
  }

  /** Run `mutate` only while the job holds the repo's current epoch AND is in
   *  `expectState`; false = fenced. */
  private predicated(handle: JobHandle, expectState: string | string[], mutate: (current: string) => void): boolean {
    const expected = Array.isArray(expectState) ? expectState : [expectState];
    return this.store.tx<boolean>(() => {
      const row = this.store.db.prepare(
        `SELECT j.state AS state, j.epoch AS epoch, r.writer_epoch AS writer_epoch
         FROM index_jobs j JOIN repos r ON r.repo_id = j.repo_id WHERE j.repo_id = ? AND j.job_id = ?`
      ).get(handle.repoId, handle.jobId);
      if (!row || Number(row.epoch) !== handle.epoch || Number(row.writer_epoch) !== handle.epoch || !expected.includes(row.state)) {
        return false;
      }
      mutate(row.state);
      return true;
    });
  }

  async fastForwardEpoch(handle: JobHandle, toEpoch: number): Promise<boolean> {
    if (toEpoch <= handle.epoch) return true;
    const ok = this.predicated(handle, ['PENDING', 'PUSH_GRAPH', 'PUSH_REGISTRY'], (current) => {
      const db = this.store.db;
      db.prepare('UPDATE index_jobs SET epoch = ? WHERE repo_id = ? AND job_id = ?').run(toEpoch, handle.repoId, handle.jobId);
      db.prepare('UPDATE repos SET writer_epoch = ?, updated_at = ? WHERE repo_id = ?').run(toEpoch, nowIso(), handle.repoId);
      this.addEvent(handle.repoId, handle.jobId, current, current, `epoch fast-forward ${handle.epoch} → ${toEpoch} over a stale fence`);
    });
    if (ok) handle.epoch = toEpoch;
    return ok;
  }

  async transition(handle: JobHandle, from: string | string[], to: string, detail?: string): Promise<boolean> {
    return this.predicated(handle, from, (current) => {
      this.store.db.prepare('UPDATE index_jobs SET state = ? WHERE repo_id = ? AND job_id = ?').run(to, handle.repoId, handle.jobId);
      this.addEvent(handle.repoId, handle.jobId, current, to, detail ?? null);
    });
  }

  async heartbeat(handle: JobHandle): Promise<boolean> {
    return this.predicated(handle, ACTIVE_STATES, () => {
      this.store.db.prepare('UPDATE index_jobs SET heartbeat_at = ? WHERE repo_id = ? AND job_id = ?')
        .run(nowIso(), handle.repoId, handle.jobId);
    });
  }

  async persistPlannedFiles(handle: JobHandle, paths: string[]): Promise<boolean> {
    for (let i = 0; i < paths.length; i += 2000) {
      const chunk = paths.slice(i, i + 2000);
      const ok = this.store.tx<boolean>(() => {
        const row = this.store.db.prepare(
          `SELECT j.epoch AS epoch, r.writer_epoch AS writer_epoch FROM index_jobs j
           JOIN repos r ON r.repo_id = j.repo_id WHERE j.repo_id = ? AND j.job_id = ?`
        ).get(handle.repoId, handle.jobId);
        if (!row || Number(row.epoch) !== handle.epoch || Number(row.writer_epoch) !== handle.epoch) return false;
        const ins = this.store.db.prepare(
          'INSERT OR REPLACE INTO job_planned_files (repo_id, job_id, seq, file_path) VALUES (?, ?, ?, ?)'
        );
        chunk.forEach((p, k) => ins.run(handle.repoId, handle.jobId, i + k, p));
        return true;
      });
      if (!ok) return false;
    }
    return true;
  }

  async fail(handle: JobHandle, info: { stage: string; message: string; logUri?: string }): Promise<boolean> {
    return this.predicated(handle, ACTIVE_STATES, (current) => {
      const db = this.store.db;
      const t = nowIso();
      db.prepare(
        "UPDATE index_jobs SET state = 'FAILED', error_stage = ?, error_message = ?, log_uri = ?, finished_at = ? WHERE repo_id = ? AND job_id = ?"
      ).run(info.stage, info.message.slice(0, 16_384), info.logUri ?? null, t, handle.repoId, handle.jobId);
      this.addEvent(handle.repoId, handle.jobId, current, 'FAILED', info.stage);
      db.prepare('UPDATE repos SET active_job_id = NULL, updated_at = ? WHERE repo_id = ?').run(t, handle.repoId);
    });
  }

  async commitPoint(handle: JobHandle, opts: { targetSha: string | null; artifactCarried: boolean }): Promise<boolean> {
    return this.predicated(handle, 'PUSH_REGISTRY', (current) => {
      const db = this.store.db;
      const t = nowIso();
      db.prepare(
        `UPDATE repos SET active_job_id = NULL, updated_at = ?,
           head_sha = COALESCE(?, head_sha),
           artifact_policy = CASE WHEN ? = 1 AND artifact_policy = 'optional' THEN 'required' ELSE artifact_policy END
         WHERE repo_id = ?`
      ).run(t, opts.targetSha || null, opts.artifactCarried ? 1 : 0, handle.repoId);
      db.prepare("UPDATE index_jobs SET state = 'DONE', finished_at = ? WHERE repo_id = ? AND job_id = ?")
        .run(t, handle.repoId, handle.jobId);
      this.addEvent(handle.repoId, handle.jobId, current, 'DONE', opts.targetSha ?? null);
    });
  }
}
