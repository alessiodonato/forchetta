import { describe, expect, it } from 'vitest';
import type { Agent, QueuedCommand } from '../src/shared/agent.ts';
import type { ConversationItem } from '../src/shared/conversation.ts';
import type { ClientMessage, ServerMessage } from '../src/daemon/hub.ts';
import { picturesOf } from '../src/ui/Picture.tsx';
import { Store } from '../src/ui/store.ts';
import { commandOf, pendingMessages } from '../src/ui/Write.tsx';

// The compressed view, on the side of the page: what it asks, and what it keeps of the answers.

const hello = (conversations?: boolean): ServerMessage => ({ type: 'hello', now: 0, agents: [{ id: 's', state: 'idle' } as Agent], settings: { replace: 'lru', arricurdaiNotes: false }, ...(conversations ? { conversations } : {}) }) as unknown as ServerMessage;
const said = (text: string): ConversationItem => ({ kind: 'claude', text });
const answer = (more: Record<string, unknown>): ServerMessage => ({ type: 'conversation', now: 0, agentId: 's', key: 'k', version: 1, since: 0, total: 1, items: [[0, said('one')]], ...more }) as unknown as ServerMessage;

const page = (): { store: Store; sent: ClientMessage[] } => {
  const store = new Store();
  const sent: ClientMessage[] = [];
  store.send = (message) => {
    sent.push(message);
    return true;
  };
  store.apply(hello(true));
  sent.length = 0;
  store.compress('s', true);
  return { store, sent };
};
const texts = (store: Store): (string | undefined)[] | undefined => store.state.conversations.get('s')?.items.map((item) => ('text' in item ? item.text : undefined));

describe('the compressed view in the page', () => {
  it('is there only with a daemon that can give the conversations', () => {
    const store = new Store();
    store.apply(hello());
    expect(store.state.canCompress).toBe(false);
    store.apply(hello(true));
    expect(store.state.canCompress).toBe(true);
  });

  it('asks for the whole, then from what it has, one request at a time', () => {
    const { store, sent } = page();
    store.readConversation('s');
    store.readConversation('s');
    expect(sent).toEqual([{ type: 'conversation', agentId: 's' }]);
    store.apply(answer({}));
    expect(texts(store)).toEqual(['one']);
    store.readConversation('s');
    expect(sent.at(-1)).toEqual({ type: 'conversation', agentId: 's', key: 'k', version: 1 });
    store.apply(answer({ version: 2, since: 1, total: 2, items: [[1, said('two')]] }));
    expect(texts(store)).toEqual(['one', 'two']);
  });

  it('draws nothing when nothing changed', () => {
    const { store } = page();
    store.readConversation('s');
    store.apply(answer({}));
    let drawn = 0;
    store.subscribe(() => drawn++);
    store.readConversation('s');
    store.apply(answer({ since: 1, items: [] }));
    expect(drawn).toBe(0);
  });

  it('does not lose the earlier messages asked while it waits', () => {
    const { store, sent } = page();
    store.readConversation('s');
    store.apply(answer({ earlier: true }));
    store.readConversation('s');
    store.readConversation('s', true);
    expect(store.readingEarlier('s')).toBe(true);
    store.apply(answer({ since: 1, items: [], earlier: true }));
    expect(sent.at(-1)).toEqual({ type: 'conversation', agentId: 's', key: 'k', version: 1, earlier: true });
    store.apply(answer({ key: 'k2', total: 2, items: [[0, said('zero')], [1, said('one')]] }));
    expect(texts(store)).toEqual(['zero', 'one']);
    expect(store.readingEarlier('s')).toBe(false);
  });

  it('asks for the whole again when the update is of another reading', () => {
    const { store, sent } = page();
    store.readConversation('s');
    store.apply(answer({}));
    store.readConversation('s');
    store.apply(answer({ key: 'other', version: 9, since: 8, items: [] }));
    expect(sent.at(-1)).toEqual({ type: 'conversation', agentId: 's' });
  });

  it('forgets it with the terminal back, and with the session gone', () => {
    const { store } = page();
    store.readConversation('s');
    store.apply(answer({}));
    store.compress('s', false);
    expect(store.state.conversations.size).toBe(0);
    // An answer that comes late is not kept.
    store.readConversation('s');
    store.apply(answer({}));
    expect(store.state.conversations.size).toBe(0);
    store.compress('s', true);
    store.apply({ type: 'removed', now: 0, ids: ['s'] } as unknown as ServerMessage);
    expect(store.state.compressed.size).toBe(0);
  });
});

