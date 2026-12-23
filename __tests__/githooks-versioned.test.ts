/**
 * The hooks committed in .githooks/ must stay what the installer writes, so
 * that `core.hooksPath .githooks` + `spannercg init` leaves the tree clean.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DEFAULT_SYNC_HOOKS, installGitSyncHook } from '../src/sync/git-hooks';

const ROOT = path.resolve(__dirname, '..');

describe('versioned .githooks', () => {
  let repo: string | undefined;
  afterEach(() => {
    if (repo) fs.rmSync(repo, { recursive: true, force: true });
  });

  it('are left byte-identical by the installer', () => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-versioned-hooks-'));
    execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: repo, stdio: 'ignore' });
    fs.cpSync(path.join(ROOT, '.githooks'), path.join(repo, '.githooks'), { recursive: true });

    installGitSyncHook(repo);

    for (const hook of DEFAULT_SYNC_HOOKS) {
      const committed = fs.readFileSync(path.join(ROOT, '.githooks', hook), 'utf8');
      expect(committed).toContain('spannercg sync');
      expect(committed).not.toContain('\r');
      expect(fs.readFileSync(path.join(repo, '.githooks', hook), 'utf8')).toBe(committed);
    }
  });
});
