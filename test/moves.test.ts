import { afterEach, describe, expect, it } from 'vitest';
import type { EnqueueResult } from '../src/daemon/commands.ts';
import { Moves, type MovesOptions, spawnInPlace } from '../src/daemon/moves.ts';
import type { SpawnResult } from '../src/daemon/spawn.ts';
import { newAgent } from '../src/daemon/state.ts';
import type { Agent, QueuedCommand } from '../src/shared/agent.ts';
import { canMove, closesWhen, LOOP_STALE_MS, stillGoing, workUnderWay } from '../src/shared/moves.ts';
import { commandLine, label, movedExit } from '../src/ui/Commands.tsx';
import { moveChoice, recentFolders } from '../src/ui/NewSession.tsx';

// A session moved to another folder (issue #18): which sessions can move, what of one is under way, and the daemon
// that closes the old one only once the new one has started.

const NOW = 1_000_000_000;
const session = (id: string, extra: Partial<Agent> = {}): Agent => ({
  ...newAgent({ id, cwd: `/Users/dev/${id}`, control: { kind: 'tmux', session: `fk-${id}`, paneId: '%1' }, state: 'idle' }, NOW),
  ...extra,
});
const subagent = (state: 'running' | 'waiting' | 'done') => ({ type: 'Explore', state, startedAt: NOW });

describe('which sessions can move', () => {
  it('those Forchetta can close: in its tmux, not ended, not in a team of agents', () => {
    expect(canMove(session('a'))).toBe(true);
    expect(canMove(session('a', { state: 'working' }))).toBe(true);
    // A name and a color of yours are not a team of agents.
    expect(canMove(session('a', { team: { label: 'frontend', color: 'blue', group: 'web' } }))).toBe(true);
    expect(canMove(session('a', { state: 'ended' }))).toBe(false);
    expect(canMove(session('a', { control: { kind: 'readonly', reason: 'fuori-tmux' } }))).toBe(false);
    expect(canMove(session('a', { team: { crew: 'c1', role: 'developer' } }))).toBe(false);
  });
});

describe('what of a session is under way', () => {
  it('nothing, for a session at rest with nothing of its own going', () => {
    expect(workUnderWay(session('a'), NOW)).toEqual([]);
    expect(workUnderWay(session('a', { subagents: [subagent('done')] }), NOW)).toEqual([]);
  });

  it('its subagents at work, a command in the background, its monitors, a /loop, its cron jobs', () => {
    const busy = session('a', {
      subagents: [subagent('running'), subagent('waiting'), subagent('done')],
      backgroundShell: true,
      inBackground: [
        { kind: 'monitor', id: 't1', label: 'errors in deploy.log', at: NOW - 1000, until: NOW + 60_000 },
        { kind: 'loop', label: 'check the CI', at: NOW - 1000, until: NOW + 60_000 },
        { kind: 'cron', id: 'j1', label: 'the smoke test', at: NOW - 1000 },
        { kind: 'cron', id: 'j2', label: 'the report', at: NOW - 1000 },
      ],
    });
    expect(workUnderWay(busy, NOW)).toEqual(['2 subagents at work', 'a command running in the background', 'a monitor', 'a /loop waiting for its next round', '2 cron jobs of its own']);
  });

  it('what the file of the process says now counts over the last reading', () => {
    expect(workUnderWay(session('a', { backgroundShell: true }), NOW, false)).toEqual([]);
    expect(workUnderWay(session('a'), NOW, true)).toEqual(['a command running in the background']);
  });

  it('a monitor past its time, and a wakeup long overdue, are over', () => {
    const items = [
      { kind: 'monitor' as const, id: 't1', label: 'm', at: NOW - 10_000, until: NOW - 1 },
      { kind: 'loop' as const, label: 'l', at: NOW - LOOP_STALE_MS - 10_000, until: NOW - LOOP_STALE_MS - 1 },
      { kind: 'loop' as const, label: 'l2', at: NOW - 10_000, until: NOW - 1000 },
    ];
    expect(stillGoing(items, NOW).map((one) => one.label)).toEqual(['l2']);
    expect(workUnderWay(session('a', { inBackground: items.slice(0, 2) }), NOW)).toEqual([]);
  });

  it('says why its /exit waits: its turn, a question for you', () => {
    expect(closesWhen(session('a', { state: 'working' }))).toMatch(/when its turn ends/);
    expect(closesWhen(session('a', { state: 'waiting' }))).toMatch(/your answer/);
    expect(closesWhen(session('a'))).toBeUndefined();
  });
});

