import { afterAll, describe, expect, it } from 'vitest';
import { commandsOf, type FakeApi, fakeApi, lastRead } from '../scripts/dev/fake-api.mjs';

// The stand-in for the API of Claude that the end-to-end tests give to the real Claude Code: what the prompt says is
// what it does, one tool a request, in the order written.

const TOOLS = ['Read', 'Edit', 'Write', 'Bash'].map((name) => ({ name, input_schema: { type: 'object' } }));
type Message = { role: 'user' | 'assistant'; content: unknown };
const prompt = (text: string): Message => ({ role: 'user', content: [{ type: 'text', text }] });
const result = (text: string): Message => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content: text }] });
const call = (input: unknown): Message => ({ role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_x', name: 'Tool', input }] });

const apis: FakeApi[] = [];
afterAll(() => {
  for (const api of apis) api.close();
});
const started = async (): Promise<FakeApi> => {
  const api = await fakeApi();
  apis.push(api);
  return api;
};
/** One request as Claude Code makes it, with no stream: what came back. */
async function ask(api: FakeApi, messages: Message[], tools = TOOLS): Promise<{ content: { type: string; name?: string; input?: Record<string, unknown>; text?: string }[] }> {
  const answer = await fetch(`${api.url}/v1/messages`, { method: 'POST', body: JSON.stringify({ model: 'claude-test', messages, tools }) });
  return answer.json() as Promise<{ content: { type: string; name?: string; input?: Record<string, unknown>; text?: string }[] }>;
}

describe('the fake API', () => {
  it('reads the commands of a prompt in their order', () => {
    expect(commandsOf('READ "/p/a.ts" then EDIT "/p/a.ts" "first" "second"')).toEqual([
      { kind: 'read', file: '/p/a.ts' },
      { kind: 'edit', file: '/p/a.ts', old: 'first', new: 'second' },
    ]);
    expect(commandsOf('WRITE "/p/b.txt" and HOLD')).toEqual([{ kind: 'write', file: '/p/b.txt' }]);
    expect(commandsOf('POWERSHELL RUN Remove-Item src -Recurse -Force')).toEqual([{ kind: 'run', command: 'Remove-Item src -Recurse -Force' }]);
    expect(commandsOf('say hello')).toEqual([]);
  });

  it('one tool a request, the next after its result, then the end of the turn', async () => {
    const api = await started();
    const text = 'READ "/p/a.ts" EDIT "/p/a.ts" "first" "second"';
    const first = await ask(api, [prompt(text)]);
    expect(first.content[0]).toMatchObject({ type: 'tool_use', name: 'Read', input: { file_path: '/p/a.ts' } });
    const second = await ask(api, [prompt(text), call({}), result('1 first')]);
    expect(second.content[0]).toMatchObject({ type: 'tool_use', name: 'Edit', input: { file_path: '/p/a.ts', old_string: 'first', new_string: 'second' } });
    const end = await ask(api, [prompt(text), call({}), result('1 first'), call({}), result('edited')]);
    expect(end.content[0]).toMatchObject({ type: 'text', text: expect.stringMatching(/^done: /) });
    // The prompt of the turn once, and what came with it, anywhere.
    expect(api.prompts).toEqual([text]);
    expect(api.seen('edited')).toBe(true);
    expect(api.seen('never sent')).toBe(false);
  });

  it('HOLD keeps the turn open after its last tool, until release', async () => {
    const api = await started();
    const text = 'WRITE "/p/b.txt" and HOLD';
    expect((await ask(api, [prompt(text)])).content[0]).toMatchObject({ name: 'Write', input: { file_path: '/p/b.txt' } });
    const held = ask(api, [prompt(text), call({}), result('written')]);
    await expect.poll(() => api.holding()).toBe(1);
    api.release();
    expect((await held).content[0]).toMatchObject({ type: 'text' });
    expect(api.holding()).toBe(0);
  });

  it('a prompt after a tool refused, in the message of its result: a new turn, with its own commands', async () => {
    const api = await started();
    const refused: Message = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content: 'The tool use was rejected', is_error: true }, { type: 'text', text: 'READ "/p/c.ts"' }] };
    const answer = await ask(api, [prompt('WRITE "/p/b.txt"'), call({}), refused]);
    expect(answer.content[0]).toMatchObject({ type: 'tool_use', name: 'Read', input: { file_path: '/p/c.ts' } });
    expect(api.prompts).toEqual(['READ "/p/c.ts"']);
    // What Claude Code adds to a result is not a prompt: the turn goes on.
    const reminded: Message = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content: 'ok' }, { type: 'text', text: '<system-reminder>a file changed</system-reminder>' }] };
    const next = await ask(api, [prompt('READ "/p/a.ts" READ "/p/b.ts"'), call({}), reminded]);
    expect(next.content[0]).toMatchObject({ type: 'tool_use', name: 'Read', input: { file_path: '/p/b.ts' } });
  });

  it('a tool that Claude Code does not offer: an answer in words, as before', async () => {
    const api = await started();
    const answer = await ask(api, [prompt('EDIT "/p/a.ts" "a" "b"')], [{ name: 'Bash', input_schema: { type: 'object' } }]);
    expect(answer.content[0]).toMatchObject({ type: 'text', text: expect.stringMatching(/^You said: /) });
    // RUN goes to the shell there is.
    expect((await ask(api, [prompt('RUN echo hi > x.txt')])).content[0]).toMatchObject({ name: 'Bash', input: { command: 'echo hi > x.txt' } });
  });
});

