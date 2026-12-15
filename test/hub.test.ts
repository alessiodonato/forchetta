import { mkdirSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { Hub, type ServerMessage } from '../src/daemon/hub.ts';
import { Registry } from '../src/daemon/registry.ts';
import { createDaemonServer } from '../src/daemon/server.ts';
import { http, sleep, tempDir } from './helpers.ts';

const TOKEN = 'c'.repeat(64);
const temp = tempDir('hub');
const uiDir = join(temp.dir, 'ui');
let server: Server;
let port = 0;
let registry: Registry;
let hub: Hub;
const watched: boolean[] = [];
const updateActions: string[] = [];
const menuCalls: string[] = [];
let savedPrompts: unknown = [{ name: 'Explain', text: 'Explain:\n{selection}', mode: 'ask' }];
const FAILED_UPDATE = { failed: { at: 1_794_000_000_000, from: '2.1.322', status: 'install_failed' } };
const foldersAsked: (string | undefined)[] = [];
const featuresAsked: unknown[] = [];
const linksAsked: string[] = [];
const practicesAsked: string[] = [];

beforeAll(async () => {
  mkdirSync(uiDir);
  writeFileSync(join(uiDir, 'index.html'), '<!doctype html><title>Forchetta</title>');
  writeFileSync(join(uiDir, 'app.js'), 'console.log(1)');
  writeFileSync(join(temp.dir, 'secret.txt'), 'no');
  hub = new Hub({
    token: TOKEN,
    port: () => port,
    snapshot: () => registry.list(),
    log: () => {},
    onWatched: (value) => watched.push(value),
    claudeUpdate: () => FAILED_UPDATE,
    onClaudeUpdate: (action) => updateActions.push(action),
    onSelection: async (agentId, phase) => {
      menuCalls.push(`${phase} ${agentId}`);
      return phase === 'end' ? 'Expected 200' : undefined;
    },
    onAsk: (agentId, text, fromSelection) => {
      menuCalls.push(`ask ${agentId} ${fromSelection} ${text}`);
      return agentId === 'gone' ? { ok: false, error: 'unknown session' } : { ok: true };
    },
    onInsert: async (agentId, text) => {
      menuCalls.push(`insert ${agentId} ${text}`);
      return { ok: true };
    },
    onChooseFolder: async (folder) => {
      foldersAsked.push(folder);
      return folder === '~/cancel' ? undefined : '/Users/you/projects/shop';
    },
    onListFolders: (folder) => ({ path: folder ?? '/home/you', folders: ['shop'], places: [{ label: 'home', path: '/home/you' }] }),
    onCheckPractices: async (folder) => {
      practicesAsked.push(folder);
      if (folder === '/broken') throw new Error('it broke');
      return folder === '/nowhere' ? { asked: folder, error: 'not a folder of this computer' } : { asked: folder, at: 1, findings: [], claude: '2.1.347' };
    },
    onOpenUrl: async (url) => {
      linksAsked.push(url);
      if (url.includes('broken')) throw new Error('spawn broke');
      return url.startsWith('https://claude.ai/');
    },
    onListCustomAgents: (folder) => ({ asked: folder, agents: folder === '~/shop' ? [{ name: 'secretary', description: 'Keeps the diary', scope: 'project', path: '/x/secretary.md' }] : [] }),
    prompts: () => savedPrompts as never,
    onSavePrompts: (prompts) => {
      if (!Array.isArray(prompts)) return { ok: false, error: 'not a list of prompts' };
      savedPrompts = prompts;
      return { ok: true };
    },
    // As the daemon does on every new pull request: gh reads the repository first.
    onSaveAutomation: async (_automation, id) => {
      await sleep(10);
      return { ok: true, id: id ?? 'a1' };
    },
    onAutoAction: () => {
      throw new Error('gh broke');
    },
    onSetFeature: async (feature) => {
      featuresAsked.push(feature);
      return (feature as { id?: unknown }).id === 'haiku' ? { ok: true } : { ok: false, error: 'not an optional feature of Forchetta' };
    },
  });
  registry = new Registry({ onChange: (agent) => hub.agentChanged(agent), onRemove: (ids) => hub.agentsRemoved(ids) });
  server = createDaemonServer({ registry, token: TOKEN, uiDir, hub, port: () => port, log: () => {}, info: () => ({}), onShutdown: () => {} });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  hub.close();
  registry.dispose();
  await new Promise((resolve) => server.close(resolve));
  temp.cleanup();
});

function connect(token: string, origin: string): Promise<{ socket: WebSocket; messages: ServerMessage[] }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`, { origin });
    const messages: ServerMessage[] = [];
    socket.on('message', (data) => messages.push(JSON.parse(String(data)) as ServerMessage));
    socket.on('open', () => resolve({ socket, messages }));
    socket.on('error', reject);
  });
}

describe('the page', () => {
  it('is served with a strict Content-Security-Policy, and nothing outside its folder', async () => {
    const page = await http(port, { path: '/' });
    expect(page.status).toBe(200);
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    expect(page.headers['content-security-policy']).toContain(`connect-src http://127.0.0.1:${port} ws://127.0.0.1:${port};`);
    expect((await http(port, { path: '/app.js' })).headers['content-type']).toContain('text/javascript');
    expect((await http(port, { path: '/../secret.txt' })).status).toBe(404);
    expect((await http(port, { path: '/%2e%2e/secret.txt' })).status).toBe(404);
    expect((await http(port, { path: '/missing.js' })).status).toBe(404);
  });
});

