/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * SqliteRegistryStore — the registry on a local SQLite file (PER-162), with
 * the same public contract as the Spanner `RegistryStore`: repos, receipts
 * (`registry_files`), symbol defs/refs and the job ledger tables. Differences
 * are mechanical: arrays are JSON text, timestamps are ISO strings from
 * `now()` (no commit timestamps), BYTES are BLOBs. Extra: `repos.root_path`
 * links each repo to its project folder (and so to its per-project graph).
 *
 * Every multi-row write is one `BEGIN IMMEDIATE` transaction, so a receipt
 * never exists without its data and the job ledger's epoch fencing is
 * race-free across processes (SQLite serializes writers).
 */
import * as fs from 'fs';
import * as path from 'path';
import { createDatabase, type SqliteDatabase } from '../db/sqlite-adapter';
import { assertSqlitePathResolvesLocally } from '../db/connection-profile';
import type {
  RegistryFileBundle,
  RegistryJobEventRow,
  RegistryJobRow,
  RegistryRepoRow,
  SymbolLookup,
} from './registry-store';

export interface SqliteRegistryRepoRow extends RegistryRepoRow {
  /** Project folder this repo was registered from (null for legacy rows). */
  root_path: string | null;
}

/** The slice of the registry that push/drop/portal code needs — implemented by
 *  both the Spanner `RegistryStore` and `SqliteRegistryStore`. */
export interface RegistryStoreLike {
  ensureRepo(repoId: string, info: { graphDatabase: string; gitRemote?: string; defaultBranch?: string; rootPath?: string; languages?: string[] }): Promise<void>;
  getRepoHeadSha(repoId: string): Promise<string | null>;
  listRepos(): Promise<RegistryRepoRow[]>;
  listRecentJobs(repoId: string, limit?: number): Promise<RegistryJobRow[]>;
  getJobEvents(repoId: string, jobId: string): Promise<RegistryJobEventRow[]>;
  getRegistryFiles(repoId: string): Promise<Map<string, string>>;
  getExistingSymbolKeys(repoId: string, paths: string[]): Promise<{
    defKeys: Map<string, Buffer[]>;
    refKeys: Map<string, Array<{ hash: Buffer; edgeKind: string }>>;
  }>;
  pushFileBundles(repoId: string, bundles: RegistryFileBundle[], removed: string[], existing: unknown, beforeRequest?: () => Promise<void>): Promise<void>;
  purgeRepo(repoId: string, onProgress?: (table: string, deleted: number) => void): Promise<{ refs: number; defs: number; files: number; jobs: number }>;
  getRepo(repoId: string): Promise<RegistryRepoRow | null>;
  countRepoData(repoId: string): Promise<{ files: number; defs: number; refs: number; jobs: number }>;
  close(): Promise<void>;
}

const PENDING_RECEIPT = '__pending__';
/** Files per transaction in a push: bounds the write lock without losing the
 *  per-file atomic unit (each file is still all-or-nothing). */
const FILES_PER_TX = 100;

/** SQLite `application_id` stamped on registry files ('SPCG'). */
const REGISTRY_APPLICATION_ID = 0x53504347;

export class RegistryFileError extends Error {}
export class RegistryBusyError extends RegistryFileError {}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** true = already stamped as a registry (nothing to write on open). */
function checkIsRegistryFile(registryPath: string, db: SqliteDatabase): boolean {
  const appId = Number(db.pragma('application_id', { simple: true }) ?? 0);
  if (appId === REGISTRY_APPLICATION_ID) return true;
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name);
  if (tables.length === 0) return false; // new, empty file
  // Registries written before the stamp existed: same tables, no id yet.
  if (appId === 0 && tables.includes('repos') && tables.includes('index_jobs') && tables.includes('registry_files')) return false;
  throw new RegistryFileError(
    `${registryPath} is a SQLite file that is not a SpannerCG registry (it was left untouched). ` +
    'Point SPANNERCG_SQLITE_REGISTRY at another path, or move that file away.'
  );
}

export function getSqliteRegistrySchemaSql(): string {
  return fs.readFileSync(path.join(__dirname, 'schema.registry.sqlite.sql'), 'utf8');
}

