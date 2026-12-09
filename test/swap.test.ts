import { describe, expect, it } from 'vitest';
import { paneAt } from '../src/ui/swap.ts';

describe('a pane dragged onto another', () => {
  // Three panes: a large on the left, b and c stacked on the right, with a gap between them.
  const places = [
    { id: 'a', left: 0, top: 0, right: 600, bottom: 800 },
    { id: 'b', left: 612, top: 0, right: 1000, bottom: 394 },
    { id: 'c', left: 612, top: 406, right: 1000, bottom: 800 },
  ];

  it('goes onto the pane under the pointer', () => {
    expect(paneAt(places, 'c', 300, 400)).toBe('a');
    expect(paneAt(places, 'a', 900, 100)).toBe('b');
    expect(paneAt(places, 'a', 612, 406)).toBe('c');
  });

  it('goes nowhere over itself, in a gap, or out of the panes', () => {
    expect(paneAt(places, 'a', 300, 400)).toBeUndefined();
    expect(paneAt(places, 'a', 606, 400)).toBeUndefined();
    expect(paneAt(places, 'a', 900, 400)).toBeUndefined();
    expect(paneAt(places, 'a', -20, 400)).toBeUndefined();
    expect(paneAt(places, 'a', 900, 800)).toBeUndefined();
  });
});
