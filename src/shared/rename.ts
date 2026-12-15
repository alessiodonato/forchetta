import { renameSync } from 'node:fs';
import { WINDOWS } from './fspath.ts';

// On Windows a file that another process holds open for a moment (an antivirus that reads it, a session of Claude Code
// that reads its settings) cannot be renamed over: EPERM, EACCES or EBUSY. Seen in the end-to-end test of
// `forchetta hooks uninstall` on windows-2022. The rename is tried again for a couple of seconds, as those processes
// read the file often but quickly. Elsewhere the same codes mean a real lack of permissions: no new try.

const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** Waits on this thread, with no timer to keep: a few milliseconds between two tries. */
const pause = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

export interface RenameOptions {
  windows?: boolean;
  /** Tries in all, the first one included. */
  tries?: number;
  waitMs?: number;
  rename?: (from: string, to: string) => void;
  sleep?: (ms: number) => void;
}

/** renameSync, tried again on Windows while another process holds the file; the last error when it never went. */
export function renameRetrying(from: string, to: string, options: RenameOptions = {}): void {
  const { windows = WINDOWS, tries = 20, waitMs = 100, rename = renameSync, sleep = pause } = options;
  for (let attempt = 1; ; attempt++) {
    try {
      rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!windows || code === undefined || !BUSY.has(code) || attempt >= tries) throw error;
      sleep(waitMs);
    }
  }
}
