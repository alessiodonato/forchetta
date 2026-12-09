import { useEffect, useRef } from 'preact/hooks';
import { DRAG_PX, OWN_PRESS } from './reorder.ts';

// Dragging a pane by its header onto another one: the two change places (layout.ts, swapPanes). A press on the header, then a
// move beyond a few pixels, is a drag; the pane under the pointer is marked, the two glide to their places when it is let go,
// and Esc leaves them as they are. Never from the terminal, where a drag selects text; only with a mouse.

export interface Place {
  id: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** The pane under the point, when it is not the dragged one: the one it swaps with. */
export function paneAt(places: readonly Place[], dragged: string, x: number, y: number): string | undefined {
  return places.find((place) => place.id !== dragged && x >= place.left && x < place.right && y >= place.top && y < place.bottom)?.id;
}

/** The children of the container with a data-id, dragged by their header onto each other; onSwap says which two. */
export function useSwap(container: { current: HTMLElement | null }, enabled: boolean, onSwap: (dragged: string, onto: string) => void): void {
  const swap = useRef(onSwap);
  swap.current = onSwap;
  useEffect(() => {
    const root = container.current;
    if (!root || !enabled) return;
    let cancel: (() => void) | undefined;

    const onDown = (event: PointerEvent): void => {
      if (event.button !== 0 || event.pointerType === 'touch' || event.ctrlKey || event.metaKey) return;
      const target = event.target as HTMLElement;
      if (!target.closest('.pane-head') || target.closest(OWN_PRESS)) return;
      let pane: HTMLElement | null = target;
      while (pane && pane.parentElement !== root) pane = pane.parentElement;
      const id = pane?.dataset.id;
      if (!pane || !id) return;
      const dragged = pane;
      const start = { x: event.clientX, y: event.clientY };
      let dragging = false;
      let found: string | undefined;
      let marked: HTMLElement | undefined;

      const panes = (): HTMLElement[] => (Array.from(root.children) as HTMLElement[]).filter((child) => child.dataset.id);
      const mark = (next: string | undefined): void => {
        if (next === found) return;
        marked?.removeAttribute('data-drop');
        marked = next === undefined ? undefined : panes().find((child) => child.dataset.id === next);
        if (marked) marked.dataset.drop = 'swap';
        found = next;
      };
      const onMove = (move: PointerEvent): void => {
        if (!dragging) {
          if (Math.hypot(move.clientX - start.x, move.clientY - start.y) < DRAG_PX) return;
          dragging = true;
          dragged.dataset.dragged = '';
          document.body.classList.add('reordering');
          window.getSelection()?.removeAllRanges();
        }
        move.preventDefault();
        const places = panes().map((child) => {
          const { left, top, right, bottom } = child.getBoundingClientRect();
          return { id: child.dataset.id!, left, top, right, bottom };
        });
        mark(paneAt(places, id, move.clientX, move.clientY));
      };
      const stop = (): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', stop);
        window.removeEventListener('blur', stop);
        window.removeEventListener('keydown', onKey, true);
        mark(undefined);
        dragged.removeAttribute('data-dragged');
        document.body.classList.remove('reordering');
        cancel = undefined;
      };
      const onUp = (): void => {
        const onto = found;
        const moved = dragging;
        stop();
        if (!moved) return;
        // The click that follows would land on what is under the pointer.
        const swallow = (click: MouseEvent): void => {
          click.stopPropagation();
          click.preventDefault();
        };
        window.addEventListener('click', swallow, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', swallow, true), 0);
        if (onto !== undefined) swap.current(id, onto);
      };
      const onKey = (key: KeyboardEvent): void => {
        if (key.key !== 'Escape' || !dragging) return;
        key.preventDefault();
        key.stopPropagation();
        stop();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', stop);
      window.addEventListener('blur', stop);
      window.addEventListener('keydown', onKey, true);
      cancel = stop;
    };
    root.addEventListener('pointerdown', onDown);
    return () => {
      root.removeEventListener('pointerdown', onDown);
      cancel?.();
    };
  }, [enabled, container.current]);
}
