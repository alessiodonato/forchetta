import type { Agent } from '../shared/agent.ts';
import type { HookPayload } from './state.ts';
import { keyOf } from './state.ts';

// What a command of Bash or PowerShell changes that no write says: a script that writes a file by itself, a path in a
// variable. The guard reads the line of a command, not what it runs (docs/bash-edits). A measurement only (PLAN.md,
// point 1), to know how often it happens on the files other sessions hold: before the command, the size and the time
// of those files in its folder; after it, the same again. A file changed with no write of anyone seen in between is
// counted: high when that command ran alone in that folder, low when others were at work there (a shell in the
// background too), it ran in the background, or it took long. Nothing is copied, said to the sessions or put back:
// numbers in guard-stats, a line in the log.

/** What a file is like: enough to see that it changed. */
export interface FileStamp {
  size: number;
  mtimeMs: number;
}

export type UnseenKind = 'watched' | 'unseen' | 'unseenLow';

export interface UnseenDeps {
  /** The files other sessions hold now in a working tree, with who holds each (daemon/guard.ts, heldIn). */
  held: (tree: string, agent: Agent, max: number) => Array<{ file: string; holder: Agent }>;
  /** Size and time of a file; undefined when it is not there, or is no file. Synchronous: it runs before the command. */
  stat: (file: string) => FileStamp | undefined;
  /** Whether a write of a file by any session is known since a time (daemon/guard.ts, wroteSince). */
  wroteSince: (file: string, since: number) => boolean;
  /** The files the line of a command writes (> f, sed -i f): read from the line, they are no unseen change. */
  lineWrites: (agent: Agent, payload: HookPayload) => string[];
  /** Whether a live session in a working tree has a command still running in the background (Agent.backgroundShell). */
  busy: (tree: string) => boolean;
  /** The working tree of a session (or its folder); undefined when it has none. */
  treeOf: (agent: Agent) => string | undefined;
  count: (kind: UnseenKind, n: number) => void;
  log: (line: string) => void;
  /** The name of a session in the log; the start of its id follows it there. */
  nameOf: (agent: Agent) => string;
  /** Runs later, when the hooks of the other sessions had their time to arrive. */
  later: (run: () => void, ms: number) => void;
  now?: () => number;
}

/** Files held looked at, at most, for one command. */
export const UNSEEN_MAX_FILES = 200;
/** The wait after a command before its files are looked at again: the hooks of the others come late (curl, 1 s). */
export const UNSEEN_SETTLE_MS = 2000;
/** A command that took longer (a dialog of permission, a long build): less sure. */
export const UNSEEN_LONG_MS = 2 * 60_000;
/** The time a command of Bash has when it says none, and the most it can have (Claude Code). */
export const BASH_TIMEOUT_MS = 2 * 60_000;
export const BASH_MAX_TIMEOUT_MS = 10 * 60_000;
/**
 * A command with no end seen: refused in its dialog, stopped, a session gone with no end of its own. In the foreground
 * it runs no longer than the most time of Bash; in the background, until the end of its turn: let go after these.
 */
export const UNSEEN_FOREGROUND_STALE_MS = BASH_MAX_TIMEOUT_MS;
export const UNSEEN_BACKGROUND_STALE_MS = 30 * 60_000;
/** The changes already counted, kept to count each once when two commands saw it. */
const COUNTED_MAX = 500;

/** A command at work in a folder. */
interface Call {
  tree: string;
  at: number;
  /** The session it is of (its subagents too). */
  session: string;
  /** run_in_background, or moved there at its timeout: at work until the end of the turn of its session. */
  background: boolean;
  /** The time it has before Claude Code moves it to the background. */
  timeout: number;
}

/** A command that went with files held in its folder: what they were like before it. */
interface Watch {
  agent: Agent;
  tree: string;
  since: number;
  files: Map<string, { stamp: FileStamp | undefined; holder: string }>;
  /** What its own line writes. */
  own: Set<string>;
  /** Another command was at work in the same folder before it was looked at again: less sure. */
  crowded: boolean;
  background: boolean;
  /** When its end came: it is looked at again soon. */
  done?: number;
}

const COMMANDS = new Set(['Bash', 'PowerShell']);
const same = (a: FileStamp | undefined, b: FileStamp | undefined): boolean => (a === undefined || b === undefined ? a === b : a.size === b.size && a.mtimeMs === b.mtimeMs);
const stampText = (stamp: FileStamp | undefined): string => (stamp ? `${stamp.size}:${stamp.mtimeMs}` : 'gone');

