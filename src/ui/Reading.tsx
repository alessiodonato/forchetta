import { memo } from 'preact/compat';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Agent } from '../shared/agent.ts';
import { type ConversationItem, type ConversationStep, workSummary } from '../shared/conversation.ts';
import { activity } from '../shared/present.ts';
import { ToolIcon } from './icons.tsx';
import { Markdown } from './Markdown.tsx';
import { PermissionPrompt } from './Permission.tsx';
import { Picture, type PictureRef, type Pictures, PictureViewer, picturesOf } from './Picture.tsx';
import { onTerminalFontSize, terminalFontSize } from './prefs.ts';
import type { Ask } from './Commands.tsx';
import type { Store } from './store.ts';
import { Pending, pendingMessages, Write } from './Write.tsx';

// The compressed view of a pane: the conversation of its session to read, over its terminal. Your messages, the answers
// of Claude laid out, the tool calls between them in one line that opens, and a field to write (Write.tsx). The terminal
// stays under it, as large as it was (its size is the one of tmux), and is one click away: there you answer the
// questions with choices, and use the menus of Claude Code.

/** How often it is asked whether there is more, while Claude works and while it does not: the daemon only looks at a size. */
const WORKING_MS = 1_500;
const RESTING_MS = 6_000;
/** And once this long after an event: the last words of a turn are written as it ends. */
const SOON_MS = 700;
/** How much of a message of yours is shown before "show all": what you paste can be long. */
const LINES_SHOWN = 12;
const CHARS_SHOWN = 1_200;

/** How many of the pictures Claude looked at are shown for each piece of work. */
const PICTURES_SHOWN = 4;

const clock = (at: number): string => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function You({ item, pictures }: { item: Extract<ConversationItem, { kind: 'you' }>; pictures: Pictures }) {
  const [all, setAll] = useState(false);
  const start = item.text.split('\n').slice(0, LINES_SHOWN).join('\n').slice(0, CHARS_SHOWN);
  // Not for a line or two.
  const long = item.text.length > start.length + 200;
  return (
    <section class={`read-you${item.command ? ' command' : ''}`} aria-label="You">
      {item.text && <p>{long && !all ? `${start.trimEnd()}…` : item.text}</p>}
      {item.pictures && (
        <div class="read-pictures">
          {picturesOf(item).map((picture) => (
            <Picture key={picture.id} picture={picture} pictures={pictures} />
          ))}
        </div>
      )}
      {(long || item.at) && (
        <p class="read-meta">
          {long && (
            <button type="button" class="link" onClick={() => setAll(!all)}>
              {all ? 'show less' : 'show all'}
            </button>
          )}
          {item.at ? <time dateTime={new Date(item.at).toISOString()}>{clock(item.at)}</time> : null}
        </p>
      )}
    </section>
  );
}

