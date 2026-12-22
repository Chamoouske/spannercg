/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * The test run must never reach the real user profile: even a config call with a bare
 * env object (no APPDATA / XDG_CONFIG_HOME) resolves inside the per-worker sandbox.
 */
import { describe, it, expect } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import { globalConfigPath } from '../src/setup/global-config';

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

describe('hermetic test home', () => {
  it('os.homedir() is inside the temp dir', () => {
    expect(isInside(os.homedir(), os.tmpdir())).toBe(true);
  });

  it('a bare env resolves the global config inside the temp dir', () => {
    expect(isInside(globalConfigPath({} as NodeJS.ProcessEnv), os.tmpdir())).toBe(true);
  });
});
