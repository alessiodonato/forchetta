// A stand-in for the API of Claude, for the end-to-end tests: Claude Code itself, with answers made here and no account.
// What the prompt says is what Claude does, one tool a request, in the order it is written:
//   WRITE "<file>" writes that file; READ "<file>" reads it; EDIT "<file>" "<old>" "<new>" changes <old> into <new> in
//   it; RUN <command> runs it in the shell there is (to the end of the line); REWRITE "<file>" "<old>" "<new>" writes
//   the whole file again with a command of the shell (cat > in Bash, Set-Content in PowerShell), from what its last
//   READ gave, with <old> changed into <new>: a session that rewrites a file from what it read before.
//   HOLD keeps the turn open after the last tool, until release(). HOLD "<name>" waits there, before the next tool,
//   until release(<name>).
//   ON FREE: what follows, in the first prompt, is what the session does when Forchetta tells it a file is free again
//   ("… is free now …"): a session that waited, as the guard asks, and goes on.
import { createServer } from 'node:http';

/** The tools a prompt asks for, in its order, with the named waits between them. */
export function commandsOf(text) {
  const found = [];
  const pattern = /REWRITE "([^"]+)" "([^"]*)" "([^"]*)"|\bWRITE "([^"]+)"|READ "([^"]+)"|EDIT "([^"]+)" "([^"]*)" "([^"]*)"|HOLD "([^"]+)"|RUN (.+)/g;
  for (const match of text.matchAll(pattern)) {
    if (match[1]) found.push({ kind: 'rewrite', file: match[1], old: match[2], new: match[3] });
    else if (match[4]) found.push({ kind: 'write', file: match[4] });
    else if (match[5]) found.push({ kind: 'read', file: match[5] });
    else if (match[6]) found.push({ kind: 'edit', file: match[6], old: match[7], new: match[8] });
    else if (match[9]) found.push({ kind: 'hold', name: match[9] });
    else found.push({ kind: 'run', command: match[10].trim() });
  }
  return found;
}

/**
 * What the last Read of a file gave, without the numbers of its lines: the file as the session saw it. A Read that
 * gave no lines (the file unchanged since the last one, an error) says nothing new; undefined when none gave the file.
 */
export function lastRead(messages, file) {
  const reads = new Set();
  let found;
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === 'tool_use' && part.name === 'Read' && part.input?.file_path === file) reads.add(part.id);
      if (part.type === 'tool_result' && reads.has(part.tool_use_id) && !part.is_error) found = fileOf(part.content) ?? found;
    }
  }
  return found;
}

/** The file in the result of a Read: its numbered lines, or empty when Claude Code says it is; undefined otherwise. */
function fileOf(content) {
  const text = typeof content === 'string' ? content : (content ?? []).filter((one) => one.type === 'text').map((one) => one.text).join('\n');
  // "     1\talpha: 0", "1→alpha: 0" or "1:alpha: 0": the lines of the file; what Claude Code adds around them is not.
  const lines = text.split('\n').flatMap((line) => {
    const numbered = /^\s*\d+(?:\t|→|:)(.*)$/.exec(line.replace(/\r$/, ''));
    return numbered ? [numbered[1]] : [];
  });
  // The last line shown empty is the end of the last one: Claude Code shows what follows the last newline too.
  if (lines.at(-1) === '') lines.pop();
  if (lines.length > 0) return `${lines.join('\n')}\n`;
  return /contents are empty/.test(text) ? '' : undefined;
}

/** A word of the shell between single quotes, in Bash or in PowerShell. */
const quoted = (text, shell) => (shell === 'Bash' ? `'${text.replaceAll("'", "'\\''")}'` : `'${text.replaceAll("'", "''")}'`);

