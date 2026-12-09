import { useCallback, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { type Agent, displayName } from '../shared/agent.ts';
import { focusKey, largePane, layoutFor, pageOrder } from './layout.ts';
import { motionAllowed } from './motion.ts';
import { Pane } from './Pane.tsx';
import { Rail } from './Rail.tsx';
import { ShellPane } from './Shells.tsx';
import { springKeyframes } from './spring.ts';
import type { Store, UiState } from './store.ts';
import { useSwap } from './swap.ts';

// The work area: the column of boxes on the left (it can be hidden), up to four panes on the right. When panes open, close or
// change place, they move to their new place with a spring (position and size), and a new one grows in. A pane dragged by
// its header onto another one changes places with it (swap.ts).

/** Moves each pane from where it was to where it is, scaling it from its old size; new panes grow in. */
function useSpringLayout(container: { current: HTMLElement | null }, key: string): void {
  const places = useRef(new Map<string, DOMRect>());
  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    const now = new Map<string, DOMRect>();
    const panes = Array.from(element.querySelectorAll<HTMLElement>(':scope > .pane'));
    for (const pane of panes) now.set(pane.dataset.id ?? '', pane.getBoundingClientRect());
    if (motionAllowed()) {
      for (const pane of panes) {
        const after = now.get(pane.dataset.id ?? '');
        const before = places.current.get(pane.dataset.id ?? '');
        if (!after || after.width === 0 || after.height === 0) continue;
        if (!before) {
          const { keyframes, duration } = springKeyframes((p) => ({ opacity: Math.min(1, p * 1.6), transform: `scale(${0.96 + 0.04 * p})` }));
          pane.animate(keyframes, { duration, easing: 'linear' });
          continue;
        }
        const dx = before.left - after.left;
        const dy = before.top - after.top;
        const sx = before.width / after.width;
        const sy = before.height / after.height;
        if (Math.abs(dx) < 1 && Math.abs(dy) < 1 && Math.abs(sx - 1) < 0.01 && Math.abs(sy - 1) < 0.01) continue;
        const { keyframes, duration } = springKeyframes((p) => ({
          transform: `translate(${dx * (1 - p)}px, ${dy * (1 - p)}px) scale(${sx + (1 - sx) * p}, ${sy + (1 - sy) * p})`,
        }));
        pane.animate(keyframes, { duration, easing: 'linear' });
      }
    }
    places.current = now;
  }, [key]);
}

function nameOf(state: UiState, id: string): string {
  const agent = state.agents.get(id);
  const shell = state.shells.get(id);
  return agent ? displayName(agent) : shell ? `${shell.name} (${shell.label})` : id;
}

function ReplaceChooser({ state, store }: { state: UiState; store: Store }) {
  const asking = state.panes.asking;
  if (!asking || !(state.agents.has(asking) || state.shells.has(asking))) return null;
  return (
    <div class="chooser" role="dialog" aria-label="Which pane do I replace?">
      <span>
        Four panes are open. Which one does <strong>{nameOf(state, asking)}</strong> replace?
      </span>
      {state.panes.open.map((id) => (
        <button key={id} type="button" onClick={() => store.replace(id)}>
          {nameOf(state, id)}
        </button>
      ))}
      <button type="button" class="quiet" onClick={() => store.cancelAsking()}>
        Cancel
      </button>
    </div>
  );
}

/** Whether the column of sessions was hidden last time in this window: a convenience, so it may be missing. */
function savedRailHidden(): boolean {
  try {
    return localStorage.getItem('forchetta.rail') === 'hidden';
  } catch {
    return false;
  }
}

export function Workspace({ state, store, agents, now }: { state: UiState; store: Store; agents: readonly Agent[]; now: number }) {
  const [railHidden, setRailHidden] = useState(savedRailHidden);
  const toggleRail = useCallback(() => {
    setRailHidden((hidden) => {
      try {
        localStorage.setItem('forchetta.rail', hidden ? 'shown' : 'hidden');
      } catch {
        // The choice is only for this window.
      }
      return !hidden;
    });
  }, []);
  const panes = state.panes;
  const layout = layoutFor(panes);
  const large = largePane(panes);
  const grid = useRef<HTMLDivElement>(null);
  // The terminals stay where they are in the page; the grid gives them their places.
  const inPage = useRef<string[]>([]);
  inPage.current = pageOrder(inPage.current, panes.open);
  useSpringLayout(grid, `${panes.open.join(' ')}|${layout.areas}|${JSON.stringify(layout.place)}`);
  useSwap(grid, panes.open.length > 1, (dragged, onto) => store.swap(dragged, onto));
  const open = useCallback((id: string) => store.open(id), [store]);
  const close = useCallback((id: string) => store.close(id), [store]);
  const use = useCallback((id: string) => store.use(id), [store]);
  const toLarge = useCallback((id: string) => store.toLarge(id), [store]);

  return (
    <div class="workspace">
      <Rail agents={agents} now={now} open={panes.open} onOpen={open} store={store} hidden={railHidden} onToggle={toggleRail} />
      <div class="work">
        <ReplaceChooser state={state} store={store} />
        <div
          class="panes"
          ref={grid}
          data-swap={panes.open.length > 1 ? '' : undefined}
          style={{ gridTemplateColumns: layout.columns, gridTemplateRows: layout.rows, gridTemplateAreas: layout.areas }}
        >
          {inPage.current.map((id) => {
            const shell = state.shells.get(id);
            if (shell) return <ShellPane key={id} shell={shell} area={layout.place[id] ?? 'auto'} focusKey={focusKey(panes, id)} store={store} onUse={use} />;
            const agent = state.agents.get(id);
            if (!agent) return null;
            return (
              <Pane
                key={id}
                agent={agent}
                area={layout.place[id] ?? 'auto'}
                focusKey={focusKey(panes, id)}
                now={now}
                store={store}
                onClose={close}
                onUse={use}
                onToLarge={large !== undefined && large !== id ? toLarge : undefined}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}
