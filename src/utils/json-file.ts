/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/** Small helpers for reading user JSON files without losing their content. */
import * as fs from 'fs';

/**
 * Copy `filePath` to a backup that never overwrites an earlier one:
 * `<path>.backup`, then `<path>.backup.1`, `.2`, ... An existing backup with
 * identical bytes is reused, so repeated runs on the same file add no copies.
 * Returns the backup path, or null when the copy failed.
 */
export function backupWithoutOverwrite(filePath: string): string | null {
  let content: Buffer;
  try {
    content = fs.readFileSync(filePath);
  } catch {
    return null;
  }
  for (let i = 0; i < 1000; i++) {
    const target = i === 0 ? filePath + '.backup' : `${filePath}.backup.${i}`;
    try {
      fs.writeFileSync(target, content, { flag: 'wx' });
      return target;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return null;
      try {
        if (fs.readFileSync(target).equals(content)) return target;
      } catch { /* unreadable: try the next name */ }
    }
  }
  return null;
}

/** Parse JSON text, tolerating a leading UTF-8 BOM (Windows editors add one). */
export function parseJsonText(text: string): Record<string, any> {
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}
