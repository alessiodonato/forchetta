import { useEffect, useRef, useState } from 'preact/hooks';
import { type Agent, displayName, type QueuedCommand } from '../shared/agent.ts';
import { compactFocus } from '../shared/context.ts';
import { shortTokens } from '../shared/present.ts';
import type { Store } from './store.ts';

// The commands of a session: /btw with its question, /compact, and /clear after a confirmation. The daemon types
// them into the session only when it is ready (see daemon/commands.ts); here they are asked for, and their state
// is shown: in coda, bloccato, inviato, confermato.

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
/** A notice of the guard: a file is free again, or you let a member of a team change a file outside its files. */
const freeWhat = (command: QueuedCommand): string => (command.arg?.includes('lets you change') ? 'that it can go on' : 'that its file is free');

/** The last part of a folder: where a moved session went. */
const folderName = (path: string): string => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

/** "/btw why…", "/compact", "/compact add retries…", "request #3", "question: why…": what the box calls a command. */
export const label = (command: QueuedCommand): string =>
  command.kind === 'exit' && command.movedTo !== undefined
    ? `/exit, moved to ${folderName(command.movedTo)}`
    : command.kind === 'btw'
      ? `/btw ${clip(command.arg ?? '', 32)}`
      : command.kind === 'compact' && command.arg
        ? `/compact ${clip(command.arg.replace(/^Focus on: /, ''), 32)}`
        : command.kind === 'request'
        ? `request #${command.request?.n ?? '?'}`
        : command.live
          ? `message “${clip((command.arg ?? '').split('\n')[0] ?? '', 28)}”`
        : command.kind === 'ask'
          ? `question “${clip((command.arg ?? '').split('\n')[0] ?? '', 28)}”`
          : command.kind === 'free'
            ? `the notice ${freeWhat(command)}`
            : `/${command.kind}`;

/** The command to show: the one waiting or sent, else the last one done in the last two minutes. */
export function currentCommand(agent: Agent, now: number): QueuedCommand | undefined {
  const commands = agent.commands ?? [];
  const active = commands.find((command) => command.status === 'in-coda' || command.status === 'bloccato' || command.status === 'inviato');
  if (active) return active;
  const done = commands.filter((command) => command.doneAt !== undefined && now - command.doneAt < 120_000);
  return done.at(-1);
}

/** What the box says of a command: queued and why, sent, done, or why not. */
export function commandLine(command: QueuedCommand): string {
  const name = label(command);
  let text: string;
  switch (command.status) {
    case 'in-coda':
      text = `queued: ${name}${command.reason ? ` · ${command.reason}` : ''}`;
      break;
    case 'bloccato':
      text = `${name} blocked · ${command.reason ?? ''}`;
      break;
    case 'inviato':
      text = command.kind === 'restart' ? 'restarting on the new Claude Code…' : command.reason ? `${name}: ${command.reason}…` : `${name} sent…`;
      break;
    case 'confermato':
      text =
        command.kind === 'btw'
          ? '/btw: the answer is in the terminal'
          : command.kind === 'request'
            ? `✓ request #${command.request?.n ?? '?'} delivered`
            : command.kind === 'ask'
              ? `✓ ${command.live ? 'message' : 'question'} delivered`
            : command.kind === 'free'
              ? `✓ told ${freeWhat(command)}`
            : command.kind === 'compact'
              ? '✓ /compact done'
              : command.kind === 'restart'
                ? `✓ restarted on Claude Code ${command.reason ?? ''}`
              : command.kind === 'exit'
                ? command.movedTo !== undefined
                  ? `✓ ended: moved to ${folderName(command.movedTo)}`
                  : '✓ ended: its run is over'
                : '✓ /clear done';
      break;
    case 'non-confermato':
      text = `${name}: ${command.reason ?? 'no confirmation'}`;
      break;
    default:
      text =
        command.kind === 'restart'
          ? `not restarted: ${command.reason ?? ''}`
          : command.kind === 'exit' && command.movedTo !== undefined && command.status === 'fallito'
            ? `stays open: ${command.reason ?? 'its /exit was not sent'}`
            : `${name} not sent: ${command.reason ?? ''}`;
  }
  return text;
}

/**
 * The /exit of a session moved to another folder, while it waits or after it did not go (two minutes): the box in the
 * column shows no commands, and the pane of the session now holds the one that took its place.
 */
export function movedExit(agent: Agent, now: number): QueuedCommand | undefined {
  const command = currentCommand(agent, now);
  return command?.kind === 'exit' && command.movedTo !== undefined && command.status !== 'confermato' && command.status !== 'annullato' ? command : undefined;
}

