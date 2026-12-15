import { describe, expect, it } from 'vitest';
import { newAgent } from '../src/daemon/state.ts';
import { commandable, overThreshold } from '../src/ui/Broadcast.tsx';

// Who a command to several sessions can go to, and the preset of the panel: the context where it is time to wrap up
// (shared/context.ts: 60%, or 400,000 tokens on a large window, unless Settings says otherwise).

const agent = (id: string, percent: number | undefined, control: 'tmux' | 'readonly' = 'tmux', state: 'idle' | 'ended' = 'idle') => ({
  ...newAgent({ id, cwd: `/x/${id}`, control: control === 'tmux' ? { kind: 'tmux', session: `fk-${id}` } : { kind: 'readonly', reason: 'fuori-tmux' } }, 0),
  state,
  context: percent === undefined ? undefined : { tokens: percent * 2000, window: 200_000, percent, lastCallAt: 0, at: 0 },
});

describe('broadcast targets', () => {
  const agents = [agent('a', 85), agent('b', 60), agent('c', 59), agent('d', 95, 'readonly'), agent('e', 90, 'tmux', 'ended'), agent('f', undefined)];

  it('are the sessions in the tmux of Forchetta that did not end', () => {
    expect(commandable(agents).map((candidate) => candidate.id)).toEqual(['a', 'b', 'c', 'f']);
  });

  it('preset: the context where it is time to wrap up, among those; the bands as Settings has them', () => {
    expect(overThreshold(agents).map((candidate) => candidate.id)).toEqual(['a', 'b']);
    expect(overThreshold(agents, { soon: 30, wrap: 50 }).map((candidate) => candidate.id)).toEqual(['a', 'b', 'c']);
    // A large window: 450,000 tokens are past it at 45%.
    const large = { ...agent('g', 45), context: { tokens: 450_000, window: 1_000_000, percent: 45, lastCallAt: 0, at: 0 } };
    expect(overThreshold([large]).map((candidate) => candidate.id)).toEqual(['g']);
  });
});
