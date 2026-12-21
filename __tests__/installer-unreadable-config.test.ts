/**
 * An unreadable settings.json (comment, bad syntax) must not be rewritten, and
 * a corrupt global config.json must be copied before it is replaced.
 * A UTF-8 BOM is not "unreadable": the file parses and the rules survive.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { writePermissionsEntry, writePromptHookEntry } from '../src/installer/targets/claude';
import { hasPermissions } from '../src/installer/config-writer';
import { backupWithoutOverwrite } from '../src/utils/json-file';
import { writeGlobalConfig, readGlobalConfig, globalConfigPath } from '../src/setup/global-config';

const DENY = { permissions: { deny: ['Bash(rm -rf:*)'] } };
let tmp: string;
let origCwd: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unreadable-cfg-'));
  origCwd = process.cwd();
  process.chdir(tmp);
  fs.mkdirSync(path.join(tmp, '.claude'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(origCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

const settingsFile = () => path.join(tmp, '.claude', 'settings.json');

describe('settings.json handling', () => {
  it('keeps deny rules when the file has a BOM', () => {
    fs.writeFileSync(settingsFile(), '\uFEFF' + JSON.stringify(DENY));
    expect(writePermissionsEntry('local').action).toBe('updated');
    const out = JSON.parse(fs.readFileSync(settingsFile(), 'utf-8'));
    expect(out.permissions.deny).toEqual(DENY.permissions.deny);
    expect(out.permissions.allow).toContain('mcp__spannercg__*');
  });

  it('does not rewrite or copy an unparseable file, and says so once', () => {
    const text = '{\n // keep me\n "permissions": {"deny": ["Bash(rm -rf:*)"]}\n}';
    fs.writeFileSync(settingsFile(), text);
    const warn = vi.mocked(console.warn);
    for (let i = 0; i < 3; i++) {
      expect(writePermissionsEntry('local').action).toBe('unchanged');
      expect(writePromptHookEntry('local').action).toBe('unchanged');
    }
    expect(fs.readFileSync(settingsFile(), 'utf-8')).toBe(text);
    expect(fs.readdirSync(path.join(tmp, '.claude'))).toEqual(['settings.json']);
    expect(hasPermissions('local')).toBe(false);
    const said = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(said).toContain('left as it was');
    expect(said).toContain('run again');
    expect(warn.mock.calls.length).toBe(2);
  });

  it('reuses an identical backup instead of adding another', () => {
    fs.writeFileSync(settingsFile(), 'same');
    const first = backupWithoutOverwrite(settingsFile());
    expect(backupWithoutOverwrite(settingsFile())).toBe(first);
    expect(fs.existsSync(settingsFile() + '.backup.1')).toBe(false);
  });

  it('never overwrites an earlier backup', () => {
    fs.writeFileSync(settingsFile(), 'second');
    fs.writeFileSync(settingsFile() + '.backup', 'first');
    expect(backupWithoutOverwrite(settingsFile())).toBe(settingsFile() + '.backup.1');
    expect(fs.readFileSync(settingsFile() + '.backup', 'utf-8')).toBe('first');
    expect(fs.readFileSync(settingsFile() + '.backup.1', 'utf-8')).toBe('second');
  });
});

describe('global config.json handling', () => {
  const env = (): NodeJS.ProcessEnv =>
    ({ APPDATA: tmp, XDG_CONFIG_HOME: tmp, HOME: tmp, USERPROFILE: tmp }) as NodeJS.ProcessEnv;

  it('copies a corrupt config before replacing it', () => {
    const p = globalConfigPath(env());
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '{ not json');
    writeGlobalConfig({ backend: 'sqlite' }, env());
    expect(fs.readFileSync(p + '.backup', 'utf-8')).toBe('{ not json');
    expect(readGlobalConfig(env()).backend).toBe('sqlite');
  });

  it('reads a config with a BOM and makes no copy', () => {
    const p = globalConfigPath(env());
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '\uFEFF' + JSON.stringify({ backend: 'sqlite', extra: 1 }));
    expect(readGlobalConfig(env()).backend).toBe('sqlite');
    writeGlobalConfig({ backend: 'sqlite' }, env());
    expect(fs.existsSync(p + '.backup')).toBe(false);
    expect(JSON.parse(fs.readFileSync(p, 'utf-8')).extra).toBe(1);
  });
});
