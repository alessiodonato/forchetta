// Sessions that run outside the terminals of Forchetta (another terminal, the Desktop app, an editor), told when a
// file the guard held them back on is free. In its own terminals Forchetta types it (daemon/main.ts, freed); in these
// it cannot. Their Stop hook waits here instead: bin/forchetta-wake, which Claude Code runs in the background with
// asyncRewake. When the file is free the hook gets the text for Claude, prints it and exits 2, and Claude Code wakes
// the session with it, also when it is idle (seen with 2.1.337).
//
// A file freed while the session still works, before its Stop, is kept for that Stop, which gets it at once. One hook
// waits for each session: the hook of a newer Stop takes the place of the one before, which gets nothing.

/** How long the hook waits, as the permission hook: Claude Code ends it at the timeout in the settings (3600 s). */
export const WAKE_WAIT_S = 3540;
/** A text kept for the next Stop of a session goes after this long: by then it is news to nobody. */
export const KEEP_MS = 60 * 60_000;
/**
 * A session woken by its hook sends a hook event within this long (its tools, at least its Stop). One that sends none
 * did not wake (a Claude Code without asyncRewake): then you are told, as before (daemon/main.ts).
 */
export const WAKE_CHECK_MS = 90_000;

/** The answer for a hook that waits, and what to do if it goes away before (its connection closes). */
export interface Waiting {
  answer: Promise<string | undefined>;
  cancel: () => void;
}

interface Waiter {
  resolve: (text: string | undefined) => void;
  timer: NodeJS.Timeout;
}

interface Kept {
  text: string;
  at: number;
  /** The files it says are free: a session that writes one of them went on by itself. */
  paths: Set<string>;
}

const answered = (text: string | undefined): Waiting => ({ answer: Promise.resolve(text), cancel: () => {} });

export class Wakes {
  private readonly waiters = new Map<string, Waiter>();
  private readonly kept = new Map<string, Kept>();

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * The Stop hook of a session: what to tell it. A text kept for it comes at once. While the guard holds it back
   * (`heldBack`), the hook waits for the files to be free, `ms` at most; with nothing to wait for, it gets nothing.
   */
  wait(agentId: string, heldBack: boolean, ms: number): Waiting {
    this.drop(agentId);
    const kept = this.kept.get(agentId);
    this.kept.delete(agentId);
    if (kept && this.now() - kept.at <= KEEP_MS) return answered(kept.text);
    if (!heldBack || !(ms > 0)) return answered(undefined);
    let waiter!: Waiter;
    const answer = new Promise<string | undefined>((resolve) => {
      const timer = setTimeout(() => {
        if (this.waiters.get(agentId) === waiter) this.waiters.delete(agentId);
        resolve(undefined);
      }, ms);
      timer.unref();
      waiter = {
        resolve: (text) => {
          clearTimeout(timer);
          resolve(text);
        },
        timer,
      };
    });
    this.waiters.set(agentId, waiter);
    return {
      answer,
      cancel: () => {
        if (this.waiters.get(agentId) !== waiter) return;
        this.waiters.delete(agentId);
        clearTimeout(waiter.timer);
      },
    };
  }

  /**
   * The files a session was held back on are free. True when its hook was waiting and got the text: Claude Code wakes
   * the session. Otherwise the text is kept for its next Stop.
   */
  free(agentId: string, text: string, paths: readonly string[]): boolean {
    const waiter = this.waiters.get(agentId);
    if (waiter) {
      this.waiters.delete(agentId);
      waiter.resolve(text);
      return true;
    }
    const earlier = this.kept.get(agentId);
    const fresh = earlier && this.now() - earlier.at <= KEEP_MS ? earlier : undefined;
    this.kept.set(agentId, {
      text: fresh ? `${fresh.text}\n${text}` : text,
      at: this.now(),
      paths: new Set([...(fresh?.paths ?? []), ...paths]),
    });
    return false;
  }

  /** A session wrote a file: a text kept about that file is old news. */
  wrote(agentId: string, path: string): void {
    if (this.kept.get(agentId)?.paths.has(path)) this.kept.delete(agentId);
  }

  /** Sessions that ended: their hooks get nothing, and nothing is kept for them. */
  forget(agentIds: Iterable<string>): void {
    for (const agentId of agentIds) {
      this.drop(agentId);
      this.kept.delete(agentId);
    }
  }

  /** Whether the hook of a session is waiting. */
  waits(agentId: string): boolean {
    return this.waiters.has(agentId);
  }

  private drop(agentId: string): void {
    const waiter = this.waiters.get(agentId);
    if (!waiter) return;
    this.waiters.delete(agentId);
    waiter.resolve(undefined);
  }
}
