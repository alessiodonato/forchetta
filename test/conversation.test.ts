import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConversationParser, Conversations, userItem } from '../src/daemon/conversation.ts';
import { type ConversationItem, type ConversationView, withUpdate, workSummary } from '../src/shared/conversation.ts';

let made = 0;
const at = '2026-12-24T10:00:00.000Z';
const line = (type: string, content: unknown, more: Record<string, unknown> = {}): string =>
  JSON.stringify({ type, uuid: `u${++made}`, parentUuid: null, timestamp: at, message: { role: type, content }, ...more });
const you = (text: string, more: Record<string, unknown> = {}): string => line('user', text, more);
const says = (text: string, more: Record<string, unknown> = {}): string => line('assistant', [{ type: 'text', text }], more);
const calls = (id: string, name: string, input: unknown): string => line('assistant', [{ type: 'tool_use', id, name, input }]);
const gave = (id: string, content: unknown, more: Record<string, unknown> = {}, part: Record<string, unknown> = {}): string => line('user', [{ type: 'tool_result', tool_use_id: id, content, ...part }], more);

const read = (...lines: string[]): ConversationItem[] => {
  const parser = new ConversationParser('/work/shop');
  for (const text of lines) parser.line(text);
  return parser.items;
};
const kinds = (items: readonly ConversationItem[]): string[] => items.map((item) => item.kind);

