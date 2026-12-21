/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * The registry on SQLite (PER-162): repos, receipts, symbol defs/refs, the job
 * ledger with writer_epoch fencing, purge and cross-repo symbol lookup — the
 * same contract the Spanner RegistryStore has, against a real SQLite file.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteRegistryStore } from '../src/registry/sqlite-registry-store';
import { SqliteJobLedger } from '../src/registry/sqlite-job-ledger';
import { HeartbeatRunner, newJobId } from '../src/registry/job-ledger';
import { planDropRepo } from '../src/registry/drop-repo';
import { symbolHash } from '../src/registry/symbol-parser';
import type { RegistryFileBundle } from '../src/registry/registry-store';

const hash = (s: string) => symbolHash(s);
const bundle = (p: string, fp: string, defs: string[], refs: string[] = []): RegistryFileBundle => ({
  path: p,
  fingerprint: fp,
  defs: defs.map((d) => ({ symbolHash: hash(d), symbolNorm: d, symbolFull: `full ${d}`, nodeId: `function:${d}`, kind: 'function' })),
  refs: refs.map((r) => ({ symbolHash: hash(r), symbolNorm: r, symbolFull: `full ${r}`, edgeKind: 'calls', nodeId: `function:${r}`, occCount: 2, firstLine: 7 })),
});

