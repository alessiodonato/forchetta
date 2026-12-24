import { describe, expect, it } from 'vitest';
import type { Agent } from '../src/shared/agent.ts';
import type { ConversationItem } from '../src/shared/conversation.ts';
import type { ClientMessage, ServerMessage } from '../src/daemon/hub.ts';
import { Store } from '../src/ui/store.ts';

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
