/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Vitest worker setupFile (`R4-1b`):
 * Assigns each worker/test-file a dedicated temporary `XDG_CONFIG_HOME` and
 * `APPDATA` directory under `os.tmpdir()` before any test runs, so spawned
 * CLIs, MCP daemons, and in-process config readers/writers are hermetic by
 * default. HOME/USERPROFILE point there too, so a bare env object that falls back
 * to the home directory stays inside the sandbox. Individual tests may still override `XDG_CONFIG_HOME` / `APPDATA`.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll } from 'vitest';

const workerXdgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spannercg-worker-xdg-'));
process.env.XDG_CONFIG_HOME = workerXdgDir;
process.env.APPDATA = workerXdgDir;
// An env object without APPDATA/XDG falls back to os.homedir() (~/AppData/Roaming, ~/.config):
// point the home at the same temp dir so that fallback never reaches the real profile.
process.env.HOME = workerXdgDir;
process.env.USERPROFILE = workerXdgDir;

afterAll(() => {
  try {
    fs.rmSync(workerXdgDir, { recursive: true, force: true });
  } catch {
    /* ignore cleanup errors */
  }
});
