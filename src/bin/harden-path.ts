/**
 * PATH hardening for child processes.
 *
 * On Windows, Node searches the current directory before PATH when it spawns
 * a bare command such as `git`. Indexing runs with the project as cwd, so a
 * `git.exe` sitting in the project root would run instead of the real git.
 * `NoDefaultCurrentDirectoryInExePath=1` turns that search off for this
 * process and every child it starts.
 *
 * Import this FIRST in each entry point, before any module can spawn.
 */
export function hardenExePath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === 'win32') env.NoDefaultCurrentDirectoryInExePath = '1';
}

hardenExePath();