describe('SqliteRegistryStore', () => {
  let dir: string;
  let file: string;
  let store: SqliteRegistryStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-sqlite-reg-'));
    file = path.join(dir, 'nested', 'registry.db');
    store = SqliteRegistryStore.openOrCreate(file);
  });
  afterEach(async () => {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('creates the folder, the file and the schema; reopening keeps the data', async () => {
    expect(fs.existsSync(file)).toBe(true);
    await store.ensureRepo('o/a', { graphDatabase: '/g/a.db', rootPath: '/p/a', languages: ['ts', 'py'] });
    await store.close();
    store = SqliteRegistryStore.openOrCreate(file);
    expect((await store.getRepo('o/a'))?.graph_database).toBe('/g/a.db');
  });

  describe('repos', () => {
    it('stores folder, languages (JSON) and remote; listRepos is newest first', async () => {
      await store.ensureRepo('a', { graphDatabase: '/g/a.db', rootPath: path.join(dir, 'a'), languages: ['ts'], gitRemote: 'o/a', defaultBranch: 'main' });
      await new Promise((r) => setTimeout(r, 5));
      await store.ensureRepo('b', { graphDatabase: '/g/b.db', rootPath: path.join(dir, 'b') });
      const rows = await store.listRepos();
      expect(rows.map((r) => r.repo_id)).toEqual(['b', 'a']);
      expect(rows[1]).toMatchObject({
        repo_id: 'a', git_remote: 'o/a', default_branch: 'main', graph_database: '/g/a.db',
        languages: ['ts'], head_sha: null, artifact_policy: 'optional', writer_epoch: 0, active_job_id: null, root_path: path.join(dir, 'a'),
      });
      expect(rows[0]!.languages).toBeNull();
      expect(Date.parse(rows[0]!.updated_at)).not.toBeNaN();
    });

    it('ensureRepo again updates the pointers but never touches the ledger fields', async () => {
      await store.ensureRepo('a', { graphDatabase: '/g/a.db', rootPath: '/p/a' });
      const ledger = new SqliteJobLedger(store);
      const jobId = newJobId();
      const c = await ledger.claim({ repoId: 'a', jobId, kind: 'index', targetSha: 'abc', artifactCarried: false });
      expect(c.claimed).toBe(true);
      await store.ensureRepo('a', { graphDatabase: '/g/moved.db' });
      const row = (await store.getRepo('a'))!;
      expect(row.graph_database).toBe('/g/moved.db');
      expect(row.root_path).toBe('/p/a'); // not given again: kept
      expect(row.writer_epoch).toBe(1);
      expect(row.active_job_id).toBe(jobId);
    });

    it('findRepoByRoot links a folder back to its repo', async () => {
      await store.ensureRepo('a', { graphDatabase: '/g/a.db', rootPath: path.join(dir, 'proj-a') });
      expect((await store.findRepoByRoot(path.join(dir, 'proj-a')))?.repo_id).toBe('a');
      expect(await store.findRepoByRoot(path.join(dir, 'other'))).toBeNull();
    });

    it('getRepo / getRepoHeadSha answer null for an unknown repo', async () => {
      expect(await store.getRepo('nope')).toBeNull();
      expect(await store.getRepoHeadSha('nope')).toBeNull();
    });
  });

  describe('receipts, symbol_defs and symbol_refs', () => {
    beforeEach(async () => { await store.ensureRepo('a', { graphDatabase: '/g/a.db' }); });

    it('pushFileBundles writes defs, refs and the receipt together', async () => {
      await store.pushFileBundles('a', [bundle('src/x.ts', 'fp1', ['sym.x'], ['sym.y'])], [], undefined);
      expect([...(await store.getRegistryFiles('a'))]).toEqual([['src/x.ts', 'fp1']]);
      expect(await store.countRepoData('a')).toEqual({ files: 1, defs: 1, refs: 1, jobs: 0 });
      const keys = await store.getExistingSymbolKeys('a', ['src/x.ts', 'src/none.ts']);
      expect(keys.defKeys.get('src/x.ts')![0]!.equals(hash('sym.x'))).toBe(true);
      expect(keys.refKeys.get('src/x.ts')).toEqual([{ hash: hash('sym.y'), edgeKind: 'calls' }]);
      expect(keys.defKeys.has('src/none.ts')).toBe(false);
    });

    it('a changed file replaces its old symbols; a removed file loses symbols and receipt', async () => {
      await store.pushFileBundles('a', [bundle('f.ts', 'fp1', ['old.a', 'old.b'], ['r.old']), bundle('g.ts', 'fp1', ['g.a'])], [], undefined);
      await store.pushFileBundles('a', [bundle('f.ts', 'fp2', ['new.a'])], ['g.ts'], undefined);
      expect([...(await store.getRegistryFiles('a'))]).toEqual([['f.ts', 'fp2']]);
      expect(await store.countRepoData('a')).toEqual({ files: 1, defs: 1, refs: 0, jobs: 0 });
      expect((await store.lookupSymbol(hash('old.a'))).defs).toEqual([]);
    });

    it('is idempotent: replaying the same bundle changes nothing', async () => {
      const b = bundle('f.ts', 'fp', ['s.a'], ['s.b']);
      await store.pushFileBundles('a', [b], [], undefined);
      await store.pushFileBundles('a', [b], [], undefined);
      expect(await store.countRepoData('a')).toEqual({ files: 1, defs: 1, refs: 1, jobs: 0 });
    });

    it('a failure inside a file group rolls the whole group back: no receipt without its data', async () => {
      const bad = bundle('boom.ts', 'fp', ['ok.a']);
      (bad.defs[0] as { nodeId: unknown }).nodeId = null; // NOT NULL violation mid-group
      await expect(store.pushFileBundles('a', [bad], [], undefined)).rejects.toThrow();
      expect((await store.getRegistryFiles('a')).size).toBe(0);
      expect((await store.countRepoData('a')).defs).toBe(0);
    });

    it('beforeRequest runs per group and can stop the push (fence seam)', async () => {
      const many = Array.from({ length: 250 }, (_, i) => bundle(`f${i}.ts`, 'fp', [`s.${i}`]));
      let calls = 0;
      await expect(
        store.pushFileBundles('a', many, [], undefined, async () => { if (++calls === 2) throw new Error('self-fence'); })
      ).rejects.toThrow('self-fence');
      expect((await store.getRegistryFiles('a')).size).toBe(100); // first group only, whole
    });

    it('lookupSymbol finds a symbol across repos (the cross-repo link)', async () => {
      await store.ensureRepo('b', { graphDatabase: '/g/b.db' });
      await store.pushFileBundles('a', [bundle('lib.ts', 'fp', ['shared.fn'])], [], undefined);
      await store.pushFileBundles('b', [bundle('use.ts', 'fp', [], ['shared.fn'])], [], undefined);
      const hit = await store.lookupSymbol(hash('shared.fn'));
      expect(hit.defs).toEqual([{ repoId: 'a', filePath: 'lib.ts', symbolNorm: 'shared.fn', nodeId: 'function:shared.fn', kind: 'function' }]);
      expect(hit.refs).toEqual([{ repoId: 'b', filePath: 'use.ts', symbolNorm: 'shared.fn', edgeKind: 'calls', nodeId: 'function:shared.fn', occCount: 2, firstLine: 7 }]);
    });

    it('purgeRepo removes one repo completely and leaves the other', async () => {
      await store.ensureRepo('b', { graphDatabase: '/g/b.db' });
      const ledger = new SqliteJobLedger(store);
      await ledger.claim({ repoId: 'a', jobId: 'j1', kind: 'index', targetSha: 's', artifactCarried: false });
      await ledger.persistPlannedFiles({ repoId: 'a', jobId: 'j1', epoch: 1, ttlMs: 1 }, ['f.ts']);
      await store.pushFileBundles('a', [bundle('f.ts', 'fp', ['a.x'], ['a.y'])], [], undefined);
      await store.pushFileBundles('b', [bundle('f.ts', 'fp', ['b.x'])], [], undefined);
      const seen: string[] = [];
      const out = await store.purgeRepo('a', (t) => seen.push(t));
      expect(out).toEqual({ refs: 1, defs: 1, files: 1, jobs: 1 });
      expect(seen).toEqual(['symbol_refs', 'symbol_defs', 'registry_files', 'index_jobs']);
      expect(await store.getRepo('a')).toBeNull();
      expect(await store.countRepoData('a')).toEqual({ files: 0, defs: 0, refs: 0, jobs: 0 });
      expect(await store.countRepoData('b')).toEqual({ files: 1, defs: 1, refs: 0, jobs: 0 });
      const left = (store.db.prepare('SELECT COUNT(*) AS n FROM job_events').get() as { n: number }).n;
      expect(left).toBe(0);
    });
  });

  describe('job ledger and writer_epoch', () => {
    let ledger: SqliteJobLedger;
    beforeEach(async () => {
      await store.ensureRepo('a', { graphDatabase: '/g/a.db' });
      ledger = new SqliteJobLedger(store, 5_000);
    });
    const claim = (jobId: string, extra: Partial<Parameters<SqliteJobLedger['claim']>[0]> = {}) =>
      ledger.claim({ repoId: 'a', jobId, kind: 'index', targetSha: 'sha1', artifactCarried: false, ...extra });

    it('claim → PUSH_REGISTRY → commit point: epoch 1, head_sha set, writer released, events recorded', async () => {
      const c = await claim('j1');
      if (!c.claimed) throw new Error('not claimed');
      expect(c.handle.epoch).toBe(1);
      expect((await store.getRepo('a'))).toMatchObject({ writer_epoch: 1, active_job_id: 'j1', head_sha: null });
      expect(await ledger.transition(c.handle, 'PENDING', 'PUSH_REGISTRY', 'catalog')).toBe(true);
      expect(await ledger.commitPoint(c.handle, { targetSha: 'sha1', artifactCarried: false })).toBe(true);
      expect(await store.getRepo('a')).toMatchObject({ head_sha: 'sha1', active_job_id: null, writer_epoch: 1 });
      const jobs = await store.listRecentJobs('a');
      expect(jobs[0]).toMatchObject({ job_id: 'j1', state: 'DONE', epoch: 1, kind: 'index', target_sha: 'sha1' });
      expect(jobs[0]!.finished_at).not.toBeNull();
      const ev = await store.getJobEvents('a', 'j1');
      expect(ev.map((e) => [e.seq, e.from_state, e.to_state])).toEqual([[1, null, 'PENDING'], [2, 'PENDING', 'PUSH_REGISTRY'], [3, 'PUSH_REGISTRY', 'DONE']]);
    });

    it('a second writer is refused while the first is alive; the next epoch follows a finished job', async () => {
      const c1 = await claim('j1');
      expect(await claim('j2')).toEqual({ claimed: false, reason: 'writer-active' });
      if (!c1.claimed) throw new Error();
      expect(await ledger.fail(c1.handle, { stage: 'PUSH_REGISTRY', message: 'boom' })).toBe(true);
      const c2 = await claim('j2');
      expect(c2.claimed && c2.handle.epoch).toBe(2);
      expect((await store.listRecentJobs('a')).map((j) => [j.job_id, j.state])).toEqual([['j2', 'PENDING'], ['j1', 'FAILED']]);
    });

    it('adopts its own live claim (ambiguous commit) instead of refusing', async () => {
      const c1 = await claim('j1');
      const again = await claim('j1');
      expect(again).toMatchObject({ claimed: true, adopted: true });
      if (c1.claimed && again.claimed) expect(again.handle.epoch).toBe(c1.handle.epoch);
    });

    it('takes over a stale writer: marks it ABANDONED, hands back its plan, raises the epoch, and fences the zombie', async () => {
      const old = await claim('old');
      if (!old.claimed) throw new Error();
      await ledger.persistPlannedFiles(old.handle, ['a.ts', 'b.ts']);
      store.db.prepare('UPDATE index_jobs SET heartbeat_at = ? WHERE job_id = ?').run(new Date(Date.now() - 60_000).toISOString(), 'old');
      const next = await claim('new');
      expect(next).toMatchObject({ claimed: true, adopted: false, plannedHeal: ['a.ts', 'b.ts'] });
      if (!next.claimed) throw new Error();
      expect(next.handle.epoch).toBe(2);
      const jobs = Object.fromEntries((await store.listRecentJobs('a')).map((j) => [j.job_id, j.state]));
      expect(jobs).toEqual({ old: 'ABANDONED', new: 'PENDING' });
      expect((await store.getJobEvents('a', 'old')).at(-1)).toMatchObject({ to_state: 'ABANDONED' });
      // the zombie's every write bounces
      expect(await ledger.heartbeat(old.handle)).toBe(false);
      expect(await ledger.transition(old.handle, 'PENDING', 'PUSH_REGISTRY')).toBe(false);
      expect(await ledger.persistPlannedFiles(old.handle, ['z.ts'])).toBe(false);
      expect(await ledger.commitPoint(old.handle, { targetSha: 'zombie', artifactCarried: false })).toBe(false);
      expect(await ledger.fail(old.handle, { stage: 'x', message: 'y' })).toBe(false);
      expect((await store.getRepo('a'))).toMatchObject({ head_sha: null, active_job_id: 'new', writer_epoch: 2 });
    });

    it('the epoch fence holds across two connections to the same file (two processes)', async () => {
      const other = SqliteRegistryStore.openOrCreate(file);
      try {
        const c1 = await claim('j1');
        if (!c1.claimed) throw new Error();
        const otherLedger = new SqliteJobLedger(other, 5_000);
        expect(await otherLedger.claim({ repoId: 'a', jobId: 'j2', kind: 'sync', targetSha: null, artifactCarried: false }))
          .toEqual({ claimed: false, reason: 'writer-active' });
        expect(await otherLedger.heartbeat(c1.handle)).toBe(true); // same epoch, any process may beat for it
      } finally {
        await other.close();
      }
    });

    it('transition and commit demand the right state', async () => {
      const c = await claim('j1');
      if (!c.claimed) throw new Error();
      expect(await ledger.commitPoint(c.handle, { targetSha: 's', artifactCarried: false })).toBe(false); // still PENDING
      expect(await ledger.transition(c.handle, 'EXTRACTING', 'PUSH_REGISTRY')).toBe(false);
      expect(await ledger.transition(c.handle, ['PENDING'], 'PUSH_REGISTRY')).toBe(true);
    });

    it('fastForwardEpoch raises the epoch over a stale fence and keeps the handle coherent', async () => {
      const c = await claim('j1');
      if (!c.claimed) throw new Error();
      expect(await ledger.fastForwardEpoch(c.handle, 7)).toBe(true);
      expect(c.handle.epoch).toBe(7);
      expect((await store.getRepo('a'))!.writer_epoch).toBe(7);
      expect(await ledger.heartbeat(c.handle)).toBe(true);
      expect(await ledger.fastForwardEpoch(c.handle, 3)).toBe(true); // never lowers
      expect(c.handle.epoch).toBe(7);
    });

    it('artifact_policy=required refuses a claim without an artifact; an artifact-carrying DONE flips optional→required', async () => {
      const c = await claim('j1', { artifactCarried: true });
      if (!c.claimed) throw new Error();
      await ledger.transition(c.handle, 'PENDING', 'PUSH_REGISTRY');
      await ledger.commitPoint(c.handle, { targetSha: 's', artifactCarried: true });
      expect((await store.getRepo('a'))!.artifact_policy).toBe('required');
      expect(await claim('j2')).toEqual({ claimed: false, reason: 'artifact-required' });
    });

    it('claiming an unregistered repo throws', async () => {
      await expect(ledger.claim({ repoId: 'ghost', jobId: 'j', kind: 'index', targetSha: null, artifactCarried: false })).rejects.toThrow(/not registered/);
    });

    it('HeartbeatRunner works against the sqlite ledger and self-fences after a takeover', async () => {
      const c = await claim('j1');
      if (!c.claimed) throw new Error();
      const beat = new HeartbeatRunner(ledger, c.handle);
      expect(() => beat.assertLive()).not.toThrow();
      store.db.prepare('UPDATE index_jobs SET heartbeat_at = ? WHERE job_id = ?').run(new Date(Date.now() - 60_000).toISOString(), 'j1');
      await claim('j2');
      expect(await ledger.heartbeat(c.handle)).toBe(false);
    });
  });

  it('planDropRepo (shared with the Spanner path) reads the sqlite registry, and a fresh heartbeat blocks the drop', async () => {
    await store.ensureRepo('a', { graphDatabase: '/g/a.db' });
    const ledger = new SqliteJobLedger(store);
    await ledger.claim({ repoId: 'a', jobId: 'j1', kind: 'index', targetSha: 's', artifactCarried: false });
    const plan = await planDropRepo(store, 'a');
    expect(plan).toMatchObject({ repoRowExists: true, graphDatabase: '/g/a.db', counts: { jobs: 1 } });
    expect(plan.liveWriter).toMatchObject({ jobId: 'j1', state: 'PENDING' });
    expect((await planDropRepo(store, 'ghost')).repoRowExists).toBe(false);
  });

  it('refuses a path whose existing target is not a regular file', () => {
    expect(() => SqliteRegistryStore.openOrCreate(dir)).toThrow(/not a regular file/);
  });
});
