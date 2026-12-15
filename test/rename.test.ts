import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { writeSettings } from '../src/cli/hooks.ts';
import { paths } from '../src/shared/paths.ts';
import { renameRetrying } from '../src/shared/rename.ts';
import { tempDir } from './helpers.ts';

// A rename over a file that another process holds open for a moment, as on windows-2022 in the end-to-end test of
// `forchetta hooks uninstall` (EPERM): tried again on Windows for a couple of seconds, and only there.

const temp = tempDir('rename');
afterAll(() => temp.cleanup());

const failing = (codes: (string | undefined)[]) => {
  const calls: string[] = [];
  const rename = (from: string, to: string): void => {
    calls.push(`${from}>${to}`);
    const code = codes.shift();
    if (code === undefined) return;
    throw Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
  };
  return { calls, rename };
};

describe('a rename over a file held open for a moment', () => {
  it('on Windows goes once the file is free', () => {
    const at = failing(['EPERM', 'EBUSY', 'EACCES', undefined]);
    const slept: number[] = [];
    renameRetrying('a.tmp', 'a', { windows: true, rename: at.rename, sleep: (ms) => slept.push(ms) });
    expect(at.calls).toHaveLength(4);
    expect(slept).toEqual([100, 100, 100]);
  });

  it('on Windows gives up after its tries, with the last error', () => {
    const at = failing(Array.from({ length: 30 }, () => 'EPERM'));
    const slept: number[] = [];
    expect(() => renameRetrying('a.tmp', 'a', { windows: true, rename: at.rename, sleep: (ms) => slept.push(ms) })).toThrow(/EPERM/);
    expect(at.calls).toHaveLength(20);
    expect(slept.reduce((sum, ms) => sum + ms, 0)).toBe(1900);
  });

  it('does not try again for another error, nor off Windows', () => {
    const missing = failing(['ENOENT']);
    expect(() => renameRetrying('a.tmp', 'a', { windows: true, rename: missing.rename, sleep: () => {} })).toThrow(/ENOENT/);
    expect(missing.calls).toHaveLength(1);
    const mac = failing(['EPERM', undefined]);
    expect(() => renameRetrying('a.tmp', 'a', { windows: false, rename: mac.rename, sleep: () => {} })).toThrow(/EPERM/);
    expect(mac.calls).toHaveLength(1);
  });

  it('renames for real, and waits for real between two tries', () => {
    const from = join(temp.dir, 'settings.json.forchetta-1');
    const to = join(temp.dir, 'settings.json');
    writeFileSync(from, '{"new":true}');
    writeFileSync(to, '{"old":true}');
    renameRetrying(from, to);
    expect(readFileSync(to, 'utf8')).toBe('{"new":true}');
    expect(existsSync(from)).toBe(false);
    const at = failing(['EPERM', undefined]);
    const started = performance.now();
    renameRetrying('a.tmp', 'a', { windows: true, rename: at.rename, waitMs: 30 });
    expect(performance.now() - started).toBeGreaterThanOrEqual(25);
  });
});

describe('the settings of Claude Code written by forchetta hooks', () => {
  it('stay as they were when the rename never goes, with no copy of ours left next to them', () => {
    const dir = join(temp.dir, 'claude');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'settings.json');
    writeFileSync(file, '{"old":true}\n');
    const before = new Set(existsSync(paths.backups) ? readdirSync(paths.backups) : []);
    try {
      expect(() =>
        writeSettings(file, '{"new":true}\n', () => {
          throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
        }),
      ).toThrow(/EPERM/);
      expect(readFileSync(file, 'utf8')).toBe('{"old":true}\n');
      expect(readdirSync(dir)).toEqual(['settings.json']);
    } finally {
      // The backup it made of the old settings, in the folder of the backups of this copy of Forchetta.
      for (const name of existsSync(paths.backups) ? readdirSync(paths.backups) : []) if (!before.has(name)) rmSync(join(paths.backups, name), { force: true });
    }
  });
});