describe('the pictures of the compressed view', () => {
  it('asks for a picture once, and again only for one that did not come', async () => {
    const { store, sent } = page();
    const first = store.picture('s', 'k', '0');
    expect(store.picture('s', 'k', '0')).toBe(first);
    expect(sent.filter((message) => message.type === 'picture')).toEqual([{ type: 'picture', agentId: 's', key: 'k', id: '0' }]);
    store.apply({ type: 'picture', now: 0, agentId: 's', key: 'k', id: '0', data: 'data:image/png;base64,AAAA' });
    expect(await first).toBe('data:image/png;base64,AAAA');
    expect(store.picture('s', 'k', '0')).toBe(first);

    const gone = store.picture('s', 'k', '1');
    store.apply({ type: 'picture', now: 0, agentId: 's', key: 'k', id: '1' });
    expect(await gone).toBeUndefined();
    void store.picture('s', 'k', '1');
    expect(sent.filter((message) => message.type === 'picture')).toHaveLength(3);
    store.apply({ type: 'picture', now: 0, agentId: 's', key: 'k', id: '1' });
  });

  it('knows the pictures of each item, with what they are of', () => {
    expect(picturesOf({ kind: 'work', steps: [{ label: 'Read a.png', family: 'read', pictures: ['0'] }, { label: 'Bash ls', family: 'shell' }] })).toEqual([{ id: '0', label: 'Read a.png' }]);
    expect(picturesOf({ kind: 'shown', text: '', files: [{ name: 'b.png', picture: '1' }, { name: 'c.md' }] })).toEqual([{ id: '1', label: 'b.png' }]);
    expect(picturesOf({ kind: 'you', text: 'look', pictures: ['2'] })).toEqual([{ id: '2', label: 'Your picture' }]);
    expect(picturesOf({ kind: 'claude', text: 'hello' })).toEqual([]);
  });
});

describe('the field of the compressed view', () => {
  const command = (more: Partial<QueuedCommand>): QueuedCommand => ({ id: 'c', kind: 'ask', live: true, arg: 'hello\nthere', status: 'in-coda', createdAt: 1_000_000, ...more });
  const pending = (commands: QueuedCommand[], items: ConversationItem[] = [], queued: string[] = [], state: Agent['state'] = 'working') => pendingMessages({ state, commands }, { items, queued }).map((message) => [message.text, message.note, message.failed ?? false]);

  it('shows a message until the conversation has it', () => {
    expect(pending([command({})])).toEqual([['hello\nthere', 'sending…', false]]);
    expect(pending([command({ status: 'bloccato', reason: 'a dialog is open' })])).toEqual([['hello\nthere', 'a dialog is open', false]]);
    expect(pending([command({ status: 'confermato', doneAt: Date.now() })])).toEqual([['hello\nthere', 'sent', false]]);
    // Kept by Claude Code until the next step; then in the conversation.
    expect(pending([command({ status: 'confermato', doneAt: Date.now() })], [], ['hello\nthere'])).toEqual([['hello\nthere', 'Claude reads it at its next step', false]]);
    expect(pending([command({ status: 'confermato', doneAt: Date.now() })], [{ kind: 'you', text: 'hello\nthere', at: 1_000_500 }])).toEqual([]);
    // The same words of an hour before are another message.
    expect(pending([command({})], [{ kind: 'you', text: 'hello\nthere', at: 10 }])).toHaveLength(1);
  });

  it('keeps one that did not go, until another one goes', () => {
    const failed = command({ status: 'fallito', reason: 'no pane', doneAt: 1 });
    expect(pending([failed])).toEqual([['hello\nthere', 'not sent: no pane', true]]);
    expect(pending([failed, command({ id: 'd', arg: 'again', status: 'confermato', doneAt: 1 })])).toEqual([]);
  });

  it('does not show the questions of the other menus, nor what a turn that is over kept', () => {
    expect(pending([command({ live: undefined })])).toEqual([]);
    expect(pending([], [], ['old'], 'idle')).toEqual([]);
  });

  it('knows a command from a message', () => {
    expect(commandOf('/compact the api')).toEqual({ kind: 'compact', arg: 'the api' });
    expect(commandOf('/clear')).toEqual({ kind: 'clear' });
    expect(commandOf('/btw why?')).toEqual({ kind: 'btw', arg: 'why?' });
    for (const text of ['/model', '/my-skill 12', '/btw', '!ls']) expect(commandOf(text)).toEqual({ kind: 'terminal' });
    for (const text of ['/Users/ada/shop does not start', 'hello', 'a /compact here', '/ is the root']) expect(commandOf(text)).toBeUndefined();
  });

  it('empties the draft only once the daemon took it', () => {
    const { store, sent } = page();
    store.setDraft('s', 'hello');
    store.say('s', 'hello');
    expect(sent.at(-1)).toEqual({ type: 'say', agentId: 's', text: 'hello' });
    store.apply({ type: 'said', now: 0, agentId: 's', ok: false, error: 'the session is read only or ended' });
    expect(store.draft('s')).toBe('hello');
    expect(store.state.saying).toEqual({ agentId: 's', busy: false, error: 'the session is read only or ended' });
    store.say('s', 'hello');
    store.apply({ type: 'said', now: 0, agentId: 's', ok: true });
    expect(store.draft('s')).toBe('');
    expect(store.state.saying).toBeUndefined();
  });

  it('does not send what is too long, and keeps it', () => {
    const { store, sent } = page();
    const text = 'x'.repeat(20_001);
    store.setDraft('s', text);
    const before = sent.length;
    store.say('s', text);
    expect(sent).toHaveLength(before);
    expect(store.state.saying?.error).toMatch(/^too long \(20001 characters/);
    expect(store.draft('s')).toBe(text);
  });

  it('puts the path of a file after what is written', () => {
    const { store } = page();
    store.setDraft('s', 'look at');
    store.addToDraft('s', '/tmp/a.png ');
    expect(store.draft('s')).toBe('look at /tmp/a.png ');
  });
});
