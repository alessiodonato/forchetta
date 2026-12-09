// The panes of the work area: which sessions are open, which one is large, which one goes when a fifth opens.
// Pure functions, no DOM.
//
// "Activated" and "used" are two things. A pane is activated when you open it or click its box: in the layout of
// three, the activated one is the large one, and its terminal takes the keyboard. A pane is used whenever you type
// or click in it: that only counts for choosing which pane a fifth session replaces. Typing in a small pane must
// not make the layout jump, and using a pane must never move the keyboard to another one.
//
// Two panes change places when you drag one onto the other by its header, or bring one into the large place from its
// menu: the layout stays the same, only the two move.

import { isShellId } from '../shared/shells.ts';

export const MAX_PANES = 4;

export type ReplacePolicy = 'lru' | 'chiedi';

export interface PaneState {
  /**
   * Open agents, in the order of their places: the order they were opened, until two change places (swapPanes). The page
   * keeps its own order of them, so that a terminal is never moved in it (pageOrder).
   */
  open: string[];
  /** The pane activated last. */
  active?: string;
  /** When it was activated: its terminal takes the keyboard when this changes, and only then. */
  activatedAt?: number;
  /** When each open pane was last used or activated. */
  used: Record<string, number>;
  /** A fifth session waiting for the choice of the pane it replaces (policy "chiedi"). */
  asking?: string;
}

export const emptyPanes = (): PaneState => ({ open: [], used: {} });

/** The open pane used longest ago; not a plain terminal, which would end with its pane. */
export function leastRecentlyUsed(state: PaneState): string | undefined {
  return [...state.open].filter((id) => !isShellId(id)).sort((a, b) => (state.used[a] ?? 0) - (state.used[b] ?? 0))[0];
}

function mostRecentlyUsed(open: readonly string[], used: Record<string, number>): string | undefined {
  return [...open].sort((a, b) => (used[b] ?? 0) - (used[a] ?? 0))[0];
}

/** A pane takes the place of another: same position, the replaced one is closed. */
export function replacePane(state: PaneState, victim: string, id: string, now: number): PaneState {
  if (!state.open.includes(victim) || state.open.includes(id)) return state;
  const used = { ...state.used, [id]: now };
  delete used[victim];
  return { open: state.open.map((open) => (open === victim ? id : open)), active: id, activatedAt: now, used };
}

/** A click on a box: opens its pane, or activates it when it is already open. */
export function openPane(state: PaneState, id: string, now: number, policy: ReplacePolicy): PaneState {
  if (state.open.includes(id)) return { ...state, active: id, activatedAt: now, used: { ...state.used, [id]: now }, asking: undefined };
  if (state.open.length < MAX_PANES) return { open: [...state.open, id], active: id, activatedAt: now, used: { ...state.used, [id]: now } };
  if (policy === 'chiedi') return { ...state, asking: id };
  // Four plain terminals: you say which one goes.
  const victim = leastRecentlyUsed(state);
  return victim ? replacePane(state, victim, id, now) : { ...state, asking: id };
}

/** Typing or clicking in a pane: it becomes the most recently used, without moving. */
export function usePane(state: PaneState, id: string, now: number): PaneState {
  if (!state.open.includes(id)) return state;
  return { ...state, used: { ...state.used, [id]: now } };
}

export function closePane(state: PaneState, id: string): PaneState {
  if (!state.open.includes(id)) return state;
  const open = state.open.filter((open) => open !== id);
  const used = { ...state.used };
  delete used[id];
  return { open, used, active: state.active === id ? mostRecentlyUsed(open, used) : state.active, activatedAt: state.activatedAt, asking: state.asking };
}

/**
 * What makes the terminal of a pane take the keyboard: it changes only when the pane is activated (or becomes the
 * active one because the active one closed). -1 for the others, which never take it by themselves.
 */
export const focusKey = (state: PaneState, id: string): number => (id === state.active ? (state.activatedAt ?? 0) : -1);

export const cancelAsking = (state: PaneState): PaneState => ({ ...state, asking: undefined });

/** Closes the panes of agents that went away. */
export function prunePanes(state: PaneState, exists: (id: string) => boolean): PaneState {
  let next = state;
  for (const id of state.open) if (!exists(id)) next = closePane(next, id);
  if (next.asking && !exists(next.asking)) next = cancelAsking(next);
  return next;
}

/** The pane in the large place: only the layout of three has one, the activated pane (the first when none is). */
export function largePane(state: PaneState): string | undefined {
  if (state.open.length !== 3) return undefined;
  return state.active && state.open.includes(state.active) ? state.active : state.open[0];
}

/**
 * Two panes change places: `a` is the one you moved, and counts as used, so that a fifth pane does not take its place next.
 * When one of them is in the large place, the other one goes there and is activated: its terminal takes the keyboard, as
 * when you click its box. Nothing else moves.
 */