/** The call of a tool for a command, if Claude Code offers that tool. */
function toolFor(command, names, text, messages) {
  if (command.kind === 'write') return names.includes('Write') ? { name: 'Write', input: { file_path: command.file, content: `written at ${Date.now()}\n` } } : undefined;
  if (command.kind === 'read') return names.includes('Read') ? { name: 'Read', input: { file_path: command.file } } : undefined;
  if (command.kind === 'edit') return names.includes('Edit') ? { name: 'Edit', input: { file_path: command.file, old_string: command.old, new_string: command.new } } : undefined;
  const shell = names.includes('PowerShell') && (!names.includes('Bash') || text.includes('POWERSHELL')) ? 'PowerShell' : 'Bash';
  if (!names.includes(shell)) return undefined;
  if (command.kind === 'rewrite') {
    const seen = lastRead(messages, command.file);
    if (seen === undefined) return undefined;
    const content = seen.replace(command.old, () => command.new);
    // The end of the here-document: a word that is no line of the file.
    let end = 'EOF';
    while (content.split('\n').includes(end)) end += '_';
    const line =
      shell === 'Bash'
        ? `cat > ${quoted(command.file, shell)} <<'${end}'\n${content}${end}`
        : `Set-Content -LiteralPath ${quoted(command.file, shell)} -Value @'\n${content.replace(/\n$/, '')}\n'@`;
    return { name: shell, input: { command: line, description: 'what the test asks' } };
  }
  return { name: shell, input: { command: command.command, description: 'what the test asks' } };
}

export function fakeApi() {
  /** The turns that wait: at the end of their last tool (no name), or before a tool (HOLD "<name>"). */
  const waiting = new Set();
  /** The names already let go: a request made again does not wait twice. */
  const released = new Set();
  const prompts = [];
  const tools = new Set();
  /** The last requests as they came, to look for a text that Claude Code put anywhere in them. */
  const bodies = [];
  /** A turn that waits; when Claude Code gives up the request meanwhile (and asks again), it waits no more. */
  const wait = (name, res) =>
    new Promise((go) => {
      const one = { name, go };
      waiting.add(one);
      res.on('close', () => {
        if (waiting.delete(one)) go();
      });
    });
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
      const messages = ask.messages ?? [];
      const textOf = (message) => (typeof message.content === 'string' ? message.content : (message.content ?? []).filter((part) => part.type === 'text').map((part) => part.text).join('\n'));
      const isResult = (message) => Array.isArray(message.content) && message.content.some((part) => part.type === 'tool_result');
      // Words of the user, not what Claude Code adds: a prompt after a tool refused comes in the message of its result.
      const ownWords = (message) => typeof message.content === 'string' || (message.content ?? []).some((part) => part.type === 'text' && !part.text.trimStart().startsWith('<system-reminder>'));
      const users = messages.filter((message) => message.role === 'user');
      // The prompt of the turn at hand: the last message of the user with words of the user.
      const asked = [...users].reverse().find((message) => !isResult(message) || ownWords(message));
      const text = asked ? textOf(asked) : '';
      // Forchetta says a file is free: what the first prompt said to do then, after ON FREE:.
      const plan = users.map(textOf).find((one) => one.includes('ON FREE:'));
      const script = plan && !text.includes('ON FREE:') && /\b(?:is|are) free now\b/.test(text) ? plan.split('ON FREE:')[1] : text.split('ON FREE:')[0];
      const last = users.at(-1);
      // The result of a tool of this turn: not one that came with its prompt.
      const result = last && last !== asked && Array.isArray(last.content) ? last.content.find((part) => part.type === 'tool_result') : undefined;
      // Its tools done so far: the results that came after it.
      const done = asked ? users.slice(users.lastIndexOf(asked) + 1).filter(isResult).length : 0;
      let use;
      if (names.length > 0) {
        if (!result) prompts.push(text);
        const commands = commandsOf(script);
        // The tool to call now, and the named waits just before it.
        let tool = -1;
        let before = [];
        for (const command of commands) {
          if (command.kind === 'hold') {
            before.push(command.name);
            continue;
          }
          tool++;
          if (tool === done) {
            for (const name of before) if (!released.has(name)) await wait(name, res);
            use = toolFor(command, names, text, messages);
            break;
          }
          before = [];
        }
      }
      if (!use && result && /\bHOLD\b(?![ \t]*")/.test(script)) await wait(undefined, res);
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
  /** Lets the turns that wait go on: all of them, or those of one name. */
  const release = (name) => {
    if (name !== undefined) released.add(name);
    for (const one of [...waiting]) {
      if (name !== undefined && one.name !== name) continue;
      if (one.name !== undefined) released.add(one.name);
      one.go();
      waiting.delete(one);
    }
  };
  const holding = (name) => [...waiting].filter((one) => name === undefined || one.name === name).length;
  /** Whether a request so far had this text anywhere: in a prompt, in the result of a tool, in what Claude Code adds. */
  const seen = (words) => bodies.some((one) => one.includes(words));
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, prompts, tools, seen, release, holding, close: () => server.close() })));
}
