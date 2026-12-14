import { afterAll, describe, expect, it } from 'vitest';
import { commandsOf, type FakeApi, fakeApi } from '../scripts/dev/fake-api.mjs';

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
