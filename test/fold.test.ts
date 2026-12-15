import { describe, expect, it } from 'vitest';
import type { Agent } from '../src/shared/agent.ts';
import { nextFold } from '../src/ui/fold.ts';
import { menuItems } from '../src/ui/PaneMenu.tsx';
import type { Store } from '../src/ui/store.ts';

describe('the header of a pane', () => {
  it('folds one step more while it does not fit, as far as it goes', () => {
    expect(nextFold(0, 300, 400, 3)).toBe(0);
    expect(nextFold(0, 401, 400, 3)).toBe(0);
    expect(nextFold(0, 402, 400, 3)).toBe(1);
    expect(nextFold(2, 500, 400, 3)).toBe(3);
    expect(nextFold(3, 500, 400, 3)).toBe(3);
  });
});

describe('what has no room in it', () => {
  const agent = { id: 'a', cwd: '/p/shop', filesChanged: 162, subagents: [{ id: 's', state: 'running' }], artifacts: [{ url: 'https://claude.ai/artifact/1', title: 'One', at: 1 }] } as unknown as Agent;
  const done: string[] = [];
  const storeWith = (kinds: { id: string; label: string }[] | undefined): Store =>
    ({
      state: { shellKinds: kinds },
      showFiles: () => done.push('files'),
      showSubagents: () => done.push('subagents'),
      openShell: (_id: string, kind: string) => done.push(`shell ${kind}`),
      command: (_id: string, kind: string) => done.push(kind),
    }) as unknown as Store;
  const names = (...args: Parameters<typeof menuItems>): string[] => menuItems(...args).map((item) => item.name);

  it('is in the menu: the actions, and what the session shows when it is folded too', () => {
    const store = storeWith([{ id: 'shell', label: 'zsh' }]);
    expect(names(agent, store, false, false, () => {})).toEqual(['shell', 'btw…', 'compact', 'compact on…', 'clear']);
    expect(names(agent, store, true, false, () => {})).toEqual(['1 subagent', '162 files', 'One', 'shell', 'btw…', 'compact', 'compact on…', 'clear']);
  });
  it('attach… when the pane can give files to the session, before the commands', () => {
    const store = storeWith([{ id: 'shell', label: 'zsh' }]);
    let chosen = 0;
    const items = menuItems(agent, store, false, false, () => {}, () => chosen++);
    expect(items.map((item) => item.name)).toEqual(['shell', 'attach…', 'btw…', 'compact', 'compact on…', 'clear']);
    items.find((item) => item.key === 'attach')?.run();
    expect(chosen).toBe(1);
    expect(names(agent, store, false, true, () => {}, () => chosen++)).toEqual(['shell']);
  });
  it('a shell for each kind, on Windows; none with a daemon that has none', () => {
    expect(names(agent, storeWith([{ id: 'powershell', label: 'PowerShell' }, { id: 'bash', label: 'Git Bash' }]), false, false, () => {})).toEqual(['PowerShell', 'Git Bash', 'btw…', 'compact', 'compact on…', 'clear']);
    expect(names(agent, storeWith(undefined), false, false, () => {})).toEqual(['btw…', 'compact', 'compact on…', 'clear']);
  });
  it('every artifact, not the first few', () => {
    const many = { ...agent, artifacts: [1, 2, 3, 4, 5, 6, 7].map((n) => ({ url: `https://claude.ai/artifact/${n}`, title: 'The same title', at: n })) } as unknown as Agent;
    const keys = menuItems(many, storeWith([]), true, false, () => {}).map((item) => item.key);
    expect(keys.filter((key) => key.startsWith('https:'))).toHaveLength(7);
    expect(new Set(keys).size).toBe(keys.length);
  });
  it('an item is the same one while its number changes: what has the focus keeps it', () => {
    const keysWith = (filesChanged: number) => menuItems({ ...agent, filesChanged } as Agent, storeWith([]), true, false, () => {}).map((item) => item.key);
    expect(keysWith(163)).toEqual(keysWith(162));
  });
  it('the way into the large pane first, also when everything else has room in the header', () => {
    const store = storeWith([{ id: 'shell', label: 'zsh' }]);
    let brought = 0;
    const items = menuItems(agent, store, false, false, () => {}, undefined, () => brought++);
    expect(items.map((item) => item.name)).toEqual(['to the large pane', 'shell', 'btw…', 'compact', 'compact on…', 'clear']);
    items[0]!.run();
    expect(brought).toBe(1);
    expect(names(agent, store, false, false, () => {}, undefined, () => brought++, false)).toEqual(['to the large pane', 'compact on…']);
    expect(names(agent, store, false, true, () => {}, undefined, () => brought++)).toEqual(['to the large pane', 'shell']);
    // Room for everything and no large place to go to: nothing, and no ⋯.
    // /compact with what it keeps has no button in the header: it is always here for a session that takes commands.
    expect(names(agent, store, false, false, () => {}, undefined, undefined, false)).toEqual(['compact on…']);
    expect(names(agent, store, false, true, () => {}, undefined, undefined, false)).toEqual([]);
  });
  it('the way to another folder after the large pane, also when everything else has room; never for an ended session', () => {
    const store = storeWith([{ id: 'shell', label: 'zsh' }]);
    let moved = 0;
    const move = () => moved++;
    expect(names(agent, store, false, false, () => {}, undefined, undefined, false, move)).toEqual(['to another folder…', 'compact on…']);
    expect(names(agent, store, false, false, () => {}, undefined, () => {}, false, move)).toEqual(['to the large pane', 'to another folder…', 'compact on…']);
    const folded = menuItems(agent, store, false, false, () => {}, undefined, undefined, true, move);
    expect(folded.map((item) => item.name)).toEqual(['to another folder…', 'shell', 'btw…', 'compact', 'compact on…', 'clear']);
    folded[0]!.run();
    expect(moved).toBe(1);
    expect(names(agent, store, false, true, () => {}, undefined, undefined, true, move)).toEqual(['shell']);
  });
  it('an ended session takes no commands', () => {
    expect(names(agent, storeWith([{ id: 'shell', label: 'zsh' }]), true, true, () => {})).toEqual(['1 subagent', '162 files', 'One', 'shell']);
  });
  it('/clear asks before it goes, and so does /btw', () => {
    const asked: string[] = [];
    for (const item of menuItems(agent, storeWith([{ id: 'shell', label: 'zsh' }]), true, false, (ask) => asked.push(ask))) if (item.name !== 'One') item.run();
    expect(asked).toEqual(['btw', 'compact', 'clear']);
    expect(done).toEqual(['subagents', 'files', 'shell shell', 'compact']);
  });
});
