/**
 * Two processes creating the registry at the same moment (PER-176): neither may
 * see a half-written schema, nor take a just-created file for a dangling link.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createDatabase } from '../src/db/sqlite-adapter';
import { assertSqlitePathResolvesLocally } from '../src/db/connection-profile';
import { SqliteRegistryStore } from '../src/registry/sqlite-registry-store';

describe('registry created by two processes at once', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('writes the schema all or nothing, so no other process sees part of it', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-registry-race-'));
    const file = path.join(dir, 'registry.db');
    // Makes the schema script fail halfway: CREATE INDEX on a view is an error.
    const { db } = createDatabase(file);
    db.exec('CREATE VIEW symbol_refs AS SELECT 1 AS symbol_hash');
    db.close();

    expect(() => SqliteRegistryStore.openOrCreate(file)).toThrow(/cannot be read/);

    const after = createDatabase(file).db;
    try {
      expect(after.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([]);
    } finally {
      after.close();
    }
  });

  it('accepts a file that appears between the realpath and the lstat', () => {
    const file = path.resolve('registry.db');
    let created = false;
    expect(() =>
      assertSqlitePathResolvesLocally(file, {
        realpath: (p) => {
          if (p === file && !created) {
            created = true; // the other process creates it right after this miss
            throw new Error('ENOENT');
          }
          return p;
        },
        lstat: () => ({}),
        stat: () => ({ isFile: () => true }),
      })
    ).not.toThrow();
  });
});
