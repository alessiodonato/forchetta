import type { ToolFamily } from './agent.ts';

// The conversation of a session to read, without the terminal: the "compressed" view of a pane (ui/Reading.tsx). Your
// messages, the answers of Claude, and between them the work in one line for each group of tool calls. The daemon takes
// it from the transcript (daemon/conversation.ts). No Node module here: the page and the demo use it too.

export interface ConversationStep {
  label: string;
  family: ToolFamily;
  error?: boolean;
  /** The start of what it gave back. */
  result?: string;
  /** The pictures it gave back (a picture read, a screenshot): their ids, for the page to ask for. */
  pictures?: string[];
}

/** A file Claude put in front of you; with `picture`, one to see. */
export interface ShownFile {
  name: string;
  picture?: string;
}

export type ConversationItem =
  /** What you wrote: a message, a command (/compact) or a line for the shell (! ls). */
  | { kind: 'you'; text: string; at?: number; pictures?: string[]; command?: boolean }
  | { kind: 'claude'; text: string; at?: number; plan?: boolean }
  /** What Claude asked you with choices, and what you chose. */
  | { kind: 'question'; text: string; at?: number; answer?: string }
  /** The files Claude sent you, with its words about them. */
  | { kind: 'shown'; text: string; files: ShownFile[]; at?: number }
  /** The tool calls between two texts. */
  | { kind: 'work'; steps: ConversationStep[]; at?: number }
  /** Said by Claude Code, not by you or Claude: work in the background that ended, an error of the API. */
  | { kind: 'notice'; text: string; at?: number }
  /** A point of the conversation: it was compacted, you interrupted it. */
  | { kind: 'break'; text: string; at?: number };

/** What the daemon answers: the items that changed after `since`, each with its place. */
export interface ConversationUpdate {
  /** The conversation they are of: another one after /clear, or once more of it is read. */
  key: string;
  version: number;
  /** The version they start from: 0 for the whole. */
  since: number;
  total: number;
  items: [number, ConversationItem][];
  /** What you wrote while Claude was at work, and it did not read yet. */
  queued?: string[];
  /** There is more before the first one, not read. */
  earlier?: boolean;
  /** Why there is nothing to read. */
  note?: string;
}

/** Nothing to read, and why. */
export const noConversation = (note: string): ConversationUpdate => ({ key: 'none', version: 1, since: 0, total: 0, items: [], note });

/** What the page has: put together from the updates. */
export interface ConversationView {
  key: string;
  version: number;
  items: readonly ConversationItem[];
  queued: readonly string[];
  earlier: boolean;
  note?: string;
}

/**
 * The view with an update on it. What did not change keeps its identity, so that the page draws only the rest.
 * Undefined when the update starts from a version the page does not have: it asks for the whole again.
 */
export function withUpdate(view: ConversationView | undefined, update: ConversationUpdate): ConversationView | undefined {
  const whole = update.since === 0;
  if (!whole && (!view || view.key !== update.key || view.version < update.since)) return undefined;
  if (view && !whole && update.items.length === 0 && update.version === view.version && update.total === view.items.length && Boolean(update.earlier) === view.earlier && update.note === view.note && (update.queued ?? []).join('\0') === view.queued.join('\0')) return view;
  const items = whole ? [] : view!.items.slice(0, update.total);
  for (const [index, item] of update.items) items[index] = item;
  return { key: update.key, version: update.version, items, queued: update.queued ?? [], earlier: Boolean(update.earlier), ...(update.note ? { note: update.note } : {}) };
}

const many = (count: number, one: string, more = `${one}s`): string => `${count} ${count === 1 ? one : more}`;

/** A group of tool calls in one line: "7 commands, 3 reads, 2 files changed". */
export function workSummary(steps: readonly ConversationStep[]): string {
  const of = (family: ToolFamily): ConversationStep[] => steps.filter((step) => step.family === family);
  const parts: string[] = [];
  const shell = of('shell').length;
  const read = of('read').length;
  // The same file changed three times is one file.
  const changed = new Set(of('edit').map((step) => step.label.replace(/^\S+ /, ''))).size;
  const web = of('web').length;
  const agents = of('agent').length;
  const other = of('other').length;
  if (shell) parts.push(many(shell, 'command'));
  if (read) parts.push(many(read, 'read'));
  if (changed) parts.push(`${many(changed, 'file')} changed`);
  if (web) parts.push(many(web, 'web lookup'));
  if (agents) parts.push(many(agents, 'subagent'));
  if (other) parts.push(many(other, 'other tool'));
  return parts.join(', ');
}
