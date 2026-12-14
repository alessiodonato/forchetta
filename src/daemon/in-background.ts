import type { Agent, InBackground } from '../shared/agent.ts';
import type { HookPayload } from './state.ts';

// What a session leaves going on its own, which ends with its process: its monitors (Monitor), the next wakeup of a
// /loop (ScheduleWakeup), its cron jobs (CronCreate: "session-only, gone when Claude exits"). Seen in the tool calls of
// the session itself, not of its subagents, at PostToolUse; gone with TaskStop, CronDelete, a ScheduleWakeup that stops
// the loop, a turn that starts when a wakeup is due, or the notice of Claude Code that a task ended (a
// <task-notification> with its <status>), which reaches UserPromptSubmit when it starts a turn. A notice that comes
// during a turn reaches no hook: `until` bounds what has a time. The commands run with run_in_background are not here:
// Claude Code itself says when one runs (Agent.backgroundShell, from the file of its process).
//
// Shapes seen with 2.1.33x: Monitor answers { taskId, timeoutMs, persistent }; TaskStop takes { task_id }; a notice is
// "<task-notification><task-id>…</task-id><status>completed|failed|killed</status>…". ScheduleWakeup takes
// { delaySeconds, reason, prompt, stop? }; CronCreate takes { cron, prompt, recurring? } and answers with the id of
// the job, which CronDelete takes ({ id }). What does not have the shape expected is left out, never guessed.

/** The most kept: the oldest go first. */
export const IN_BACKGROUND_KEPT = 20;
/** A turn that starts this close to the time of a wakeup, or after it, is the wakeup. */
const WAKEUP_EARLY_MS = 5_000;
/** Monitor: 5 minutes unless told, 30 at most. */
const MONITOR_DEFAULT_MS = 5 * 60_000;
const MONITOR_MAX_MS = 30 * 60_000;
const LABEL_MAX = 120;
/** The statuses of a notice that say a task is over. */
const OVER = new Set(['completed', 'failed', 'killed', 'stopped', 'cancelled', 'canceled', 'timeout', 'expired']);

const fieldsOf = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {});
const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);

function labelOf(...values: unknown[]): string {
  const value = values.map(text).find((one) => one !== undefined) ?? '';
  const flat = value.replace(/\s+/g, ' ');
  return flat.length <= LABEL_MAX ? flat : `${flat.slice(0, LABEL_MAX - 1).trimEnd()}…`;
}

/** The id of a cron job in the answer of CronCreate: a field of its own, or "job <id>" in its text. */
function jobId(response: unknown): string | undefined {
  const fields = fieldsOf(response);
  const own = text(fields.id) ?? text(fields.jobId) ?? text(fields.job_id);
  if (own) return own;
  return typeof response === 'string' ? /\bjob ([A-Za-z0-9_-]{4,64})\b/.exec(response)?.[1] : undefined;
}

/** When a job fires next, from the answer of CronCreate: milliseconds, or a date. */
function nextFire(response: unknown): number | undefined {
  const value = fieldsOf(response).nextFireAt;
  if (typeof value === 'string') {
    const at = Date.parse(value);
    return Number.isFinite(at) ? at : undefined;
  }
  return num(value);
}

/** The fields of the answers this list reads: of Monitor its task and how long it lasts, of CronCreate its job. */
const ANSWER_FIELDS = new Map<string, readonly string[]>([
  ['Monitor', ['taskId', 'timeoutMs', 'persistent']],
  ['CronCreate', ['id', 'jobId', 'job_id', 'nextFireAt']],
]);

/**
 * What a hook keeps of the answer of a tool, for this list (daemon/server.ts, slimPayload): of Monitor and CronCreate
 * only the fields above, short; of CronCreate also an answer in words, where it says "job <id>". Nothing of the other
 * tools: their answers (outputs of commands, files read) are not kept.
 */
export function backgroundAnswer(tool: unknown, response: unknown): unknown {
  const fields = typeof tool === 'string' ? ANSWER_FIELDS.get(tool) : undefined;
  if (!fields) return undefined;
  if (typeof response === 'string') return tool === 'CronCreate' ? response.slice(0, 300) : undefined;
  if (response === null || typeof response !== 'object' || Array.isArray(response)) return undefined;
  const kept: Record<string, unknown> = {};
  for (const key of fields) {
    const value = (response as Record<string, unknown>)[key];
    if (typeof value === 'string') kept[key] = value.slice(0, 200);
    else if (typeof value === 'number' || typeof value === 'boolean') kept[key] = value;
  }
  return Object.keys(kept).length > 0 ? kept : undefined;
}