describe('websocket', () => {
  it('refuses a wrong token or another origin', async () => {
    await expect(connect('d'.repeat(64), `http://127.0.0.1:${port}`)).rejects.toThrow(/403/);
    await expect(connect(TOKEN, 'https://evil.example')).rejects.toThrow(/403/);
    // localhost is an origin of its own only in WSL.
    await expect(connect(TOKEN, `http://localhost:${port}`)).rejects.toThrow(/403/);
  });

  it('answers a save of an automation, and an action on one, when they are done; also when they fail', async () => {
    const { socket, messages } = await connect(TOKEN, `http://127.0.0.1:${port}`);
    socket.send(JSON.stringify({ type: 'saveAutomation', automation: {} }));
    socket.send(JSON.stringify({ type: 'autoAction', id: 'a1', action: 'resume' }));
    await sleep(80);
    const edited = messages.filter((message) => message.type === 'autoEdited');
    expect(edited).toContainEqual({ type: 'autoEdited', now: expect.any(Number), action: 'save', ok: true, id: 'a1' });
    expect(edited).toContainEqual({ type: 'autoEdited', now: expect.any(Number), action: 'resume', id: 'a1', ok: false, error: 'Error: gh broke' });
    socket.close();
  });

  it('sends every agent, then the changes of a tick together, then what went away', async () => {
    registry.hook({ hook_event_name: 'SessionStart', session_id: 's1', cwd: '/p/uno', source: 'startup' });
    const { socket, messages } = await connect(TOKEN, `http://127.0.0.1:${port}`);
    await sleep(30);
    expect(messages[0]).toMatchObject({ type: 'hello', agents: [{ project: 'uno' }] });
    expect(watched.at(-1)).toBe(true);

    registry.hook({ hook_event_name: 'UserPromptSubmit', session_id: 's1', prompt: 'vai' });
    registry.hook({ hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' } });
    await sleep(30);
    const updates = messages.filter((message) => message.type === 'agents');
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ agents: [{ state: 'working', action: { label: 'Bash ls' } }] });

    socket.send(JSON.stringify({ type: 'visibility', visible: false }));
    await sleep(30);
    expect(watched.at(-1)).toBe(false);

    registry.hook({ hook_event_name: 'SessionEnd', session_id: 's1', reason: 'other' });
    for (const agent of registry.agents.values()) agent.endedAt = 0;
    registry.sweep(1);
    await sleep(30);
    expect(messages.at(-1)).toMatchObject({ type: 'removed' });
    socket.close();
  });
});

describe('the updates of Claude Code', () => {
  it('are in the first message, and the page can run claude update or hide its line', async () => {
    const { socket, messages } = await connect(TOKEN, `http://127.0.0.1:${port}`);
    await sleep(30);
    expect(messages[0]).toMatchObject({ type: 'hello', claudeUpdate: FAILED_UPDATE });

    socket.send(JSON.stringify({ type: 'claudeUpdate', action: 'run' }));
    socket.send(JSON.stringify({ type: 'claudeUpdate', action: 'rm -rf' }));
    socket.send(JSON.stringify({ type: 'claudeUpdate', action: 'dismiss' }));
    await sleep(30);
    expect(updateActions).toEqual(['run', 'dismiss']);

    hub.setClaudeUpdate({ run: { state: 'running', at: 1 } });
    await sleep(30);
    expect(messages.at(-1)).toMatchObject({ type: 'claudeUpdate', update: { run: { state: 'running' } } });
    socket.close();
  });
});

