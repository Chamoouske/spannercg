/**
 * close() while a sync is in flight must not pull the database from under it
 * (PER-175): the sync finishes, then the database and the file lock are released.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { __emitWatchEventForTests } from '../src/sync/watcher';

describe('close() during a sync', () => {
  let dir: string;
  const lockFile = () => path.join(dir, '.spannercg', 'spannercg.lock');
  const addSource = () =>
    fs.writeFileSync(path.join(dir, 'src', 'added.ts'), 'export function addedLate() { return 1; }');
  const open = async () => {
    const cg = CodeGraph.initSync(dir, { config: { include: ['**/*.ts'], exclude: [] } });
    await cg.indexAll();
    return cg;
  };
  const indexed = async () => {
    const cg = await CodeGraph.open(dir);
    try {
      return (await cg.searchNodes('addedLate')).length > 0;
    } finally {
      await cg.close();
    }
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-close-sync-'));
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export const x = 1;');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('lets an in-flight sync finish before closing the database', async () => {
    const cg = await open();
    addSource();
    const sync = cg.sync().then(() => null, (err: Error) => err.message);
    const closed = cg.close();

    expect(await sync).toBeNull();
    await closed;
    expect(fs.existsSync(lockFile())).toBe(false);
    expect(await indexed()).toBe(true);
  });

  it('does the same for a sync started by the watcher, and does not start another', async () => {
    const cg = await open();
    const errors: string[] = [];
    let completed = 0;
    cg.watch({
      debounceMs: 20,
      inertForTests: true,
      onSyncComplete: () => { completed++; },
      onSyncError: (err) => { errors.push(err.message); },
    });
    addSource();
    __emitWatchEventForTests(dir, 'src/added.ts');
    while (!cg.isIndexing()) await new Promise((r) => setTimeout(r, 1));

    await cg.close();
    // Let the watcher's own continuation run.
    await new Promise((r) => setTimeout(r, 100));

    expect(errors).toEqual([]);
    expect(completed).toBe(1);
    expect(cg.isWatching()).toBe(false);
    expect(fs.existsSync(lockFile())).toBe(false);
    expect(await indexed()).toBe(true);
  });

  it('lets an in-flight indexAll finish too', async () => {
    const cg = await open();
    addSource();
    const run = cg.indexAll().then((r) => r.success, () => false);
    const closed = cg.close();

    expect(await run).toBe(true);
    await closed;
    expect(await indexed()).toBe(true);
  });

  it('closes immediately when nothing is running, and twice is harmless', async () => {
    const cg = await open();
    const first = cg.close();
    await expect(cg.sync()).rejects.toThrow();
    await first;
    await cg.close();
  });

  it('uninitialize() during a sync still removes the data directory', async () => {
    const cg = await open();
    addSource();
    const sync = cg.sync().catch(() => undefined);
    cg.uninitialize();
    await sync;
    expect(fs.existsSync(path.join(dir, '.spannercg'))).toBe(false);
  });
});