describe('the choice of the panel', () => {
  const from = session('front');
  it('closes the old session, unless you keep it or it has work under way', () => {
    expect(moveChoice(undefined, undefined, [])).toEqual({});
    expect(moveChoice(from, undefined, [])).toEqual({ replaces: 'front' });
    expect(moveChoice(from, true, [])).toEqual({});
    // Work under way keeps it open until you untick the box: then it closes all the same.
    expect(moveChoice(from, undefined, ['a monitor'])).toEqual({});
    expect(moveChoice(from, false, ['a monitor'])).toEqual({ replaces: 'front', force: true });
  });
  it('a session that ended, or one Forchetta cannot close, is not moved', () => {
    expect(moveChoice(session('x', { state: 'ended' }), false, [])).toEqual({});
    expect(moveChoice(session('x', { team: { crew: 'c1' } }), false, [])).toEqual({});
  });
  it('does not offer the folder of the session it moves', () => {
    const agents = [session('a', { cwd: '/p/main', lastEvent: { name: 'Stop', at: 3 } }), session('b', { cwd: '/p/shop', lastEvent: { name: 'Stop', at: 2 } })];
    expect(recentFolders(agents)).toEqual(['/p/main', '/p/shop']);
    expect(recentFolders(agents, 6, '/p/main')).toEqual(['/p/shop']);
  });
  it('the box calls its /exit by where it went; that of an automation stays as it was', () => {
    const exit = (extra: Partial<QueuedCommand>): QueuedCommand => ({ id: 'c', kind: 'exit', status: 'in-coda', createdAt: NOW, ...extra });
    expect(label(exit({ movedTo: '/Users/dev/shop' }))).toBe('/exit, moved to shop');
    expect(label(exit({}))).toBe('/exit');
    expect(commandLine(exit({ movedTo: '/Users/dev/shop', reason: 'waiting for the turn to end' }))).toBe('queued: /exit, moved to shop · waiting for the turn to end');
    expect(commandLine(exit({ movedTo: '/Users/dev/shop', status: 'confermato' }))).toBe('✓ ended: moved to shop');
    expect(commandLine(exit({ movedTo: '/Users/dev/shop', status: 'fallito', reason: 'a monitor' }))).toBe('stays open: a monitor');
    expect(commandLine(exit({ status: 'confermato' }))).toBe('✓ ended: its run is over');
    expect(commandLine(exit({ status: 'fallito', reason: 'the pane no longer belongs to the session' }))).toBe('/exit not sent: the pane no longer belongs to the session');
  });

  it('the column shows a moved /exit while it waits, and for two minutes after it did not go', () => {
    const exit = (extra: Partial<QueuedCommand>): QueuedCommand => ({ id: 'c', kind: 'exit', status: 'in-coda', createdAt: NOW, movedTo: '/p/shop', ...extra });
    expect(movedExit(session('a', { commands: [exit({})] }), NOW)?.status).toBe('in-coda');
    expect(movedExit(session('a', { commands: [exit({ status: 'fallito', doneAt: NOW - 60_000 })] }), NOW)?.status).toBe('fallito');
    expect(movedExit(session('a', { commands: [exit({ status: 'fallito', doneAt: NOW - 121_000 })] }), NOW)).toBeUndefined();
    expect(movedExit(session('a', { commands: [exit({ status: 'confermato', doneAt: NOW })] }), NOW)).toBeUndefined();
    expect(movedExit(session('a', { commands: [exit({ movedTo: undefined })] }), NOW)).toBeUndefined();
    expect(movedExit(session('a'), NOW)).toBeUndefined();
  });
});