const nowIso = (): string => new Date().toISOString();

export class SqliteRegistryStore {
  private constructor(
    readonly registryPath: string,
    readonly db: SqliteDatabase
  ) {}

  /** Open (creating the file, its folder and the schema when missing). The
   *  path is re-checked against what it really resolves to (links to UNC or
   *  device targets are refused). */
  static openOrCreate(registryPath: string): SqliteRegistryStore {
    assertSqlitePathResolvesLocally(registryPath);
    fs.mkdirSync(path.dirname(registryPath), { recursive: true });
    // Two processes creating the same registry at once deadlock-avoid: SQLite
    // answers BUSY at once (no busy_timeout wait) when both hold a read lock and
    // want to write. Retry the whole open with a jittered pause.
    const deadline = Date.now() + 15_000;
    for (;;) {
      try {
        return SqliteRegistryStore.openOnce(registryPath);
      } catch (err) {
        if (!(err instanceof RegistryBusyError) || Date.now() > deadline) throw err;
        sleepSync(40 + Math.floor(Math.random() * 160));
      }
    }
  }

  private static openOnce(registryPath: string): SqliteRegistryStore {
    const { db } = createDatabase(registryPath);
    try {
      db.pragma('busy_timeout = 5000'); // first: see src/db/index.ts
      // Validate BEFORE any write (WAL switches the file's header): a SQLite
      // file that belongs to another program must stay untouched.
      const stamped = checkIsRegistryFile(registryPath, db);
      db.pragma('synchronous = NORMAL');
      db.pragma('foreign_keys = ON');
      // A registry that already carries the stamp is set up (WAL, schema): opening
      // it takes NO write lock, so read-only commands (`repos`, `status`) work
      // while another process is writing.
      if (!stamped) {
        db.pragma('journal_mode = WAL');
        // One transaction: another process must never see only some of the
        // tables, or it takes the file for somebody else's and refuses it.
        // A failure rolls back when the connection closes.
        db.exec('BEGIN IMMEDIATE');
        db.exec(getSqliteRegistrySchemaSql());
        db.pragma(`application_id = ${REGISTRY_APPLICATION_ID}`);
        db.exec('COMMIT');
      }
    } catch (err) {
      try { db.close(); } catch { /* ignore */ }
      if (err instanceof RegistryFileError) throw err;
      const detail = err instanceof Error ? err.message : String(err);
      if (/database is locked|SQLITE_BUSY|busy/i.test(detail)) {
        throw new RegistryBusyError(
          `The registry file ${registryPath} is busy: another SpannerCG process is writing to it. Wait a moment and run the command again (the file is fine; do not delete it).`
        );
      }
      throw new RegistryFileError(
        `The registry file ${registryPath} cannot be read as a SpannerCG registry (${err instanceof Error ? err.message : String(err)}). ` +
        'If it is damaged, delete it and run `spannercg index` in each project to rebuild it.'
      );
    }
    return new SqliteRegistryStore(registryPath, db);
  }

  async close(): Promise<void> {
    if (this.db.open) this.db.close();
  }

  /** Delete the registry file (and WAL side files). */
  async dropDatabase(): Promise<void> {
    await this.close();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(this.registryPath + suffix, { force: true });
  }

