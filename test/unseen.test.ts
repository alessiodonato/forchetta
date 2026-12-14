import { describe, expect, it } from 'vitest';
import { type FileStamp, Unseen, UNSEEN_LONG_MS, UNSEEN_MAX_FILES, UNSEEN_SETTLE_MS, UNSEEN_STALE_MS } from '../src/daemon/unseen.ts';
import { type Agent, newAgent } from '../src/daemon/state.ts';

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
  const counts: string[] = [];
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
    treeOf: (agent) => agent.cwd,
    count: (kind) => counts.push(kind),
    log: (line) => lines.push(line),
    nameOf: (agent) => agent.id,
    later: (run, ms) => later.push({ at: now + ms, run }),
    now: () => now,
  });
  const agent = (id: string, cwd = SHOP): Agent => newAgent({ id, cwd, control: { kind: 'tmux', session: `fk-${id}` }, state: 'working' }, now);
  const pre = (a: Agent, id: string, extra: Record<string, unknown> = {}): void => unseen.before(a, { hook_event_name: 'PreToolUse', session_id: a.id, tool_name: 'Bash', tool_input: { command: 'node fix.js', ...extra }, tool_use_id: id });
  const post = (a: Agent, id: string, event = 'PostToolUse'): void => unseen.hook(a, { hook_event_name: event, session_id: a.id, tool_name: 'Bash', tool_input: { command: 'node fix.js' }, tool_use_id: id });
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
  return { unseen, stamps, held, written, counts, lines, maxes, agent, pre, post, advance, change, now: () => now };
}

/** A world where "holder" holds src/api.ts of the shop. */
function shop() {
  const w = world();
  const holder = w.agent('holder');
  w.stamps.set(API, { size: 10, mtimeMs: 1 });
  w.held.set(SHOP, [{ file: API, holder }]);
  return { ...w, holder };
}