export function CommandStatus({ agent, store, now }: { agent: Agent; store: Store; now: number }) {
  const command = currentCommand(agent, now);
  if (!command) return null;
  const stop = (event: Event): void => event.stopPropagation();
  const text = commandLine(command);
  const waiting = command.status === 'in-coda' || command.status === 'bloccato';
  return (
    <div class="command-status" data-status={command.status} onClick={stop} title={text}>
      <span class="command-text">{text}</span>
      {command.kind === 'btw' && command.status === 'confermato' && (
        <button type="button" class="link" onClick={() => store.open(agent.id)}>
          open
        </button>
      )}
      {waiting && (command.kind !== 'exit' || command.movedTo !== undefined) && (
        <button type="button" class="link" title={command.kind === 'exit' ? 'Keep the session open: its /exit is not sent' : 'Cancel the command'} onClick={() => store.cancelCommand(agent.id, command.id)}>
          {command.kind === 'exit' ? 'keep it open' : 'cancel'}
        </button>
      )}
    </div>
  );
}

/** What a command asks before it goes: the question of /btw, the confirmation of /clear. */
export type Ask = 'btw' | 'clear' | 'compact';

// Clicks and keys stay here: they must not open the box, nor reach a terminal.
const stop = (event: Event): void => event.stopPropagation();

/** The three buttons. */
export function CommandButtons({ agent, store, onAsk }: { agent: Agent; store: Store; onAsk: (ask: Ask) => void }) {
  return (
    <div class="command-bar" onClick={stop} onMouseDown={stop}>
      <button type="button" title="A side question, kept out of the conversation" onClick={() => onAsk('btw')}>
        btw…
      </button>
      <button type="button" title="Summarizes the conversation and frees context" onClick={() => store.command(agent.id, 'compact')}>
        compact
      </button>
      <button type="button" title="A new conversation: asks first" onClick={() => onAsk('clear')}>
        clear
      </button>
    </div>
  );
}

/** The field of /btw, the one of /compact with what it keeps (its topic already written), or the confirmation of /clear. */
export function CommandAsk({ agent, store, ask, onDone }: { agent: Agent; store: Store; ask: Ask; onDone: () => void }) {
  const [question, setQuestion] = useState(() => (ask === 'compact' ? compactFocus(agent) : ''));
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ask === 'btw' || ask === 'compact') field.current?.focus();
  }, [ask]);

  if (ask === 'compact') {
    const send = (): void => {
      store.command(agent.id, 'compact', question.trim());
      onDone();
    };
    return (
      <div class="command-bar" onClick={stop} onMouseDown={stop}>
        <input
          ref={field}
          class="command-input"
          type="text"
          value={question}
          maxLength={900}
          aria-label="What the summary of /compact keeps"
          placeholder="What the summary keeps (empty: all of it)"
          onInput={(event) => setQuestion((event.target as HTMLInputElement).value)}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === 'Enter') send();
            if (event.key === 'Escape') onDone();
          }}
        />
        <button type="button" onClick={send}>
          Compact
        </button>
        <button type="button" class="quiet" onClick={onDone}>
          Cancel
        </button>
      </div>
    );
  }

  if (ask === 'btw') {
    const send = (): void => {
      if (!question.trim()) return;
      store.command(agent.id, 'btw', question);
      onDone();
    };
    return (
      <div class="command-bar" onClick={stop} onMouseDown={stop}>
        <input
          ref={field}
          class="command-input"
          type="text"
          value={question}
          maxLength={900}
          placeholder="Question for /btw"
          onInput={(event) => setQuestion((event.target as HTMLInputElement).value)}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === 'Enter') send();
            if (event.key === 'Escape') onDone();
          }}
        />
        <button type="button" onClick={send} disabled={!question.trim()}>
          Send
        </button>
        <button type="button" class="quiet" onClick={onDone}>
          Cancel
        </button>
      </div>
    );
  }

  const tokens = agent.context ? ` (${shortTokens(agent.context.tokens)} tokens)` : '';
  const notes = store.state.settings.arricurdaiNotes
    ? 'arricurdAI first writes a note for the new session.'
    : 'This version of arricurdAI cannot save a note: the transcript stays on disk, and recall finds it.';
  return (
    <div class="command-bar confirm" onClick={stop} onMouseDown={stop}>
      <span class="confirm-text">
        Clear <strong>{displayName(agent)}</strong>? Its context{tokens} will be emptied. {notes}
      </span>
      <button
        type="button"
        class="danger"
        onClick={() => {
          store.command(agent.id, 'clear', undefined, true);
          onDone();
        }}
      >
        Clear
      </button>
      <button type="button" class="quiet" onClick={onDone}>
        Cancel
      </button>
    </div>
  );
}

/** The buttons, the field of /btw and the confirmation of /clear, in one place (the box). */
export function CommandBar({ agent, store, onModeChange }: { agent: Agent; store: Store; onModeChange?: (active: boolean) => void }) {
  const [ask, setAsk] = useState<Ask>();
  useEffect(() => onModeChange?.(ask !== undefined), [ask]);
  return ask ? <CommandAsk agent={agent} store={store} ask={ask} onDone={() => setAsk(undefined)} /> : <CommandButtons agent={agent} store={store} onAsk={setAsk} />;
}