describe('the menu of a selection', () => {
  it('reads the selection of a drag, sends questions and text, and keeps the quick prompts', async () => {
    const { socket, messages } = await connect(TOKEN, `http://127.0.0.1:${port}`);
    await sleep(30);
    expect(messages[0]).toMatchObject({ type: 'hello', prompts: [{ name: 'Explain' }] });

    socket.send(JSON.stringify({ type: 'selection', agentId: 'a1', phase: 'start' }));
    socket.send(JSON.stringify({ type: 'selection', agentId: 'a1', phase: 'end' }));
    socket.send(JSON.stringify({ type: 'selection', agentId: 'a1', phase: 'middle' }));
    await sleep(30);
    expect(messages.filter((message) => message.type === 'selection')).toEqual([{ type: 'selection', now: expect.any(Number), agentId: 'a1', text: 'Expected 200' }]);

    socket.send(JSON.stringify({ type: 'ask', agentId: 'a1', text: 'perché?', fromSelection: true }));
    socket.send(JSON.stringify({ type: 'ask', agentId: 'gone', text: 'perché?' }));
    socket.send(JSON.stringify({ type: 'insert', agentId: 'a1', text: '> riga' }));
    await sleep(30);
    expect(menuCalls).toEqual(['start a1', 'end a1', 'ask a1 true perché?', 'ask gone false perché?', 'insert a1 > riga']);
    expect(messages.filter((message) => message.type === 'selectionSent')).toEqual([
      { type: 'selectionSent', now: expect.any(Number), agentId: 'a1', action: 'ask', ok: true },
      { type: 'selectionSent', now: expect.any(Number), agentId: 'gone', action: 'ask', ok: false, error: 'unknown session' },
      { type: 'selectionSent', now: expect.any(Number), agentId: 'a1', action: 'insert', ok: true },
    ]);

    socket.send(JSON.stringify({ type: 'savePrompts', prompts: 'no' }));
    socket.send(JSON.stringify({ type: 'savePrompts', prompts: [{ name: 'Fix', text: 'Fix it', mode: 'ask' }] }));
    await sleep(30);
    expect(messages.filter((message) => message.type === 'promptsSaved').map((message) => (message as { ok: boolean }).ok)).toEqual([false, true]);
    expect(messages.at(-1)).toMatchObject({ type: 'prompts', prompts: [{ name: 'Fix' }] });
    socket.close();
  });
});

describe('the buttons of the optional features in Settings', () => {
  it('go to the daemon as they are; the window that asked hears how it went, and every window gets the system again', async () => {
    const { socket, messages } = await connect(TOKEN, `http://127.0.0.1:${port}`);
    const again = vi.spyOn(hub, 'systemChanged');
    socket.send(JSON.stringify({ type: 'setFeature', feature: { id: 'haiku', on: true } }));
    socket.send(JSON.stringify({ type: 'setFeature', feature: { id: 'telemetry', on: true } }));
    await sleep(40);
    expect(featuresAsked).toEqual([{ id: 'haiku', on: true }, { id: 'telemetry', on: true }]);
    expect(messages.filter((message) => message.type === 'featureSet')).toEqual([
      { type: 'featureSet', now: expect.any(Number), ok: true },
      { type: 'featureSet', now: expect.any(Number), ok: false, error: 'not an optional feature of Forchetta' },
    ]);
    expect(again).toHaveBeenCalledTimes(2);
    again.mockRestore();
    socket.close();
  });

  it('send every window the settings again, and the cost of today once arricurdAI is turned off', async () => {
    const { socket, messages } = await connect(TOKEN, `http://127.0.0.1:${port}`);
    hub.settingsChanged();
    hub.setToday({ since: 1, calls: 2, tokens: 3, usd: 0.5, unpricedCalls: 0 } as never);
    hub.setToday(undefined);
    await sleep(30);
    expect(messages.filter((message) => message.type === 'settings')).toEqual([{ type: 'settings', now: expect.any(Number), settings: { replace: 'lru', arricurdaiNotes: false } }]);
    expect(messages.filter((message) => message.type === 'today').map((message) => 'today' in message)).toEqual([true, false]);
    socket.close();
  });
});

describe('the best practices of a folder', () => {
  it('are checked by the daemon and answered to the window that asked, with why when they could not be', async () => {
    const asking = await connect(TOKEN, `http://127.0.0.1:${port}`);
    const other = await connect(TOKEN, `http://127.0.0.1:${port}`);
    await sleep(30);
    for (const folder of ['/Users/you/shop', '/nowhere', '/broken']) asking.socket.send(JSON.stringify({ type: 'checkPractices', folder }));
    asking.socket.send(JSON.stringify({ type: 'checkPractices', folder: 42 }));
    await sleep(30);
    expect(practicesAsked).toEqual(['/Users/you/shop', '/nowhere', '/broken']);
    expect(asking.messages.filter((message) => message.type === 'practices')).toEqual([
      { type: 'practices', now: expect.any(Number), asked: '/Users/you/shop', at: 1, findings: [], claude: '2.1.347' },
      { type: 'practices', now: expect.any(Number), asked: '/nowhere', error: 'not a folder of this computer' },
      { type: 'practices', now: expect.any(Number), asked: '/broken', error: 'Error: it broke' },
    ]);
    expect(other.messages.some((message) => message.type === 'practices')).toBe(false);
    asking.socket.close();
    other.socket.close();
  });
});

