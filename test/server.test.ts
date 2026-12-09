import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Registry } from '../src/daemon/registry.ts';
import { OpenCodes } from '../src/daemon/open-codes.ts';
import { createDaemonServer, GUARD_PATH, HOOK_PATH, hookMeta, OPEN_PATH, WAKE_PATH } from '../src/daemon/server.ts';
import { Wakes } from '../src/daemon/wakes.ts';
import { join } from 'node:path';
import { hooksAt, http, sleep, tempDir } from './helpers.ts';

const TOKEN = 'a'.repeat(64);
let server: ReturnType<typeof createDaemonServer>;
let port = 0;
const temp = tempDir('server');
/** The socket of the hooks, as the daemon opens it in its private folder. */
const hooks = hooksAt(temp.dir);
let registry: Registry;
let shutdowns = 0;
const attached: { agentId: string; name: string; data: string }[] = [];
const wakes = new Wakes();

beforeAll(async () => {
  registry = new Registry({ settleMs: 5 });
  server = createDaemonServer({
    registry,
    token: TOKEN,
    port: () => port,
    log: () => {},
    info: () => ({ pid: 1 }),
    onShutdown: () => shutdowns++,
    browser: { codes: new OpenCodes(), localhost: true },
    guard: (agent, payload) => (payload.tool_name === 'Edit' ? { decided: agent.sessionId } : undefined),
    wake: (agent, payload, seconds) => (payload.hook_event_name === 'Stop' ? wakes.wait(agent.id, (agent.heldBack?.length ?? 0) > 0, (seconds > 0 ? seconds : 30) * 1000) : undefined),
    attach: (agentId, name, data) => {
      attached.push({ agentId, name, data: data.toString('utf8') });
      return { status: 200, body: { ok: true, text: `/p/.forchetta/attachments/${name}` } };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.hooks.listen(hooks, resolve));
});

afterAll(async () => {
  registry.dispose();
  await new Promise((resolve) => server.hooks.close(resolve));
  await new Promise((resolve) => server.close(resolve));
  temp.cleanup();
});

const json = { 'content-type': 'application/json' };
const event = (extra: Record<string, unknown>): string =>
  JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's-1', cwd: '/tmp/p', prompt: 'ciao', tool_response: { huge: 'x'.repeat(1000) }, ...extra });

