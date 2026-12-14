import { describe, expect, it } from 'vitest';
import {
  BASH_TIMEOUT_MS,
  type FileStamp,
  Unseen,
  UNSEEN_BACKGROUND_STALE_MS,
  UNSEEN_FOREGROUND_STALE_MS,
  UNSEEN_LONG_MS,
  UNSEEN_MAX_FILES,
  UNSEEN_SETTLE_MS,
  type UnseenKind,
} from '../src/daemon/unseen.ts';
import { type Agent, type HookPayload, newAgent } from '../src/daemon/state.ts';

// The measurement of point 1: how often a file another session holds changes during a command of Bash or
// PowerShell with no write seen (a script that writes it by itself). It counts, and says it in the log; nothing else.

const SHOP = '/p/shop';
const API = `${SHOP}/src/api.ts`;

function world() {
  let now = 1_000_000;
  const stamps = new Map<string, FileStamp>();
  /** By folder: the files held, and by whom. */
  const held = new Map<string, Array<{ file: string; holder: Agent }>>();
  const written: Array<{ file: string; at: number }> = [];
  /** The folders where a live session has a shell in the background. */
  const busy = new Set<string>();
  const counts: Record<UnseenKind, number> = { watched: 0, unseen: 0, unseenLow: 0 };
  const countCalls: Array<[UnseenKind, number]> = [];
  const lines: string[] = [];
  const maxes: number[] = [];
  const later: Array<{ at: number; run: () => void }> = [];
  const unseen = new Unseen({
    held: (tree, agent, max) => {
      maxes.push(max);
      return (held.get(tree) ?? []).filter((one) => one.holder.id !== agent.id);
    },
    stat: (file) => stamps.get(file),
    wroteSince: (file, since) => written.some((one) => one.file === file && one.at >= since),
    // What the line writes, as the guard reads it: here, in the input of the test.
    lineWrites: (_agent, payload) => (payload.tool_input as { writes?: string[] } | undefined)?.writes ?? [],
    busy: (tree) => busy.has(tree),
    treeOf: (agent) => agent.cwd,
    count: (kind, n) => {
      counts[kind] += n;
      countCalls.push([kind, n]);
    },
    log: (line) => lines.push(line),
    nameOf: (agent) => agent.id,
    later: (run, ms) => later.push({ at: now + ms, run }),
    now: () => now,
  });
  const agent = (id: string, cwd = SHOP): Agent => newAgent({ id, cwd, control: { kind: 'tmux', session: `fk-${id}` }, state: 'working' }, now);
  const pre = (a: Agent, id: string, extra: Record<string, unknown> = {}): void => unseen.before(a, { hook_event_name: 'PreToolUse', session_id: a.id, tool_name: 'Bash', tool_input: { command: 'node fix.js', ...extra }, tool_use_id: id });
  const post = (a: Agent, id: string, event = 'PostToolUse'): void => unseen.hook(a, { hook_event_name: event, session_id: a.id, tool_name: 'Bash', tool_input: { command: 'node fix.js' }, tool_use_id: id });
  const end = (a: Agent, event: string, extra: Partial<HookPayload> = {}): void => unseen.hook(a, { hook_event_name: event, session_id: a.id, ...extra });
  /** Time goes on, and what was to run then runs. */
  const advance = (ms: number): void => {
    now += ms;
    for (const one of [...later]) {
      if (one.at > now) continue;
      later.splice(later.indexOf(one), 1);
      one.run();
    }
  };
  const change = (file: string): void => void stamps.set(file, { size: (stamps.get(file)?.size ?? 0) + 1, mtimeMs: now });
  return { unseen, stamps, held, written, busy, counts, countCalls, lines, maxes, agent, pre, post, end, advance, change, now: () => now };
}

/** A world where "holder" holds src/api.ts of the shop. */
function shop() {
  const w = world();
  const holder = w.agent('holder');
  w.stamps.set(API, { size: 10, mtimeMs: 1 });
  w.held.set(SHOP, [{ file: API, holder }]);
  return { ...w, holder };
}

const counted = (watched: number, unseen: number, unseenLow: number) => ({ watched, unseen, unseenLow });