describe('the daemon closes the old session once the new one has started', () => {
  let moves: Moves | undefined;
  afterEach(() => moves?.stop());

  function setup(options: Partial<MovesOptions> = {}) {
    const agents = new Map<string, Agent>([
      ['old', session('old', { cwd: '/p/main' })],
      ['new', session('new', { cwd: '/p/shop', state: 'starting' })],
    ]);
    const exits: Array<{ agentId: string; to: string; evenWithWork?: boolean }> = [];
    const cancels: string[] = [];
    const logs: string[] = [];
    let now = NOW;
    let nextExit: (agentId: string) => EnqueueResult = (agentId) => {
      const command: QueuedCommand = { id: `exit-${agentId}`, kind: 'exit', status: 'in-coda', createdAt: now };
      const agent = agents.get(agentId)!;
      agent.commands = [...(agent.commands ?? []), command];
      return { ok: true, command };
    };
    moves = new Moves({
      agent: (id) => agents.get(id),
      exit: (agentId, move) => {
        exits.push({ agentId, ...move });
        return nextExit(agentId);
      },
      cancel: (agentId, commandId) => {
        cancels.push(`${agentId}:${commandId}`);
        const command = agents.get(agentId)?.commands?.find((one) => one.id === commandId);
        if (command) command.status = 'annullato';
        return true;
      },
      log: (message) => logs.push(message),
      now: () => now,
      settleMs: 0,
      tickMs: 60_000,
      ...options,
    });
    const hello = (id = 'new'): void => {
      const agent = agents.get(id)!;
      agent.sessionId = `s-${id}`;
      agent.state = 'idle';
      moves!.agentChanged(agent);
    };
    const end = (id: string): void => {
      const agent = agents.get(id)!;
      agent.state = 'ended';
      moves!.agentChanged(agent);
    };
    return {
      agents,
      exits,
      cancels,
      logs,
      hello,
      end,
      moves: moves!,
      at: (ms: number) => (now = NOW + ms),
      refuseExits: () => (nextExit = () => ({ ok: false, error: 'the session is read only or ended' })),
    };
  }

  it('after the new one said hello, with the folder it went to', () => {
    const { exits, hello, moves } = setup();
    moves.started('old', 'new', false);
    expect(exits).toEqual([]);
    hello();
    expect(exits).toEqual([{ agentId: 'old', to: '/p/shop' }]);
    expect(moves.list()).toEqual([{ from: 'old', to: 'new', exitQueued: true }]);
  });

  it('at once when it said hello before the answer to the spawn; also with work, when you said so', () => {
    const { exits, agents, moves } = setup();
    agents.get('new')!.sessionId = 's-new';
    moves.started('old', 'new', true);
    expect(exits).toEqual([{ agentId: 'old', to: '/p/shop', evenWithWork: true }]);
  });

  it('only once the new one has been up a few seconds', () => {
    const { exits, hello, at, moves } = setup({ settleMs: 5000 });
    moves.started('old', 'new', false);
    hello();
    expect(exits).toEqual([]);
    at(4000);
    moves.tick();
    expect(exits).toEqual([]);
    at(5000);
    moves.tick();
    expect(exits).toHaveLength(1);
  });

  it('never when the new one ends first: the old one stays open', () => {
    const { exits, end, hello, moves, logs } = setup({ settleMs: 5000 });
    moves.started('old', 'new', false);
    hello();
    end('new');
    moves.tick();
    expect(exits).toEqual([]);
    expect(moves.list()).toEqual([]);
    expect(logs.at(-1)).toMatch(/the new session ended/);
  });

  it('takes back a /exit still waiting when the new one ends', () => {
    const { cancels, end, hello, moves, agents, logs } = setup();
    moves.started('old', 'new', false);
    hello();
    end('new');
    expect(cancels).toEqual(['old:exit-old']);
    expect(agents.get('old')!.commands!.at(-1)!.status).toBe('annullato');
    expect(logs.at(-1)).toMatch(/taken back, it stays open/);
  });

  it('leaves a /exit already sent: it is too late to take it back', () => {
    const { cancels, end, hello, moves, agents } = setup();
    moves.started('old', 'new', false);
    hello();
    agents.get('old')!.commands!.at(-1)!.status = 'inviato';
    end('new');
    expect(cancels).toEqual([]);
  });

  it('is done when the old one ends, and gives up when the new one does not start in time', () => {
    const first = setup();
    first.moves.started('old', 'new', false);
    first.hello();
    first.end('old');
    expect(first.moves.list()).toEqual([]);
    first.moves.stop();

    const second = setup({ waitMs: 60_000 });
    second.moves.started('old', 'new', false);
    second.at(59_000);
    second.moves.tick();
    expect(second.moves.list()).toHaveLength(1);
    second.at(61_000);
    second.moves.tick();
    expect(second.moves.list()).toEqual([]);
    expect(second.exits).toEqual([]);
    expect(second.logs.at(-1)).toMatch(/did not start in time: the old one stays open/);
  });

  it('forgets a move whose /exit did not go: refused, or not sent because of work under way', () => {
    const refused = setup();
    refused.refuseExits();
    refused.moves.started('old', 'new', false);
    refused.hello();
    expect(refused.moves.list()).toEqual([]);
    expect(refused.logs.at(-1)).toMatch(/\/exit not queued/);
    refused.moves.stop();

    const stays = setup();
    stays.moves.started('old', 'new', false);
    stays.hello();
    const command = stays.agents.get('old')!.commands!.at(-1)!;
    command.status = 'fallito';
    command.reason = 'a monitor';
    stays.moves.agentChanged(stays.agents.get('old')!);
    expect(stays.moves.list()).toEqual([]);
    expect(stays.logs.at(-1)).toMatch(/stays open: a monitor/);
  });
});