describe('a link, from a page in a browser', () => {
  it('goes to the daemon, which opens it in the default browser; the window that asked opens it itself when it did not', async () => {
    const asking = await connect(TOKEN, `http://127.0.0.1:${port}`);
    const other = await connect(TOKEN, `http://127.0.0.1:${port}`);
    await sleep(30);
    asking.socket.send(JSON.stringify({ type: 'openUrl', url: 'https://claude.ai/artifact/x' }));
    asking.socket.send(JSON.stringify({ type: 'openUrl', url: 'https://example.com/' }));
    asking.socket.send(JSON.stringify({ type: 'openUrl', url: 'https://example.com/broken' }));
    asking.socket.send(JSON.stringify({ type: 'openUrl', url: 42 }));
    await sleep(30);
    expect(linksAsked).toEqual(['https://claude.ai/artifact/x', 'https://example.com/', 'https://example.com/broken']);
    expect(asking.messages.filter((message) => message.type === 'linkNotOpened')).toEqual([
      { type: 'linkNotOpened', now: expect.any(Number), url: 'https://example.com/' },
      { type: 'linkNotOpened', now: expect.any(Number), url: 'https://example.com/broken' },
    ]);
    expect(other.messages.some((message) => message.type === 'linkNotOpened')).toBe(false);
    asking.socket.close();
    other.socket.close();
  });
});

describe('the folder of a panel, from a page in a browser', () => {
  it('opens the panel of macOS through the daemon and gives the choice back to that page only', async () => {
    const asking = await connect(TOKEN, `http://127.0.0.1:${port}`);
    const other = await connect(TOKEN, `http://127.0.0.1:${port}`);
    await sleep(30);
    asking.socket.send(JSON.stringify({ type: 'chooseFolder', folder: '~/projects' }));
    asking.socket.send(JSON.stringify({ type: 'chooseFolder', folder: '~/cancel' }));
    asking.socket.send(JSON.stringify({ type: 'chooseFolder', folder: 42 }));
    await sleep(30);
    expect(foldersAsked).toEqual(['~/projects', '~/cancel', undefined]);
    expect(asking.messages.filter((message) => message.type === 'folderChosen')).toEqual([
      { type: 'folderChosen', now: expect.any(Number), path: '/Users/you/projects/shop' },
      { type: 'folderChosen', now: expect.any(Number), path: '/Users/you/projects/shop' },
    ]);
    expect(other.messages.some((message) => message.type === 'folderChosen')).toBe(false);
    asking.socket.close();
    other.socket.close();
  });

  it('lists the folders inside a folder, where there is no such panel', async () => {
    const asking = await connect(TOKEN, `http://127.0.0.1:${port}`);
    await sleep(30);
    asking.socket.send(JSON.stringify({ type: 'listFolders', folder: '/home/you/projects' }));
    asking.socket.send(JSON.stringify({ type: 'listFolders', folder: 42 }));
    await sleep(30);
    expect(asking.messages.filter((message) => message.type === 'folders').map((message) => ('path' in message ? message.path : undefined))).toEqual(['/home/you/projects', '/home/you']);
    asking.socket.close();
  });

  it('lists the agents of .claude/agents of a folder, for the window that asked', async () => {
    const asking = await connect(TOKEN, `http://127.0.0.1:${port}`);
    const other = await connect(TOKEN, `http://127.0.0.1:${port}`);
    await sleep(30);
    asking.socket.send(JSON.stringify({ type: 'listCustomAgents', folder: '~/shop' }));
    asking.socket.send(JSON.stringify({ type: 'listCustomAgents', folder: 42 }));
    await sleep(30);
    expect(asking.messages.filter((message) => message.type === 'customAgents')).toEqual([
      { type: 'customAgents', now: expect.any(Number), asked: '~/shop', agents: [{ name: 'secretary', description: 'Keeps the diary', scope: 'project', path: '/x/secretary.md' }] },
    ]);
    expect(other.messages.some((message) => message.type === 'customAgents')).toBe(false);
    asking.socket.close();
    other.socket.close();
  });
});
