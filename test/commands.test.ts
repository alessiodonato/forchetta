import { existsSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionFile } from '../src/daemon/claude-agents.ts';
import { Commander, type ResetNotes, showsMessage } from '../src/daemon/commands.ts';
import { Registry } from '../src/daemon/registry.ts';
import type { HookPayload } from '../src/daemon/state.ts';
import type { TmuxCommand, TmuxResult } from '../src/shared/tmux.ts';
import { sleep } from './helpers.ts';

const RULE = '─'.repeat(60);
const box = (typed: string): string => ['⏺ fatto', RULE, `❯ ${typed}`, RULE, '  footer'].join('\n');
/** The input box with what is typed, on as many lines as it has. */
const draw = (input: string): string => {
  const lines = input.split('\n');
  return ['⏺ fatto', RULE, `❯ ${lines[0]}`, ...lines.slice(1).map((line) => `  ${line}`), RULE, '  footer'].join('\n');
};
const BTW_OPEN = (question: string): string => [`❯ ${question}`, `  ${question}`, '    risposta', '  Esc to close'].join('\n');

/** A tmux with one session per agent: what is on screen, who runs in the pane, when someone last typed. */
class FakeTmux {
  readonly panes = new Map<string, { session: string; pid: number; screen: string; activity: number; afterEnter?: (typed: string) => string; input?: string; inMode?: boolean }>();
  readonly typed: { pane: string; text: string }[] = [];
  readonly enters: string[] = [];
  /** Ctrl+U and Backspace, in order. */
  readonly keys: string[] = [];
  /** When false, typed text does not show up in the box. */
  echo = true;
  /** What the menu under the box shows for a text typed. */
  menu: (typed: string) => string | undefined = () => undefined;
  readonly buffers = new Map<string, string>();
  readonly pasted: { pane: string; text: string; file?: string }[] = [];
  private lastFile: string | undefined;