describe('the conversation in a transcript', () => {
  it('has the messages, the answers, and the work between them in one item', () => {
    const items = read(
      you('add retries'),
      line('assistant', [{ type: 'thinking', thinking: 'hmm' }]),
      calls('a', 'Read', { file_path: '/work/shop/src/api.ts' }),
      gave('a', 'the file'),
      calls('b', 'Bash', { command: 'npm test' }),
      gave('b', [{ type: 'text', text: '\x1b[31mfailed\x1b[0m' }], {}, { is_error: true }),
      says('Done, **3 times**.'),
      calls('c', 'Edit', { file_path: '/work/shop/src/api.ts' }),
    );
    expect(kinds(items)).toEqual(['you', 'work', 'claude', 'work']);
    expect(items[0]).toEqual({ kind: 'you', text: 'add retries', at: Date.parse(at) });
    expect(items[1]).toMatchObject({
      steps: [
        { label: 'Read src/api.ts', family: 'read', result: 'the file' },
        { label: 'Bash npm test', family: 'shell', result: 'failed', error: true },
      ],
    });
    expect(items[2]).toMatchObject({ text: 'Done, **3 times**.' });
  });

  it('leaves out what is not of the conversation', () => {
    const items = read(
      you('Caveat: …', { isMeta: true }),
      you('This session is being continued…', { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
      you('<system-reminder>\nremember\n</system-reminder>'),
      you('look for it', { isSidechain: true }),
      says('found it', { isSidechain: true }),
      JSON.stringify({ type: 'attachment', uuid: 'x', attachment: { type: 'hook_success', content: 'ok' } }),
      '{"type":"user","uuid":"half',
      '[]',
      'null',
    );
    expect(items).toEqual([]);
  });

  it('has the messages sent while Claude was at work, and not the notifications sent the same way', () => {
    const queued = (attachment: Record<string, unknown>): string => JSON.stringify({ type: 'attachment', uuid: `q${++made}`, timestamp: at, attachment: { type: 'queued_command', ...attachment } });
    const items = read(
      queued({ commandMode: 'prompt', prompt: 'also the docs' }),
      queued({ commandMode: 'prompt', prompt: [{ type: 'text', text: 'and the tests' }] }),
      queued({ commandMode: 'task-notification', prompt: '<task-notification>…</task-notification>' }),
    );
    expect(items.map((item) => item.kind === 'you' && item.text)).toEqual(['also the docs', 'and the tests']);
  });

  it('says a command, a line for the shell, and what they answered', () => {
    expect(userItem('<command-message>compact</command-message>\n<command-name>/compact</command-name>\n<command-args>the api</command-args>')).toMatchObject({ kind: 'you', text: '/compact the api', command: true });
    expect(userItem('<bash-input>git status</bash-input>')).toMatchObject({ kind: 'you', text: '! git status', command: true });
    expect(userItem('<bash-stdout>clean</bash-stdout><bash-stderr></bash-stderr>')).toMatchObject({ kind: 'notice', text: 'clean' });
    expect(userItem('<local-command-stdout></local-command-stdout>')).toBeUndefined();
    expect(userItem('[Request interrupted by user for tool use]')).toMatchObject({ kind: 'break' });
    expect(userItem('see <b>this</b>\n<system-reminder>x</system-reminder>')).toMatchObject({ kind: 'you', text: 'see <b>this</b>' });
  });

  it('knows what waits for Claude to read it, until it is read', () => {
    const queue = (operation: string, content?: string): string => JSON.stringify({ type: 'queue-operation', operation, timestamp: at, sessionId: 's', ...(content === undefined ? {} : { content }) });
    const parser = new ConversationParser();
    for (const text of [queue('enqueue', 'one'), queue('enqueue', '<task-notification>…</task-notification>'), queue('enqueue', 'two')]) parser.line(text);
    expect(parser.queued).toEqual(['one', 'two']);
    // Read in the turn, with its text; or at the next turn, in order.
    parser.line(queue('remove', 'two'));
    expect(parser.queued).toEqual(['one']);
    parser.line(queue('dequeue'));
    parser.line(queue('dequeue'));
    expect(parser.queued).toEqual([]);
  });

  it('shows what was pasted as a part of the message', () => {
    expect(userItem('look\n\n<pasted_content id="42aa">\n\nline 1\nline 2\n</pasted_content id="42aa">')).toMatchObject({ text: 'look\n\nline 1\nline 2' });
  });

  it('has the pictures of a message, also of one with no words', () => {
    const image = { type: 'image', source: {} };
    expect(read(line('user', [image, { type: 'text', text: 'what is this?' }, { type: 'text', text: '[Image: source: /tmp/a.png]' }]))).toMatchObject([{ kind: 'you', text: 'what is this?', pictures: ['0'] }]);
    expect(read(line('user', [image, image]))).toMatchObject([{ kind: 'you', text: '', pictures: ['0', '1'] }]);
    // Sent while Claude works, it is not a user line.
    const queued = JSON.stringify({ type: 'attachment', uuid: 'q', timestamp: at, attachment: { type: 'queued_command', commandMode: 'prompt', prompt: [{ type: 'text', text: 'and this' }, image] } });
    expect(read(queued)).toMatchObject([{ kind: 'you', text: 'and this', pictures: ['0'] }]);
  });

  it('has the pictures a tool gave back, and the files Claude sent you', () => {
    const image = { type: 'image', source: {} };
    const items = read(
      calls('a', 'Read', { file_path: '/work/shop/home.png' }),
      gave('a', [image]),
      calls('b', 'mcp__browser__batch', {}),
      gave('b', [{ type: 'text', text: 'two' }, image, image]),
      calls('c', 'SendUserFile', { files: ['shots/new.png', '/tmp/notes.md'], caption: 'The new page' }),
      gave('c', 'sent'),
    );
    expect(kinds(items)).toEqual(['work', 'shown']);
    expect(items[0]).toMatchObject({ steps: [{ label: 'Read home.png', pictures: ['0'] }, { result: 'two', pictures: ['1', '2'] }] });
    expect(items[1]).toMatchObject({ text: 'The new page', files: [{ name: 'new.png', picture: '3' }, { name: 'notes.md' }] });
    // The page has ids, never a path.
    expect(JSON.stringify(items[1])).not.toContain('shots');
  });

  it('shows the plan, and a question with what you chose', () => {
    const items = read(
      calls('p', 'ExitPlanMode', { plan: '# The plan\n1. first' }),
      gave('p', 'approved'),
      calls('q', 'AskUserQuestion', { questions: [{ question: 'Which one?', options: [] }] }),
      gave('q', 'User has answered…', { toolUseResult: { answers: { 'Which one?': 'The second' } } }),
    );
    expect(items).toMatchObject([
      { kind: 'claude', plan: true, text: '# The plan\n1. first' },
      { kind: 'question', text: 'Which one?', answer: 'The second' },
    ]);
  });

  it('marks a compaction and an error of the API', () => {
    const items = read(JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'c', timestamp: at }), says('API Error: 529', { isApiErrorMessage: true }));
    expect(kinds(items)).toEqual(['break', 'notice']);
  });

  it('goes on from the message taken back, without the one that was there', () => {
    const items = read(
      you('first', { uuid: 'one' }),
      says('hello', { uuid: 'two', parentUuid: 'one' }),
      you('wrong', { uuid: 'three', parentUuid: 'two' }),
      says('on the wrong one', { uuid: 'four', parentUuid: 'three' }),
      you('right', { uuid: 'five', parentUuid: 'two' }),
    );
    expect(items.map((item) => ('text' in item ? item.text : ''))).toEqual(['first', 'hello', 'right']);
  });
});