/** The tasks a prompt says are over: its <task-notification> notices with an ending <status>. */
export function endedTasks(prompt: string): string[] {
  if (!prompt.includes('<task-notification>')) return [];
  const ids: string[] = [];
  for (const [, body] of prompt.matchAll(/<task-notification>([\s\S]*?)(?:<\/task-notification>|$)/g)) {
    const id = /<task-id>\s*([^<\s]+)\s*<\/task-id>/.exec(body ?? '')?.[1];
    const status = /<status>\s*([a-z_]+)\s*<\/status>/i.exec(body ?? '')?.[1]?.toLowerCase();
    if (id && status && OVER.has(status)) ids.push(id);
  }
  return ids;
}

/** Leaves out what has empty fields: the list goes to the page and into the state file. */
function item(entry: InBackground): InBackground {
  for (const key of Object.keys(entry) as (keyof InBackground)[]) if (entry[key] === undefined) delete entry[key];
  return entry;
}

/** What a hook of the session changes of what it left going. True when something changed. */
export function applyBackgroundHook(agent: Agent, payload: HookPayload, now: number): boolean {
  // What a subagent starts is its own (daemon/subagents.ts).
  if (payload.agent_id) return false;
  const before = agent.inBackground ?? [];
  let list = before;
  const event = payload.hook_event_name;

  if (event === 'PostToolUse') {
    const input = fieldsOf(payload.tool_input);
    switch (payload.tool_name) {
      case 'Monitor': {
        const response = fieldsOf(payload.tool_response);
        const id = text(response.taskId);
        if (!id) break;
        const lasts = num(response.timeoutMs) ?? Math.min(num(input.timeout_ms) ?? MONITOR_DEFAULT_MS, MONITOR_MAX_MS);
        list = [...list.filter((one) => one.id !== id), item({ kind: 'monitor', id, label: labelOf(input.description, input.command, 'a monitor'), at: now, until: response.persistent === true ? undefined : now + lasts })];
        break;
      }
      case 'TaskStop':
      case 'KillShell': {
        const id = text(input.task_id) ?? text(input.shell_id);
        if (id) list = list.filter((one) => one.id !== id);
        break;
      }
      case 'ScheduleWakeup': {
        // One wakeup at a time: the next one takes the place of the one before, and stop ends the loop.
        list = list.filter((one) => one.kind !== 'loop');
        const delay = num(input.delaySeconds);
        if (input.stop !== true && delay !== undefined) list = [...list, item({ kind: 'loop', label: labelOf(input.reason, input.prompt, '/loop'), at: now, until: now + delay * 1000 })];
        break;
      }
      case 'CronCreate': {
        const id = jobId(payload.tool_response);
        const once = input.recurring === false;
        list = [...list.filter((one) => id === undefined || one.id !== id), item({ kind: 'cron', id, label: labelOf(input.prompt, input.cron, 'a cron job'), at: now, until: once ? nextFire(payload.tool_response) : undefined, once: once || undefined })];
        break;
      }
      case 'CronDelete': {
        const id = text(input.id);
        // By its id; one whose id was not in the answer goes in its place, the oldest.
        let at = list.findIndex((one) => one.kind === 'cron' && one.id !== undefined && one.id === id);
        if (at < 0) at = list.findIndex((one) => one.kind === 'cron' && one.id === undefined);
        if (at >= 0) list = list.filter((_, index) => index !== at);
        break;
      }
    }
  } else if (event === 'UserPromptSubmit') {
    const ended = endedTasks(typeof payload.prompt === 'string' ? payload.prompt : '');
    if (ended.length > 0) list = list.filter((one) => one.id === undefined || !ended.includes(one.id));
    // A turn at the time of a wakeup is the wakeup; a cron job that fires once is gone after its time.
    list = list.filter((one) => !((one.kind === 'loop' || one.once) && one.until !== undefined && now >= one.until - WAKEUP_EARLY_MS));
  }

  // A monitor past its time ended by itself.
  list = list.filter((one) => !(one.kind === 'monitor' && one.until !== undefined && one.until <= now));
  if (list.length > IN_BACKGROUND_KEPT) list = list.slice(list.length - IN_BACKGROUND_KEPT);
  if (list.length === before.length && list.every((one, index) => one === before[index])) return false;
  agent.inBackground = list.length > 0 ? list : undefined;
  return true;
}
