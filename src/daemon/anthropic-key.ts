import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname } from '../shared/fspath.ts';
import { ensurePrivateDir, paths } from '../shared/paths.ts';

// The Anthropic API key of the Haiku summaries (daemon/summarizer.ts), typed in Settings: in the private folder of
// Forchetta, in a file of its own that only you can read. It never goes back to the page, and never into the log, the
// backups or the file of `forchetta doctor --bundle`. Without one, FORCHETTA_ANTHROPIC_API_KEY of the daemon, as before.

export type KeySource = 'saved' | 'environment';

/** The key of a request, checked: one word, of the length of a key. */
export function cleanKey(input: unknown): { key: string } | { error: string } {
  if (typeof input !== 'string' || !input.trim()) return { error: 'the key is empty' };
  const key = input.trim();
  if (/\s/.test(key) || key.length < 20 || key.length > 400) return { error: 'that is not an API key: it is one word, sk-ant-…, from console.anthropic.com' };
  return { key };
}

/** The key saved from Settings, if there is one. */
export function savedKey(file = paths.anthropicKey): string | undefined {
  try {
    return readFileSync(file, 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Written whole and readable only by you: a temporary file next to it, flushed, then renamed over it. No copy is kept. */
export function saveKey(key: string, file = paths.anthropicKey): void {
  ensurePrivateDir(dirname(file));
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    const fd = openSync(temporary, 'w', 0o600);
    try {
      writeSync(fd, `${key}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** Deletes the saved key; false when there was none. */
export function forgetKey(file = paths.anthropicKey): boolean {
  if (!existsSync(file)) return false;
  rmSync(file, { force: true });
  return true;
}

/** The key to use: the one saved from Settings, else the one in the environment of the daemon. */
export function keyOf(env: NodeJS.ProcessEnv = process.env, file = paths.anthropicKey): { key: string; from: KeySource } | undefined {
  const saved = savedKey(file);
  if (saved) return { key: saved, from: 'saved' };
  const given = env.FORCHETTA_ANTHROPIC_API_KEY?.trim();
  return given ? { key: given, from: 'environment' } : undefined;
}