describe('a session that waits, as the guard asks, and goes on when the file is free', () => {
  const read = (file: string, id: string): Message => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: file } }] });
  const gave = (id: string, text: string): Message => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] });
  const said = (text: string): Message => ({ role: 'assistant', content: [{ type: 'text', text }] });

  it('reads REWRITE and a named HOLD; a WRITE inside REWRITE is not one', () => {
    expect(commandsOf('READ "/p/c.md" HOLD "read" REWRITE "/p/c.md" "beta: 0" "beta: B"')).toEqual([
      { kind: 'read', file: '/p/c.md' },
      { kind: 'hold', name: 'read' },
      { kind: 'rewrite', file: '/p/c.md', old: 'beta: 0', new: 'beta: B' },
    ]);
  });

  it('the file as the session last read it, without the numbers of its lines nor what Claude Code adds', () => {
    const messages: Message[] = [read('/p/c.md', 'r1'), gave('r1', '     1\talpha: 0\n     2\tbeta: 0'), read('/p/c.md', 'r2'), gave('r2', '     1→alpha: A\r\n     2→beta: 0\n\n<system-reminder>a note</system-reminder>')];
    expect(lastRead(messages, '/p/c.md')).toBe('alpha: A\nbeta: 0\n');
    expect(lastRead(messages.slice(0, 2), '/p/c.md')).toBe('alpha: 0\nbeta: 0\n');
    expect(lastRead(messages, '/p/other.md')).toBeUndefined();
    // What follows the last newline, shown as an empty line, is not a line of the file; an empty line before it is.
    expect(lastRead([read('/p/d.md', 'r3'), gave('r3', '     1\ta\n     2\t')], '/p/d.md')).toBe('a\n');
    expect(lastRead([read('/p/d.md', 'r4'), gave('r4', '     1\ta\n     2\t\n     3\t')], '/p/d.md')).toBe('a\n\n');
    // With a colon too; a Read that gives no lines (unchanged since the last one, an error) says nothing new.
    expect(lastRead([read('/p/d.md', 'r5'), gave('r5', '1:a: 1\n2:b')], '/p/d.md')).toBe('a: 1\nb\n');
    const unchanged: Message[] = [...messages, read('/p/c.md', 'r6'), gave('r6', 'File unchanged since last read.')];
    expect(lastRead(unchanged, '/p/c.md')).toBe('alpha: A\nbeta: 0\n');
    const failed: Message = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r7', content: '     1\tnot the file', is_error: true }] };
    expect(lastRead([read('/p/e.md', 'r7'), failed], '/p/e.md')).toBeUndefined();
    expect(lastRead([read('/p/e.md', 'r8'), gave('r8', 'File does not exist.')], '/p/e.md')).toBeUndefined();
    expect(lastRead([read('/p/e.md', 'r9'), gave('r9', '<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>')], '/p/e.md')).toBe('');
  });

  it('REWRITE writes the whole file again with a command, from its last read: cat > in Bash, Set-Content in PowerShell', async () => {
    const api = await started();
    const text = 'READ "/p/c.md" REWRITE "/p/c.md" "beta: 0" "beta: B"';
    const history = [prompt(text), read('/p/c.md', 'r1'), gave('r1', '     1\talpha: 0\n     2\tbeta: 0')];
    expect((await ask(api, history)).content[0]).toMatchObject({ name: 'Bash', input: { command: "cat > '/p/c.md' <<'EOF'\nalpha: 0\nbeta: B\nEOF" } });
    const power = await ask(api, history, ['Read', 'PowerShell'].map((name) => ({ name, input_schema: { type: 'object' } })));
    expect(power.content[0]).toMatchObject({ name: 'PowerShell', input: { command: "Set-Content -LiteralPath '/p/c.md' -Value @'\nalpha: 0\nbeta: B\n'@" } });
    // A quote in the path, $& in the new text, a line EOF in the file: each as it is.
    const odd = "/p/it's.md";
    const oddText = `READ "${odd}" REWRITE "${odd}" "beta: 0" "beta: $&"`;
    const oddHistory = [prompt(oddText), read(odd, 'r2'), gave('r2', '     1\tEOF\n     2\tbeta: 0')];
    expect((await ask(api, oddHistory)).content[0]).toMatchObject({ name: 'Bash', input: { command: "cat > '/p/it'\\''s.md' <<'EOF_'\nEOF\nbeta: $&\nEOF_" } });
    const oddPower = await ask(api, oddHistory, ['Read', 'PowerShell'].map((name) => ({ name, input_schema: { type: 'object' } })));
    expect(oddPower.content[0]).toMatchObject({ input: { command: "Set-Content -LiteralPath '/p/it''s.md' -Value @'\nEOF\nbeta: $&\n'@" } });
  });

  it('a named HOLD waits before the next tool until its release, once; it does not keep the turn open at its end', async () => {
    const api = await started();
    const text = 'READ "/p/c.md" HOLD "read" REWRITE "/p/c.md" "beta: 0" "beta: B"';
    const history = [prompt(text), read('/p/c.md', 'r1'), gave('r1', '     1\tbeta: 0')];
    const next = ask(api, history);
    await expect.poll(() => api.holding('read')).toBe(1);
    expect(api.holding('other')).toBe(0);
    api.release('read');
    expect((await next).content[0]).toMatchObject({ name: 'Bash' });
    // Asked again: no second wait; and after the last tool the turn ends.
    expect((await ask(api, history)).content[0]).toMatchObject({ name: 'Bash' });
    const end = await ask(api, [...history, call({}), result('denied')]);
    expect(end.content[0]).toMatchObject({ type: 'text', text: expect.stringMatching(/^done: /) });
    expect(api.holding()).toBe(0);
  });

  it('release() lets the named waits go too; release(name) before the wait means it does not wait', async () => {
    const api = await started();
    const text = 'READ "/p/c.md" HOLD "first" HOLD "second" REWRITE "/p/c.md" "beta: 0" "beta: B"';
    const history = [prompt(text), read('/p/c.md', 'r1'), gave('r1', '     1\tbeta: 0')];
    api.release('second');
    const next = ask(api, history);
    await expect.poll(() => api.holding('first')).toBe(1);
    api.release();
    expect((await next).content[0]).toMatchObject({ name: 'Bash' });
    expect(api.holding()).toBe(0);
  });

  it('a request Claude Code gives up while it waits waits no more', async () => {
    const api = await started();
    const text = 'READ "/p/c.md" HOLD "read" REWRITE "/p/c.md" "beta: 0" "beta: B"';
    const body = JSON.stringify({ model: 'claude-test', messages: [prompt(text), read('/p/c.md', 'r1'), gave('r1', '     1\tbeta: 0')], tools: TOOLS });
    const gone = new AbortController();
    const asked = fetch(`${api.url}/v1/messages`, { method: 'POST', body, signal: gone.signal }).catch(() => undefined);
    await expect.poll(() => api.holding('read')).toBe(1);
    gone.abort();
    await asked;
    await expect.poll(() => api.holding('read')).toBe(0);
  });

  it('ON FREE: what the first prompt said, done when Forchetta says the file is free; not before', async () => {
    const api = await started();
    const plan = 'READ "/p/c.md" ON FREE: READ "/p/c.md" REWRITE "/p/c.md" "beta: 0" "beta: B"';
    const first = await ask(api, [prompt(plan)]);
    expect(first.content[0]).toMatchObject({ name: 'Read' });
    const turn = [prompt(plan), read('/p/c.md', 'r1'), gave('r1', '     1\tbeta: 0')];
    expect((await ask(api, turn)).content[0]).toMatchObject({ type: 'text' });
    const notice = prompt('Forchetta: src/c.md is free now ("shop" ended its turn). You can go on.');
    // Of more files at once, too.
    const many = prompt('Forchetta: src/c.md and src/d.md are free now ("shop" ended its turn). You can go on.');
    expect((await ask(api, [...turn, said('done'), many])).content[0]).toMatchObject({ name: 'Read', input: { file_path: '/p/c.md' } });
    expect((await ask(api, [...turn, said('done'), notice])).content[0]).toMatchObject({ name: 'Read', input: { file_path: '/p/c.md' } });
    const again = [...turn, said('done'), notice, read('/p/c.md', 'r2'), gave('r2', '     1\talpha: A\n     2\tbeta: 0')];
    expect((await ask(api, again)).content[0]).toMatchObject({ name: 'Bash', input: { command: "cat > '/p/c.md' <<'EOF'\nalpha: A\nbeta: B\nEOF" } });
    // Another prompt of words, with no notice: as before.
    expect((await ask(api, [prompt(plan), said('done'), prompt('say hello')])).content[0]).toMatchObject({ type: 'text', text: expect.stringMatching(/^You said: /) });
  });
});