describe('hook endpoint', () => {
  it('answers 200 with an empty body, so it never decides, blocks or adds context', async () => {
    const reply = await http(hooks, { method: 'POST', path: HOOK_PATH, headers: json, body: event({}) });
    expect(reply.status).toBe(200);
    expect(reply.body).toBe('');
    expect(registry.list().find((agent) => agent.sessionId === 's-1')?.state).toBe('working');
  });

  it('answers empty also to input it cannot read', async () => {
    for (const body of ['{not json', '{"session_id":"x"}', '[]']) {
      const reply = await http(hooks, { method: 'POST', path: HOOK_PATH, headers: json, body });
      expect(reply).toMatchObject({ status: 200, body: '' });
    }
  });

  it('refuses web pages: Origin header, form types, wrong Host', async () => {
    expect((await http(hooks, { method: 'POST', path: HOOK_PATH, headers: { ...json, origin: 'https://evil.example' }, body: event({}) })).status).toBe(403);
    expect((await http(hooks, { method: 'POST', path: HOOK_PATH, headers: { 'content-type': 'text/plain' }, body: event({}) })).status).toBe(415);
    // On the port of the daemon, where any process or user of this Mac can talk, the hooks are refused.
    expect((await http(port, { method: 'POST', path: HOOK_PATH, headers: json, body: event({}) })).status).toBe(403);
    expect((await http(port, { method: 'POST', path: GUARD_PATH, headers: json, body: event({}) })).status).toBe(403);
    // And the socket of the hooks is for the hooks only.
    expect((await http(hooks, { path: '/api/health', headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(404);
    expect((await http(hooks, { method: 'GET', path: HOOK_PATH })).status).toBe(405);
  });

  it('reads pid, pane and agent from the headers of the hook script', async () => {
    const agentId = '3f2b8c1e-1111-4222-8333-444455556666';
    const reply = await http(hooks, {
      method: 'POST',
      path: HOOK_PATH,
      headers: { ...json, 'x-forchetta-pid': '700', 'x-forchetta-claude-pid': '4242', 'x-forchetta-pane': '%3', 'x-forchetta-agent': agentId },
      body: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's-2', cwd: '/tmp/q', source: 'startup' }),
    });
    expect(reply).toMatchObject({ status: 200, body: '' });
    expect(registry.agents.get(agentId)).toMatchObject({ pid: 4242, sessionId: 's-2', control: { kind: 'tmux', paneId: '%3' } });
  });

  it('ignores malformed meta headers', () => {
    expect(hookMeta({ 'x-forchetta-pid': '1', 'x-forchetta-pane': 'bad', 'x-forchetta-agent': 'nope' })).toEqual({});
    expect(hookMeta({ 'x-forchetta-pid': '700', 'x-forchetta-claude-pid': '' })).toEqual({ pid: 700 });
  });
});

describe('guard endpoint', () => {
  const pre = (session: string, tool: string): string => JSON.stringify({ hook_event_name: 'PreToolUse', session_id: session, tool_name: tool, tool_input: { file_path: '/tmp/p/a.ts' } });

  it('answers with the decision of the guard for a known session, and applies nothing', async () => {
    await http(hooks, { method: 'POST', path: HOOK_PATH, headers: json, body: event({ session_id: 's-guard' }) });
    const agent = registry.list().find((candidate) => candidate.sessionId === 's-guard')!;
    const before = JSON.stringify(agent);
    const reply = await http(hooks, { method: 'POST', path: GUARD_PATH, headers: json, body: pre('s-guard', 'Edit') });
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toEqual({ decided: 's-guard' });
    // The event comes through the hook endpoint too: here it changes nothing.
    expect(JSON.stringify(agent)).toBe(before);
  });

  it('answers empty when the guard has nothing to say, for a session it does not know, and for input it cannot read', async () => {
    for (const body of [pre('s-guard', 'Bash'), pre('unknown', 'Edit'), '{not json', '[]']) {
      expect(await http(hooks, { method: 'POST', path: GUARD_PATH, headers: json, body })).toMatchObject({ status: 200, body: '' });
    }
    expect(registry.list().some((agent) => agent.sessionId === 'unknown')).toBe(false);
  });

  it('refuses web pages', async () => {
    expect((await http(hooks, { method: 'POST', path: GUARD_PATH, headers: { ...json, origin: 'https://evil.example' }, body: pre('s-guard', 'Edit') })).status).toBe(403);
    expect((await http(hooks, { method: 'GET', path: GUARD_PATH })).status).toBe(405);
  });
});

describe('wake endpoint', () => {
  const stop = (session: string): string => JSON.stringify({ hook_event_name: 'Stop', session_id: session, cwd: '/tmp/p' });
  const TEXT = 'Forchetta: a.ts is free now ("alfa" ended its turn). You can go on.';
  /** A session the hooks made, held back by the guard on a file or not. */
  async function session(id: string, heldBack: boolean) {
    await http(hooks, { method: 'POST', path: HOOK_PATH, headers: json, body: event({ session_id: id }) });
    const agent = [...registry.agents.values()].find((candidate) => candidate.sessionId === id)!;
    if (heldBack) agent.heldBack = [{ file: 'a.ts', path: '/tmp/p/a.ts', with: 'other', withName: 'alfa', since: 0 }];
    return agent;
  }
  async function untilWaits(agentId: string): Promise<void> {
    for (let i = 0; i < 100 && !wakes.waits(agentId); i++) await sleep(10);
  }

  it('answers empty at once when there is nothing to tell the session, and for input it cannot read', async () => {
    await session('s-free', false);
    for (const body of [stop('s-free'), stop('unknown'), '{not json', '[]', event({ session_id: 's-free' })]) {
      expect(await http(hooks, { method: 'POST', path: WAKE_PATH, headers: json, body })).toMatchObject({ status: 200, body: '' });
    }
  });

  it('keeps the hook of a held back session until the file is free, then answers with the text', async () => {
    const agent = await session('s-held', true);
    const reply = http(hooks, { method: 'POST', path: WAKE_PATH, headers: { ...json, 'x-forchetta-wait': '30' }, body: stop('s-held') });
    await untilWaits(agent.id);
    expect(wakes.waits(agent.id)).toBe(true);
    expect(wakes.free(agent.id, TEXT, ['/tmp/p/a.ts'])).toBe(true);
    expect(await reply).toMatchObject({ status: 200, body: TEXT });
  });

  it('lets go of a hook that went away: the text is kept for the next Stop', async () => {
    const agent = await session('s-gone', true);
    const req = request({ socketPath: hooks, method: 'POST', path: WAKE_PATH, headers: { host: 'localhost', ...json } });
    req.on('error', () => {});
    req.end(stop('s-gone'));
    await untilWaits(agent.id);
    req.destroy();
    for (let i = 0; i < 100 && wakes.waits(agent.id); i++) await sleep(10);
    expect(wakes.waits(agent.id)).toBe(false);
    expect(wakes.free(agent.id, TEXT, [])).toBe(false);
    expect(await http(hooks, { method: 'POST', path: WAKE_PATH, headers: json, body: stop('s-gone') })).toMatchObject({ status: 200, body: TEXT });
  });

  it('is for the hooks only, and refuses web pages', async () => {
    expect((await http(port, { method: 'POST', path: WAKE_PATH, headers: json, body: stop('s-free') })).status).toBe(403);
    expect((await http(hooks, { method: 'POST', path: WAKE_PATH, headers: { ...json, origin: 'https://evil.example' }, body: stop('s-free') })).status).toBe(403);
    expect((await http(hooks, { method: 'GET', path: WAKE_PATH })).status).toBe(405);
  });
});

describe('api', () => {
  const auth = { authorization: `Bearer ${TOKEN}` };

  it('needs the token', async () => {
    expect((await http(port, { path: '/api/agents' })).status).toBe(401);
    expect((await http(port, { path: '/api/agents', headers: { authorization: `Bearer ${'b'.repeat(64)}` } })).status).toBe(401);
    expect((await http(port, { path: '/api/agents', headers: auth })).status).toBe(200);
  });

  it('accepts its own origin only, at localhost too in WSL', async () => {
    expect((await http(port, { path: '/api/health', headers: { ...auth, origin: 'https://evil.example' } })).status).toBe(403);
    expect((await http(port, { path: '/api/health', headers: { ...auth, origin: `http://127.0.0.1:${port}` } })).status).toBe(200);
    // localhost too: how a browser of Windows reaches a daemon inside WSL2. Not another port of it.
    expect((await http(port, { path: '/api/health', headers: { ...auth, origin: `http://localhost:${port}` } })).status).toBe(200);
    expect((await http(port, { path: '/api/health', headers: { ...auth, origin: `http://localhost:${port + 1}` } })).status).toBe(403);
  });

  it('takes the bytes of a file for a session, with the token and from its own page only', async () => {
    const path = `/api/attach?agent=a-1&name=${encodeURIComponent('my notes.txt')}`;
    expect((await http(port, { method: 'POST', path, body: 'x' })).status).toBe(401);
    expect((await http(port, { method: 'POST', path, headers: { ...auth, origin: 'https://evil.example' }, body: 'x' })).status).toBe(403);
    expect(attached).toEqual([]);
    const reply = await http(port, { method: 'POST', path, headers: { ...auth, origin: `http://127.0.0.1:${port}`, 'content-type': 'application/pdf' }, body: 'the bytes' });
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toEqual({ ok: true, text: '/p/.forchetta/attachments/my notes.txt' });
    expect(attached).toEqual([{ agentId: 'a-1', name: 'my notes.txt', data: 'the bytes' }]);
  });

  it('refuses a file larger than 32 MB, and never hands it on', async () => {
    attached.length = 0;
    const reply = await http(port, { method: 'POST', path: '/api/attach?agent=a-1&name=big.bin', headers: auth, body: 'x'.repeat(32 * 1024 * 1024 + 1) });
    expect(reply.status).toBe(413);
    expect(JSON.parse(reply.body)).toEqual({ ok: false, error: 'larger than 32 MB' });
    expect(attached).toEqual([]);
  });

  it('registers a session of forchetta run', async () => {
    const id = '9a9a9a9a-1111-4222-8333-444455556666';
    const ok = await http(port, { method: 'POST', path: '/api/agents', headers: { ...auth, ...json }, body: JSON.stringify({ id, cwd: '/tmp/r', tmuxSession: 'fk-9a9a9a9a' }) });
    expect(ok.status).toBe(200);
    expect(registry.agents.get(id)).toMatchObject({ state: 'starting', control: { kind: 'tmux', session: 'fk-9a9a9a9a' } });
    const bad = await http(port, { method: 'POST', path: '/api/agents', headers: { ...auth, ...json }, body: JSON.stringify({ id, cwd: 'relative', tmuxSession: 'x;kill' }) });
    expect(bad.status).toBe(400);
  });

  it('gives the token to its page for a code of forchetta open, once', async () => {
    const origin = `http://localhost:${port}`;
    const trade = (code: unknown, headers: Record<string, string> = { ...json, origin }) => http(port, { method: 'POST', path: OPEN_PATH, headers, body: JSON.stringify({ code }) });
    // Only who has the token makes a code.
    expect((await http(port, { method: 'POST', path: '/api/open' })).status).toBe(401);
    const { code } = JSON.parse((await http(port, { method: 'POST', path: '/api/open', headers: auth })).body) as { code: string };
    expect(code).toMatch(/^[0-9a-f]{32}$/);
    // Not for another page, nor for what is not a page, nor as a form; and the code is still good.
    expect((await trade(code, { ...json, origin: 'https://evil.example' })).status).toBe(403);
    expect((await trade(code, json)).status).toBe(403);
    expect((await trade(code, { origin, 'content-type': 'text/plain' })).status).toBe(415);
    expect((await trade('0'.repeat(32))).status).toBe(403);
    expect((await http(port, { path: OPEN_PATH, headers: { origin } })).status).toBe(404);
    const given = await trade(code);
    expect(given).toMatchObject({ status: 200, body: JSON.stringify({ token: TOKEN }) });
    expect(given.headers['cache-control']).toBe('no-store');
    expect((await trade(code)).status).toBe(403);
  });

  it('shuts down on request', async () => {
    const reply = await http(port, { method: 'POST', path: '/api/shutdown', headers: auth });
    expect(reply.status).toBe(200);
    await new Promise((resolve) => setImmediate(resolve));
    expect(shutdowns).toBe(1);
  });
});
