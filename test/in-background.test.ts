import { describe, expect, it } from 'vitest';
import { applyBackgroundHook, backgroundAnswer, endedTasks, IN_BACKGROUND_KEPT } from '../src/daemon/in-background.ts';
import { slimPayload } from '../src/daemon/server.ts';
import { type HookPayload, markEnded, newAgent } from '../src/daemon/state.ts';
import type { Agent } from '../src/shared/agent.ts';

// What a session leaves going on its own (monitors, the wakeups of /loop, its cron jobs), from its tool calls: what
// its /exit would stop when it moves to another folder.

const NOW = 2_000_000_000;
const fresh = (): Agent => newAgent({ id: 'a', cwd: '/p/shop', control: { kind: 'tmux', session: 'fk-a', paneId: '%1' }, state: 'idle' }, NOW);
const post = (tool: string, input: unknown, response?: unknown, extra: Partial<HookPayload> = {}): HookPayload => ({ hook_event_name: 'PostToolUse', session_id: 's', tool_name: tool, tool_input: input, tool_response: response, ...extra });
const prompt = (text: string): HookPayload => ({ hook_event_name: 'UserPromptSubmit', session_id: 's', prompt: text });

describe('monitors', () => {
  it('from the answer of Monitor, until its time; TaskStop ends one', () => {
    const agent = fresh();
    expect(applyBackgroundHook(agent, post('Monitor', { description: 'errors in deploy.log', command: 'tail -f deploy.log', timeout_ms: 1_800_000 }, { taskId: 'b499a1twp', timeoutMs: 1_800_000, persistent: false }), NOW)).toBe(true);
    expect(agent.inBackground).toEqual([{ kind: 'monitor', id: 'b499a1twp', label: 'errors in deploy.log', at: NOW, until: NOW + 1_800_000 }]);
    expect(applyBackgroundHook(agent, post('TaskStop', { task_id: 'b499a1twp' }, { message: 'Successfully stopped task: b499a1twp' }), NOW + 10)).toBe(true);
    expect(agent.inBackground).toBeUndefined();
  });

  it('a persistent one has no time; without a task id in the answer it is left out', () => {
    const agent = fresh();
    applyBackgroundHook(agent, post('Monitor', { description: 'PR comments' }, { taskId: 'p1', timeoutMs: 1000, persistent: true }), NOW);
    expect(agent.inBackground?.[0]).toEqual({ kind: 'monitor', id: 'p1', label: 'PR comments', at: NOW });
    expect(applyBackgroundHook(agent, post('Monitor', { description: 'x' }, 'Monitor started'), NOW)).toBe(false);
  });

  it('ends with the notice that its task is over, not with one of its events', () => {
    const agent = fresh();
    applyBackgroundHook(agent, post('Monitor', { description: 'log' }, { taskId: 't1', timeoutMs: 600_000 }), NOW);
    const event = '<task-notification>\n<task-id>t1</task-id>\n<summary>Monitor event</summary>\n<event>ERROR in line 3</event>\n</task-notification>';
    expect(applyBackgroundHook(agent, prompt(event), NOW + 1000)).toBe(false);
    expect(agent.inBackground).toHaveLength(1);
    const over = '<task-notification>\n<task-id>t1</task-id>\n<status>completed</status>\n<summary>Monitor ended</summary>\n</task-notification>';
    expect(applyBackgroundHook(agent, prompt(over), NOW + 2000)).toBe(true);
    expect(agent.inBackground).toBeUndefined();
  });

  it('past its time it ended by itself', () => {
    const agent = fresh();
    applyBackgroundHook(agent, post('Monitor', { description: 'log' }, { taskId: 't1', timeoutMs: 1000 }), NOW);
    expect(applyBackgroundHook(agent, post('Read', { file_path: '/p/shop/a.ts' }), NOW + 1000)).toBe(true);
    expect(agent.inBackground).toBeUndefined();
  });

  it('what a subagent starts is its own', () => {
    const agent = fresh();
    expect(applyBackgroundHook(agent, post('Monitor', { description: 'log' }, { taskId: 't1', timeoutMs: 1000 }, { agent_id: 'sub-1' }), NOW)).toBe(false);
    expect(agent.inBackground).toBeUndefined();
  });
});

