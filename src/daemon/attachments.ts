import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { extname, join } from '../shared/fspath.ts';

// Files and images given to a session from the page: dropped on its pane, chosen with "attach", or pasted. A page has
// no path for them, only their bytes: the daemon saves them where the session can read them, and the page pastes the
// path into the prompt, as a terminal does with a file dropped on it. Claude Code turns the path of an image into an
// [Image #N] of the message; another file Claude reads when the message asks.
//
// In the folder of the session, under .forchetta/attachments/, which git ignores by a .gitignore of its own (`*`):
// Claude Code reads there without asking. Where that folder cannot be made, in the folder of Forchetta: Claude asks
// before it reads. A week later a file goes, at the next one given.

const DIR = ['.forchetta', 'attachments'] as const;
const KEEP_MS = 7 * 24 * 3600_000;
const MAX_NAME = 100;
const RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

/** The name of a file as it is kept: no folders, nothing Windows refuses, no spaces, at most 100 characters. */
export function safeName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  let clean = base
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/^[.-]+/, '')
    .replace(/[.-]+$/, '');
  if (!clean) clean = 'file';
  if (RESERVED.test(clean)) clean = `_${clean}`;
  if (clean.length > MAX_NAME) {
    const ext = extname(clean).slice(0, 12);
    clean = clean.slice(0, MAX_NAME - ext.length) + ext;
  }
  return clean;
}

/** A folder that is a folder, not a link to somewhere else: made when it is not there. */
function realFolder(path: string, mode: number): void {
  let found = true;
  try {
    if (!lstatSync(path).isDirectory()) throw new Error(`${path} is not a folder`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    found = false;
  }
  if (!found) mkdirSync(path, { mode });
}

/** .forchetta/attachments/ in the folder of the session, with its .gitignore. */
function projectFolder(cwd: string): string {
  if (!lstatSync(cwd).isDirectory()) throw new Error(`${cwd} is not a folder`);
  const settings = join(cwd, DIR[0]);
  const path = join(settings, DIR[1]);
  // .forchetta/ is also where a repository keeps its teams and rules: made as any folder of it.
  realFolder(settings, 0o777);
  realFolder(path, 0o700);
  try {
    writeFileSync(join(path, '.gitignore'), '# Files given to the sessions from Forchetta: never committed.\n*\n', { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return path;
}

/** Written once, never over another file: report.pdf, then report-2.pdf. */
function writeNew(folder: string, name: string, data: Uint8Array): string {
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 1; ; n++) {
    const path = join(folder, n === 1 ? name : `${stem}-${n}${ext}`);
    let fd: number;
    try {
      fd = openSync(path, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && n < 1000) continue;
      throw error;
    }
    try {
      for (let at = 0; at < data.length; ) at += writeSync(fd, data, at, data.length - at);
    } catch (error) {
      closeSync(fd);
      rmSync(path, { force: true });
      throw error;
    }
    closeSync(fd);
    return path;
  }
}

/** The files of a week ago go; the .gitignore stays. Nothing here stops a new one. */
export function pruneAttachments(folder: string, now = Date.now()): void {
  try {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name === '.gitignore') continue;
      const path = join(folder, entry.name);
      try {
        if (now - lstatSync(path).mtimeMs > KEEP_MS) rmSync(path, { force: true });
      } catch {
        // Gone already.
      }
    }
  } catch {
    // No folder, no files.
  }
}

export interface SavedAttachment {
  path: string;
  /** In the folder of the session: Claude reads it without asking. */
  inProject: boolean;
}

/**
 * Saves a file given to a session: in its folder when it can, else in `fallback` (a folder of Forchetta for this
 * session). Throws when neither can be written.
 */
export function saveAttachment(input: { cwd?: string; fallback: string; name: string; data: Uint8Array; now?: number }): SavedAttachment {
  const name = safeName(input.name);
  let folder: string | undefined;
  if (input.cwd) {
    try {
      folder = projectFolder(input.cwd);
    } catch {
      // A folder that cannot be written (read only, of another user): the one of Forchetta.
    }
  }
  const inProject = folder !== undefined;
  if (!folder) {
    mkdirSync(input.fallback, { recursive: true, mode: 0o700 });
    folder = input.fallback;
  }
  pruneAttachments(folder, input.now);
  return { path: writeNew(folder, name, input.data), inProject };
}

/**
 * The path as it goes into the prompt, as Claude Code reads a path pasted on its own: with forward slashes on Windows
 * (there it takes a backslash for an escape), and in quotes when it has a space.
 */
export function promptPath(path: string, windows: boolean): string {
  const text = windows ? path.replace(/\\/g, '/') : path;
  if (!/[\s"'\\]/.test(text)) return text;
  if (!text.includes('"')) return `"${text}"`;
  if (!text.includes("'")) return `'${text}'`;
  return text.replace(/[\s"'\\]/g, (char) => `\\${char}`);
}