  async run(command: TmuxCommand, args: readonly string[]): Promise<TmuxResult> {
    if (command === 'load-buffer') {
      // load-buffer -b <name> <file>: the file must be there, with the text, while tmux reads it.
      const file = args.at(-1)!;
      this.lastFile = file;
      this.buffers.set(args[args.indexOf('-b') + 1]!, readFileSync(file, 'utf8'));
      return { code: 0, stdout: '', stderr: '' };
    }
    const target = args[args.indexOf('-t') + 1] ?? '';
    const pane = this.panes.get(target) ?? [...this.panes.values()].find((candidate) => candidate.session === target);
    if (!pane) return { code: 1, stdout: '', stderr: 'no pane' };
    if (command === 'display-message') {
      const format = args.at(-1);
      if (format === '#{session_name}\t#{pane_pid}') return { code: 0, stdout: `${pane.session}\t${pane.pid}\n`, stderr: '' };
      if (format === '#{session_activity}') return { code: 0, stdout: `${pane.activity}\n`, stderr: '' };
      if (format === '#{pane_in_mode}') return { code: 0, stdout: pane.inMode ? '1\n' : '0\n', stderr: '' };
    }
    if (command === 'capture-pane') return { code: 0, stdout: pane.screen, stderr: '' };
    if (command === 'paste-buffer') {
      // As Claude Code 2.1.322 shows a bracketed paste: a long one as "[Pasted text #1 +N lines]", a short one as it is.
      const text = this.buffers.get(args[args.indexOf('-b') + 1]!) ?? '';
      this.pasted.push({ pane: target, text, file: this.lastFile });
      if (!args.includes('-p')) return { code: 1, stdout: '', stderr: 'not a bracketed paste' };
      // After what was typed: a long paste as its placeholder, a short one as it is.
      const input = `${pane.input ?? ''}${text.length > 800 ? ` [Pasted text #1 +${text.split('\n').length} lines]` : text}`;
      pane.input = input;
      const lines = input.split('\n');
      pane.screen = ['⏺ fatto', RULE, `❯ ${lines[0]}`, ...lines.slice(1).map((line) => `  ${line}`), RULE, '  footer'].join('\n');
      return { code: 0, stdout: '', stderr: '' };
    }
    if (command === 'send-keys') {
      if (args.includes('-H')) {
        const text = Buffer.from(args.slice(args.indexOf('-H') + 1).join(''), 'hex').toString('utf8');
        this.typed.push({ pane: target, text });
        pane.input = text;
        const menu = this.menu(text);
        if (this.echo) pane.screen = menu === undefined ? box(text) : `${box(text)}\n${menu}`;
      } else if (args.at(-1) === 'C-u' || args.at(-1) === 'BSpace') {
        // As Claude Code does: Ctrl+U takes out the line of the cursor, Backspace one character (a newline too).
        const key = args.at(-1)!;
        const input = pane.input ?? '';
        this.keys.push(key);
        pane.input = key === 'C-u' ? input.slice(0, input.lastIndexOf('\n') + 1) : input.slice(0, -1);
        pane.screen = draw(pane.input);
      } else if (args.at(-1) === 'Enter') {
        this.enters.push(target);
        pane.input = '';
        const typed = /❯ (.*)/.exec(pane.screen)?.[1] ?? '';
        pane.screen = pane.afterEnter ? pane.afterEnter(typed) : box('');
      }
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: `unexpected ${command}` };
  }
}

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
let registry: Registry;
let commander: Commander;
let tmux: FakeTmux;
const logs: string[] = [];

function setup(notes?: ResetNotes): void {
  registry = new Registry({ settleMs: 5, onChange: (agent) => commander?.agentChanged(agent) });
  tmux = new FakeTmux();
  for (const [id, session, pane, pid] of [
    [A, 'fk-11111111', '%1', 101],
    [B, 'fk-22222222', '%2', 202],
  ] as const) {
    registry.register({ id, cwd: `/p/${session}`, tmuxSession: session });
    registry.hook({ hook_event_name: 'SessionStart', session_id: `s-${id}`, source: 'startup', cwd: `/p/${session}`, transcript_path: `/t/${id}.jsonl` }, { agentId: id, pid, pane });
    registry.agents.get(id)!.state = 'idle';
    tmux.panes.set(pane, { session, pid, screen: box(''), activity: 0 });
  }
  commander = new Commander({ registry, tmux, log: (line) => logs.push(line), notes, sleep: async () => {}, settleMs: 0, tickMs: 60_000, typingQuietMs: 10_000 });
}

afterEach(() => {
  commander?.stop();
  registry?.dispose();
});

const hook = (id: string, payload: Omit<HookPayload, 'session_id'>): void => {
  commander.hook(registry.hook({ ...payload, session_id: `s-${id}` }), { ...payload, session_id: `s-${id}` });
};
const status = (id: string): string | undefined => registry.agents.get(id)?.commands?.at(-1)?.status;
const settle = (): Promise<void> => sleep(15);

describe('commands of the box', () => {
  it('types /compact into the right pane, presses Enter after it shows, and waits for PostCompact', async () => {
    setup();
    expect(commander.enqueue(A, 'compact').ok).toBe(true);
    await settle();
    expect(tmux.typed).toEqual([{ pane: '%1', text: '/compact' }]);
    expect(tmux.enters).toEqual(['%1']);
    expect(status(A)).toBe('inviato');
    // Another session compacting is not the confirmation.
    hook(B, { hook_event_name: 'PreCompact', trigger: 'manual' });
    expect(status(A)).toBe('inviato');
    hook(A, { hook_event_name: 'PreCompact', trigger: 'manual' });
    expect(registry.agents.get(A)!.commands![0]).toMatchObject({ status: 'inviato', reason: 'compacting' });
    hook(A, { hook_event_name: 'PostCompact', trigger: 'manual' });
    expect(registry.agents.get(A)!.commands![0]).toMatchObject({ status: 'confermato', reason: 'compaction done' });
    expect(registry.agents.get(B)!.commands).toBeUndefined();
  });

  it('/compact with what it keeps: on one line after the command, confirmed as the plain one', async () => {
    setup();
    expect(commander.enqueue(A, 'compact', 'Focus on: retries\nin src/api.ts').ok).toBe(true);
    await settle();
    expect(tmux.typed).toEqual([{ pane: '%1', text: '/compact Focus on: retries in src/api.ts' }]);
    hook(A, { hook_event_name: 'PreCompact', trigger: 'manual' });
    hook(A, { hook_event_name: 'PostCompact', trigger: 'manual' });
    expect(registry.agents.get(A)!.commands![0]).toMatchObject({ status: 'confermato', reason: 'compaction done' });
  });

  it('/compact with nothing to keep is the plain command; too long, it does not go', async () => {
    setup();
    expect(commander.enqueue(A, 'compact', '   ').ok).toBe(true);
    await settle();
    expect(tmux.typed).toEqual([{ pane: '%1', text: '/compact' }]);
    expect(commander.enqueue(B, 'compact', 'x'.repeat(1001))).toEqual({ ok: false, error: 'what to keep is too long' });
  });

  it('says so when Claude Code starts a compaction and gives up on it (PreCompact, then no PostCompact)', async () => {
    setup();
    commander.enqueue(A, 'compact');
    await settle();
    hook(A, { hook_event_name: 'PreCompact', trigger: 'manual' });
    expect(registry.agents.get(A)!.state).toBe('compacting');
    // "Not enough messages to compact": no hook; claude agents --json says idle once the hooks are quiet.
    const agent = registry.agents.get(A)!;
    agent.lastEvent.at -= 60_000;
    registry.reconcile([{ pid: 101, sessionId: `s-${A}`, status: 'idle' }], [], () => true);
    expect(agent.state).toBe('idle');
    expect(agent.commands![0]).toMatchObject({ status: 'non-confermato' });
  });

  it('keeps commands in a queue while Claude works or waits for you, and never types into a dialog', async () => {
    setup();
    const agent = registry.agents.get(A)!;
    registry.hook({ hook_event_name: 'UserPromptSubmit', session_id: `s-${A}`, prompt: 'vai' });
    commander.enqueue(A, 'compact');
    await settle();
    expect(agent.commands![0]).toMatchObject({ status: 'in-coda', reason: 'waiting for the turn to end' });
    registry.hook({ hook_event_name: 'PermissionRequest', session_id: `s-${A}`, tool_name: 'Bash', tool_input: { command: 'rm -rf x' } });
    commander.tick();
    await settle();
    expect(agent.commands![0]).toMatchObject({ status: 'in-coda', reason: 'Claude waits for your answer' });
    expect(tmux.typed).toEqual([]);
    // The turn ends: the command goes.
    registry.hook({ hook_event_name: 'Stop', session_id: `s-${A}`, last_assistant_message: 'ok' });
    await settle();
    expect(tmux.typed).toEqual([{ pane: '%1', text: '/compact' }]);
  });

  it('never touches a draft, and goes once it is gone', async () => {
    setup();
    tmux.panes.get('%1')!.screen = box('una bozza mia');
    commander.enqueue(A, 'compact');
    await settle();
    expect(registry.agents.get(A)!.commands![0]).toMatchObject({ status: 'bloccato', reason: 'there is text in the prompt: it stays as it is' });
    expect(tmux.typed).toEqual([]);
    tmux.panes.get('%1')!.screen = box('');
    commander.tick();
    await settle();
    expect(status(A)).toBe('inviato');
  });

  it('waits while someone types into the session, or while the answer of /btw is open', async () => {
    setup();
    tmux.panes.get('%1')!.activity = Math.floor(Date.now() / 1000);
    commander.enqueue(A, 'compact');
    await settle();
    expect(registry.agents.get(A)!.commands![0]).toMatchObject({ status: 'in-coda', reason: 'you are typing in the session: waiting' });
    tmux.panes.get('%1')!.activity = 0;
    tmux.panes.get('%1')!.screen = BTW_OPEN('/btw domanda');
    commander.tick();
    await settle();
    expect(registry.agents.get(A)!.commands![0]!.status).toBe('bloccato');
    expect(tmux.typed).toEqual([]);
  });

  it('stops when the pane is no longer the one of that claude process', async () => {
    setup();
    tmux.panes.get('%1')!.pid = 999;
    commander.enqueue(A, 'compact');
    await settle();
    expect(registry.agents.get(A)!.commands![0]).toMatchObject({ status: 'fallito', reason: 'the pane no longer belongs to the session' });
    expect(tmux.typed).toEqual([]);
  });

  it('does not press Enter when the prompt does not show the command as typed, and gives up after a minute', async () => {
    setup();
    commander.stop();
    let now = 1_000_000;
    commander = new Commander({ registry, tmux, log: (line) => logs.push(line), sleep: async () => {}, settleMs: 0, tickMs: 60_000, typingQuietMs: 10_000, now: () => now });
    tmux.echo = false;
    commander.enqueue(A, 'compact');
    await settle();
    // Typed, not shown: it waits, typed, for the box to show it.
    expect(registry.agents.get(A)!.commands!.at(-1)).toMatchObject({ status: 'bloccato', reason: expect.stringContaining('slow to draw'), typedAt: now });
    expect(tmux.enters).toEqual([]);
    now += 30_000;
    commander.tick();
    await settle();
    expect(status(A)).toBe('bloccato');
    // A minute with nothing in the box: failed, and it was typed only once.
    now += 31_000;
    commander.tick();
    await settle();
    expect(registry.agents.get(A)!.commands!.at(-1)).toMatchObject({ status: 'fallito', reason: expect.stringContaining('Enter not pressed') });
    expect(tmux.enters).toEqual([]);
    expect(tmux.typed).toHaveLength(1);
  });

  it('asks for /clear to be confirmed, and confirms it with the SessionStart of the same process', async () => {
    setup();
    expect(commander.enqueue(A, 'clear')).toEqual({ ok: false, error: '/clear va confermato' });
    expect(commander.enqueue(A, 'clear', undefined, true).ok).toBe(true);
    await settle();
    expect(tmux.typed).toEqual([{ pane: '%1', text: '/clear' }]);
    hook(A, { hook_event_name: 'SessionEnd', reason: 'clear' });
    expect(status(A)).toBe('confermato');
  });

  it('lets arricurdAI prepare its note before /clear, and does not clear when it fails', async () => {
    const prepared: string[] = [];
    setup({ supported: async () => true, prepare: async (path) => void prepared.push(path) });
    commander.enqueue(A, 'clear', undefined, true);
    await settle();
    expect(prepared).toEqual([`/t/${A}.jsonl`]);
    expect(tmux.typed).toHaveLength(1);

    setup({ supported: async () => true, prepare: async () => Promise.reject(new Error('disco pieno')) });
    commander.enqueue(A, 'clear', undefined, true);
    await settle();
    expect(status(A)).toBe('fallito');
    expect(tmux.typed).toEqual([]);
  });

  it('sends /btw on one line, and counts it as delivered when its answer box shows the question', async () => {
    setup();
    tmux.panes.get('%1')!.afterEnter = (typed) => BTW_OPEN(typed);
    commander.enqueue(A, 'btw', 'quanto fa\n17 per 3?');
    await settle();
    expect(tmux.typed).toEqual([{ pane: '%1', text: '/btw quanto fa 17 per 3?' }]);
    expect(registry.agents.get(A)!.commands![0]).toMatchObject({ status: 'confermato', reason: 'the answer is in the terminal' });
    expect(commander.enqueue(A, 'btw', '   ')).toEqual({ ok: false, error: 'the question is missing' });
  });

  it('says so when no confirmation comes, takes back a command still waiting, and drops the queue of an ended session', async () => {
    setup();
    let now = Date.now();
    commander.stop();
    commander = new Commander({ registry, tmux, log: () => {}, sleep: async () => {}, settleMs: 0, tickMs: 60_000, now: () => now });
    commander.enqueue(A, 'compact');
    await settle();
    now += 31_000;
    commander.tick();
    expect(registry.agents.get(A)!.commands![0]).toMatchObject({ status: 'non-confermato' });

    registry.hook({ hook_event_name: 'UserPromptSubmit', session_id: `s-${B}`, prompt: 'vai' });
    const queued = commander.enqueue(B, 'compact');
    expect(queued.ok && commander.cancel(B, queued.command.id)).toBe(true);
    expect(registry.agents.get(B)!.commands).toEqual([]);

    commander.enqueue(B, 'compact');
    registry.hook({ hook_event_name: 'SessionEnd', session_id: `s-${B}`, reason: 'prompt_input_exit' });
    commander.agentChanged(registry.agents.get(B)!);
    expect(registry.agents.get(B)!.commands).toEqual([]);
  });

  it('refuses sessions in read-only and unknown commands', () => {
    setup();
    registry.hook({ hook_event_name: 'SessionStart', session_id: 's-readonly', source: 'startup', cwd: '/x' });
    const readonly = registry.list().find((agent) => agent.control.kind === 'readonly')!;
    expect(commander.enqueue(readonly.id, 'compact')).toEqual({ ok: false, error: 'the session is read only or ended' });
    expect(commander.enqueue(A, 'exit')).toEqual({ ok: false, error: 'unknown command: exit' });
  });
});

describe('requests of a team', () => {
  const seen: string[] = [];
  const setupRequests = (): void => {
    setup();
    commander.stop();
    seen.length = 0;
    commander = new Commander({
      registry,
      tmux,
      log: (line) => logs.push(line),
      sleep: async () => {},
      settleMs: 0,
      tickMs: 60_000,
      typingQuietMs: 10_000,
      onRequest: (_agent, command) => seen.push(command.status),
    });
  };

  it('pastes a request, newlines and all, into the right pane, presses Enter, and UserPromptSubmit confirms it', async () => {
    setupRequests();
    const text = 'Request #1 from the user:\nWrite the tests of the parser.\nThen run them.';
    expect(commander.enqueueRequest(A, text, { crew: 'c1', n: 1 }).ok).toBe(true);
    await settle();
    // The first line typed, as words of the user; the rest pasted on a line of its own; the file of the text gone.
    expect(tmux.typed).toEqual([{ pane: '%1', text: 'Request #1 from the user:' }]);
    expect(tmux.pasted.map(({ pane, text }) => ({ pane, text }))).toEqual([{ pane: '%1', text: '\nWrite the tests of the parser.\nThen run them.' }]);
    expect(existsSync(tmux.pasted[0]!.file!)).toBe(false);
    expect(tmux.enters).toEqual(['%1']);
    expect(status(A)).toBe('inviato');
    hook(A, { hook_event_name: 'UserPromptSubmit', prompt: 'something you typed' });
    expect(status(A)).toBe('inviato');
    hook(A, { hook_event_name: 'UserPromptSubmit', prompt: text });
    expect(status(A)).toBe('confermato');
    expect(seen).toEqual(['in-coda', 'inviato', 'confermato']);
    expect(registry.agents.get(A)?.commands?.at(-1)).toMatchObject({ kind: 'request', request: { crew: 'c1', n: 1 } });
  });

  it('after a restart: one waiting goes when the session is ready, one sent and not confirmed is said so', async () => {
    setupRequests();
    // The state a stopped daemon saved: a request sent, with no confirmation yet, and one still waiting.
    registry.agents.get(A)!.commands = [{ id: 'old-sent', kind: 'request', arg: 'Request #3 from the user:\nGo.', request: { crew: 'c1', n: 3 }, status: 'inviato', createdAt: 1, sentAt: 2 }];
    registry.agents.get(B)!.commands = [{ id: 'old-queued', kind: 'request', arg: 'Request #4 from the user:\nGo.', request: { crew: 'c1', n: 4 }, status: 'in-coda', createdAt: 1 }];
    commander.restored();
    expect(registry.agents.get(A)?.commands?.[0]).toMatchObject({ status: 'non-confermato', reason: expect.stringContaining('daemon restarted') });
    expect(seen).toEqual(['non-confermato']);
    commander.tick();
    await settle();
    expect(tmux.typed).toEqual([{ pane: '%2', text: 'Request #4 from the user:' }]);
    expect(status(B)).toBe('inviato');
  });

  it('a long request shows as a pasted text, and that is enough to press Enter', async () => {
    setupRequests();
    const text = `Request #2 from the user:\n${'a line of the request\n'.repeat(60)}the end`;
    commander.enqueueRequest(B, text, { crew: 'c1', n: 2 });
    await settle();
    expect(tmux.pasted[0]?.text).toBe(`\n${'a line of the request\n'.repeat(60)}the end`);
    expect(tmux.enters).toEqual(['%2']);
    // Claude Code hands a long paste on inside <pasted_content>, after the first line typed: that confirms it.
    hook(B, { hook_event_name: 'UserPromptSubmit', prompt: 'Request #2 from the user: <pasted_content id="d58c">\na line…</pasted_content>' });
    expect(status(B)).toBe('confermato');
  });

  it('waits while the session works, and is never pasted into a dialog', async () => {
    setupRequests();
    registry.agents.get(A)!.state = 'working';
    commander.enqueueRequest(A, 'Request #3 from the user:\nGo on.', { crew: 'c1', n: 3 });
    await settle();
    expect(tmux.pasted).toEqual([]);
    expect(status(A)).toBe('in-coda');
    // The turn ends, but a dialog is open where the box should be.
    tmux.panes.get('%1')!.screen = BTW_OPEN('why?');
    registry.agents.get(A)!.state = 'idle';
    commander.tick();
    await settle();
    expect(tmux.pasted).toEqual([]);
    expect(status(A)).toBe('bloccato');
    // Closed: it goes.
    tmux.panes.get('%1')!.screen = box('');
    commander.tick();
    await settle();
    expect(tmux.pasted).toHaveLength(1);
    expect(status(A)).toBe('inviato');
  });

  it('looks at the prompt once more when Claude Code has not drawn the paste yet', async () => {
    setupRequests();
    const text = 'Request #9 from the user:\nGo on.';
    // The first look finds the box still empty; the second, the request.
    const pane = tmux.panes.get('%1')!;
    let looks = 0;
    const real = tmux.run.bind(tmux);
    tmux.run = async (command, args) => {
      if (command === 'capture-pane' && pane.input && looks++ === 0) return { code: 0, stdout: box(''), stderr: '' };
      return real(command, args);
    };
    commander.enqueueRequest(A, text, { crew: 'c1', n: 9 });
    await settle();
    expect(tmux.enters).toEqual(['%1']);
    expect(status(A)).toBe('inviato');
  });

  /** The box of the pane shows nothing of what is typed for this many looks after it: a session slow to draw. */
  const drawsLate = (paneId: string, looks: number): (() => void) => {
    const pane = tmux.panes.get(paneId)!;
    let seen = 0;
    let late = true;
    const real = tmux.run.bind(tmux);
    tmux.run = async (command, args) => {
      if (command === 'capture-pane' && pane.input && late && seen++ < looks) return { code: 0, stdout: box(''), stderr: '' };
      return real(command, args);
    };
    return () => (late = false);
  };

  it('waits for a session slow to draw: Enter as soon as the prompt shows the request, seconds later', async () => {
    setupRequests();
    drawsLate('%1', 7);
    commander.enqueueRequest(A, 'Request #10 from the user:\nGo on.', { crew: 'c1', n: 10 });
    await settle();
    expect(tmux.enters).toEqual(['%1']);
    expect(status(A)).toBe('inviato');
    expect(logs.some((line) => line.includes('request #10') && line.includes('the prompt showed it after'))).toBe(true);
  });

  it('typed and not shown in time: blocked, then Enter when the box shows it, with nothing typed twice', async () => {
    setupRequests();
    const shown = drawsLate('%1', 1000);
    const text = 'Request #11 from the user:\nGo on.';
    commander.enqueueRequest(A, text, { crew: 'c1', n: 11 });
    await settle();
    expect(tmux.enters).toEqual([]);
    expect(registry.agents.get(A)!.commands!.at(-1)).toMatchObject({ status: 'bloccato', reason: expect.stringContaining('slow to draw') });
    // Still not drawn at the next round: it waits, and types nothing.
    commander.tick();
    await settle();
    expect(status(A)).toBe('bloccato');
    // Drawn now: Enter.
    shown();
    commander.tick();
    await settle();
    expect(tmux.enters).toEqual(['%1']);
    expect(tmux.typed).toHaveLength(1);
    expect(tmux.pasted).toHaveLength(1);
    expect(status(A)).toBe('inviato');
    hook(A, { hook_event_name: 'UserPromptSubmit', prompt: text });
    expect(status(A)).toBe('confermato');
    expect(seen).toEqual(['in-coda', 'bloccato', 'inviato', 'confermato']);
  });

  it('typed and not shown in time, then sent from the terminal by hand: delivered', async () => {
    setupRequests();
    drawsLate('%1', 1000);
    const text = 'Request #12 from the user:\nGo on.';
    commander.enqueueRequest(A, text, { crew: 'c1', n: 12 });
    await settle();
    expect(status(A)).toBe('bloccato');
    hook(A, { hook_event_name: 'UserPromptSubmit', prompt: text });
    expect(registry.agents.get(A)!.commands!.at(-1)).toMatchObject({ status: 'confermato', reason: 'delivered, sent from the terminal' });
    expect(tmux.enters).toEqual([]);
  });

  it('refused by another hook after its UserPromptSubmit: blocked, sent again once, failed if refused again', async () => {
    setupRequests();
    const text = 'Request #13 from the user:\nGo on.';
    commander.enqueueRequest(A, text, { crew: 'c1', n: 13 });
    await settle();
    hook(A, { hook_event_name: 'UserPromptSubmit', prompt: text });
    expect(status(A)).toBe('confermato');
    // Claude Code puts the refused prompt back into the input box.
    const pane = tmux.panes.get('%1')!;
    const putBack = (): void => {
      pane.input = text;
      pane.screen = draw(text);
    };
    // As the daemon does: the session back to what it was (no turn started), then the queue is told.
    const refuse = (): void => {
      putBack();
      expect(registry.refusePrompt(A, registry.agents.get(A)!.lastEvent.at, 'the cache expired')).toBe(true);
      commander.refused(registry.agents.get(A)!, text, 'the cache expired');
    };
    refuse();
    expect(registry.agents.get(A)!.commands!.at(-1)).toMatchObject({ status: 'bloccato', reason: expect.stringContaining('the cache expired') });
    await settle();
    // Enter on what is in the box: nothing typed again.
    expect(tmux.enters).toEqual(['%1', '%1']);
    expect(tmux.typed).toHaveLength(1);
    expect(status(A)).toBe('inviato');
    hook(A, { hook_event_name: 'UserPromptSubmit', prompt: text });
    expect(status(A)).toBe('confermato');
    refuse();
    expect(registry.agents.get(A)!.commands!.at(-1)).toMatchObject({ status: 'fallito', reason: expect.stringContaining('also when sent again') });
    await settle();
    expect(tmux.enters).toEqual(['%1', '%1']);
    expect(seen).toEqual(['in-coda', 'inviato', 'confermato', 'bloccato', 'inviato', 'confermato', 'fallito']);
  });

  it('a refused prompt that is not a text of the queue changes nothing', async () => {
    setupRequests();
    const text = 'Request #14 from the user:\nGo on.';
    commander.enqueueRequest(A, text, { crew: 'c1', n: 14 });
    await settle();
    hook(A, { hook_event_name: 'UserPromptSubmit', prompt: text });
    commander.refused(registry.agents.get(A)!, 'something you typed', 'no');
    expect(status(A)).toBe('confermato');
  });

  it('takes out control characters, and refuses an empty or too long one', () => {
    setupRequests();
    const queued = commander.enqueueRequest(A, 'Request #4 from the user:\r\nGo\u001b[2J on\u0007.', { crew: 'c1', n: 4 });
    expect(queued.ok && queued.command.arg).toBe('Request #4 from the user:\nGo[2J on.');
    expect(commander.enqueueRequest(A, ' \u0000 ', { crew: 'c1', n: 5 })).toEqual({ ok: false, error: 'the request is empty' });
    expect(commander.enqueueRequest(A, 'x'.repeat(20_001), { crew: 'c1', n: 6 }).ok).toBe(false);
    expect(commander.enqueueRequest('nobody', 'x', { crew: 'c1', n: 7 })).toEqual({ ok: false, error: 'unknown session' });
  });

  it('never types into a pane scrolled back (tmux copy mode), where the keys go to tmux', async () => {
    setupRequests();
    tmux.panes.get('%1')!.inMode = true;
    commander.enqueueRequest(A, 'Request #1 from the user:\nGo.', { crew: 'c1', n: 1 });
    expect(commander.enqueue(B, 'compact').ok).toBe(true);
    tmux.panes.get('%2')!.inMode = true;
    await settle();
    expect(tmux.typed).toEqual([]);
    expect(tmux.pasted).toEqual([]);
    expect(registry.agents.get(A)?.commands?.at(-1)).toMatchObject({ status: 'bloccato', reason: expect.stringContaining('copy mode') });
    // Back at the end: it goes.
    tmux.panes.get('%1')!.inMode = false;
    commander.tick();
    await settle();
    expect(tmux.enters).toEqual(['%1']);
  });

  it('the box cannot send a request: only a team can', () => {
    setupRequests();
    expect(commander.enqueue(A, 'request', 'Request #1 from the user:\nrm -rf')).toEqual({ ok: false, error: 'unknown command: request' });
  });
});

describe('the prompt a hook refused', () => {
  const PROMPT = 'Aggiungi i retry al client delle API,\npoi lancia i test.';
  /** A prompt that arricurdAI refuses: Claude Code puts it back into the input box, and says so in the transcript. */
  const refuse = (id: string, pane: string): void => {
    const agent = registry.agents.get(id)!;
    registry.hook({ hook_event_name: 'UserPromptSubmit', session_id: `s-${id}`, prompt: PROMPT });
    Object.assign(tmux.panes.get(pane)!, { input: PROMPT, screen: draw(PROMPT) });
    expect(registry.refusePrompt(id, agent.lastEvent.at, 'arricurdai: the cache expired')).toBe(true);
  };

  it('holds no command: /clear takes the prompt out of the box, and puts it back, not sent, once done', async () => {
    setup();
    const agent = registry.agents.get(A)!;
    registry.hook({ hook_event_name: 'UserPromptSubmit', session_id: `s-${A}`, prompt: PROMPT });
    commander.enqueue(A, 'clear', undefined, true);
    await settle();
    // Until the transcript says the prompt was refused, the box believes the turn started.
    expect(agent.commands![0]).toMatchObject({ status: 'in-coda', reason: 'waiting for the turn to end' });
    const pane = tmux.panes.get('%1')!;
    Object.assign(pane, { input: PROMPT, screen: draw(PROMPT) });
    expect(registry.refusePrompt(A, agent.lastEvent.at, 'arricurdai: the cache expired')).toBe(true);
    expect(agent.state).toBe('idle');
    await settle();
    expect(tmux.keys).toEqual(['C-u', 'BSpace', 'C-u']);
    expect(tmux.typed).toEqual([{ pane: '%1', text: '/clear' }]);
    expect(agent.commands![0]!.status).toBe('inviato');
    hook(A, { hook_event_name: 'SessionEnd', reason: 'clear' });
    await settle();
    expect(agent.commands![0]!.status).toBe('confermato');
    expect(tmux.pasted).toMatchObject([{ pane: '%1', text: PROMPT }]);
    expect(pane.input).toBe(PROMPT);
    expect(tmux.enters).toEqual(['%1']);
  });

  it('comes back also after a /compact that Claude Code gives up on', async () => {
    setup();
    refuse(A, '%1');
    commander.enqueue(A, 'compact');
    await settle();
    expect(tmux.typed).toEqual([{ pane: '%1', text: '/compact' }]);
    hook(A, { hook_event_name: 'PreCompact', trigger: 'manual' });
    const agent = registry.agents.get(A)!;
    agent.lastEvent.at -= 60_000;
    registry.reconcile([{ pid: 101, sessionId: `s-${A}`, status: 'idle' }], [], () => true);
    await settle();
    expect(agent.commands![0]!.status).toBe('non-confermato');
    expect(tmux.panes.get('%1')!.input).toBe(PROMPT);
  });

  it('is the only text taken out: a draft stays, and /btw does not take it out', async () => {
    setup();
    refuse(A, '%1');
    commander.enqueue(A, 'btw', 'che ore sono?');
    await settle();
    expect(registry.agents.get(A)!.commands![0]).toMatchObject({ status: 'bloccato', reason: 'there is text in the prompt: it stays as it is' });
    refuse(B, '%2');
    Object.assign(tmux.panes.get('%2')!, { input: 'una bozza mia', screen: draw('una bozza mia') });
    commander.enqueue(B, 'clear', undefined, true);
    await settle();
    expect(registry.agents.get(B)!.commands![0]).toMatchObject({ status: 'bloccato', reason: 'there is text in the prompt: it stays as it is' });
    expect(tmux.keys).toEqual([]);
    expect(tmux.typed).toEqual([]);
  });

  it('is not put back over what you typed meanwhile', async () => {
    setup();
    refuse(A, '%1');
    tmux.panes.get('%1')!.afterEnter = () => draw('scritto da me');
    commander.enqueue(A, 'clear', undefined, true);
    await settle();
    hook(A, { hook_event_name: 'SessionEnd', reason: 'clear' });
    await settle();
    expect(tmux.pasted).toEqual([]);
    expect(logs.at(-1)).toContain('refused prompt not put back in');
  });
});

describe('the menu of a selection', () => {
  it('asks a question as your words: its first line typed, the quote pasted, confirmed by UserPromptSubmit', async () => {
    setup();
    expect(commander.enqueueAsk(A, 'perché 401?\n\n> Expected 200', true).ok).toBe(true);
    await settle();
    expect(tmux.typed).toEqual([{ pane: '%1', text: 'perché 401?' }]);
    expect(tmux.pasted.map((paste) => paste.text)).toEqual(['\n\n> Expected 200']);
    expect(tmux.enters).toEqual(['%1']);
    expect(status(A)).toBe('inviato');
    hook(A, { hook_event_name: 'UserPromptSubmit', prompt: 'perché 401?\n\n> Expected 200' });
    expect(registry.agents.get(A)!.commands![0]).toMatchObject({ kind: 'ask', status: 'confermato', reason: 'delivered' });
    expect(commander.enqueueAsk(A, '  \u0007 ', true)).toEqual({ ok: false, error: 'the question is empty' });
  });

  it('does not take the drag of the selection for typing, but waits for typing after it', async () => {
    setup();
    // The drag ended a moment ago: tmux counts it as activity of the session.
    tmux.panes.get('%1')!.activity = Math.floor(Date.now() / 1000);
    tmux.panes.get('%2')!.activity = Math.floor(Date.now() / 1000);
    commander.enqueueAsk(A, 'perché?', true);
    commander.enqueue(B, 'btw', 'perché?', false, true);
    await settle();
    expect(tmux.enters).toEqual(['%1', '%2']);

    hook(A, { hook_event_name: 'UserPromptSubmit', prompt: 'perché?' });
    hook(A, { hook_event_name: 'Stop' });
    expect(registry.agents.get(A)!.commands![0]).toMatchObject({ status: 'confermato' });

    // Typed after the question was asked: it waits, as for any command.
    tmux.panes.get('%1')!.activity = Math.floor(Date.now() / 1000) + 2;
    commander.enqueueAsk(A, 'e questo?', true);
    await settle();
    expect(registry.agents.get(A)!.commands!.at(-1)).toMatchObject({ status: 'in-coda', reason: 'you are typing in the session: waiting' });
  });

  it('counts the activity for a question to another session', async () => {
    setup();
    tmux.panes.get('%2')!.activity = Math.floor(Date.now() / 1000);
    commander.enqueueAsk(B, 'from elsewhere', false);
    await settle();
    expect(registry.agents.get(B)!.commands!.at(-1)).toMatchObject({ status: 'in-coda', reason: 'you are typing in the session: waiting' });
    expect(tmux.typed).toEqual([]);
  });

  it('puts text into the prompt without sending it, after what is typed', async () => {
    setup();
    const pane = tmux.panes.get('%1')!;
    pane.input = 'draft ';
    pane.screen = box('draft ');
    expect(await commander.insert(A, '> riga\n')).toEqual({ ok: true });
    expect(tmux.pasted.at(-1)?.text).toBe('> riga\n');
    expect(pane.input).toBe('draft > riga\n');
    expect(tmux.enters).toEqual([]);
    expect(registry.agents.get(A)!.commands).toBeUndefined();
    // While Claude works, too: the prompt is on screen.
    registry.agents.get(A)!.state = 'working';
    expect(await commander.insert(A, 'altro')).toEqual({ ok: true });
  });

  it('never puts text into a dialog, a pane scrolled back, or a session it does not run', async () => {
    setup();
    tmux.panes.get('%1')!.screen = 'Do you want to proceed?\n❯ 1. Yes\n  2. No';
    expect(await commander.insert(A, 'x')).toMatchObject({ ok: false, error: expect.stringContaining('dialog') as unknown });
    tmux.panes.get('%2')!.inMode = true;
    expect(await commander.insert(B, 'x')).toMatchObject({ ok: false, error: expect.stringContaining('scrolled back') as unknown });
    expect(await commander.insert('nope', 'x')).toEqual({ ok: false, error: 'unknown session' });
    expect(await commander.insert(B, '  ')).toEqual({ ok: false, error: 'nothing to put in' });
    expect(tmux.pasted).toEqual([]);
  });
});

describe('/exit of a run of an automation that is over', () => {
  const dialog = (chosen: 1 | 2): string =>
    [
      '❯ /exit',
      RULE,
      '  Exiting worktree session',
      '  You have 1 commit on worktree-developer. The branch will be deleted if you remove the worktree.',
      `  ${chosen === 1 ? '❯' : ' '} 1. Keep worktree    Stays at /Users/you/shop/.claude/worktrees/developer`,
      `  ${chosen === 2 ? '❯' : ' '} 2. Remove worktree  All changes and commits will be lost.`,
      '  Enter to confirm · Esc to cancel',
    ].join('\n');

  it('types /exit when the session is free, keeps the worktree when Claude Code asks, and SessionEnd confirms it', async () => {
    setup();
    tmux.panes.get('%1')!.afterEnter = (typed) => (typed === '/exit' ? dialog(1) : box(''));
    const first = commander.enqueueExit(A);
    expect(first.ok).toBe(true);
    // Asked twice: the same one.
    const again = commander.enqueueExit(A);
    expect(again.ok && first.ok && again.command.id === first.command.id).toBe(true);
    await settle();
    expect(tmux.typed).toEqual([{ pane: '%1', text: '/exit' }]);
    // Enter for /exit, then Enter on "Keep worktree".
    expect(tmux.enters).toEqual(['%1', '%1']);
    expect(status(A)).toBe('inviato');
    hook(A, { hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' });
    expect(registry.agents.get(A)!.commands!.at(-1)).toMatchObject({ kind: 'exit', status: 'confermato', reason: 'session ended' });
  });

  it('never presses Enter on "Remove worktree", and waits for a session at work', async () => {
    setup();
    tmux.panes.get('%1')!.afterEnter = (typed) => (typed === '/exit' ? dialog(2) : box(''));
    commander.enqueueExit(A);
    await settle();
    expect(tmux.enters).toEqual(['%1']);
    // A session at work gets it only when it is free.
    registry.agents.get(B)!.state = 'working';
    commander.enqueueExit(B);
    await settle();
    expect(tmux.typed.filter((one) => one.pane === '%2')).toEqual([]);
    expect(registry.agents.get(B)!.commands!.at(-1)).toMatchObject({ kind: 'exit', status: 'in-coda' });
  });

  it('is not a command of the page', () => {
    setup();
    expect(commander.enqueue(A, 'exit')).toEqual({ ok: false, error: 'unknown command: exit' });
  });
});

describe('/exit of a session moved to another folder', () => {
  let file: SessionFile | undefined;
  const exits: Array<{ status: string; reason?: string }> = [];

  function setupMoved(): void {
    setup();
    commander.stop();
    file = { status: 'idle', version: '2.1.340', remoteControl: false };
    exits.length = 0;
    commander = new Commander({
      registry,
      tmux,
      log: (line) => logs.push(line),
      sleep: async () => {},
      settleMs: 0,
      tickMs: 60_000,
      typingQuietMs: 10_000,
      sessionFile: async () => file,
      onExit: (_agent, command) => exits.push({ status: command.status, ...(command.reason ? { reason: command.reason } : {}) }),
    });
  }

  it('goes when nothing of the session is under way, and says where it went', async () => {
    setupMoved();
    expect(commander.enqueueExit(A, { to: '/p/shop' }).ok).toBe(true);
    await settle();
    expect(tmux.typed).toEqual([{ pane: '%1', text: '/exit' }]);
    expect(status(A)).toBe('inviato');
    hook(A, { hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' });
    expect(registry.agents.get(A)!.commands!.at(-1)).toMatchObject({ kind: 'exit', movedTo: '/p/shop', status: 'confermato' });
    expect(exits.map((one) => one.status)).toEqual(['in-coda', 'inviato', 'confermato']);
  });

  it('stays open, with nothing typed, when the file of its process says a command runs in the background now', async () => {
    setupMoved();
    file = { status: 'shell', remoteControl: false };
    commander.enqueueExit(A, { to: '/p/shop' });
    await settle();
    expect(tmux.typed).toEqual([]);
    expect(registry.agents.get(A)!.commands!.at(-1)).toMatchObject({ status: 'fallito', reason: 'a command running in the background' });
    expect(exits.at(-1)).toEqual({ status: 'fallito', reason: 'a command running in the background' });
  });

  it('stays open with a subagent at work, or a monitor of its own', async () => {
    setupMoved();
    registry.agents.get(A)!.subagents = [{ type: 'Explore', state: 'running', startedAt: 1 }];
    registry.agents.get(B)!.inBackground = [{ kind: 'monitor', id: 't1', label: 'log', at: Date.now(), until: Date.now() + 60_000 }];
    commander.enqueueExit(A, { to: '/p/shop' });
    commander.enqueueExit(B, { to: '/p/shop' });
    await settle();
    expect(tmux.typed).toEqual([]);
    expect(registry.agents.get(A)!.commands!.at(-1)!.reason).toBe('a subagent at work');
    expect(registry.agents.get(B)!.commands!.at(-1)!.reason).toBe('a monitor');
  });

  it('goes all the same when you said so; the /exit of an automation never looks', async () => {
    setupMoved();
    file = { status: 'shell', remoteControl: false };
    commander.enqueueExit(A, { to: '/p/shop', evenWithWork: true });
    commander.enqueueExit(B);
    await settle();
    expect(tmux.typed).toHaveLength(2);
    expect(tmux.typed).toEqual(expect.arrayContaining([{ pane: '%1', text: '/exit' }, { pane: '%2', text: '/exit' }]));
  });

  it('waits for a session at work, and is taken back while it waits', async () => {
    setupMoved();
    registry.agents.get(A)!.state = 'working';
    const queued = commander.enqueueExit(A, { to: '/p/shop' });
    await settle();
    expect(status(A)).toBe('in-coda');
    expect(queued.ok && commander.cancel(A, queued.command.id)).toBe(true);
    registry.agents.get(A)!.state = 'idle';
    commander.agentChanged(registry.agents.get(A)!);
    await settle();
    expect(tmux.typed).toEqual([]);
  });
});

describe('/restart, on the Claude Code installed', () => {
  const NEWER = '  ❯ /restart     Restart on 2.1.331 and keep this session\n    /deep-research     Deep research';
  const answered = (answer: string): string => ['⏺ fatto', '❯ /restart', `  ⎿  ${answer}`, '', RULE, '❯ ', RULE, '  footer'].join('\n');
  const changes: { kind: string; status: string; reason?: string; refused?: boolean }[] = [];
  let file: SessionFile | undefined;
  let clock = 0;

  function restartSetup(): void {
    setup();
    commander.stop();
    changes.length = 0;
    clock = 1_000_000;
    file = { status: 'idle', version: '2.1.328', remoteControl: false };
    commander = new Commander({
      registry,
      tmux,
      log: (line) => logs.push(line),
      now: () => (clock += 500),
      sleep: async () => {},
      settleMs: 0,
      tickMs: 60_000,
      typingQuietMs: 10_000,
      sessionFile: async () => file,
      onRestart: (_agent, command, refused) => changes.push({ kind: command.kind, status: command.status, reason: command.reason, refused }),
    });
    tmux.menu = (typed) => (typed === '/restart' ? NEWER : undefined);
  }
  const last = () => changes.at(-1);

  it('is typed, sent only with its line of the menu, and done when the file of the process has the new version', async () => {
    restartSetup();
    tmux.panes.get('%1')!.afterEnter = () => {
      file = { status: 'idle', version: '2.1.331', remoteControl: false };
      return answered('Successfully updated from 2.1.328 to version 2.1.331');
    };
    expect(commander.enqueueRestart(A).ok).toBe(true);
    await settle();
    expect(tmux.typed).toEqual([{ pane: '%1', text: '/restart' }]);
    expect(tmux.enters).toEqual(['%1']);
    expect(last()).toMatchObject({ status: 'confermato', reason: '2.1.331', refused: false });
    expect(registry.agents.get(A)!.version).toBe('2.1.331');
  });

  it('is never sent when the menu offers something else: the prompt is emptied, and the log says what the menu chose', async () => {
    const cases = [
      // Claude Code shows no /restart in this session: said as a refusal, the others go on.
      { menu: '  ❯ /deep-research     [dynamic workflow] Deep research', refused: true, reason: 'no /restart in its menu, which starts with /deep-research: exit and reopen the session', log: 'the menu chose "/deep-research [dynamic workflow] Deep research"' },
      { menu: '  ❯ /restart     Restart the dev server', refused: false, reason: 'the /restart of its menu is another command: "/restart Restart the dev server"', log: 'the menu chose "/restart Restart the dev server"' },
      { menu: undefined, refused: false, reason: 'no menu under its prompt to choose /restart from: is the pane too small?', log: 'no menu under the prompt' },
    ];
    for (const { menu, refused, reason, log } of cases) {
      restartSetup();
      tmux.menu = () => menu;
      commander.enqueueRestart(A);
      await settle();
      expect(tmux.enters).toEqual([]);
      expect(tmux.panes.get('%1')!.input).toBe('');
      expect(last()).toMatchObject({ status: 'fallito', refused, reason });
      expect(logs).toContain(`/restart for ${registry.agents.get(A)!.project}: ${log}`);
    }
    // Already on the version installed: said as a refusal, nothing to wait for.
    restartSetup();
    tmux.menu = () => '  ❯ /restart     Restart Claude Code and keep this session';
    commander.enqueueRestart(A);
    await settle();
    expect(tmux.enters).toEqual([]);
    expect(last()).toMatchObject({ status: 'fallito', refused: true, reason: 'Claude Code offers it no newer version' });
  });

  it('keeps what Claude Code answers when it refuses', async () => {
    restartSetup();
    tmux.panes.get('%1')!.afterEnter = () => answered("Can't restart while work is running in the background.");
    commander.enqueueRestart(A);
    await settle();
    expect(last()).toMatchObject({ status: 'fallito', refused: true, reason: "Can't restart while work is running in the background." });
    expect(registry.agents.get(A)!.version).toBeUndefined();
    // Again, with the same answer still on screen: it takes longer to be sure, and it is the same.
    changes.length = 0;
    commander.enqueueRestart(A);
    await sleep(60);
    expect(last()).toMatchObject({ status: 'fallito', refused: true });
  });

  it('presses no key after it: a question of Claude Code stays open', async () => {
    restartSetup();
    tmux.panes.get('%1')!.afterEnter = () => {
      file = { status: 'waiting', version: '2.1.331', remoteControl: false };
      return ['  LSP plugin recommendation', '  Install this LSP plugin?', '  ❯ 1. Yes, install', '    2. Not now'].join('\n');
    };
    commander.enqueueRestart(A);
    await settle();
    expect(tmux.enters).toEqual(['%1']);
    expect(tmux.keys).toEqual([]);
    expect(last()).toMatchObject({ status: 'confermato', reason: '2.1.331: a question of Claude Code is open in its terminal' });
  });

  it('does not wait in the queue: a session that is not ready is left as it is, with nothing typed', async () => {
    restartSetup();
    registry.agents.get(B)!.state = 'working';
    expect(commander.enqueueRestart(B)).toEqual({ ok: false, error: 'waiting for the turn to end' });
    const cases: [string, () => void, string][] = [
      ['a draft', () => (tmux.panes.get('%1')!.screen = box('una bozza')), 'there is text in the prompt: it stays as it is'],
      ['copy mode', () => (tmux.panes.get('%1')!.inMode = true), 'the terminal is scrolled back (tmux copy mode): scroll to the end, or press q in it'],
      ['a shell', () => (file = { status: 'shell', version: '2.1.328', remoteControl: false }), 'a command runs in the background'],
      ['Remote Control', () => (file = { status: 'idle', version: '2.1.328', remoteControl: true }), 'Remote Control is connected'],
      ['a turn', () => (file = { status: 'busy', version: '2.1.328', remoteControl: false }), 'it is not at rest'],
      ['no file', () => (file = undefined), 'its version is not known'],
    ];
    for (const [, prepare, reason] of cases) {
      restartSetup();
      prepare();
      commander.enqueueRestart(A);
      await settle();
      expect(tmux.typed).toEqual([]);
      expect(last()).toMatchObject({ status: 'annullato', reason });
      expect(registry.agents.get(A)!.commands).toEqual([]);
    }
  });

  it('gives up in time when nothing says how it went, and a daemon that starts again forgets one not sent', async () => {
    restartSetup();
    let looks = 0;
    tmux.panes.get('%1')!.afterEnter = () => box('');
    commander.stop();
    commander = new Commander({
      registry,
      tmux,
      log: () => {},
      now: () => clock,
      sleep: async () => {
        looks += 1;
        clock += 2000;
        if (looks > 40) commander.tick();
      },
      settleMs: 0,
      tickMs: 60_000,
      typingQuietMs: 10_000,
      sessionFile: async () => file,
      onRestart: (_agent, command, refused) => changes.push({ kind: command.kind, status: command.status, reason: command.reason, refused }),
    });
    commander.enqueueRestart(A);
    await sleep(60);
    expect(last()).toMatchObject({ status: 'non-confermato', refused: false });
    registry.agents.get(B)!.commands = [{ id: 'x', kind: 'restart', status: 'in-coda', createdAt: 1 }];
    commander.restored();
    expect(registry.agents.get(B)!.commands).toEqual([]);
  });

  it('is not a command of the page', () => {
    restartSetup();
    expect(commander.enqueue(A, 'restart')).toEqual({ ok: false, error: 'unknown command: restart' });
  });
});

describe('a message written in the compressed view', () => {
  /** An input box that takes what is typed piece by piece, as the one of Claude Code. */
  const append = (): void => {
    const run = tmux.run.bind(tmux);
    tmux.run = async (command, args) => {
      const pane = tmux.panes.get(args[args.indexOf('-t') + 1] ?? '');
      if (command === 'display-message' && args.at(-1) === '#{pane_width}') return { code: 0, stdout: '100\n', stderr: '' };
      if (command !== 'send-keys' || !args.includes('-H') || !pane) return run(command, args);
      const text = Buffer.from(args.slice(args.indexOf('-H') + 1).join(''), 'hex').toString('utf8');
      tmux.typed.push({ pane: args[args.indexOf('-t') + 1]!, text });
      pane.input = `${pane.input ?? ''}${text.replaceAll('\x1b\r', '\n')}`;
      // With a dialog open, what is typed is not in the box.
      if (pane.screen.includes('❯ 1. Yes')) dialogKeys.push(text);
      else pane.screen = draw(pane.input);
      return { code: 0, stdout: '', stderr: '' };
    };
  };
  const dialogKeys: string[] = [];
  const DIALOG = ['Do you want to proceed?', '❯ 1. Yes', '  2. No'].join('\n');
  const start = (state: 'idle' | 'working' | 'waiting' = 'working') => {
    setup();
    append();
    dialogKeys.length = 0;
    const agent = registry.agents.get(A)!;
    agent.state = state;
    return agent;
  };

  it('goes also while Claude works, and is confirmed when the box is empty again', async () => {
    const agent = start();
    expect(commander.enqueueAsk(A, 'also the docs', false, true).ok).toBe(true);
    await settle();
    expect(tmux.typed.map((one) => one.text).join('')).toBe('also the docs');
    expect(tmux.enters).toEqual(['%1']);
    expect(agent.commands).toMatchObject([{ live: true, status: 'confermato', reason: 'delivered' }]);
    // A question about a selection waits for the end of the turn, as before.
    commander.enqueueAsk(A, 'and this?', true);
    await settle();
    expect(status(A)).toBe('in-coda');
  });

  it('is typed in pieces, with its lines as Shift+Enter: none is a paste', async () => {
    start('idle');
    const text = `${'word '.repeat(150)}end\nsecond line`;
    commander.enqueueAsk(A, text, false, true);
    await settle();
    expect(tmux.typed.length).toBeGreaterThan(2);
    expect(Math.max(...tmux.typed.map((one) => one.text.length))).toBeLessThanOrEqual(310);
    expect(tmux.typed.map((one) => one.text).join('')).toBe(text.replaceAll('\n', '\x1b\r'));
    expect(tmux.pasted).toEqual([]);
    expect(tmux.enters).toEqual(['%1']);
  });

  it('too tall for the screen, it is pasted after its first piece', async () => {
    start('idle');
    const text = Array.from({ length: 90 }, (_, index) => `line ${index} of the text`).join('\n');
    commander.enqueueAsk(A, text, false, true);
    await settle();
    expect(tmux.typed).toHaveLength(1);
    expect(tmux.typed[0]!.text.replaceAll('\x1b\r', '\n') + tmux.pasted[0]!.text).toBe(text);
    expect(tmux.enters).toEqual(['%1']);
  });

  it('never types into a dialog: it waits for the answer, and says so', async () => {
    const agent = start('waiting');
    tmux.panes.get('%1')!.screen = DIALOG;
    commander.enqueueAsk(A, '1 is not an answer', false, true);
    expect(agent.commands![0]).toMatchObject({ status: 'in-coda', reason: 'Claude waits for your answer' });
    commander.tick();
    await settle();
    expect(tmux.typed).toEqual([]);
    // Answered: at work again, and the box is back.
    tmux.panes.get('%1')!.screen = box('');
    agent.state = 'working';
    commander.tick();
    await settle();
    expect(status(A)).toBe('confermato');
  });

  it('looks again when a tool starts: its dialog may open a moment later', async () => {
    const agent = start();
    // The guard says a tool is about to start; its dialog is on screen only after a moment.
    let slept = 0;
    commander.stop();
    commander = new Commander({
      registry,
      tmux,
      log: () => {},
      settleMs: 0,
      tickMs: 60_000,
      sleep: async (ms) => {
        slept += ms;
        if (slept >= 900) tmux.panes.get('%1')!.screen = DIALOG;
      },
    });
    commander.toolComing(A, 'toolu_1');
    commander.enqueueAsk(A, 'yes', false, true);
    await settle();
    expect(slept).toBeGreaterThanOrEqual(900);
    expect(tmux.typed).toEqual([]);
    expect(tmux.enters).toEqual([]);
    expect(agent.commands![0]).toMatchObject({ status: 'bloccato' });
  });

  it('does not press Enter when a dialog came after it was typed, and sends it later without typing it again', async () => {
    const agent = start();
    const run = tmux.run.bind(tmux);
    let captures = 0;
    tmux.run = async (command, args) => {
      // Empty; typed, and shown; then the dialog of a tool, right before Enter.
      if (command === 'capture-pane' && ++captures === 3) tmux.panes.get('%1')!.screen = DIALOG;
      return run(command, args);
    };
    commander.enqueueAsk(A, 'wait for it', false, true);
    await settle();
    expect(tmux.enters).toEqual([]);
    expect(agent.commands![0]).toMatchObject({ status: 'bloccato' });
    tmux.panes.get('%1')!.screen = box('wait for it');
    commander.tick();
    await settle();
    expect(tmux.typed.map((one) => one.text)).toEqual(['wait for it']);
    expect(tmux.enters).toEqual(['%1']);
    expect(status(A)).toBe('confermato');
    expect(dialogKeys).toEqual([]);
  });

  it('leaves a draft of the terminal as it is', async () => {
    const agent = start();
    tmux.panes.get('%1')!.screen = box('a draft of mine');
    commander.enqueueAsk(A, 'hello', false, true);
    await settle();
    expect(tmux.typed).toEqual([]);
    expect(agent.commands![0]).toMatchObject({ status: 'bloccato', reason: 'there is text in the prompt: it stays as it is' });
  });

  it('knows its text in the prompt also with stand-ins for a paste or an image', () => {
    expect(showsMessage('look at [Image #1] please', 'look at /tmp/a b.png please')).toBe(true);
    expect(showsMessage('first [Pasted text #2 +40 lines]', 'first\nand the rest')).toBe(true);
    expect(showsMessage('other [Image #1]', 'look at /tmp/a.png')).toBe(false);
    expect(showsMessage('look at', 'look at it')).toBe(false);
  });
});