function Work({ item, pictures }: { item: Extract<ConversationItem, { kind: 'work' }>; pictures: Pictures }) {
  const steps: readonly ConversationStep[] = item.steps;
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  // What it looked at: the last ones, those nearest to what it says next.
  const seen = picturesOf(item);
  const shown = all ? seen : seen.slice(-PICTURES_SHOWN);
  const failed = steps.filter((step) => step.error).length;
  return (
    <section class="read-work">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span class="read-fold" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
        {workSummary(steps)}
        {failed > 0 && <span class="read-failed"> · {failed} failed</span>}
      </button>
      {seen.length > 0 && (
        <div class="read-pictures">
          {shown.length < seen.length && (
            <button type="button" class="read-button" onClick={() => setAll(true)}>
              {seen.length - shown.length} more
            </button>
          )}
          {shown.map((picture) => (
            <Picture key={picture.id} picture={picture} pictures={pictures} />
          ))}
        </div>
      )}
      {open && (
        <ul>
          {steps.map((step, index) => (
            <li key={index} class={`sub-tool${step.error ? ' failed' : ''}`}>
              <span class="icon">
                <ToolIcon family={step.family} />
              </span>
              <span class="sub-tool-label" title={step.label}>
                {step.label}
              </span>
              {step.result && (
                <span class="sub-tool-result" title={step.result}>
                  {step.error ? 'error: ' : ''}
                  {step.result}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** One thing said or done. Drawn again only when it changes: a conversation has hundreds. */
const Item = memo(function Item({ item, pictures }: { item: ConversationItem; pictures: Pictures }) {
  switch (item.kind) {
    case 'you':
      return <You item={item} pictures={pictures} />;
    case 'claude':
      return (
        <section class={`read-claude${item.plan ? ' plan' : ''}`} aria-label={item.plan ? 'The plan of Claude' : 'Claude'}>
          {item.plan && <p class="sub-step-head">Plan</p>}
          <Markdown text={item.text} />
        </section>
      );
    case 'question':
      return (
        <section class="read-question" aria-label="A question of Claude">
          <p class="sub-step-head">Claude asked</p>
          <p>{item.text}</p>
          {item.answer && <p class="read-answer">→ {item.answer}</p>}
        </section>
      );
    case 'work':
      return <Work item={item} pictures={pictures} />;
    case 'shown':
      return (
        <section class="read-shown" aria-label="Sent by Claude">
          {item.text && <Markdown text={item.text} />}
          {picturesOf(item).map((picture) => (
            <Picture key={picture.id} picture={picture} pictures={pictures} large />
          ))}
          {item.files.some((file) => !file.picture) && <p class="read-notice">{item.files.flatMap((file) => (file.picture ? [] : [file.name])).join(' · ')}</p>}
        </section>
      );
    case 'notice':
      return <p class="read-notice">◷ {item.text}</p>;
    case 'break':
      return (
        <p class="read-break">
          <span>{item.text}</span>
        </p>
      );
  }
});

interface Props {
  agent: Agent;
  store: Store;
  focusKey: number;
  ended: boolean;
  onUse: () => void;
  onAsk: (ask: Ask) => void;
  onAttach?: (files: File[]) => void;
  onTerminal: () => void;
}

export function Reading({ agent, store, focusKey, ended, onUse, onAsk, onAttach, onTerminal }: Props) {
  const view = store.state.conversations.get(agent.id);
  const body = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  /** The picture seen large. */
  const [large, setLarge] = useState<PictureRef | undefined>(undefined);
  const pictures = useMemo<Pictures>(() => ({ load: (id) => store.picture(agent.id, view?.key ?? '', id), open: setLarge }), [agent.id, view?.key]);
  const atBottom = useRef(true);
  /** The height before the earlier part came: what you were reading stays where it was. */
  const before = useRef<{ height: number; top: number } | undefined>(undefined);
  const [behind, setBehind] = useState(false);
  // As large as you chose the text of the terminals.
  const [size, setSize] = useState(terminalFontSize);
  useEffect(() => onTerminalFontSize(setSize), []);
  const busy = agent.state === 'working' || agent.state === 'compacting' || agent.state === 'starting';

  const writable = !ended && agent.control.kind === 'tmux';
  const pending = pendingMessages(agent, view);
  // How the messages written here are going: each step may be in the conversation already.
  const going = pending.map((message) => `${message.command?.id ?? ''} ${message.note}`).join('\n');

  // At each event of the session, and every so often: the last words of an answer come with no event after them.
  useEffect(() => {
    store.readConversation(agent.id);
    const soon = setTimeout(() => store.readConversation(agent.id), SOON_MS);
    return () => clearTimeout(soon);
  }, [agent.id, agent.state, agent.lastEvent.at, going]);
  useEffect(() => {
    if (ended) return;
    const timer = setInterval(() => !document.hidden && store.readConversation(agent.id), busy ? WORKING_MS : RESTING_MS);
    return () => clearInterval(timer);
  }, [agent.id, busy, ended]);

  useLayoutEffect(() => {
    const element = body.current;
    if (!element) return;
    if (before.current && element.scrollHeight !== before.current.height) {
      element.scrollTop = before.current.top + element.scrollHeight - before.current.height;
      before.current = undefined;
    } else if (atBottom.current) element.scrollTop = element.scrollHeight;
    else setBehind(true);
  }, [view, going]);
  // The pane you chose has the keyboard: the field, or with none the conversation, which the arrows scroll.
  useEffect(() => {
    if (focusKey >= 0 && !writable) body.current?.focus({ preventScroll: true });
  }, [focusKey]);

  // What grows by itself (a picture that is not there, a pane made narrower) does not take the end out of sight.
  const column = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!column.current) return;
    const watch = new ResizeObserver(() => atBottom.current && toEnd());
    watch.observe(column.current);
    return () => watch.disconnect();
  }, []);
  /** Back from a picture: a click does not give the focus to its button in every browser, and the keyboard would be nowhere. */
  const closePicture = (): void => {
    setLarge(undefined);
    setTimeout(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      (root.current?.querySelector('textarea') ?? body.current)?.focus({ preventScroll: true });
    });
  };

  const toEnd = (): void => {
    const element = body.current;
    if (element) element.scrollTop = element.scrollHeight;
  };
  const asks = agent.state === 'waiting' && !agent.permission;
  return (
    <div class="reading" ref={root} style={{ fontSize: `${size + 1}px` }} onMouseDown={onUse}>
      <div
        class="read-body"
        ref={body}
        tabIndex={0}
        role="region"
        aria-label="The conversation"
        onScroll={(event) => {
          const element = event.currentTarget;
          atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 60;
          if (atBottom.current && behind) setBehind(false);
        }}
      >
        <div class="read-column" ref={column}>
          {view?.earlier && (
            <button
              type="button"
              class="read-button read-earlier"
              disabled={store.readingEarlier(agent.id)}
              onClick={() => {
                const element = body.current;
                if (element) before.current = { height: element.scrollHeight, top: element.scrollTop };
                store.readConversation(agent.id, true);
              }}
            >
              {store.readingEarlier(agent.id) ? 'Reading…' : 'Show earlier messages'}
            </button>
          )}
          {!view && <p class="files-note">Reading the conversation…</p>}
          {view?.note && <p class="files-note">{view.note}</p>}
          {view && !view.note && view.items.length === 0 && <p class="files-note">Nothing said yet.</p>}
          {view?.items.map((item, index) => <Item key={`${view.key} ${index}`} item={item} pictures={pictures} />)}
          <Pending agent={agent} store={store} messages={pending} onTerminal={onTerminal} />
        </div>
      </div>
      {behind && (
        <button type="button" class="read-button read-to-end" onClick={toEnd}>
          ↓ to the end
        </button>
      )}
      {large && <PictureViewer picture={large} all={view?.items.flatMap(picturesOf) ?? []} pictures={pictures} onClose={closePicture} />}
      <footer class="read-foot" data-asks={asks || undefined}>
        {agent.permission && !ended ? (
          <PermissionPrompt agent={agent} store={store} />
        ) : (
          (busy || asks || !writable) && (
            <div class="read-status">
              <span class="read-now" role="status">
                {ended ? 'Session ended' : asks ? 'Claude is waiting for you: answer in the terminal' : busy ? activity(agent) || 'Working…' : 'At rest'}
              </span>
              {(asks || !writable) && (
                <button type="button" class={`read-button${asks ? ' now' : ''}`} onClick={onTerminal}>
                  {asks ? 'answer in the terminal' : 'the terminal'}
                </button>
              )}
            </div>
          )
        )}
        {writable && (
          <Write
            agent={agent}
            store={store}
            focusKey={focusKey}
            onAsk={onAsk}
            onAttach={onAttach}
            onTerminal={onTerminal}
            onSent={toEnd}
            onPage={(direction) => body.current?.scrollBy({ top: direction * body.current.clientHeight * 0.9 })}
          />
        )}
      </footer>
    </div>
  );
}