export class Unseen {
  /** The commands at work, by session and call. */
  private readonly calls = new Map<string, Call>();
  /** The commands with files to look at again, by session and call. */
  private readonly watches = new Map<string, Watch>();
  /** The changes counted: a file and what it became (or, gone, what it was). */
  private readonly counted = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly deps: UnseenDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * The PreToolUse of a command that goes now, or that is asked to you: at work in its folder until its end. When it
   * goes (not asked: what is asked is not unseen), what the files other sessions hold there are like before it runs.
   */
  before(agent: Agent, payload: HookPayload, asked = false): void {
    if (payload.hook_event_name !== 'PreToolUse' || !COMMANDS.has(payload.tool_name ?? '')) return;
    const tree = this.deps.treeOf(agent);
    if (!tree) return;
    const now = this.now();
    this.forget(now);
    const key = this.keyOf(agent, payload);
    // Another command at work in this folder, or one that ended and is still to be looked at: less sure, both.
    let crowded = this.deps.busy(tree);
    for (const [other, call] of this.calls) if (other !== key && call.tree === tree) crowded = true;
    for (const watch of this.watches.values()) if (watch.tree === tree) watch.crowded = true;
    const input = payload.tool_input as { run_in_background?: unknown; timeout?: unknown } | undefined;
    const background = input?.run_in_background === true;
    const timeout = typeof input?.timeout === 'number' && input.timeout > 0 ? Math.min(input.timeout, BASH_MAX_TIMEOUT_MS) : BASH_TIMEOUT_MS;
    this.calls.set(key, { tree, at: now, session: agent.id, background, timeout });
    if (asked) return;
    const held = this.deps.held(tree, agent, UNSEEN_MAX_FILES);
    if (held.length === 0) return;
    const files = new Map<string, { stamp: FileStamp | undefined; holder: string }>();
    for (const { file, holder } of held) files.set(file, { stamp: this.deps.stat(file), holder: this.who(holder) });
    this.watches.set(key, { agent, tree, since: now, files, own: new Set(this.deps.lineWrites(agent, payload)), crowded, background });
  }

  /** A hook of a session: the end of a command (looked at again soon), or the end of a turn (its background ones). */
  hook(agent: Agent, payload: HookPayload): void {
    const event = payload.hook_event_name;
    if ((event === 'PostToolUse' || event === 'PostToolUseFailure') && COMMANDS.has(payload.tool_name ?? '')) {
      const key = this.keyOf(agent, payload);
      const call = this.calls.get(key);
      // In the background it goes on after this: its end is the end of the turn.
      if (!call || call.background) return;
      const watch = this.watches.get(key);
      // Its end came at its time: Claude Code moved it to the background, where it goes on.
      if (this.now() - call.at >= call.timeout) {
        call.background = true;
        if (watch) watch.background = true;
        return;
      }
      this.calls.delete(key);
      if (watch) this.settle(key, watch);
      return;
    }
    if ((event === 'Stop' && !payload.agent_id) || event === 'StopFailure' || event === 'SessionEnd') this.ended(agent);
  }

  /** The end of a turn of a session, or of the session (daemon/main.ts): its commands are at work no more. */
  ended(agent: Agent): void {
    for (const [key, call] of this.calls) if (call.session === agent.id) this.close(key, call);
  }

  /** The commands at work, and those to look at (for the tests). */
  get sizes(): { calls: number; watches: number } {
    return { calls: this.calls.size, watches: this.watches.size };
  }

  /** A call, the same in its PreToolUse and in its PostToolUse, of one session. */
  private keyOf(agent: Agent, payload: HookPayload): string {
    return `${agent.id}\u0000${payload.tool_use_id ?? keyOf(payload.tool_name, payload.tool_input)}`;
  }

  /** The end of a command came: it is looked at again when the hooks of the others had their time. */
  private settle(key: string, watch: Watch): void {
    watch.done = this.now();
    this.deps.later(() => this.look(key, watch), UNSEEN_SETTLE_MS);
  }

  /**
   * A command whose end did not come: in the background, it is looked at now; otherwise it never ran (refused in its
   * dialog) or it was stopped, and what it watched goes.
   */
  private close(key: string, call: Call): void {
    this.calls.delete(key);
    const watch = this.watches.get(key);
    if (!watch || watch.done !== undefined) return;
    if (call.background) this.settle(key, watch);
    else this.watches.delete(key);
  }

  /** After the command: what changed with no write seen. */
  private look(key: string, watch: Watch): void {
    if (this.watches.get(key) !== watch) return;
    this.watches.delete(key);
    // A shell in the background that started meanwhile, in that folder.
    if (this.deps.busy(watch.tree)) watch.crowded = true;
    const long = (watch.done ?? this.now()) - watch.since > UNSEEN_LONG_MS;
    const low = watch.crowded || watch.background || long;
    const why = watch.background ? 'in the background' : watch.crowded ? 'with other commands there' : long ? 'a long one' : 'alone there';
    let changes = 0;
    for (const [file, { stamp, holder }] of watch.files) {
      const now = this.deps.stat(file);
      if (same(stamp, now) || watch.own.has(file) || this.deps.wroteSince(file, watch.since)) continue;
      // The same change, seen by two commands at once: counted once.
      const change = now ? `${file}\u0000${stampText(now)}` : `${file}\u0000gone\u0000${stampText(stamp)}`;
      if (this.counted.has(change)) continue;
      this.counted.add(change);
      if (this.counted.size > COUNTED_MAX) this.counted.delete(this.counted.values().next().value!);
      changes++;
      const shown = file.startsWith(`${watch.tree}/`) ? file.slice(watch.tree.length + 1) : file;
      this.deps.log(`guard (measure): ${shown}, held by ${holder}, changed during a command of ${this.who(watch.agent)} with no write seen (${low ? 'low' : 'high'}: ${why})`);
    }
    this.deps.count('watched', 1);
    if (changes > 0) this.deps.count(low ? 'unseenLow' : 'unseen', changes);
  }

  /** A session in the log: its name, and the start of its id (two sessions in a folder often have the same name). */
  private who(agent: Agent): string {
    return `"${this.deps.nameOf(agent)}" (${agent.id.slice(0, 8)})`;
  }

  /** Commands with no end seen for long: let go. */
  private forget(now: number): void {
    for (const [key, call] of this.calls) {
      if (now - call.at > (call.background ? UNSEEN_BACKGROUND_STALE_MS : UNSEEN_FOREGROUND_STALE_MS)) this.close(key, call);
    }
  }
}
