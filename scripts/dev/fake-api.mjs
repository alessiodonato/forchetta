// A stand-in for the API of Claude, for the end-to-end tests: Claude Code itself, with answers made here and no account.
// What the prompt says is what Claude does, one tool a request, in the order it is written:
//   WRITE "<file>" writes that file; READ "<file>" reads it; EDIT "<file>" "<old>" "<new>" changes <old> into <new> in
//   it; RUN <command> runs it in the shell there is (to the end of the line). HOLD keeps the turn open after the last
//   tool, until release().
import { createServer } from 'node:http';

/** The tools a prompt asks for, in its order. */
export function commandsOf(text) {
  const found = [];
  for (const match of text.matchAll(/WRITE "([^"]+)"|READ "([^"]+)"|EDIT "([^"]+)" "([^"]*)" "([^"]*)"|RUN (.+)/g)) {
    if (match[1]) found.push({ kind: 'write', file: match[1] });
    else if (match[2]) found.push({ kind: 'read', file: match[2] });
    else if (match[3]) found.push({ kind: 'edit', file: match[3], old: match[4], new: match[5] });
    else found.push({ kind: 'run', command: match[6].trim() });
  }
  return found;
}

/** The call of a tool for a command, if Claude Code offers that tool. */
function toolFor(command, names, text) {
  if (command.kind === 'write') return names.includes('Write') ? { name: 'Write', input: { file_path: command.file, content: `written at ${Date.now()}\n` } } : undefined;
  if (command.kind === 'read') return names.includes('Read') ? { name: 'Read', input: { file_path: command.file } } : undefined;
  if (command.kind === 'edit') return names.includes('Edit') ? { name: 'Edit', input: { file_path: command.file, old_string: command.old, new_string: command.new } } : undefined;
  const shell = names.includes('PowerShell') && (!names.includes('Bash') || text.includes('POWERSHELL')) ? 'PowerShell' : 'Bash';
  return names.includes(shell) ? { name: shell, input: { command: command.command, description: 'what the test asks' } } : undefined;
}

export function fakeApi() {
  const waiting = new Set();
  const prompts = [];
  const tools = new Set();
  /** The last requests as they came, to look for a text that Claude Code put anywhere in them. */
  const bodies = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      const path = (req.url ?? '').split('?')[0];
      if (req.method !== 'POST' || path !== '/v1/messages') {
        const counts = path.includes('count_tokens');
        res.writeHead(counts ? 200 : 404, { 'content-type': 'application/json' });
        return res.end(counts ? '{"input_tokens":10}' : '{"type":"error","error":{"type":"not_found_error","message":"no"}}');
      }
      bodies.push(body);
      if (bodies.length > 300) bodies.shift();
      const ask = JSON.parse(body || '{}');
      for (const tool of ask.tools ?? []) tools.add(tool.name);
      const names = (ask.tools ?? []).map((tool) => tool.name);
      const textOf = (message) => (typeof message.content === 'string' ? message.content : (message.content ?? []).filter((part) => part.type === 'text').map((part) => part.text).join('\n'));
      const isResult = (message) => Array.isArray(message.content) && message.content.some((part) => part.type === 'tool_result');
      // Words of the user, not what Claude Code adds: a prompt after a tool refused comes in the message of its result.
      const ownWords = (message) => typeof message.content === 'string' || (message.content ?? []).some((part) => part.type === 'text' && !part.text.trimStart().startsWith('<system-reminder>'));
      const users = (ask.messages ?? []).filter((message) => message.role === 'user');
      // The prompt of the turn at hand: the last message of the user with words of the user.
      const asked = [...users].reverse().find((message) => !isResult(message) || ownWords(message));
      const text = asked ? textOf(asked) : '';
      const last = users.at(-1);
      // The result of a tool of this turn: not one that came with its prompt.
      const result = last && last !== asked && Array.isArray(last.content) ? last.content.find((part) => part.type === 'tool_result') : undefined;
      // Its tools done so far: the results that came after it.
      const done = asked ? users.slice(users.lastIndexOf(asked) + 1).filter(isResult).length : 0;
      let use;
      if (names.length > 0) {
        if (!result) prompts.push(text);
        const next = commandsOf(text)[done];
        if (next) use = toolFor(next, names, text);
      }
      if (!use && result && text.includes('HOLD')) await new Promise((resolve) => waiting.add(resolve));
      const reply = result ? `done: ${JSON.stringify(result.content).slice(0, 400)}` : `You said: ${text.slice(-200)}`;
      const block = use ? { type: 'tool_use', id: `toolu_${Math.random().toString(36).slice(2, 14)}`, name: use.name, input: {} } : { type: 'text', text: '' };
      const delta = use ? { type: 'input_json_delta', partial_json: JSON.stringify(use.input) } : { type: 'text_delta', text: reply };
      const usage = { input_tokens: 10, output_tokens: 5 };
      // Each answer its own: Claude Code joins those with the same id.
      const id = `msg_${Math.random().toString(36).slice(2, 14)}`;
      if (res.destroyed) return undefined;
      if (!ask.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ id, type: 'message', role: 'assistant', model: ask.model, content: [use ? { ...block, input: use.input } : { type: 'text', text: reply }], stop_reason: use ? 'tool_use' : 'end_turn', stop_sequence: null, usage }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      send('message_start', { message: { id, type: 'message', role: 'assistant', model: ask.model, content: [], stop_reason: null, stop_sequence: null, usage } });
      send('content_block_start', { index: 0, content_block: block });
      send('content_block_delta', { index: 0, delta });
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason: use ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } });
      send('message_stop', {});
      return res.end();
    });
  });
  const release = () => {
    for (const go of waiting) go();
    waiting.clear();
  };
  /** Whether a request so far had this text anywhere: in a prompt, in the result of a tool, in what Claude Code adds. */
  const seen = (words) => bodies.some((one) => one.includes(words));
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, prompts, tools, seen, release, holding: () => waiting.size, close: () => server.close() })));
}
