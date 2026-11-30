import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { promptPath, pruneAttachments, safeName, saveAttachment } from '../src/daemon/attachments.ts';
import { tempDir } from './helpers.ts';

// The files given to a session from the page (daemon/attachments.ts): where they are kept, and how their path goes
// into the prompt.

const temp = tempDir('attachments');
afterAll(() => temp.cleanup());

let folders = 0;
const folder = (): string => {
  const dir = join(temp.dir, `project-${++folders}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('safeName', () => {
  it('keeps the name, with no folders, nothing Windows refuses and no spaces', () => {
    expect(safeName('report.pdf')).toBe('report.pdf');
    expect(safeName('Screenshot 2026-11-29 at 22.14.58.png')).toBe('Screenshot-2026-11-29-at-22.14.58.png');
    expect(safeName('../../.ssh/authorized_keys')).toBe('authorized_keys');
    expect(safeName('C:\\Users\\max\\Desktop\\a<b>:c"d|e?f*.txt')).toBe('abcdef.txt');
    expect(safeName('fattura è già pagata.pdf')).toBe('fattura-è-già-pagata.pdf');
  });

  it('never a hidden file, an empty name or a device of Windows', () => {
    expect(safeName('.env')).toBe('env');
    expect(safeName('...')).toBe('file');
    expect(safeName('')).toBe('file');
    expect(safeName('name. ')).toBe('name');
    expect(safeName('CON.txt')).toBe('_CON.txt');
    expect(safeName('nul')).toBe('_nul');
    expect(safeName('console.log')).toBe('console.log');
  });

  it('at most 100 characters, the extension kept', () => {
    const name = safeName(`${'a'.repeat(300)}.json`);
    expect(name).toHaveLength(100);
    expect(name.endsWith('.json')).toBe(true);
  });
});

describe('saveAttachment', () => {
  it('in .forchetta/attachments/ of the session, which git ignores by itself', () => {
    const cwd = folder();
    const saved = saveAttachment({ cwd, fallback: join(temp.dir, 'fallback'), name: 'notes.txt', data: bytes('hello') });
    expect(saved).toEqual({ path: join(cwd, '.forchetta', 'attachments', 'notes.txt'), inProject: true });
    expect(readFileSync(saved.path, 'utf8')).toBe('hello');
    expect(readFileSync(join(cwd, '.forchetta', 'attachments', '.gitignore'), 'utf8')).toMatch(/^\*$/m);
  });

  it('never over another file, and leaves a .gitignore of the user as it is', () => {
    const cwd = folder();
    mkdirSync(join(cwd, '.forchetta', 'attachments'), { recursive: true });
    writeFileSync(join(cwd, '.forchetta', 'attachments', '.gitignore'), 'mine\n');
    const first = saveAttachment({ cwd, fallback: join(temp.dir, 'fallback'), name: 'image.png', data: bytes('1') });
    const second = saveAttachment({ cwd, fallback: join(temp.dir, 'fallback'), name: 'image.png', data: bytes('2') });
    const third = saveAttachment({ cwd, fallback: join(temp.dir, 'fallback'), name: 'image.png', data: bytes('3') });
    expect([first.path, second.path, third.path].map((path) => path.split('/').pop())).toEqual(['image.png', 'image-2.png', 'image-3.png']);
    expect(readFileSync(first.path, 'utf8')).toBe('1');
    expect(readFileSync(third.path, 'utf8')).toBe('3');
    expect(readFileSync(join(cwd, '.forchetta', 'attachments', '.gitignore'), 'utf8')).toBe('mine\n');
  });

  it.skipIf(process.platform === 'win32')('not through a link that a repository put there: in the folder of Forchetta', () => {
    const cwd = folder();
    const elsewhere = folder();
    mkdirSync(join(cwd, '.forchetta'));
    symlinkSync(elsewhere, join(cwd, '.forchetta', 'attachments'));
    const fallback = join(temp.dir, 'fallback-link');
    const saved = saveAttachment({ cwd, fallback, name: 'a.txt', data: bytes('x') });
    expect(saved).toEqual({ path: join(fallback, 'a.txt'), inProject: false });
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('in the folder of Forchetta when the one of the session cannot be written', () => {
    const cwd = folder();
    chmodSync(cwd, 0o500);
    try {
      const fallback = join(temp.dir, 'fallback-readonly');
      const saved = saveAttachment({ cwd, fallback, name: 'a.txt', data: bytes('x') });
      expect(saved).toEqual({ path: join(fallback, 'a.txt'), inProject: false });
      expect(existsSync(join(cwd, '.forchetta'))).toBe(false);
    } finally {
      chmodSync(cwd, 0o700);
    }
  });

  it('with no folder of the session, in the one of Forchetta', () => {
    const fallback = join(temp.dir, 'fallback-none');
    expect(saveAttachment({ fallback, name: 'a.txt', data: bytes('x') })).toEqual({ path: join(fallback, 'a.txt'), inProject: false });
    expect(saveAttachment({ cwd: join(temp.dir, 'not-there'), fallback, name: 'a.txt', data: bytes('x') }).inProject).toBe(false);
  });

  it('the files of a week ago go at the next one; the .gitignore stays', () => {
    const cwd = folder();
    const dir = join(cwd, '.forchetta', 'attachments');
    const old = saveAttachment({ cwd, fallback: join(temp.dir, 'fallback'), name: 'old.txt', data: bytes('x') });
    const recent = saveAttachment({ cwd, fallback: join(temp.dir, 'fallback'), name: 'recent.txt', data: bytes('x') });
    const now = Date.now();
    const weekAgo = new Date(now - 8 * 24 * 3600_000);
    utimesSync(old.path, weekAgo, weekAgo);
    utimesSync(join(dir, '.gitignore'), weekAgo, weekAgo);
    saveAttachment({ cwd, fallback: join(temp.dir, 'fallback'), name: 'new.txt', data: bytes('x'), now });
    expect(readdirSync(dir).sort()).toEqual(['.gitignore', 'new.txt', 'recent.txt']);
    expect(existsSync(recent.path)).toBe(true);
    // No folder: nothing to do, and no error.
    pruneAttachments(join(temp.dir, 'not-there'));
  });
});

describe('promptPath', () => {
  it('as it is, when it has no spaces', () => {
    expect(promptPath('/Users/me/shop/.forchetta/attachments/image.png', false)).toBe('/Users/me/shop/.forchetta/attachments/image.png');
  });

  it('in quotes with a space, which Claude Code takes off', () => {
    expect(promptPath('/Users/me/My shop/.forchetta/attachments/a.pdf', false)).toBe('"/Users/me/My shop/.forchetta/attachments/a.pdf"');
    expect(promptPath('/Users/me/say "hi"/a.pdf', false)).toBe(`'/Users/me/say "hi"/a.pdf'`);
    expect(promptPath(`/Users/me/"it's"/a b.pdf`, false)).toBe(`/Users/me/\\"it\\'s\\"/a\\ b.pdf`);
  });

  it('on Windows with forward slashes: Claude Code takes a backslash for an escape', () => {
    expect(promptPath('C:\\Users\\max\\shop\\.forchetta\\attachments\\image.png', true)).toBe('C:/Users/max/shop/.forchetta/attachments/image.png');
    expect(promptPath('C:/Users/Max Rossi/shop/a.pdf', true)).toBe('"C:/Users/Max Rossi/shop/a.pdf"');
  });
});