describe('the wakeups of /loop', () => {
  it('one at a time: the next takes the place of the one before, stop ends the loop', () => {
    const agent = fresh();
    applyBackgroundHook(agent, post('ScheduleWakeup', { delaySeconds: 600, reason: 'watching the CI run', prompt: '/loop check the CI' }), NOW);
    expect(agent.inBackground).toEqual([{ kind: 'loop', label: 'watching the CI run', at: NOW, until: NOW + 600_000 }]);
    applyBackgroundHook(agent, post('ScheduleWakeup', { delaySeconds: 1200, reason: 'idle tick', prompt: '/loop check the CI' }), NOW + 1000);
    expect(agent.inBackground).toEqual([{ kind: 'loop', label: 'idle tick', at: NOW + 1000, until: NOW + 1000 + 1_200_000 }]);
    applyBackgroundHook(agent, post('ScheduleWakeup', { stop: true }), NOW + 2000);
    expect(agent.inBackground).toBeUndefined();
  });

  it('a turn at its time is the wakeup; one before it, yours, is not', () => {
    const agent = fresh();
    applyBackgroundHook(agent, post('ScheduleWakeup', { delaySeconds: 600, reason: 'tick', prompt: 'p' }), NOW);
    expect(applyBackgroundHook(agent, prompt('a question of yours'), NOW + 60_000)).toBe(false);
    expect(agent.inBackground).toHaveLength(1);
    expect(applyBackgroundHook(agent, prompt('p'), NOW + 598_000)).toBe(true);
    expect(agent.inBackground).toBeUndefined();
  });
});

describe('cron jobs of its own', () => {
  it('by the id in the answer of CronCreate, gone with CronDelete', () => {
    const agent = fresh();
    applyBackgroundHook(agent, post('CronCreate', { cron: '7 * * * *', prompt: 'run the smoke test' }, { id: 'abc12345', humanSchedule: 'every hour', recurring: true }), NOW);
    applyBackgroundHook(agent, post('CronCreate', { cron: '*/5 * * * *', prompt: 'check the deploy' }, 'Scheduled recurring job def67890 (every 5 minutes).'), NOW + 1);
    expect(agent.inBackground?.map((one) => [one.kind, one.id, one.label])).toEqual([
      ['cron', 'abc12345', 'run the smoke test'],
      ['cron', 'def67890', 'check the deploy'],
    ]);
    applyBackgroundHook(agent, post('CronDelete', { id: 'def67890' }), NOW + 2);
    expect(agent.inBackground?.map((one) => one.id)).toEqual(['abc12345']);
  });

  it('without an id, CronDelete takes the oldest one with none', () => {
    const agent = fresh();
    applyBackgroundHook(agent, post('CronCreate', { cron: '7 * * * *', prompt: 'one' }, { ok: true }), NOW);
    applyBackgroundHook(agent, post('CronCreate', { cron: '8 * * * *', prompt: 'two' }, { ok: true }), NOW + 1);
    applyBackgroundHook(agent, post('CronDelete', { id: 'zzz' }), NOW + 2);
    expect(agent.inBackground?.map((one) => one.label)).toEqual(['two']);
  });

  it('one that fires once is gone after its time, when Claude Code gave it', () => {
    const agent = fresh();
    applyBackgroundHook(agent, post('CronCreate', { cron: '30 14 9 12 *', prompt: 'remind me', recurring: false }, { id: 'once1', nextFireAt: NOW + 60_000 }), NOW);
    expect(agent.inBackground?.[0]).toMatchObject({ kind: 'cron', id: 'once1', once: true, until: NOW + 60_000 });
    applyBackgroundHook(agent, prompt('remind me'), NOW + 61_000);
    expect(agent.inBackground).toBeUndefined();
  });
});

