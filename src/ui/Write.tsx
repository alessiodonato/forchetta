import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Agent, QueuedCommand } from '../shared/agent.ts';
import type { ConversationView } from '../shared/conversation.ts';
import { pastedFiles } from './attach.ts';
import type { Ask } from './Commands.tsx';
import type { Store } from './store.ts';

// The field of the compressed view: what you write goes to the session as typed in its terminal (daemon/commands.ts
// types it, when it is safe), also while Claude is at work. Until the conversation has it, it is shown at its end.

/** A message of yours that is not in the conversation yet. */
export interface PendingMessage {
  text: string;
  note: string;
  failed?: boolean;
  /** The one in the queue of the daemon. */
  command?: QueuedCommand;
}

const flat = (text: string): string => text.replace(/\s+/g, ' ').trim();
const head = (text: string): string => flat(text.trim().split('\n')[0] ?? '');

/** The messages not in the conversation yet, in their order: those Claude Code keeps, and those still to be typed. */
export function pendingMessages(agent: Pick<Agent, 'state' | 'commands'>, view: Pick<ConversationView, 'items' | 'queued'> | undefined): PendingMessage[] {
  // Kept by a turn that is over: read, or gone with it.
  const kept = agent.state === 'idle' || agent.state === 'ended' ? [] : (view?.queued ?? []);
  const out: PendingMessage[] = kept.map((text) => ({ text, note: 'Claude reads it at its next step' }));
  const mine = (agent.commands ?? []).filter((command) => command.live && command.status !== 'annullato');
  const lastDone = mine.findLastIndex((command) => command.status === 'confermato');
  for (const [index, command] of mine.entries()) {
    const text = command.arg ?? '';
    const there = (written: string): boolean => flat(written).startsWith(head(text));
    if (kept.some(there) || view?.items.some((item) => item.kind === 'you' && (item.at ?? 0) >= command.createdAt - 2_000 && there(item.text))) continue;
    if (command.status === 'in-coda' || command.status === 'bloccato') out.push({ text, note: command.reason ?? 'sending…', command });
    else if (command.status === 'inviato') out.push({ text, note: 'sending…' });
    // Typed and taken: the file of the conversation has it in a moment.
    else if (command.status === 'confermato') {
      if (index === mine.length - 1 && Date.now() - (command.doneAt ?? 0) < 15_000) out.push({ text, note: 'sent' });
    } else if (index > lastDone) out.push({ text, note: command.status === 'fallito' ? `not sent: ${command.reason ?? ''}` : (command.reason ?? 'no confirmation: see the terminal'), failed: true, command });
  }
  return out;
}

/** What a text that is not a message is: Forchetta does /compact, /clear and /btw; the rest is for the terminal. */
export function commandOf(text: string): { kind: 'compact' | 'btw' | 'clear' | 'terminal'; arg?: string } | undefined {
  const known = /^\/(compact|btw|clear)(?:\s+([\s\S]*))?$/.exec(text);
  if (known) {
    const arg = known[2]?.trim();
    // /btw alone has nothing to ask.
    if (known[1] !== 'btw' || arg) return { kind: known[1] as 'compact' | 'btw' | 'clear', ...(arg ? { arg } : {}) };
  }
  // A path (/Users/…) is not a command.
  return /^\/[\w:-]+(?:\s|$)/.test(text) || text.startsWith('!') ? { kind: 'terminal' } : undefined;
}

export function Pending({ agent, store, messages, onTerminal }: { agent: Agent; store: Store; messages: readonly PendingMessage[]; onTerminal: () => void }) {
  return (
    <>
      {messages.map((message, index) => {
        const { command } = message;
        const waiting = command && !message.failed;
        return (
          <section key={command?.id ?? `kept ${index}`} class={`read-you pending${message.failed ? ' failed' : ''}`} aria-label="You, not read yet">
            <p>{message.text}</p>
            <p class="read-meta">
              <span role="status">{message.note}</span>
              {waiting && (
                <button type="button" class="link" onClick={() => store.cancelCommand(agent.id, command.id)}>
                  cancel
                </button>
              )}
              {message.failed && (
                <button type="button" class="link" onClick={() => store.addToDraft(agent.id, message.text)}>
                  write it again
                </button>
              )}
              {(message.failed || command?.status === 'bloccato') && (
                <button type="button" class="link" onClick={onTerminal}>
                  see the terminal
                </button>
              )}
            </p>
          </section>
        );
      })}
    </>
  );
}

interface Props {
  agent: Agent;
  store: Store;
  focusKey: number;
  onAsk: (ask: Ask) => void;
  onAttach?: (files: File[]) => void;
  onTerminal: () => void;
  onSent: () => void;
  /** PageUp and PageDown move the conversation, as in the terminal. */
  onPage: (direction: 1 | -1) => void;
}

export function Write({ agent, store, focusKey, onAsk, onAttach, onTerminal, onSent, onPage }: Props) {
  const [text, setText] = useState(() => store.draft(agent.id));
  const field = useRef<HTMLTextAreaElement>(null);
  const { drafted, saying, selectionSend } = store.state;
  const at = drafted?.agentId === agent.id ? drafted.at : undefined;
  useEffect(() => {
    if (at !== undefined) setText(store.draft(agent.id));
  }, [at]);
  useEffect(() => {
    if (focusKey >= 0) field.current?.focus({ preventScroll: true });
  }, [focusKey]);
  // As tall as what is in it; the style sheet says how tall at most.
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${element.scrollHeight + 2}px`;
  }, [text]);

  const write = (next: string): void => {
    setText(next);
    store.setDraft(agent.id, next);
  };
  const busy = saying?.agentId === agent.id && saying.busy;
  const error = saying?.agentId === agent.id ? saying.error : selectionSend?.action === 'insert' ? selectionSend.error : undefined;
  const command = commandOf(text.trim());
  const send = (): void => {
    const message = text.trim();
    if (!message || busy) return;
    if (!command) {
      store.say(agent.id, message);
      return onSent();
    }
    if (command.kind === 'terminal') return store.draftToTerminal(agent.id, message);
    write('');
    // /clear asks first, in the pane. The answer of /btw is only in the terminal.
    if (command.kind === 'clear') return onAsk('clear');
    store.command(agent.id, command.kind, command.arg);
    if (command.kind === 'btw') onTerminal();
  };

  return (
    <div class="read-write">
      <textarea
        ref={field}
        rows={1}
        value={text}
        maxLength={20_000}
        aria-label="Message to Claude"
        placeholder={agent.state === 'working' ? 'Message Claude: it reads it at its next step' : 'Message Claude'}
        onInput={(event) => write(event.currentTarget.value)}
        onPaste={(event) => {
          const files = pastedFiles(event.clipboardData);
          if (!onAttach || files.length === 0) return;
          event.preventDefault();
          onAttach(files);
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'PageUp' || event.key === 'PageDown') {
            event.preventDefault();
            onPage(event.key === 'PageUp' ? -1 : 1);
          }
          // Not the Enter that ends a word written with an input method.
          if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          send();
        }}
      />
      <button type="button" class="read-button now" disabled={!text.trim() || busy} title={command?.kind === 'terminal' ? 'Into the prompt of the terminal' : 'Send (Enter); Shift+Enter is a new line'} onClick={send}>
        {command?.kind === 'terminal' ? 'to the terminal' : 'send'}
      </button>
      {error && (
        <p class="read-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
