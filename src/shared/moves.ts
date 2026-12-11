import type { Agent, InBackground } from './agent.ts';

// A session moved to another folder ("to another folder…", in the ⋯ of its pane): a new session starts in the folder
// you choose, and this one ends with /exit once the new one has started (daemon/moves.ts). Here: which sessions can
// move, and what of a session is under way, which its /exit would stop. No Node module here: the page uses it too.

/**
 * A session Forchetta can close for you: in its tmux (it types /exit there), not ended, and not a member of a team of
 * agents, which counts on it and ends it with its run.
 */
export const canMove = (agent: Pick<Agent, 'control' | 'state' | 'team'>): boolean => agent.control.kind === 'tmux' && agent.state !== 'ended' && agent.team?.crew === undefined;

/** A wakeup of /loop overdue this long with no turn since: Claude Code no longer has it. */
export const LOOP_STALE_MS = 60 * 60_000;

/** What it left going that still goes: a monitor before its time, a wakeup not long overdue, a cron job. */
export function stillGoing(items: readonly InBackground[] | undefined, now: number): InBackground[] {
  return (items ?? []).filter((one) => {
    if (one.until === undefined) return true;
    if (one.kind === 'monitor') return one.until > now;
    return now < one.until + LOOP_STALE_MS;
  });
}

const count = (n: number, one: string, many: string): string => (n === 1 ? one : `${n} ${many}`);

/**
 * What of the session its /exit would stop, in words; empty when Forchetta sees nothing. `shell`: whether the file of
 * its process says now that a command runs in the background; without it, what the last reading said.
 */
export function workUnderWay(agent: Pick<Agent, 'subagents' | 'backgroundShell' | 'inBackground'>, now: number, shell?: boolean): string[] {
  const work: string[] = [];
  const subagents = agent.subagents?.filter((subagent) => subagent.state === 'running' || subagent.state === 'waiting').length ?? 0;
  if (subagents > 0) work.push(count(subagents, 'a subagent at work', 'subagents at work'));
  if (shell ?? agent.backgroundShell === true) work.push('a command running in the background');
  const going = stillGoing(agent.inBackground, now);
  const monitors = going.filter((one) => one.kind === 'monitor').length;
  if (monitors > 0) work.push(count(monitors, 'a monitor', 'monitors'));
  if (going.some((one) => one.kind === 'loop')) work.push('a /loop waiting for its next round');
  const crons = going.filter((one) => one.kind === 'cron').length;
  if (crons > 0) work.push(count(crons, 'a cron job of its own', 'cron jobs of its own'));
  return work;
}

/** Why its /exit waits: it is at work, or waits for you. Undefined for a session at rest, which closes at once. */
export function closesWhen(agent: Pick<Agent, 'state'>): string | undefined {
  switch (agent.state) {
    case 'working':
      return 'it is at work: it closes when its turn ends';
    case 'waiting':
      return 'it waits for your answer: it closes when its turn ends';
    case 'compacting':
      return 'it is compacting: it closes after that';
    case 'starting':
      return 'it is starting: it closes once it is ready';
    case 'error':
      return 'it stopped on an error: it closes once it is ready again';
    default:
      return undefined;
  }
}