describe('what a command changes with no write seen', () => {
  it('a held file changed during a command alone in its folder: counted high when it is looked at again, with a line in the log', () => {
    const w = shop();
    const runner = w.agent('runner');
    w.pre(runner, 't1');
    expect(w.maxes).toEqual([UNSEEN_MAX_FILES]);
    w.change(API);
    w.post(runner, 't1');
    // Not before the hooks of the others had their time.
    w.advance(UNSEEN_SETTLE_MS - 1);
    expect(w.counts).toEqual(counted(0, 0, 0));
    w.advance(1);
    expect(w.counts).toEqual(counted(1, 1, 0));
    expect(w.lines).toEqual([`guard (measure): src/api.ts, held by "holder" (holder), changed during a command of "runner" (runner) with no write seen (high: alone there)`]);
    expect(w.unseen.sizes).toEqual({ calls: 0, watches: 0 });
  });

  it('a write seen explains the change, and so does what the line of the command writes; a file unchanged says nothing', () => {
    const w = shop();
    const runner = w.agent('runner');
    w.pre(runner, 't1');
    w.change(API);
    w.written.push({ file: API, at: w.now() });
    w.post(runner, 't1');
    w.advance(UNSEEN_SETTLE_MS);
    // A write the guard read from the line: one you let through, and the command failed after it.
    w.pre(runner, 't2', { writes: [API] });
    w.change(API);
    w.post(runner, 't2', 'PostToolUseFailure');
    w.advance(UNSEEN_SETTLE_MS);
    w.pre(runner, 't3');
    w.post(runner, 't3');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(counted(3, 0, 0));
    expect(w.lines).toEqual([]);
  });

  it('two commands at work in the same folder: low, and the change both saw is counted once', () => {
    const w = shop();
    const runner = w.agent('runner');
    const other = w.agent('other');
    w.pre(runner, 't1');
    w.pre(other, 'o1');
    w.change(API);
    w.post(runner, 't1');
    w.post(other, 'o1');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(counted(2, 0, 1));
    expect(w.lines).toHaveLength(1);
    expect(w.lines[0]).toMatch(/\(low: with other commands there\)$/);
    // A change after it is another one.
    w.pre(runner, 't2');
    w.change(API);
    w.post(runner, 't2');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(counted(3, 1, 1));
  });

  it('a command in another folder at the same time: the command is still alone in its own', () => {
    const w = shop();
    const runner = w.agent('runner');
    const away = w.agent('away', '/p/site');
    w.pre(away, 'a1');
    w.pre(runner, 't1');
    w.change(API);
    w.post(runner, 't1');
    w.advance(UNSEEN_SETTLE_MS);
    w.post(away, 'a1');
    expect(w.counts).toEqual(counted(1, 1, 0));
  });

  it('a command that starts while another waits to be looked at again: the first is less sure', () => {
    const w = shop();
    const runner = w.agent('runner');
    const other = w.agent('other');
    w.pre(runner, 't1');
    w.change(API);
    w.post(runner, 't1');
    w.pre(other, 'o1');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(counted(1, 0, 1));
  });

  it('in the background: at work until the end of its turn, looked at then, and low', () => {
    const w = shop();
    const runner = w.agent('runner');
    w.pre(runner, 'b1', { run_in_background: true });
    w.post(runner, 'b1');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.unseen.sizes).toEqual({ calls: 1, watches: 1 });
    w.change(API);
    w.end(runner, 'Stop');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(counted(1, 0, 1));
    expect(w.lines[0]).toMatch(/\(low: in the background\)$/);
    expect(w.unseen.sizes).toEqual({ calls: 0, watches: 0 });
  });

  it('a command whose end comes at its time was moved to the background: at work until the end of its turn', () => {
    const w = shop();
    const runner = w.agent('runner');
    const other = w.agent('other');
    w.pre(runner, 't1');
    w.advance(BASH_TIMEOUT_MS);
    w.post(runner, 't1');
    expect(w.unseen.sizes).toEqual({ calls: 1, watches: 1 });
    // Still at work: a command of another session there is less sure.
    w.pre(other, 'o1');
    w.change(API);
    w.post(other, 'o1');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(counted(1, 0, 1));
    // Its own look, at the end of its turn: the same change, not counted again.
    w.end(runner, 'Stop');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(counted(2, 0, 1));
    // With a time of its own, a command that ends before it is not moved.
    w.pre(runner, 't2', { timeout: 5 * 60_000 });
    w.advance(BASH_TIMEOUT_MS);
    w.post(runner, 't2');
    expect(w.unseen.sizes).toEqual({ calls: 0, watches: 1 });
  });

  it('a file gone counts; a command that failed is looked at too; one that took long is less sure', () => {
    const w = shop();
    const runner = w.agent('runner');
    w.pre(runner, 't1');
    w.stamps.delete(API);
    w.post(runner, 't1', 'PostToolUseFailure');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(counted(1, 1, 0));
    w.stamps.set(API, { size: 1, mtimeMs: 1 });
    w.pre(runner, 't2', { timeout: 5 * 60_000 });
    w.advance(UNSEEN_LONG_MS + 1);
    w.change(API);
    w.post(runner, 't2');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(counted(2, 1, 1));
    expect(w.lines.at(-1)).toMatch(/\(low: a long one\)$/);
  });

  it('nothing held: nothing looked at, nothing counted; a tool that is not a command is not one', () => {
    const w = world();
    const runner = w.agent('runner');
    w.pre(runner, 't1');
    expect(w.unseen.sizes).toEqual({ calls: 1, watches: 0 });
    w.post(runner, 't1');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.unseen.sizes).toEqual({ calls: 0, watches: 0 });
    w.unseen.before(runner, { hook_event_name: 'PreToolUse', session_id: 'runner', tool_name: 'Edit', tool_input: { file_path: API }, tool_use_id: 'e1' });
    expect(w.unseen.sizes).toEqual({ calls: 0, watches: 0 });
    expect(w.counts).toEqual(counted(0, 0, 0));
  });

  it('a command asked to you is not looked at, but it is at work there: the others are less sure', () => {
    const w = shop();
    const runner = w.agent('runner');
    const other = w.agent('other');
    w.unseen.before(runner, { hook_event_name: 'PreToolUse', session_id: 'runner', tool_name: 'Bash', tool_input: { command: 'git checkout .' }, tool_use_id: 'g1' }, true);
    expect(w.unseen.sizes).toEqual({ calls: 1, watches: 0 });
    w.pre(other, 'o1');
    w.change(API);
    w.post(other, 'o1');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(counted(1, 0, 1));
  });

  it('a command in the background is at work until the end of its turn, also with no file to look at', () => {
    const w = world();
    const runner = w.agent('runner');
    const other = w.agent('other');
    w.pre(runner, 'b1', { run_in_background: true });
    w.post(runner, 'b1');
    expect(w.unseen.sizes).toEqual({ calls: 1, watches: 0 });
    // Files held only now: the command of the other one is less sure, while the background one may still run.
    w.stamps.set(API, { size: 10, mtimeMs: 1 });
    w.held.set(SHOP, [{ file: API, holder: w.agent('holder') }]);
    w.pre(other, 'o1');
    w.change(API);
    w.post(other, 'o1');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(counted(1, 0, 1));
    // Its turn ended: no more.
    w.end(runner, 'Stop');
    expect(w.unseen.sizes).toEqual({ calls: 0, watches: 0 });
    w.pre(other, 'o2');
    w.change(API);
    w.post(other, 'o2');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(counted(2, 1, 1));
  });

  it('a session with a shell still in the background in the folder: less sure, also when it shows up meanwhile; elsewhere, not', () => {
    const w = shop();
    const runner = w.agent('runner');
    w.busy.add('/p/site');
    w.pre(runner, 't1');
    w.change(API);
    w.post(runner, 't1');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(counted(1, 1, 0));
    w.busy.add(SHOP);
    w.pre(runner, 't2');
    w.change(API);
    w.post(runner, 't2');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(counted(2, 1, 1));
    w.busy.delete(SHOP);
    w.pre(runner, 't3');
    w.change(API);
    w.post(runner, 't3');
    w.busy.add(SHOP);
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(counted(3, 1, 2));
    // There at the start of a command, gone at its end: it was at work during it.
    w.pre(runner, 't4');
    w.busy.delete(SHOP);
    w.change(API);
    w.post(runner, 't4');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(counted(4, 1, 3));
  });

  it('at the end of a turn or of the session, a command whose end never came (refused, stopped) goes, with what it watched', () => {
    const w = shop();
    const runner = w.agent('runner');
    const other = w.agent('other');
    w.pre(runner, 'r1');
    w.change(API);
    // The Stop of a subagent is not the end of the turn of its session.
    w.end(runner, 'Stop', { agent_id: 'sub' });
    expect(w.unseen.sizes).toEqual({ calls: 1, watches: 1 });
    w.end(runner, 'StopFailure');
    expect(w.unseen.sizes).toEqual({ calls: 0, watches: 0 });
    w.pre(runner, 'r2');
    w.end(runner, 'SessionEnd');
    expect(w.unseen.sizes).toEqual({ calls: 0, watches: 0 });
    // Ended in the registry of the daemon, with no hook of its end.
    w.pre(runner, 'r3');
    w.unseen.ended(runner);
    expect(w.unseen.sizes).toEqual({ calls: 0, watches: 0 });
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(counted(0, 0, 0));
    w.pre(other, 'o1');
    w.change(API);
    w.post(other, 'o1');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(counted(1, 1, 0));
  });

  it('in the background with no end of its turn for long: looked at then, not lost; not let go at the time of one in the foreground', () => {
    const w = shop();
    const runner = w.agent('runner');
    const other = w.agent('other');
    w.pre(runner, 'b1', { run_in_background: true });
    w.post(runner, 'b1');
    w.change(API);
    w.advance(UNSEEN_FOREGROUND_STALE_MS + 1);
    w.pre(w.agent('away', '/p/site'), 'a1');
    expect(w.unseen.sizes).toEqual({ calls: 2, watches: 1 });
    w.advance(UNSEEN_BACKGROUND_STALE_MS - UNSEEN_FOREGROUND_STALE_MS);
    w.pre(other, 'o1');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(counted(1, 0, 1));
    expect(w.lines[0]).toMatch(/^guard \(measure\): src\/api\.ts, held by "holder" \(holder\), changed during a command of "runner" \(runner\) .*\(low: in the background\)$/);
  });

  it('in the foreground with no end: let go after the most time of Bash, and it makes no later one less sure', () => {
    const w = shop();
    const runner = w.agent('runner');
    const other = w.agent('other');
    w.pre(runner, 't1');
    w.advance(UNSEEN_FOREGROUND_STALE_MS + 1);
    w.pre(other, 'o1');
    expect(w.unseen.sizes).toEqual({ calls: 1, watches: 1 });
    w.change(API);
    w.post(other, 'o1');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(counted(1, 1, 0));
  });

  it('two sessions with the same command and no tool_use_id: two calls, not one', () => {
    const w = shop();
    const runner = w.agent('runner');
    const other = w.agent('other');
    const bash = (a: Agent, event: string): HookPayload => ({ hook_event_name: event, session_id: a.id, tool_name: 'Bash', tool_input: { command: 'pnpm test' } });
    w.unseen.before(runner, bash(runner, 'PreToolUse'));
    w.unseen.before(other, bash(other, 'PreToolUse'));
    expect(w.unseen.sizes).toEqual({ calls: 2, watches: 2 });
    w.unseen.hook(runner, bash(runner, 'PostToolUse'));
    expect(w.unseen.sizes).toEqual({ calls: 1, watches: 2 });
  });

  it('many files of one command: one count for each kind, a line for each file', () => {
    const w = world();
    const runner = w.agent('runner');
    const holder = w.agent('holder');
    const files = [API, `${SHOP}/src/b.ts`, `${SHOP}/src/c.ts`];
    for (const file of files) w.stamps.set(file, { size: 1, mtimeMs: 1 });
    w.held.set(SHOP, files.map((file) => ({ file, holder })));
    w.pre(runner, 't1');
    for (const file of files) w.change(file);
    w.post(runner, 't1');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.countCalls).toEqual([
      ['watched', 1],
      ['unseen', 3],
    ]);
    expect(w.lines).toHaveLength(3);
  });

  it('the paths of Windows: the file is shown from its folder', () => {
    const w = world();
    const tree = 'C:/Users/me/shop';
    const file = `${tree}/src/api.ts`;
    const runner = w.agent('runner', tree);
    w.stamps.set(file, { size: 1, mtimeMs: 1 });
    w.held.set(tree, [{ file, holder: w.agent('holder', tree) }]);
    w.pre(runner, 't1');
    w.change(file);
    w.post(runner, 't1');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.lines).toEqual([`guard (measure): src/api.ts, held by "holder" (holder), changed during a command of "runner" (runner) with no write seen (high: alone there)`]);
  });
});