export function swapPanes(state: PaneState, a: string, b: string, now: number): PaneState {
  if (a === b || !state.open.includes(a) || !state.open.includes(b)) return state;
  const open = state.open.map((id) => (id === a ? b : id === b ? a : id));
  const large = largePane(state);
  const into = large === a ? b : large === b ? a : undefined;
  const used = { ...state.used, [a]: now, ...(into === undefined ? {} : { [into]: now }) };
  return into === undefined ? { ...state, open, used } : { ...state, open, used, active: into, activatedAt: now };
}

/** A pane into the large place, from its menu: it swaps with the one there. The same pane when there is none, or it is that one. */
export function toLargePane(state: PaneState, id: string, now: number): PaneState {
  const large = largePane(state);
  return large === undefined || large === id ? state : swapPanes(state, id, large, now);
}

/**
 * The order of the panes in the page: the one they came in, with the closed ones gone and the new ones last. Their places
 * come from the grid, so changing places moves no terminal in the page, where it would lose the keyboard and its scroll.
 */
export const pageOrder = (before: readonly string[], open: readonly string[]): string[] => [
  ...before.filter((id) => open.includes(id)),
  ...open.filter((id) => !before.includes(id)),
];

export interface Layout {
  columns: string;
  rows: string;
  areas: string;
  /** The grid area of each open pane. */
  place: Record<string, string>;
}

/**
 * 1: the whole area. 2: side by side. 3: the activated one large on the left, the other two stacked on the right.
 * 4: two by two. The places go in the order of `open`.
 */
export function layoutFor(state: PaneState): Layout {
  const open = state.open;
  switch (open.length) {
    case 0:
      return { columns: '1fr', rows: '1fr', areas: '"p0"', place: {} };
    case 1:
      return { columns: '1fr', rows: '1fr', areas: '"p0"', place: { [open[0]!]: 'p0' } };
    case 2:
      return { columns: '1fr 1fr', rows: '1fr', areas: '"p0 p1"', place: { [open[0]!]: 'p0', [open[1]!]: 'p1' } };
    case 3: {
      const big = largePane(state)!;
      const [first, second] = open.filter((id) => id !== big);
      return { columns: '3fr 2fr', rows: '1fr 1fr', areas: '"big top" "big bottom"', place: { [big]: 'big', [first!]: 'top', [second!]: 'bottom' } };
    }
    default:
      return {
        columns: '1fr 1fr',
        rows: '1fr 1fr',
        areas: '"p0 p1" "p2 p3"',
        place: Object.fromEntries(open.slice(0, MAX_PANES).map((id, index) => [id, `p${index}`])),
      };
  }
}

/**
 * A key of the terminal that the browser takes, not Claude Code, on a computer that is not a Mac: Ctrl+V pastes, and
 * Ctrl+C copies when something is selected in the pane by the page (Shift-drag). Elsewhere Ctrl+C stops Claude.
 */
export function clipboardKey(event: { type: string; key: string; shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean }, selected: boolean, mac: boolean): 'paste' | 'copy' | undefined {
  if (mac || event.type !== 'keydown' || !event.ctrlKey || event.altKey || event.metaKey) return undefined;
  const key = event.key.toLowerCase();
  if (key === 'v') return 'paste';
  return key === 'c' && selected ? 'copy' : undefined;
}

/**
 * The key at which Claude Code takes an image from the clipboard itself (its chat:imagePaste): Alt+V on Windows, where
 * Ctrl+V is the paste of the terminal, and Ctrl+V elsewhere; in WSL it takes both. `windows`: the session runs on
 * Windows itself, with no WSL in between.
 */
export const imagePasteKey = (windows: boolean): string => (windows ? '\u001bv' : '\u0016');

/** Shift+Enter becomes a new line in the prompt of Claude Code (ESC and Enter, as Option+Enter in a terminal). */
export function keyInput(event: { type: string; key: string; shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean }): string | undefined {
  if (event.type === 'keydown' && event.key === 'Enter' && event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) return '\u001b\r';
  return undefined;
}

/**
 * Sends what keyInput makes of a key, and says whether xterm.js reads the key (false: it does not). The browser must stop
 * there too: it would go on to the keypress, which xterm.js takes for an Enter, and the prompt would leave.
 */
export function takeKey(event: Parameters<typeof keyInput>[0] & { preventDefault(): void }, send: (data: string) => void): boolean {
  const input = keyInput(event);
  if (input === undefined) return true;
  event.preventDefault();
  send(input);
  return false;
}

/**
 * What xterm.js sends by itself when its terminal gains or loses the keyboard (tmux asks for it: focus-events on).
 * It goes on to tmux, but it is not you using the pane: a pane that loses the keyboard was not used.
 */
export const isFocusReport = (data: string): boolean => data === '\u001b[I' || data === '\u001b[O';
