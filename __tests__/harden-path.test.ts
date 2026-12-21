import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { hardenExePath } from '../src/bin/harden-path';

describe('hardenExePath', () => {
  it('sets NoDefaultCurrentDirectoryInExePath on win32', () => {
    const env: NodeJS.ProcessEnv = {};
    hardenExePath(env, 'win32');
    expect(env.NoDefaultCurrentDirectoryInExePath).toBe('1');
  });

  it('leaves the environment alone on other platforms', () => {
    const env: NodeJS.ProcessEnv = {};
    hardenExePath(env, 'linux');
    expect(env.NoDefaultCurrentDirectoryInExePath).toBeUndefined();
  });

  it('is the first import of the CLI entry, before anything can spawn', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../src/bin/codegraph.ts'), 'utf-8');
    const imports = src.split(/\r?\n/).filter((l) => /^import\s/.test(l));
    expect(imports[0]).toBe("import './harden-path';");
  });
});