describe('what a command changes with no write seen', () => {
  it('a held file changed during a command alone in its folder: counted high, with a line in the log', () => {
    const w = shop();
    const runner = w.agent('runner');
    w.pre(runner, 't1');
    expect(w.counts).toEqual(['watched']);
    expect(w.maxes).toEqual([UNSEEN_MAX_FILES]);
    w.change(API);
    w.post(runner, 't1');
    // Not before the hooks of the others had their time.
    w.advance(UNSEEN_SETTLE_MS - 1);
    expect(w.counts).toEqual(['watched']);
    w.advance(1);
    expect(w.counts).toEqual(['watched', 'unseen']);
    expect(w.lines).toEqual([`guard (measure): src/api.ts, held by "holder" (holder), changed during a command of "runner" (runner) with no write seen (high: alone there)`]);
    expect(w.unseen.sizes).toEqual({ calls: 0, watches: 0 });
  });

  it('a write seen explains the change; a file unchanged says nothing', () => {
    const w = shop();
    const runner = w.agent('runner');
    w.pre(runner, 't1');
    w.change(API);
    w.written.push({ file: API, at: w.now() });
    w.post(runner, 't1');
    w.advance(UNSEEN_SETTLE_MS);
    w.pre(runner, 't2');
    w.post(runner, 't2');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(['watched', 'watched']);
    expect(w.lines).toEqual([]);
  });

  it('two commands at work in the same folder: low for both; a command in another folder changes nothing of it', () => {
    const w = shop();
    const runner = w.agent('runner');
    const other = w.agent('other');
    const away = w.agent('away', '/p/site');
    w.pre(away, 'a1');
    w.pre(runner, 't1');
    w.pre(other, 'o1');
    w.change(API);
    w.post(runner, 't1');
    w.post(other, 'o1');
    w.post(away, 'a1');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts.filter((kind) => kind !== 'watched')).toEqual(['unseenLow', 'unseenLow']);
    expect(w.lines.every((line) => line.endsWith('(low: with other commands there)'))).toBe(true);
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
    expect(w.counts).toEqual(['watched', 'watched', 'unseenLow']);
  });

  it('in the background: looked at again when its turn ends, and low', () => {
    const w = shop();
    const runner = w.agent('runner');
    w.pre(runner, 'b1', { run_in_background: true });
    w.post(runner, 'b1');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.unseen.sizes).toEqual({ calls: 1, watches: 1 });
    w.change(API);
    w.unseen.hook(runner, { hook_event_name: 'Stop', session_id: 'runner' });
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(['watched', 'unseenLow']);
    expect(w.lines[0]).toMatch(/\(low: in the background\)$/);
    expect(w.unseen.sizes).toEqual({ calls: 0, watches: 0 });
  });

  it('a file gone counts; a command that failed is looked at too; one that took long is less sure', () => {
    const w = shop();
    const runner = w.agent('runner');
    w.pre(runner, 't1');
    w.stamps.delete(API);
    w.post(runner, 't1', 'PostToolUseFailure');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(['watched', 'unseen']);
    w.stamps.set(API, { size: 1, mtimeMs: 1 });
    w.pre(runner, 't2');
    w.advance(UNSEEN_LONG_MS + 1);
    w.change(API);
    w.post(runner, 't2');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(['watched', 'unseen', 'watched', 'unseenLow']);
    expect(w.lines.at(-1)).toMatch(/\(low: a long one\)$/);
  });

  it('nothing held: nothing looked at, nothing counted; a tool that is not a command is not one', () => {
    const w = world();
    const runner = w.agent('runner');
    w.pre(runner, 't1');
    expect(w.counts).toEqual([]);
    expect(w.unseen.sizes).toEqual({ calls: 1, watches: 0 });
    w.post(runner, 't1');
    expect(w.unseen.sizes).toEqual({ calls: 0, watches: 0 });
    w.unseen.before(runner, { hook_event_name: 'PreToolUse', session_id: 'runner', tool_name: 'Edit', tool_input: { file_path: API }, tool_use_id: 'e1' });
    expect(w.unseen.sizes).toEqual({ calls: 0, watches: 0 });
  });

  it('a command asked to you is not looked at, but it is at work there: the others are less sure', () => {
    const w = shop();
    const runner = w.agent('runner');
    const other = w.agent('other');
    w.pre(runner, 'g1');
    w.unseen.before(runner, { hook_event_name: 'PreToolUse', session_id: 'runner', tool_name: 'Bash', tool_input: { command: 'git checkout .' }, tool_use_id: 'g2' }, true);
    expect(w.counts).toEqual(['watched']);
    w.post(runner, 'g1');
    w.pre(other, 'o1');
    w.change(API);
    w.post(other, 'o1');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(['watched', 'watched', 'unseenLow', 'unseenLow']);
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
    expect(w.counts).toEqual(['watched', 'unseenLow']);
    // Its turn ended: no more.
    w.unseen.hook(runner, { hook_event_name: 'Stop', session_id: 'runner' });
    expect(w.unseen.sizes).toEqual({ calls: 0, watches: 0 });
    w.pre(other, 'o2');
    w.change(API);
    w.post(other, 'o2');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(['watched', 'unseenLow', 'watched', 'unseen']);
  });

  it('at the end of a turn, a command whose end never came (refused, stopped) goes, with what it watched', () => {
    const w = shop();
    const runner = w.agent('runner');
    const other = w.agent('other');
    w.pre(runner, 'r1');
    w.change(API);
    // The Stop of a subagent is not the end of the turn of its session.
    w.unseen.hook(runner, { hook_event_name: 'Stop', session_id: 'runner', agent_id: 'sub' });
    expect(w.unseen.sizes).toEqual({ calls: 1, watches: 1 });
    w.unseen.hook(runner, { hook_event_name: 'StopFailure', session_id: 'runner' });
    expect(w.unseen.sizes).toEqual({ calls: 0, watches: 0 });
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(['watched']);
    w.pre(other, 'o1');
    w.change(API);
    w.post(other, 'o1');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(['watched', 'watched', 'unseen']);
  });

  it('a command in the background with no end of its turn for long is looked at then, not lost', () => {
    const w = shop();
    const runner = w.agent('runner');
    const other = w.agent('other');
    w.pre(runner, 'b1', { run_in_background: true });
    w.post(runner, 'b1');
    w.change(API);
    w.advance(UNSEEN_STALE_MS + 1);
    w.pre(other, 'o1');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(['watched', 'watched', 'unseenLow']);
    expect(w.lines[0]).toMatch(/^guard \(measure\): src\/api\.ts, held by "holder" \(holder\), changed during a command of "runner" \(runner\) .*\(low: in the background\)$/);
  });

  it('a command whose end never came is forgotten after a while, and makes no later one less sure', () => {
    const w = shop();
    const runner = w.agent('runner');
    const other = w.agent('other');
    w.pre(runner, 't1');
    w.advance(UNSEEN_STALE_MS + 1);
    w.pre(other, 'o1');
    expect(w.unseen.sizes).toEqual({ calls: 1, watches: 1 });
    w.change(API);
    w.post(other, 'o1');
    w.advance(UNSEEN_SETTLE_MS);
    expect(w.counts).toEqual(['watched', 'watched', 'unseen']);
  });
});