describe('the list', () => {
  it('keeps the last ones, changes nothing for other calls, and is gone with the process', () => {
    const agent = fresh();
    for (let n = 0; n < IN_BACKGROUND_KEPT + 3; n++) applyBackgroundHook(agent, post('CronCreate', { cron: '7 * * * *', prompt: `job ${n}` }, { id: `job${n}` }), NOW + n);
    expect(agent.inBackground).toHaveLength(IN_BACKGROUND_KEPT);
    expect(agent.inBackground?.[0]?.id).toBe('job3');
    expect(applyBackgroundHook(agent, post('Bash', { command: 'ls' }, { stdout: '' }), NOW + 100)).toBe(false);
    markEnded(agent, 'prompt_input_exit', NOW + 200);
    expect(agent.inBackground).toBeUndefined();
  });

  it('reads every notice of a prompt, and only the statuses that end a task', () => {
    const text = [
      '<task-notification><task-id>a1</task-id><status>completed</status></task-notification>',
      '<task-notification><task-id>b2</task-id><status>failed</status></task-notification>',
      '<task-notification><task-id>c3</task-id><status>killed</status></task-notification>',
      '<task-notification><task-id>d4</task-id><event>RESULT ok</event></task-notification>',
    ].join('\n');
    expect(endedTasks(text)).toEqual(['a1', 'b2', 'c3']);
    expect(endedTasks('no notices here')).toEqual([]);
  });

  it('a prompt that is not text changes nothing, and breaks nothing', () => {
    const agent = fresh();
    expect(applyBackgroundHook(agent, { hook_event_name: 'UserPromptSubmit', session_id: 's', prompt: 42 as unknown as string }, NOW)).toBe(false);
  });
});

describe('from the hook as the daemon reads it (slimPayload)', () => {
  // The daemon drops the answers of the tools when a hook arrives: of Monitor and CronCreate it keeps what this list
  // reads, and nothing else.
  const raw = (tool: string, input: unknown, response: unknown) => ({ hook_event_name: 'PostToolUse', session_id: 's', cwd: '/p/shop', tool_name: tool, tool_input: input, tool_response: response });

  it('a Monitor and a cron job reach the list; the rest of their answers does not', () => {
    const agent = fresh();
    const monitor = slimPayload(raw('Monitor', { description: 'errors in deploy.log', command: 'tail -f deploy.log' }, { taskId: 'b499a1twp', timeoutMs: 1_800_000, persistent: false, output: 'the lines it saw' }))!;
    expect(monitor.tool_response).toEqual({ taskId: 'b499a1twp', timeoutMs: 1_800_000, persistent: false });
    expect(applyBackgroundHook(agent, monitor, NOW)).toBe(true);
    const once = slimPayload(raw('CronCreate', { cron: '30 14 9 12 *', prompt: 'remind me', recurring: false }, { id: 'once1', nextFireAt: NOW + 60_000, humanSchedule: 'Dec 9 at 14:30' }))!;
    expect(once.tool_response).toEqual({ id: 'once1', nextFireAt: NOW + 60_000 });
    expect(applyBackgroundHook(agent, once, NOW)).toBe(true);
    // An answer in words: the job is in its text.
    const words = slimPayload(raw('CronCreate', { cron: '*/5 * * * *', prompt: 'check the deploy' }, 'Scheduled recurring job def67890 (every 5 minutes).'))!;
    expect(applyBackgroundHook(agent, words, NOW)).toBe(true);
    expect(agent.inBackground).toEqual([
      { kind: 'monitor', id: 'b499a1twp', label: 'errors in deploy.log', at: NOW, until: NOW + 1_800_000 },
      expect.objectContaining({ kind: 'cron', id: 'once1', once: true, until: NOW + 60_000 }),
      expect.objectContaining({ kind: 'cron', id: 'def67890', label: 'check the deploy' }),
    ]);
  });

  it('the answers of the other tools, or of another shape, are not kept', () => {
    expect(slimPayload(raw('Bash', { command: 'ls' }, { stdout: 'a secret' }))?.tool_response).toBeUndefined();
    expect(slimPayload(raw('Monitor', { command: 'tail -f x' }, 'Monitoring started'))?.tool_response).toBeUndefined();
    expect(slimPayload(raw('Monitor', { command: 'tail -f x' }, [{ taskId: 'x' }]))?.tool_response).toBeUndefined();
    expect(slimPayload(raw('constructor', {}, { id: 'x' }))?.tool_response).toBeUndefined();
    expect(slimPayload({ ...raw('Monitor', {}, { taskId: 'b1' }), hook_event_name: 'PreToolUse' })?.tool_response).toBeUndefined();
    // Long values come short.
    expect(backgroundAnswer('CronCreate', { id: 'x'.repeat(500) })).toEqual({ id: 'x'.repeat(200) });
    expect(backgroundAnswer('CronCreate', `job abcd1234 ${'y'.repeat(500)}`)).toHaveLength(300);
  });
});
