/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * PER-162 review fixes: the project FOLDER is the identity of a registry repo
 * (no overwrites between projects), a refused job changes nothing, and a
 * foreign or broken registry file is reported, not clobbered.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';
import { SqliteRegistryStore } from '../src/registry/sqlite-registry-store';
import { SqliteJobLedger } from '../src/registry/sqlite-job-ledger';
import { deriveSqliteRepoId, recordProjectInSqliteRegistry, validateRepoId } from '../src/registry/sqlite-registry-sync';
import { gitOriginSlug } from '../src/db/attach-resolver';

const { DatabaseSync } = createRequire(__filename)('node:sqlite');

describe('sqlite registry: repo identity, refused jobs, foreign files', () => {
  let dir: string;
  let store: SqliteRegistryStore;
  const proj = (...p: string[]) => {
    const d = path.join(dir, ...p);
    fs.mkdirSync(d, { recursive: true });
    return d;
  };
  const withOrigin = (d: string, url: string) => {
    fs.mkdirSync(path.join(d, '.git'), { recursive: true });
    fs.writeFileSync(path.join(d, '.git', 'config'), `[remote "origin"]\n\turl = ${url}\n`);
  };
  const env = {} as NodeJS.ProcessEnv;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-sqlite-sync-'));
    store = SqliteRegistryStore.openOrCreate(path.join(dir, 'reg', 'registry.db'));
  });
  afterEach(async () => {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const register = async (root: string, id: string) =>
    store.createRepoIfMissing(id, { graphDatabase: path.join(root, '.spannercg', 'spannercg.db'), rootPath: root });

  describe('the folder is the identity', () => {
    it('two folders with the same name get different ids; each keeps its own', async () => {
      const a = proj('x', 'app');
      const b = proj('y', 'app');
      const idA = await deriveSqliteRepoId(store, a, env);
      expect(idA).toBe('app');
      await register(a, idA);
      const idB = await deriveSqliteRepoId(store, b, env);
      expect(idB).toMatch(/^app-[0-9a-f]{8}$/);
      await register(b, idB);
      expect((await store.listRepos()).map((r) => r.repo_id).sort()).toEqual([idA, idB].sort());
      // asked again, each folder gets its own id back
      expect(await deriveSqliteRepoId(store, a, env)).toBe(idA);
      expect(await deriveSqliteRepoId(store, b, env)).toBe(idB);
    });

    it('two clones of the same origin do not overwrite each other', async () => {
      const a = proj('c1');
      const b = proj('c2');
      withOrigin(a, 'git@github.com:acme/widget.git');
      withOrigin(b, 'https://github.com/acme/widget.git?x=1#frag');
      expect(gitOriginSlug(b)).toBe('acme/widget'); // ?/# cut from the origin
      const idA = await deriveSqliteRepoId(store, a, env);
      expect(idA).toBe('acme/widget');
      await register(a, idA);
      const idB = await deriveSqliteRepoId(store, b, env);
      expect(idB).toMatch(/^acme\/widget-[0-9a-f]{8}$/);
    });

    it('a committed repoId used by two folders is split the same way', async () => {
      const a = proj('k1');
      const b = proj('k2');
      for (const d of [a, b]) fs.writeFileSync(path.join(d, 'spannercg.json'), JSON.stringify({ repoId: 'shared-id' }));
      await register(a, await deriveSqliteRepoId(store, a, env));
      expect(await deriveSqliteRepoId(store, b, env)).toMatch(/^shared-id-[0-9a-f]{8}$/);
    });

    it('a moved folder (old one gone) keeps its id; the old folder still alive does not', async () => {
      const old = proj('before', 'app');
      await register(old, 'app');
      const moved = proj('after', 'app');
      expect(await deriveSqliteRepoId(store, moved, env)).toMatch(/^app-[0-9a-f]{8}$/); // old still exists
      fs.rmSync(old, { recursive: true, force: true });
      expect(await deriveSqliteRepoId(store, moved, env)).toBe('app'); // old is gone: it moved
    });

    it('the explicit SPANNERCG_REGISTRY_REPO_ID always wins; control characters are refused', async () => {
      const a = proj('p');
      expect(await deriveSqliteRepoId(store, a, { SPANNERCG_REGISTRY_REPO_ID: 'pinned' } as NodeJS.ProcessEnv)).toBe('pinned');
      expect(() => validateRepoId('bad\u001b[31mid', 'x')).toThrow(/control characters/);
      expect(() => validateRepoId('a'.repeat(201), 'x')).toThrow(/control characters|200/);
      fs.writeFileSync(path.join(a, 'spannercg.json'), JSON.stringify({ repoId: 'evil\u001b]0;pwn\u0007' }));
      await expect(deriveSqliteRepoId(store, a, env)).rejects.toThrow(/Invalid repoId/);
    });
  });

  describe('a refused job changes nothing', () => {
    it('createRepoIfMissing never touches an existing repo', async () => {
      await store.createRepoIfMissing('r', { graphDatabase: '/g/one.db', rootPath: '/p/one' });
      expect(await store.createRepoIfMissing('r', { graphDatabase: '/g/two.db', rootPath: '/p/two' })).toBe(false);
      expect(await store.getRepo('r')).toMatchObject({ graph_database: '/g/one.db', root_path: '/p/one' });
    });

    it('recordProject with a live writer on the repo throws and leaves folder and graph as they were', async () => {
      const registryPath = store.registryPath;
      const root = proj('live');
      await store.createRepoIfMissing('live', { graphDatabase: 'OLD-GRAPH', rootPath: root, languages: ['ts'] });
      const other = await new SqliteJobLedger(store).claim({ repoId: 'live', jobId: 'other', kind: 'index', targetSha: 's', artifactCarried: false });
      expect(other.claimed).toBe(true);
      await expect(recordProjectInSqliteRegistry({
        registryPath, projectRoot: root, graphDatabase: 'NEW-GRAPH', raw: {} as never, queries: {} as never, languages: ['py'], kind: 'sync',
      })).rejects.toThrow(/writer-active|another indexing run/);
      expect(await store.getRepo('live')).toMatchObject({ graph_database: 'OLD-GRAPH', root_path: root, languages: ['ts'], active_job_id: 'other', writer_epoch: 1 });
      expect((await store.listRecentJobs('live')).map((j) => j.job_id)).toEqual(['other']);
    });
  });

  describe('two projects fighting for one id', () => {
    it('after the claim, a row that became another existing folder\'s is given back and the id derived again', async () => {
      const gone = path.join(dir, 'gone', 'app'); // never created: that project moved
      const n = proj('n', 'app');
      const m = proj('m', 'app');
      await store.createRepoIfMissing('app', { graphDatabase: 'g', rootPath: gone });
      const realClaim = SqliteJobLedger.prototype.claim;
      let first = true;
      const spy = vi.spyOn(SqliteJobLedger.prototype, 'claim').mockImplementation(async function (this: SqliteJobLedger, o) {
        if (first) {
          first = false;
          // meanwhile another folder (n) took the id of the moved project
          store.db.prepare('UPDATE repos SET root_path = ? WHERE repo_id = ?').run(n, 'app');
        }
        return realClaim.call(this, o);
      });
      try {
        // stub raw/queries: the push fails after the claim; the repo bookkeeping is what we look at
        await expect(recordProjectInSqliteRegistry({
          registryPath: store.registryPath, projectRoot: m, graphDatabase: 'M-GRAPH', raw: {} as never, queries: {} as never, languages: [], kind: 'index',
        })).rejects.toThrow();
      } finally {
        spy.mockRestore();
      }
      const rows = await store.listRepos();
      expect(rows.find((r) => r.repo_id === 'app')).toMatchObject({ root_path: n, graph_database: 'g' }); // n kept it, untouched
      const mine = rows.find((r) => r.root_path === m)!;
      expect(mine.repo_id).toMatch(/^app-[0-9a-f]{8}$/);
      const jobs = Object.fromEntries((await store.listRecentJobs('app')).map((j) => [j.job_id.slice(0, 4), j.state]));
      expect(Object.values(jobs)).toEqual(['FAILED']); // the first job on 'app' was closed, not left holding the writer slot
      expect((await store.getRepo('app'))!.active_job_id).toBeNull();
    });
  });

  describe('foreign and broken registry files', () => {
    it('a busy registry (another process writing) still opens and lists; a busy first open says "busy", not "delete it"', async () => {
      await store.createRepoIfMissing('r', { graphDatabase: 'g', rootPath: dir });
      const file = store.registryPath;
      const writer = new DatabaseSync(file);
      writer.exec('PRAGMA busy_timeout = 1; BEGIN IMMEDIATE');
      try {
        const reader = SqliteRegistryStore.openOrCreate(file); // stamped: no write lock needed
        expect((await reader.listRepos()).map((r) => r.repo_id)).toEqual(['r']);
        await reader.close();
        // an UNSTAMPED legacy registry needs the write lock: busy message, no advice to delete
        const legacy = path.join(dir, 'legacy.db');
        (await SqliteRegistryStore.openOrCreate(legacy).close());
        const l = new DatabaseSync(legacy);
        l.exec('PRAGMA application_id = 0'); // a registry from before the stamp existed
        l.exec('PRAGMA busy_timeout = 1; BEGIN IMMEDIATE');
        let msg = '';
        const t0 = Date.now();
        try { SqliteRegistryStore.openOrCreate(legacy); } catch (e) { msg = (e as Error).message; }
        l.exec('ROLLBACK');
        l.close();
        expect(msg).toMatch(/busy/);
        expect(msg).not.toMatch(/delete it and run/);
        expect(Date.now() - t0).toBeLessThan(25_000);
      } finally {
        writer.exec('ROLLBACK');
        writer.close();
      }
    }, 30000);

    it('another program\'s SQLite file is refused untouched (no WAL, no tables added)', async () => {
      const foreign = path.join(dir, 'foreign.db');
      const db = new DatabaseSync(foreign);
      db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes (body) VALUES (\'keep me\');');
      db.close();
      const before = fs.readFileSync(foreign);
      expect(() => SqliteRegistryStore.openOrCreate(foreign)).toThrow(/not a SpannerCG registry/);
      expect(fs.readFileSync(foreign).equals(before)).toBe(true);
      expect(fs.existsSync(foreign + '-wal')).toBe(false);
    });

    it('a corrupt file gives a clear message with the path and the way out', () => {
      const bad = path.join(dir, 'bad.db');
      fs.writeFileSync(bad, 'this is not a database, just text that is long enough to look like a header '.repeat(80));
      expect(() => SqliteRegistryStore.openOrCreate(bad)).toThrow(new RegExp(`${bad.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}.*delete it and run`, 's'));
    });

    it('a registry written before the stamp existed still opens and gets stamped', async () => {
      const file = store.registryPath;
      await store.close();
      const db = new DatabaseSync(file);
      db.exec('PRAGMA application_id = 0');
      db.close();
      store = SqliteRegistryStore.openOrCreate(file);
      const db2 = new DatabaseSync(file, { readOnly: true });
      expect((db2.prepare('PRAGMA application_id').get() as { application_id: number }).application_id).toBe(0x53504347);
      db2.close();
    });
  });
});