describe('reading it as it grows', () => {
  let folder: string;
  let file: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'conv-'));
    file = join(folder, 's.jsonl');
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  it('gives the whole, then only what changed, then nothing', async () => {
    const all = new Conversations();
    writeFileSync(file, `${you('go')}\n${calls('a', 'Bash', { command: 'ls' })}\n`);
    const first = await all.read('s', file, undefined);
    expect(first).toMatchObject({ since: 0, total: 2 });
    let view = withUpdate(undefined, first)!;
    const known = () => ({ key: view.key, version: view.version });

    // The result comes: the same item, changed; and a text after it.
    appendFileSync(file, `${gave('a', 'src')}\n${says('One folder.')}\n`);
    const second = await all.read('s', file, undefined, known());
    expect(second.items.map(([index]) => index)).toEqual([1, 2]);
    const had = view;
    view = withUpdate(view, second)!;
    expect(kinds(view.items)).toEqual(['you', 'work', 'claude']);
    expect(view.items[0]).toBe(had.items[0]);

    // A line that is not of the conversation, and no line: nothing to draw.
    appendFileSync(file, `${JSON.stringify({ type: 'system', subtype: 'turn_duration', uuid: 'd' })}\n`);
    expect(withUpdate(view, await all.read('s', file, undefined, known()))).toBe(view);
    expect(withUpdate(view, await all.read('s', file, undefined, known()))).toBe(view);
  });

  it('gives a picture from its line, or from the file Claude sent, and nothing else', async () => {
    const all = new Conversations();
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from('of a file')]);
    writeFileSync(join(folder, 'new.png'), png);
    writeFileSync(join(folder, 'secret.png'), 'not a picture at all');
    const image = (data: string, media_type = 'image/png') => ({ type: 'image', source: { type: 'base64', media_type, data } });
    writeFileSync(file, `${you('è un inizio')}\n${line('user', [{ type: 'text', text: 'look' }, image('AAAA'), image('BBBB', 'image/jpeg')])}\n`);
    const first = await all.read('s', file, folder);
    expect(await all.picture('s', first.key, '0')).toBe('data:image/png;base64,AAAA');
    expect(await all.picture('s', first.key, '1')).toBe('data:image/jpeg;base64,BBBB');
    // Of lines added later, and of files.
    const files = ['new.png', 'secret.png', 'gone.png'];
    appendFileSync(file, `${calls('a', 'Read', { file_path: 'x.svg' })}\n${gave('a', [image('CCCC', 'image/svg+xml'), image('DDDD', 'image/webp')])}\n${calls('b', 'SendUserFile', { files })}\n`);
    const second = await all.read('s', file, folder, { key: first.key, version: first.version });
    expect(second.key).toBe(first.key);
    expect(await all.picture('s', first.key, '2')).toBeUndefined();
    expect(await all.picture('s', first.key, '3')).toBe('data:image/webp;base64,DDDD');
    expect(await all.picture('s', first.key, '4')).toBe(`data:image/png;base64,${png.toString('base64')}`);
    // Not a picture inside, not there, never named, of another reading, of another session.
    for (const id of ['5', '6', '7', '-1', '../new.png', '0x1', '']) expect(await all.picture('s', first.key, id)).toBeUndefined();
    expect(await all.picture('s', 'another', '0')).toBeUndefined();
    expect(await all.picture('t', first.key, '0')).toBeUndefined();
  });

  it('waits for the end of a line written in two times', async () => {
    const all = new Conversations();
    const text = says('A whole answer, with an è.');
    writeFileSync(file, `${you('go')}\n${text.slice(0, 60)}`);
    const first = await all.read('s', file, undefined);
    expect(first.total).toBe(1);
    appendFileSync(file, `${text.slice(60)}\n`);
    const second = await all.read('s', file, undefined, { key: first.key, version: first.version });
    expect(second.items).toMatchObject([[1, { kind: 'claude', text: 'A whole answer, with an è.' }]]);
  });

  it('starts again with another conversation, and for a page that knows nothing', async () => {
    const all = new Conversations();
    writeFileSync(file, `${you('go')}\n`);
    const first = await all.read('s', file, undefined);
    expect(await all.read('s', file, undefined)).toMatchObject({ key: first.key, since: 0, total: 1 });
    const other = join(folder, 't.jsonl');
    writeFileSync(other, `${you('after /clear')}\n`);
    const second = await all.read('s', other, undefined, { key: first.key, version: first.version });
    expect(second.key).not.toBe(first.key);
    expect(second).toMatchObject({ since: 0, items: [[0, { text: 'after /clear' }]] });
  });

  it('reads the end of a long one, and more of it when asked', async () => {
    const all = new Conversations();
    // About 6 MB: the first messages are out of the first window (4 MB).
    const big = 'x'.repeat(200_000);
    const lines: string[] = [];
    for (let index = 0; index < 30; index++) lines.push(you(`message ${index}`), calls(`t${index}`, 'Bash', { command: 'cat big' }), gave(`t${index}`, big));
    writeFileSync(file, `${lines.join('\n')}\n`);
    const first = await all.read('s', file, undefined);
    expect(first.earlier).toBe(true);
    const texts = (items: [number, ConversationItem][]): string[] => items.flatMap(([, item]) => (item.kind === 'you' ? [item.text] : []));
    expect(texts(first.items)).not.toContain('message 0');
    expect(texts(first.items)).toContain('message 29');
    // Not the results: only their start.
    expect(JSON.stringify(first).length).toBeLessThan(50_000);
    const more = await all.read('s', file, undefined, { key: first.key, version: first.version, earlier: true });
    expect(more.earlier).toBeUndefined();
    expect(more.since).toBe(0);
    expect(texts(more.items)).toHaveLength(30);
  });

  it('does not take the reading of another daemon for its own', async () => {
    writeFileSync(file, `${you('go')}\n`);
    // The first reading of a daemon that started before: the same place, the same version.
    const update = await new Conversations().read('s', file, undefined, { key: '1.0', version: 1 });
    expect(update).toMatchObject({ since: 0, total: 1 });
    expect(update.key).not.toBe('1.0');
  });

  it('says when the file is not there', async () => {
    await expect(new Conversations().read('s', join(folder, 'none.jsonl'), undefined)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('what the page keeps', () => {
  const view: ConversationView = { key: '1.0', version: 3, earlier: false, queued: [], items: [{ kind: 'you', text: 'a' }, { kind: 'claude', text: 'b' }] };
  it('does not take an update of another conversation, or from later than what it has', () => {
    expect(withUpdate(view, { key: '2.0', version: 4, since: 3, total: 2, items: [] })).toBeUndefined();
    expect(withUpdate(view, { key: '1.0', version: 6, since: 5, total: 2, items: [] })).toBeUndefined();
    expect(withUpdate(undefined, { key: '1.0', version: 6, since: 5, total: 2, items: [] })).toBeUndefined();
  });
  it('drops what was taken back', () => {
    expect(withUpdate(view, { key: '1.0', version: 4, since: 3, total: 1, items: [] })?.items).toEqual([{ kind: 'you', text: 'a' }]);
  });
  it('says the work in a line', () => {
    const step = (label: string, family: 'edit' | 'shell' | 'read' | 'web' | 'agent' | 'other') => ({ label, family });
    expect(workSummary([step('Bash ls', 'shell'), step('Edit a.ts', 'edit'), step('Edit a.ts', 'edit'), step('Read b.ts', 'read'), step('Read c.ts', 'read')])).toBe('1 command, 2 reads, 1 file changed');
    expect(workSummary([step('WebSearch "x"', 'web'), step('Agent look', 'agent'), step('Agent see', 'agent'), step('Skill', 'other')])).toBe('1 web lookup, 2 subagents, 1 other tool');
  });
});
