import { createPortal } from 'preact/compat';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { Agent } from '../shared/agent.ts';
import { artifactName, menuPlace } from './Artifacts.tsx';
import { openLink } from './links.ts';
import type { Ask } from './Commands.tsx';
import type { Store } from './store.ts';

// "⋯" in the header of a pane: what has no room in it; in the layout of three, the way into the large place; and, for a
// session Forchetta can close, the way to another folder (shared/moves.ts). The ✕ beside it always has room.

interface Item {
  /** The same while its name changes ("162 files", "163 files"): what has the focus keeps it. */
  key: string;
  name: string;
  what: string;
  run: () => void;
}

/**
 * What the menu has: the way into the large place, when the pane can go there; the way to another folder, when the
 * session can move; the best practices of its folder; /compact with what it keeps, which has no button in the header;
 * the actions, when they have no room in the header (`folded`); and, when that is folded too, what the session has
 * to show.
 */
export function menuItems(
  agent: Agent,
  store: Store,
  withShown: boolean,
  ended: boolean,
  onAsk: (ask: Ask) => void,
  onAttach?: () => void,
  onLarge?: () => void,
  folded = true,
  onMove?: () => void,
  onPractices?: () => void,
): Item[] {
  const items: Item[] = [];
  if (onLarge) items.push({ key: 'large', name: 'to the large pane', what: 'it swaps places with the one there', run: onLarge });
  if (onMove && !ended) items.push({ key: 'move', name: 'to another folder…', what: 'a new session there; this one closes once it has started', run: onMove });
  if (onPractices) items.push({ key: 'practices', name: 'best practices…', what: 'checks the Claude Code setup of its folder', run: onPractices });
  const compactOn: Item = { key: 'compact-on', name: 'compact on…', what: 'its topic already written: read it, change it, then compact', run: () => onAsk('compact') };
  // With the header unfolded it has no button there: here, after the rest. Folded, it goes after /compact.
  if (!folded) return ended ? items : [...items, compactOn];
  if (withShown) {
    const subagents = agent.subagents?.length ?? 0;
    const files = agent.filesChanged ?? 0;
    if (subagents > 0) items.push({ key: 'subagents', name: `${subagents} ${subagents === 1 ? 'subagent' : 'subagents'}`, what: 'what they do', run: () => store.showSubagents(agent.id) });
    if (files > 0) items.push({ key: 'files', name: `${files} ${files === 1 ? 'file' : 'files'}`, what: 'the changes of this session', run: () => store.showFiles(agent.id) });
    for (const artifact of agent.artifacts ?? []) items.push({ key: artifact.url, name: artifactName(artifact), what: 'an artifact, in the browser', run: () => openLink(artifact.url) });
  }
  if (agent.cwd) for (const kind of store.state.shellKinds ?? []) items.push({ key: `shell ${kind.id}`, name: (store.state.shellKinds?.length ?? 0) > 1 ? kind.label : 'shell', what: 'a plain terminal in its folder', run: () => store.openShell(agent.id, kind.id) });
  if (ended) return items;
  if (onAttach) items.push({ key: 'attach', name: 'attach…', what: 'files or images: their paths go into the prompt', run: onAttach });
  items.push(
    { key: 'btw', name: 'btw…', what: 'a side question, kept out of the conversation', run: () => onAsk('btw') },
    { key: 'compact', name: 'compact', what: 'summarizes the conversation, frees context', run: () => store.command(agent.id, 'compact') },
    compactOn,
    { key: 'clear', name: 'clear', what: 'a new conversation: asks first', run: () => onAsk('clear') },
  );
  return items;
}

/**
 * Hidden, it is still here: the header is measured with nothing folded each time its labels change, and an open menu must
 * stay. It shows when the actions are folded (`folded`), and when it has something with no button in the header: the
 * large place, another folder, the best practices, /compact with what it keeps.
 */
export function PaneMenu({
  agent,
  store,
  withShown,
  ended,
  folded,
  onAsk,
  onAttach,
  onLarge,
  onMove,
  onPractices,
}: {
  agent: Agent;
  store: Store;
  withShown: boolean;
  ended: boolean;
  folded: boolean;
  onAsk: (ask: Ask) => void;
  onAttach?: () => void;
  onLarge?: () => void;
  onMove?: () => void;
  onPractices?: () => void;
}) {
  const [place, setPlace] = useState<ReturnType<typeof menuPlace>>();
  // As it was when it opened: the header folds and unfolds to be measured, and the menu must not change under the pointer.
  const [kept, setKept] = useState({ shown: false, folded: true });
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const open = place !== undefined;
  const working = withShown && (agent.subagents?.some((subagent) => subagent.state === 'running') ?? false);

  useEffect(() => {
    if (!open) return;
    (menu.current?.querySelector('button') as HTMLElement | null)?.focus();
    const close = (): void => setPlace(undefined);
    const outside = (event: MouseEvent): void => {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !button.current?.contains(target)) close();
    };
    window.addEventListener('mousedown', outside, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('mousedown', outside, true);
      window.removeEventListener('resize', close);
    };
  }, [open]);

  const onKey = (event: KeyboardEvent): void => {
    const buttons = [...(menu.current?.querySelectorAll('button') ?? [])] as HTMLElement[];
    const at = buttons.indexOf(document.activeElement as HTMLElement);
    if (event.key === 'Escape') {
      setPlace(undefined);
      button.current?.focus();
    } else if (event.key === 'ArrowDown') buttons[(at + 1) % buttons.length]?.focus();
    else if (event.key === 'ArrowUp') buttons[(at - 1 + buttons.length) % buttons.length]?.focus();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  const items = menuItems(agent, store, open ? kept.shown : withShown, ended, onAsk, onAttach, onLarge, open ? kept.folded : folded, onMove, onPractices);
  // An ended session with nothing to show, or a header with room for everything and nowhere to go.
  if (items.length === 0) return null;
  const movable = onMove !== undefined && !ended;
  const unfolded = [onLarge && 'to the large pane', movable && 'to another folder', onPractices && 'best practices', !ended && 'compact on'].filter(Boolean).join(', ');

  return (
    <>
      <button
        ref={button}
        type="button"
        class="pane-more"
        hidden={!folded && !unfolded}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="More"
        title={folded ? 'More: what has no room here' : `More: ${unfolded}`}
        onClick={() => {
          if (open) setPlace(undefined);
          else if (button.current) {
            setKept({ shown: withShown, folded });
            setPlace(menuPlace(button.current.getBoundingClientRect(), { width: window.innerWidth, height: window.innerHeight }));
          }
        }}
      >
        ⋯{working && <span class="pane-more-dot" aria-label="a subagent is at work" />}
      </button>
      {open &&
        createPortal(
          <div ref={menu} class="new-menu-list pane-menu" role="menu" style={place} onKeyDown={onKey} onMouseDown={(event) => event.stopPropagation()}>
            {items.map((item) => (
              <button
                key={item.key}
                type="button"
                role="menuitem"
                onClick={() => {
                  setPlace(undefined);
                  item.run();
                }}
              >
                <span class="new-menu-name">
                  {item.name}
                  <small>{item.what}</small>
                </span>
              </button>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