  /** Run `fn` inside BEGIN IMMEDIATE … COMMIT (ROLLBACK on throw). `fn` must
   *  be synchronous: the write lock is never held across an await. */
  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw err;
    }
  }

  // ── repos ───────────────────────────────────────────────────────────────

  async ensureRepo(
    repoId: string,
    info: { graphDatabase: string; gitRemote?: string; defaultBranch?: string; rootPath?: string; languages?: string[] }
  ): Promise<void> {
    this.tx(() => {
      const exists = this.db.prepare('SELECT 1 AS x FROM repos WHERE repo_id = ?').get(repoId);
      const langs = info.languages ? JSON.stringify(info.languages) : null;
      if (!exists) {
        this.db.prepare(
          `INSERT INTO repos (repo_id, git_remote, default_branch, graph_database, root_path, languages, writer_epoch, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?)`
        ).run(repoId, info.gitRemote ?? null, info.defaultBranch ?? null, info.graphDatabase, info.rootPath ?? null, langs, nowIso());
        return;
      }
      // Never touches writer_epoch / active_job_id / head_sha (ledger-owned).
      this.db.prepare(
        `UPDATE repos SET graph_database = ?,
           root_path = COALESCE(?, root_path),
           languages = COALESCE(?, languages),
           git_remote = COALESCE(?, git_remote),
           default_branch = COALESCE(?, default_branch),
           updated_at = ? WHERE repo_id = ?`
      ).run(info.graphDatabase, info.rootPath ?? null, langs, info.gitRemote ?? null, info.defaultBranch ?? null, nowIso(), repoId);
    });
  }

  /** Create the repos row only when it is missing; an existing repo is never
   *  touched (a job that is refused must not have changed the repo). */
  async createRepoIfMissing(
    repoId: string,
    info: { graphDatabase: string; gitRemote?: string; defaultBranch?: string; rootPath?: string; languages?: string[] }
  ): Promise<boolean> {
    return this.tx(() => this.createRepoIfMissingSync(repoId, info));
  }

  /** Same, for use INSIDE a `tx` (so a choice made in the transaction and the
   *  row that records it cannot be separated by another process). */
  createRepoIfMissingSync(
    repoId: string,
    info: { graphDatabase: string; gitRemote?: string; defaultBranch?: string; rootPath?: string; languages?: string[] }
  ): boolean {
    {
      if (this.db.prepare('SELECT 1 AS x FROM repos WHERE repo_id = ?').get(repoId)) return false;
      this.db.prepare(
        `INSERT INTO repos (repo_id, git_remote, default_branch, graph_database, root_path, languages, writer_epoch, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?)`
      ).run(repoId, info.gitRemote ?? null, info.defaultBranch ?? null, info.graphDatabase, info.rootPath ?? null,
        info.languages ? JSON.stringify(info.languages) : null, nowIso());
      return true;
    }
  }

  private toRepoRow(r: any): SqliteRegistryRepoRow {
    return {
      repo_id: r.repo_id,
      git_remote: r.git_remote ?? null,
      default_branch: r.default_branch ?? null,
      graph_database: r.graph_database,
      root_path: r.root_path ?? null,
      languages: r.languages ? (JSON.parse(r.languages) as string[]) : null,
      head_sha: r.head_sha ?? null,
      extractor_version: r.extractor_version ?? null,
      artifact_policy: r.artifact_policy,
      writer_epoch: Number(r.writer_epoch),
      active_job_id: r.active_job_id ?? null,
      updated_at: r.updated_at,
    };
  }

  async getRepoHeadSha(repoId: string): Promise<string | null> {
    return (this.db.prepare('SELECT head_sha FROM repos WHERE repo_id = ?').get(repoId)?.head_sha as string | null) ?? null;
  }

  async listRepos(): Promise<SqliteRegistryRepoRow[]> {
    return this.db.prepare('SELECT * FROM repos ORDER BY updated_at DESC, repo_id ASC').all().map((r) => this.toRepoRow(r));
  }

  async getRepo(repoId: string): Promise<SqliteRegistryRepoRow | null> {
    return this.getRepoSync(repoId);
  }

  getRepoSync(repoId: string): SqliteRegistryRepoRow | null {
    const r = this.db.prepare('SELECT * FROM repos WHERE repo_id = ?').get(repoId);
    return r ? this.toRepoRow(r) : null;
  }

  /** The repo registered from this project folder, if any. */
  async findRepoByRoot(rootPath: string): Promise<SqliteRegistryRepoRow | null> {
    return this.findRepoByRootSync(rootPath);
  }

  findRepoByRootSync(rootPath: string): SqliteRegistryRepoRow | null {
    const key = normalizeRoot(rootPath);
    for (const r of this.db.prepare('SELECT * FROM repos').all().map((x) => this.toRepoRow(x))) {
      if (r.root_path && normalizeRoot(r.root_path) === key) return r;
    }
    return null;
  }

  // ── jobs (portal reads) ─────────────────────────────────────────────────

  async listRecentJobs(repoId: string, limit = 20): Promise<RegistryJobRow[]> {
    return this.db.prepare(
      `SELECT job_id, epoch, kind, target_sha, corpus_hash, state, stage_detail, artifact_uri,
              error_stage, error_message, worker, heartbeat_at, created_at, finished_at
       FROM index_jobs WHERE repo_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`
    ).all(repoId, limit).map((r) => ({ ...r, epoch: Number(r.epoch) })) as RegistryJobRow[];
  }

  async getJobEvents(repoId: string, jobId: string): Promise<RegistryJobEventRow[]> {
    return this.db.prepare(
      'SELECT seq, at_time, from_state, to_state, detail FROM job_events WHERE repo_id = ? AND job_id = ? ORDER BY seq ASC'
    ).all(repoId, jobId).map((r) => ({ ...r, seq: Number(r.seq) })) as RegistryJobEventRow[];
  }

  // ── receipts + symbols ──────────────────────────────────────────────────

  async getRegistryFiles(repoId: string): Promise<Map<string, string>> {
    const rows = this.db.prepare('SELECT file_path, fingerprint FROM registry_files WHERE repo_id = ?').all(repoId);
    return new Map(rows.map((r) => [r.file_path as string, r.fingerprint as string]));
  }

  async getExistingSymbolKeys(repoId: string, paths: string[]): Promise<{
    defKeys: Map<string, Buffer[]>;
    refKeys: Map<string, Array<{ hash: Buffer; edgeKind: string }>>;
  }> {
    const defKeys = new Map<string, Buffer[]>();
    const refKeys = new Map<string, Array<{ hash: Buffer; edgeKind: string }>>();
    const defs = this.db.prepare('SELECT symbol_hash FROM symbol_defs WHERE repo_id = ? AND file_path = ?');
    const refs = this.db.prepare('SELECT symbol_hash, edge_kind FROM symbol_refs WHERE repo_id = ? AND file_path = ?');
    for (const p of paths) {
      const d = defs.all(repoId, p).map((r) => Buffer.from(r.symbol_hash as Uint8Array));
      if (d.length) defKeys.set(p, d);
      const f = refs.all(repoId, p).map((r) => ({ hash: Buffer.from(r.symbol_hash as Uint8Array), edgeKind: r.edge_kind as string }));
      if (f.length) refKeys.set(p, f);
    }
    return { defKeys, refKeys };
  }

  /**
   * One atomic unit per file: stale rows deleted, new defs/refs upserted,
   * receipt written LAST. Files are grouped FILES_PER_TX per transaction;
   * `beforeRequest` (the fence/liveness hook) runs before every group, so a
   * fenced worker stops between groups. `removed` files lose symbols + receipt.
   */
  async pushFileBundles(
    repoId: string,
    bundles: RegistryFileBundle[],
    removed: string[],
    _existing?: unknown,
    beforeRequest?: () => Promise<void>
  ): Promise<void> {
    const delDefs = this.db.prepare('DELETE FROM symbol_defs WHERE repo_id = ? AND file_path = ?');
    const delRefs = this.db.prepare('DELETE FROM symbol_refs WHERE repo_id = ? AND file_path = ?');
    const delReceipt = this.db.prepare('DELETE FROM registry_files WHERE repo_id = ? AND file_path = ?');
    const insDef = this.db.prepare(
      `INSERT OR REPLACE INTO symbol_defs (repo_id, file_path, symbol_hash, symbol_norm, symbol_full, node_id, kind)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    const insRef = this.db.prepare(
      `INSERT OR REPLACE INTO symbol_refs (repo_id, file_path, symbol_hash, edge_kind, symbol_norm, symbol_full, node_id, occ_count, first_line)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const upReceipt = this.db.prepare('INSERT OR REPLACE INTO registry_files (repo_id, file_path, fingerprint) VALUES (?, ?, ?)');

    for (let i = 0; i < removed.length; i += FILES_PER_TX) {
      if (beforeRequest) await beforeRequest();
      const chunk = removed.slice(i, i + FILES_PER_TX);
      this.tx(() => {
        for (const p of chunk) { delDefs.run(repoId, p); delRefs.run(repoId, p); delReceipt.run(repoId, p); }
      });
    }
    for (let i = 0; i < bundles.length; i += FILES_PER_TX) {
      if (beforeRequest) await beforeRequest();
      const chunk = bundles.slice(i, i + FILES_PER_TX);
      this.tx(() => {
        for (const b of chunk) {
          delDefs.run(repoId, b.path);
          delRefs.run(repoId, b.path);
          for (const d of b.defs) insDef.run(repoId, b.path, d.symbolHash, d.symbolNorm, d.symbolFull, d.nodeId, d.kind);
          for (const r of b.refs) insRef.run(repoId, b.path, r.symbolHash, r.edgeKind, r.symbolNorm, r.symbolFull, r.nodeId, r.occCount, r.firstLine);
          upReceipt.run(repoId, b.path, b.fingerprint); // receipt last
        }
      });
    }
  }

  // ── drop / counts / lookup ──────────────────────────────────────────────

  /** Registry rows of a repo, children first and the repos row last; each
   *  table is its own transaction so a huge repo never holds one giant lock. */
  async purgeRepo(
    repoId: string,
    onProgress?: (table: string, deleted: number) => void
  ): Promise<{ refs: number; defs: number; files: number; jobs: number }> {
    const del = (table: string): number => {
      const n = Number(this.tx(() => this.db.prepare(`DELETE FROM ${table} WHERE repo_id = ?`).run(repoId).changes));
      onProgress?.(table, n);
      return n;
    };
    const refs = del('symbol_refs');
    const defs = del('symbol_defs');
    const files = del('registry_files');
    const jobs = Number(this.db.prepare('SELECT COUNT(*) AS n FROM index_jobs WHERE repo_id = ?').get(repoId).n);
    this.tx(() => {
      this.db.prepare('DELETE FROM job_events WHERE repo_id = ?').run(repoId);
      this.db.prepare('DELETE FROM job_planned_files WHERE repo_id = ?').run(repoId);
      this.db.prepare('DELETE FROM index_jobs WHERE repo_id = ?').run(repoId);
      this.db.prepare('DELETE FROM repos WHERE repo_id = ?').run(repoId);
    });
    onProgress?.('index_jobs', jobs);
    return { refs, defs, files, jobs };
  }

  async countRepoData(repoId: string): Promise<{ files: number; defs: number; refs: number; jobs: number }> {
    const one = (table: string): number =>
      Number(this.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE repo_id = ?`).get(repoId).n);
    return { files: one('registry_files'), defs: one('symbol_defs'), refs: one('symbol_refs'), jobs: one('index_jobs') };
  }

  async lookupSymbol(symbolHash: Buffer): Promise<SymbolLookup> {
    const defs = this.db.prepare(
      'SELECT repo_id, file_path, symbol_norm, node_id, kind FROM symbol_defs WHERE symbol_hash = ?'
    ).all(symbolHash);
    const refs = this.db.prepare(
      'SELECT repo_id, file_path, symbol_norm, edge_kind, node_id, occ_count, first_line FROM symbol_refs WHERE symbol_hash = ?'
    ).all(symbolHash);
    return {
      defs: defs.map((d) => ({ repoId: d.repo_id, filePath: d.file_path, symbolNorm: d.symbol_norm, nodeId: d.node_id, kind: d.kind ?? null })),
      refs: refs.map((r) => ({
        repoId: r.repo_id, filePath: r.file_path, symbolNorm: r.symbol_norm, edgeKind: r.edge_kind, nodeId: r.node_id,
        occCount: Number(r.occ_count), firstLine: r.first_line === null ? null : Number(r.first_line),
      })),
    };
  }
}

export { PENDING_RECEIPT as SQLITE_PENDING_RECEIPT_FINGERPRINT };

function normalizeRoot(p: string): string {
  const n = path.resolve(p);
  return process.platform === 'win32' ? n.toLowerCase() : n;
}
