import type { Agent, QueuedCommand } from '../shared/agent.ts';
import { canMove } from '../shared/moves.ts';
import type { EnqueueResult } from './commands.ts';
import type { SpawnResult } from './spawn.ts';

// A session moved to another folder ("to another folder…", in the ⋯ of its pane; issue #18): the page starts a new
// session in the folder chosen, as from New, and the session it came from ends with /exit once the new one has
// started. Started means that Claude Code said hello (SessionStart) and the process was still there a few seconds
// later: the answer to the spawn comes before that when a folder never trusted asks first. Never before: a new one
// that does not start, or ends first, leaves the old one open, and a /exit still waiting is taken back.
//
// The /exit is the one of automations (Commander.enqueueExit): typed when the session is free, never into a dialog
// nor over a text in its prompt, keeping its worktree. And for a move, only with nothing of the session under way
// (shared/moves.ts), looked at again right before it is typed, unless you said to close it all the same. Its
// conversation stays: `claude --resume` in its folder finds it, and its box stays a while, ended, as any other.
//
// What waits here is in memory only. After a restart of the daemon, a move whose new session had not started yet
// leaves the old one open; a /exit already queued goes on as any command, with the same look at what is under way.

export interface MovesOptions {
  agent: (id: string) => Agent | undefined;
  exit: (agentId: string, move: { to: string; evenWithWork?: boolean }) => EnqueueResult;
  cancel: (agentId: string, commandId: string) => boolean;
  log: (message: string, level?: 'info' | 'warn' | 'error') => void;
  now?: () => number;
  /** How long the new session stays up after its hello before the old one closes. */
  settleMs?: number;
  /** How long a move waits for the new session to start: a folder never trusted asks first. */
  waitMs?: number;
  tickMs?: number;
}

interface Move {
  from: string;
  to: string;
  evenWithWork: boolean;
  at: number;
  /** When the new session said hello. */
  helloAt?: number;
  /** The /exit queued for the old one. */
  commandId?: string;
}

export const MOVE_SETTLE_MS = 5_000;
export const MOVE_WAIT_MS = 30 * 60_000;

const WAITING: QueuedCommand['status'][] = ['in-coda', 'bloccato'];

export class Moves {
  /** By the new session. */
  private readonly moves = new Map<string, Move>();
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly now: () => number;

  constructor(private readonly options: MovesOptions) {
    this.now = options.now ?? Date.now;
    this.timer = setInterval(() => this.tick(), options.tickMs ?? 5_000);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** The moves under way, for the tests and the log: the old session and the new one. */
  list(): Array<{ from: string; to: string; exitQueued: boolean }> {
    return [...this.moves.values()].map((move) => ({ from: move.from, to: move.to, exitQueued: move.commandId !== undefined }));
  }

  /** The new session `to` started from the panel in place of `from`. */
  started(from: string, to: string, evenWithWork: boolean): void {
    const move: Move = { from, to, evenWithWork, at: this.now() };
    this.moves.set(to, move);
    this.options.log(`move: ${this.name(from)} → ${this.name(to)}: it closes once the new session has started`);
    this.check(move);
  }

  /** After every change of a session: one of a move may have started, ended, or closed. */
  agentChanged(agent: Agent): void {
    for (const move of this.moves.values()) if (move.from === agent.id || move.to === agent.id) this.check(move);
  }

  /** Every few seconds: a new session that stayed up long enough, a move that waited too long. */
  tick(): void {
    for (const move of [...this.moves.values()]) this.check(move);
  }

  private name(id: string): string {
    const agent = this.options.agent(id);
    return agent ? (agent.team?.label ?? agent.project) : id.slice(0, 8);
  }

  private drop(move: Move, why: string, level: 'info' | 'warn' = 'info'): void {
    if (this.moves.get(move.to) !== move) return;
    this.moves.delete(move.to);
    this.options.log(`move: ${this.name(move.from)} → ${this.name(move.to)}: ${why}`, level);
  }

  private check(move: Move): void {
    if (this.moves.get(move.to) !== move) return;
    const now = this.now();
    const from = this.options.agent(move.from);
    const to = this.options.agent(move.to);
    if (!to || to.state === 'ended') {
      // The new one is gone: the old one stays, and its /exit, if it still waits, is taken back.
      const command = move.commandId ? from?.commands?.find((one) => one.id === move.commandId) : undefined;
      const takenBack = command !== undefined && WAITING.includes(command.status) && this.options.cancel(move.from, command.id);
      return this.drop(move, `the new session ended${takenBack ? ' before the old one closed: its /exit taken back, it stays open' : ''}`, 'warn');
    }
    if (!from || from.state === 'ended') return this.drop(move, from ? 'the old session ended' : 'the old session is gone');
    if (move.commandId !== undefined) {
      const command = from.commands?.find((one) => one.id === move.commandId);
      // Not sent, and no longer waiting: cancelled, or it stays open (the reason is on its box).
      if (!command || (!WAITING.includes(command.status) && command.status !== 'inviato' && command.status !== 'confermato')) this.drop(move, `the old session stays open${command?.reason ? `: ${command.reason}` : ''}`);
      return;
    }
    if (!to.sessionId) {
      if (now - move.at > (this.options.waitMs ?? MOVE_WAIT_MS)) this.drop(move, 'the new session did not start in time: the old one stays open', 'warn');
      return;
    }
    if (move.helloAt === undefined) {
      move.helloAt = now;
      const settle = this.options.settleMs ?? MOVE_SETTLE_MS;
      const timer = setTimeout(() => this.check(move), settle);
      timer.unref?.();
      if (settle > 0) return;
    }
    if (now - move.helloAt < (this.options.settleMs ?? MOVE_SETTLE_MS)) return;
    const queued = this.options.exit(move.from, { to: to.cwd ?? to.project, ...(move.evenWithWork ? { evenWithWork: true } : {}) });
    if (!queued.ok) return this.drop(move, `/exit not queued: ${queued.error}`, 'warn');
    move.commandId = queued.command.id;
  }
}

/**
 * A spawn from the panel of a new session. With `replaces` (the page's choice), in place of that session: refused for
 * one Forchetta cannot close (a member of a team of agents, one outside its tmux); for one that ended meanwhile, a
 * plain spawn. `force`: it closes also with work of it under way.
 */
export async function spawnInPlace<T extends { replaces?: string; force?: boolean }>(
  input: T,
  agent: (id: string) => Agent | undefined,
  spawn: (input: T) => Promise<SpawnResult>,
  moves: Moves | undefined,
): Promise<SpawnResult> {
  const from = input.replaces === undefined ? undefined : agent(input.replaces);
  if (from && from.state !== 'ended' && !canMove(from)) {
    return { ok: false, error: from.team?.crew !== undefined ? 'a member of a team of agents ends with its team: it cannot move' : 'outside the tmux of Forchetta: it cannot be closed from here' };
  }
  const result = await spawn(input);
  if (result.ok && from && from.state !== 'ended') moves?.started(from.id, result.agentId, input.force === true);
  return result;
}