describe('a spawn in place of a session', () => {
  const spawned: string[] = [];
  const spawn = async (input: { cwd: string }): Promise<SpawnResult> => {
    spawned.push(input.cwd);
    return input.cwd === '/nowhere' ? { ok: false, error: 'the folder /nowhere does not exist' } : { ok: true, agentId: 'new' };
  };
  const started: unknown[] = [];
  const moves = { started: (...args: unknown[]) => started.push(args) } as unknown as Moves;

  it('starts the new one, then hands the move over', async () => {
    const agents = new Map([['old', session('old')]]);
    expect(await spawnInPlace({ cwd: '/p/shop', replaces: 'old', force: true }, (id) => agents.get(id), spawn, moves)).toEqual({ ok: true, agentId: 'new' });
    expect(started).toEqual([['old', 'new', true]]);
  });

  it('is refused for a session Forchetta cannot close, and starts nothing', async () => {
    spawned.length = 0;
    const agents = new Map([
      ['crew', session('crew', { team: { crew: 'c1' } })],
      ['outside', session('outside', { control: { kind: 'readonly', reason: 'fuori-tmux' } })],
    ]);
    expect(await spawnInPlace({ cwd: '/p/shop', replaces: 'crew' }, (id) => agents.get(id), spawn, moves)).toEqual({ ok: false, error: 'a member of a team of agents ends with its team: it cannot move' });
    expect(await spawnInPlace({ cwd: '/p/shop', replaces: 'outside' }, (id) => agents.get(id), spawn, moves)).toEqual({ ok: false, error: 'outside the tmux of Forchetta: it cannot be closed from here' });
    expect(spawned).toEqual([]);
  });

  it('a plain spawn for a session that ended or went away; no move when the new one does not start', async () => {
    started.length = 0;
    const agents = new Map([['gone', session('gone', { state: 'ended' })]]);
    expect((await spawnInPlace({ cwd: '/p/shop', replaces: 'gone' }, (id) => agents.get(id), spawn, moves)).ok).toBe(true);
    expect((await spawnInPlace({ cwd: '/p/shop', replaces: 'missing' }, (id) => agents.get(id), spawn, moves)).ok).toBe(true);
    const live = new Map([['old', session('old')]]);
    expect((await spawnInPlace({ cwd: '/nowhere', replaces: 'old' }, (id) => live.get(id), spawn, moves)).ok).toBe(false);
    expect(started).toEqual([]);
  });
});
