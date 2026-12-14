import type { Agent } from '../shared/agent.ts';
import type { HookPayload } from './state.ts';
import { keyOf } from './state.ts';

// What a command of Bash or PowerShell changes that no write says: a script that writes a file by itself, a path in a
// variable. The guard reads the line of a command, not what it runs (docs/bash-edits). A measurement only (PLAN.md,
// point 1), to know how often it happens on the files other sessions hold: before the command, the size and the time
// of those files in its folder; after it, the same again. A file changed with no write of anyone seen in between is
// counted: high when that command ran alone in that folder, low when others ran there too, it ran in the background,
// or it took long. Nothing is copied, said to the sessions or put back: numbers in guard-stats, a line in the log.

/** What a file is like: enough to see that it changed. */
export interface FileStamp {
  size: number;
  mtimeMs: number;
}

export interface UnseenDeps {
  /** The files other sessions hold now in a folder, with who holds each (daemon/guard.ts, heldIn). */
  held: (tree: string, agent: Agent, max: number) => Array<{ file: string; holder: Agent }>;
  /** Size and time of a file; undefined when it is not there. Synchronous: it runs before the command does. */
  stat: (file: string) => FileStamp | undefined;
  /** Whether a write of a file by any session is known since a time (daemon/guard.ts, wroteSince). */
  wroteSince: (file: string, since: number) => boolean;
  /** The working tree of a session (or its folder); undefined when it has none. */
  treeOf: (agent: Agent) => string | undefined;
  count: (kind: 'watched' | 'unseen' | 'unseenLow') => void;
  log: (line: string) => void;
  /** The name of a session in the log; its id follows it there. */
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
/** A command with no end seen (a session gone with no end of its own): let go after this. */
export const UNSEEN_STALE_MS = 30 * 60_000;

/** A command at work in a folder. */
interface Call {
  tree: string;
  at: number;
  /** The session it is of (its subagents too). */
  session: string;
  /** run_in_background: at work until the end of the turn of its session. */
  background: boolean;
}

/** A command that went with files held in its folder: what they were like before it. */
interface Watch {
  agent: Agent;
  tree: string;
  since: number;
  files: Map<string, { stamp: FileStamp | undefined; holder: string }>;
  /** Another command was at work in the same folder before it was looked at again: less sure. */
  crowded: boolean;
  background: boolean;
  /** When its end came: it is looked at again soon. */
  done?: number;
}

const COMMANDS = new Set(['Bash', 'PowerShell']);
const callOf = (payload: HookPayload): string => payload.tool_use_id ?? keyOf(payload.tool_name, payload.tool_input);
const same = (a: FileStamp | undefined, b: FileStamp | undefined): boolean => (a === undefined || b === undefined ? a === b : a.size === b.size && a.mtimeMs === b.mtimeMs);

export class Unseen {
  /** The commands at work, by call. */
  private readonly calls = new Map<string, Call>();
  /** The commands with files to look at again, by call. */
  private readonly watches = new Map<string, Watch>();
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
    const call = callOf(payload);
    // Another command at work in this folder, or one that ended and is still to be looked at: less sure, both.
    let crowded = false;
    for (const [other, at] of this.calls) if (other !== call && at.tree === tree) crowded = true;
    for (const watch of this.watches.values()) if (watch.tree === tree) watch.crowded = true;
    const background = (payload.tool_input as { run_in_background?: unknown } | undefined)?.run_in_background === true;
    this.calls.set(call, { tree, at: now, session: agent.id, background });
    if (asked) return;
    const held = this.deps.held(tree, agent, UNSEEN_MAX_FILES);
    if (held.length === 0) return;
    const files = new Map<string, { stamp: FileStamp | undefined; holder: string }>();
    for (const { file, holder } of held) files.set(file, { stamp: this.deps.stat(file), holder: this.who(holder) });
    this.watches.set(call, { agent, tree, since: now, files, crowded, background });
    this.deps.count('watched');
  }

  /** A hook of a session: the end of a command (looked at again soon), or the end of a turn (its background ones). */
  hook(agent: Agent, payload: HookPayload): void {
    const event = payload.hook_event_name;
    if ((event === 'PostToolUse' || event === 'PostToolUseFailure') && COMMANDS.has(payload.tool_name ?? '')) {
      const call = callOf(payload);
      const at = this.calls.get(call);
      // In the background it goes on after this: its end is the end of the turn.
      if (!at || at.background) return;
      this.calls.delete(call);
      const watch = this.watches.get(call);
      if (watch) this.ended(call, watch);
      return;
    }
    if (!((event === 'Stop' && !payload.agent_id) || event === 'StopFailure' || event === 'SessionEnd')) return;
    for (const [call, at] of this.calls) if (at.session === agent.id) this.close(call, at);
  }

  /** The commands at work, and those to look at (for the tests). */
  get sizes(): { calls: number; watches: number } {
    return { calls: this.calls.size, watches: this.watches.size };
  }

  private ended(call: string, watch: Watch): void {
    watch.done = this.now();
    this.deps.later(() => this.look(call, watch), UNSEEN_SETTLE_MS);
  }

  /**
   * A command whose end did not come: in the background, it is looked at now; otherwise it never ran (refused in its
   * dialog) or it was stopped, and what it watched goes.
   */
  private close(call: string, at: Call): void {
    this.calls.delete(call);
    const watch = this.watches.get(call);
    if (!watch || watch.done !== undefined) return;
    if (at.background) this.ended(call, watch);
    else this.watches.delete(call);
  }

  /** After the command: what changed with no write seen. */
  private look(call: string, watch: Watch): void {
    if (this.watches.get(call) !== watch) return;
    this.watches.delete(call);
    const long = (watch.done ?? this.now()) - watch.since > UNSEEN_LONG_MS;
    const low = watch.crowded || watch.background || long;
    const why = watch.background ? 'in the background' : watch.crowded ? 'with other commands there' : long ? 'a long one' : 'alone there';
    for (const [file, { stamp, holder }] of watch.files) {
      if (same(stamp, this.deps.stat(file))) continue;
      if (this.deps.wroteSince(file, watch.since)) continue;
      this.deps.count(low ? 'unseenLow' : 'unseen');
      const shown = file.startsWith(`${watch.tree}/`) ? file.slice(watch.tree.length + 1) : file;
      this.deps.log(`guard (measure): ${shown}, held by ${holder}, changed during a command of ${this.who(watch.agent)} with no write seen (${low ? 'low' : 'high'}: ${why})`);
    }
  }

  /** A session in the log: its name, and the start of its id (two sessions in a folder often have the same name). */
  private who(agent: Agent): string {
    return `"${this.deps.nameOf(agent)}" (${agent.id.slice(0, 8)})`;
  }

  /** Commands with no end seen for long: let go. */
  private forget(now: number): void {
    for (const [call, at] of this.calls) if (now - at.at > UNSEEN_STALE_MS) this.close(call, at);
  }
}
