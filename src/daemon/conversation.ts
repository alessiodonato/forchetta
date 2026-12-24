import { open, readFile, stat } from 'node:fs/promises';
import type { ConversationItem, ConversationUpdate } from '../shared/conversation.ts';
import { basename, isAbsolute, join } from '../shared/fspath.ts';
import { clip, toolLabel } from './labels.ts';
import { isReminder, noticeOf, resultText } from './subagents.ts';

// The conversation of a session, for the "compressed" view of its pane (ui/Reading.tsx), from its transcript: the file
// where Claude Code writes each block of a message on a line of its own, as it ends (seen with 2.1.358). A transcript
// can be of tens of MB, nearly all of it results of tools: only its end is read, then what is added to it. The
// lines that are not of the conversation (attachments, reminders, what the subagents do) are left out.

/** How much of the end of a transcript is read at first, how much more each time "earlier" is asked, and at most. */
const WINDOW = 4 * 1024 * 1024;
const WINDOW_GROWS = 4;
const WINDOW_MAX = 256 * 1024 * 1024;
/** With fewer messages of yours than this in the window, it grows by itself, up to WINDOW_ALONE. */
const ENOUGH = 3;
const WINDOW_ALONE = 16 * 1024 * 1024;
/** Read a piece at a time: between two, the daemon answers the hooks. */
const PIECE = 512 * 1024;
const TEXT_MAX = 40_000;
const RESULT_MAX = 300;
/** In the key of each reading: a page that stays open while the daemon starts again does not take the new one for the old. */
const BORN = Date.now().toString(36);
/** The pictures a page can show; not SVG, which is a document. */
const PICTURE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const PICTURE_FILE = /\.(?:png|jpe?g|gif|webp)$/i;
const PICTURE_MAX = 20 * 1024 * 1024;
/** A line with pictures in it, at most: several screenshots of one call. */
const PICTURE_LINE_MAX = 128 * 1024 * 1024;
/** Conversations kept in memory: those of the panes on screen, and a few more. */
const KEPT = 8;

type Fields = Record<string, unknown>;
const fieldsOf = (value: unknown): Fields => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {});
const long = (value: string): string => (value.length <= TEXT_MAX ? value : `${value.slice(0, TEXT_MAX - 1).trimEnd()}…`);
const inTag = (value: string, tag: string): string | undefined => new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(value)?.[1]?.trim();
const withoutColors = (value: string): string => value.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');

/** What a text of a user line is: a message of yours, a command, a notice; undefined for what is not to read. */
export function userItem(value: string, at?: number): ConversationItem | undefined {
  const notice = noticeOf(value);
  if (notice) return { kind: 'notice', text: clip(notice, 300), at };
  const command = inTag(value, 'command-name');
  if (command) return { kind: 'you', text: `${command.startsWith('/') ? '' : '/'}${command} ${inTag(value, 'command-args') ?? ''}`.trim(), at, command: true };
  const shell = inTag(value, 'bash-input');
  if (shell) return { kind: 'you', text: `! ${shell}`, at, command: true };
  // What a command of Claude Code, or a line for the shell, answered.
  if (/^\s*<(?:local-command-|bash-std|command-)/.test(value)) {
    const output = withoutColors(inTag(value, 'local-command-stdout') ?? inTag(value, 'bash-stdout') ?? '').trim();
    return output ? { kind: 'notice', text: clip(output, 300), at } : undefined;
  }
  if (/^\s*\[Request interrupted by user/.test(value)) return { kind: 'break', text: 'Interrupted by you', at };
  if (isReminder(value)) return undefined;
  // The words Claude Code puts around what you pasted, and what it adds for Claude.
  const text = value
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/\n*<\/?pasted[_-]?[a-z]*(?:\s[^>]*)?>\n?/g, '\n')
    .trim();
  return text ? { kind: 'you', text: long(text), at } : undefined;
}

/** What Claude Code writes next to a picture, for Claude. */
const IMAGE_NOTE = /^\s*\[Image[ :]/;

/** The questions of an AskUserQuestion call. */
function questions(input: unknown): string {
  const list = fieldsOf(input).questions;
  return (Array.isArray(list) ? list : [])
    .map((item) => fieldsOf(item).question)
    .filter((question): question is string => typeof question === 'string')
    .join('\n');
}

/** What you chose, from the result of the call: the answers by question, or its text. */
function answers(result: unknown, content: unknown): string | undefined {
  const chosen = Object.values(fieldsOf(fieldsOf(result).answers)).filter((value): value is string => typeof value === 'string');
  return chosen.length > 0 ? clip(chosen.join(' · '), RESULT_MAX) : clip(resultText(content) ?? '', RESULT_MAX) || undefined;
}

/** Where a line is in its file. */
interface Place {
  at: number;
  length: number;
}

/** Where a picture is: the nth of a line of the transcript, or a file Claude sent you. */
type PicturePlace = (Place & { nth: number }) | { file: string };

/** The pictures of a message, in order, those in the results of tools too. */
function imagesOf(content: unknown): Fields[] {
  return (Array.isArray(content) ? content : []).map(fieldsOf).flatMap((part) => (part.type === 'image' ? [part] : part.type === 'tool_result' ? imagesOf(part.content) : []));
}

/** What a line of the transcript says: of a message, or of one sent while Claude was at work. */
const contentOf = (entry: Fields): unknown => fieldsOf(entry.message).content ?? fieldsOf(entry.attachment).prompt;

/** The nth picture of a line, for the page: undefined when it is not one it can show. */
export function pictureOfLine(line: string, nth: number): string | undefined {
  const { type, media_type, data } = fieldsOf(imagesOf(contentOf(fieldsOf(JSON.parse(line))))[nth]?.source);
  return type === 'base64' && typeof data === 'string' && typeof media_type === 'string' && PICTURE_TYPES.has(media_type) ? `data:${media_type};base64,${data}` : undefined;
}

/** What a file is from its first bytes, not from its name. */
export function pictureType(data: Buffer): string | undefined {
  if (data.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return 'image/png';
  if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (data.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return undefined;
}

/** Puts the lines of a transcript together into the items to read, each with the version it last changed at. */
export class ConversationParser {
  readonly items: ConversationItem[] = [];
  private readonly changed: number[] = [];
  version = 1;
  /** What waits for Claude to read it, as Claude Code keeps it; '' for what is not shown (a notification). */
  private readonly waiting: string[] = [];
  /** The tool calls still without a result, by id: their item, and their step in it. */
  private readonly calls = new Map<string, { item: ConversationItem; step?: number }>();
  /** Where each picture is, by its id: the pictures stay in the file until the page asks for one. */
  readonly pictures: PicturePlace[] = [];
  /** How many items there were after each line: where a conversation taken back with /rewind goes on from. */
  private readonly after = new Map<string, number>();

  constructor(private readonly cwd?: string) {}

  get messages(): number {
    return this.items.filter((item) => item.kind === 'you').length;
  }

  /** Your messages Claude did not read yet. */
  get queued(): string[] {
    return this.waiting.filter((text) => text !== '');
  }

  private queue(entry: Fields): void {
    const text = typeof entry.content === 'string' ? entry.content : '';
    const item = text ? userItem(text) : undefined;
    const shown = item?.kind === 'you' ? item.text : '';
    if (entry.operation === 'enqueue') this.waiting.push(shown);
    else if (entry.operation === 'dequeue') this.waiting.shift();
    else if (entry.operation === 'remove') {
      const at = this.waiting.indexOf(shown);
      if (at >= 0) this.waiting.splice(at, 1);
    } else this.waiting.length = 0;
  }

  private touch(item: ConversationItem): void {
    const index = this.items.lastIndexOf(item);
    if (index >= 0) this.changed[index] = this.version;
  }

  private push(item: ConversationItem | undefined): void {
    if (!item) return;
    if (item.at === undefined) delete item.at;
    this.items.push(item);
    this.changed.push(this.version);
  }

  /** The items that changed after `version`, each with its place. */
  since(version: number): [number, ConversationItem][] {
    return this.items.flatMap((item, index) => (this.changed[index]! > version ? [[index, item] as [number, ConversationItem]] : []));
  }

  private picture(place: PicturePlace): string {
    return String(this.pictures.push(place) - 1);
  }

  line(text: string, place: Place = { at: 0, length: 0 }): void {
    let entry: Fields;
    try {
      entry = fieldsOf(JSON.parse(text));
    } catch {
      return;
    }
    if (entry.type === 'queue-operation') return this.queue(entry);
    if (entry.isSidechain !== true) this.entry(entry, place);
    if (typeof entry.uuid === 'string') this.after.set(entry.uuid, this.items.length);
  }

  private entry(entry: Fields, place: Place): void {
    const time = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
    const at = Number.isFinite(time) ? time : undefined;
    if (entry.type === 'assistant') return this.answer(entry, at);
    if (entry.type === 'user') return this.user(entry, at, place);
    if (entry.type === 'system') {
      if (entry.subtype === 'compact_boundary') this.push({ kind: 'break', text: 'Conversation compacted', at });
      else if (entry.subtype === 'local_command' && typeof entry.content === 'string') this.push(userItem(entry.content, at));
      return;
    }
    // A message you sent while Claude was at work: it is not a user line, it goes with the results.
    const attachment = fieldsOf(entry.attachment);
    if (entry.type === 'attachment' && attachment.type === 'queued_command' && attachment.commandMode === 'prompt' && attachment.isMeta !== true) {
      const texts = typeof attachment.prompt === 'string' ? [attachment.prompt] : this.texts(attachment.prompt);
      const items = texts.flatMap((value) => (IMAGE_NOTE.test(value) ? [] : (userItem(value, at) ?? [])));
      for (const item of this.withPictures(items, imagesOf(attachment.prompt).map((_, nth) => this.picture({ ...place, nth })), at)) this.push(item);
    }
  }

  private texts(content: unknown): string[] {
    return (Array.isArray(content) ? content : []).map(fieldsOf).flatMap((part) => (part.type === 'text' && typeof part.text === 'string' ? [part.text] : []));
  }

  /** What you wrote, with the pictures you put in it. */
  private withPictures(items: ConversationItem[], pictures: string[], at: number | undefined): ConversationItem[] {
    if (pictures.length === 0) return items;
    const mine = items.find((item) => item.kind === 'you');
    if (mine?.kind !== 'you') return [...items, { kind: 'you', text: '', at, pictures }];
    mine.pictures = pictures;
    return items;
  }

  private user(entry: Fields, at: number | undefined, place: Place): void {
    const content = fieldsOf(entry.message).content;
    const parts = (Array.isArray(content) ? content : []).map(fieldsOf);
    let nth = 0;
    const mine: string[] = [];
    for (const part of parts) {
      const pictures = imagesOf([part]).map(() => this.picture({ ...place, nth: nth++ }));
      if (part.type === 'tool_result' && typeof part.tool_use_id === 'string') this.result(part.tool_use_id, part, entry.toolUseResult, pictures);
      else mine.push(...pictures);
    }
    if (entry.isMeta === true || entry.isCompactSummary === true) return;
    const texts = typeof content === 'string' ? [content] : this.texts(content);
    const said = texts.filter((value) => value.trim() && !IMAGE_NOTE.test(value));
    if (said.length === 0 && mine.length === 0) return;
    if (fieldsOf(entry.origin).kind === 'peer') return this.push({ kind: 'notice', text: clip(`A message from another session: ${said.join(' ').replace(/<[^>]+>/g, ' ')}`, 300), at });
    // Taken back with /rewind: it goes on from an earlier line, and what came after it is no longer the conversation.
    const from = typeof entry.parentUuid === 'string' ? this.after.get(entry.parentUuid) : undefined;
    if (from !== undefined && from < this.items.length) {
      this.items.length = from;
      this.changed.length = from;
    }
    for (const item of this.withPictures(said.flatMap((value) => userItem(value, at) ?? []), mine, at)) this.push(item);
  }

  private result(id: string, part: Fields, details: unknown, pictures: string[]): void {
    const call = this.calls.get(id);
    if (!call) return;
    this.calls.delete(id);
    const { item } = call;
    if (item.kind === 'question') {
      const answer = answers(details, part.content);
      if (answer) item.answer = answer;
    } else if (item.kind === 'work' && call.step !== undefined) {
      const step = item.steps[call.step]!;
      const result = resultText(part.content);
      if (result?.trim()) step.result = clip(withoutColors(result), RESULT_MAX);
      if (part.is_error === true) step.error = true;
      if (pictures.length > 0) step.pictures = pictures;
    }
    this.touch(item);
  }

  private answer(entry: Fields, at: number | undefined): void {
    const content = fieldsOf(entry.message).content;
    for (const part of (Array.isArray(content) ? content : []).map(fieldsOf)) {
      if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
        this.push(entry.isApiErrorMessage === true ? { kind: 'notice', text: clip(part.text, 300), at } : { kind: 'claude', text: long(part.text.trim()), at });
      } else if (part.type === 'tool_use' && typeof part.name === 'string') {
        this.call(part.name, part, at);
      }
    }
  }

  private call(name: string, part: Fields, at: number | undefined): void {
    const id = typeof part.id === 'string' ? part.id : undefined;
    const plan = fieldsOf(part.input).plan;
    if (name === 'ExitPlanMode' && typeof plan === 'string' && plan.trim()) return this.push({ kind: 'claude', text: long(plan.trim()), at, plan: true });
    if (name === 'AskUserQuestion') {
      const item: ConversationItem = { kind: 'question', text: questions(part.input) || 'A question', at };
      this.push(item);
      if (id) this.calls.set(id, { item });
      return;
    }
    if (name === 'SendUserFile') {
      const { files, caption } = fieldsOf(part.input);
      const paths = (Array.isArray(files) ? files : []).filter((file): file is string => typeof file === 'string' && file !== '');
      const shown = paths.map((path) => ({ name: basename(path), ...(PICTURE_FILE.test(path) ? { picture: this.picture({ file: isAbsolute(path) ? path : join(this.cwd ?? '', path) }) } : {}) }));
      if (shown.length > 0) return this.push({ kind: 'shown', text: typeof caption === 'string' ? long(caption.trim()) : '', files: shown, at });
    }
    let work = this.items.at(-1);
    if (work?.kind !== 'work') {
      work = { kind: 'work', steps: [], at };
      this.push(work);
    }
    const { label, family } = toolLabel(name, part.input, this.cwd);
    work.steps.push({ label, family });
    this.touch(work);
    if (id) this.calls.set(id, { item: work, step: work.steps.length - 1 });
  }
}

const NEWLINE = 0x0a;
/** On every line of a conversation, and not on those Claude Code writes for itself (titles, requests to the API). */
const UUID = Buffer.from('"uuid"');
const QUEUE = Buffer.from('"queue-operation"');

/** One transcript, read from its end and then as it grows. */
class Transcript {
  private parser: ConversationParser;
  /** Where the reading began, and up to where the lines are whole and read. */
  private start = 0;
  private end = 0;
  private window = WINDOW;
  private began = false;
  private times = 0;

  constructor(
    private readonly file: string,
    private readonly cwd: string | undefined,
    private readonly id: number,
  ) {
    this.parser = new ConversationParser(cwd);
  }

  isOf(file: string): boolean {
    return this.file === file;
  }

  private again(): void {
    this.parser = new ConversationParser(this.cwd);
    this.began = false;
    this.times += 1;
  }

  async update(known: { key?: string; version?: number; earlier?: boolean }): Promise<ConversationUpdate> {
    const { size } = await stat(this.file);
    if (known.earlier && known.key === this.key && this.start > 0 && this.window < WINDOW_MAX) {
      this.window *= WINDOW_GROWS;
      this.again();
    } else if (this.began && size < this.end) {
      // Written again from its start: not a thing Claude Code does, but the lines read are no longer those.
      this.again();
    }
    if (!this.began) await this.begin(size);
    else if (size > this.end) {
      const { version, items } = this.parser;
      const total = items.length;
      const queued = this.parser.queued.join('\0');
      this.parser.version += 1;
      await this.readTo(size);
      // Only lines that are not of the conversation: for the page nothing changed, and it draws nothing.
      if (items.length === total && this.parser.since(version).length === 0 && this.parser.queued.join('\0') === queued) this.parser.version = version;
    }
    const whole = known.key !== this.key || known.version === undefined || known.version > this.parser.version;
    const since = whole ? 0 : known.version!;
    return { key: this.key, version: this.parser.version, since, total: this.parser.items.length, items: this.parser.since(since), ...(this.parser.queued.length > 0 ? { queued: this.parser.queued } : {}), ...(this.start > 0 && this.window < WINDOW_MAX ? { earlier: true } : {}) };
  }

  /** A picture of the conversation, for the page; undefined when it is not there any more. */
  async picture(key: string, id: string): Promise<string | undefined> {
    const place = key === this.key && /^\d{1,9}$/.test(id) ? this.parser.pictures[Number(id)] : undefined;
    if (!place) return undefined;
    if ('file' in place) {
      const file = await stat(place.file);
      if (!file.isFile() || file.size > PICTURE_MAX) return undefined;
      const data = await readFile(place.file);
      const type = pictureType(data);
      return type ? `data:${type};base64,${data.toString('base64')}` : undefined;
    }
    if (place.length > PICTURE_LINE_MAX) return undefined;
    const handle = await open(this.file, 'r');
    try {
      const line = Buffer.alloc(place.length);
      const { bytesRead } = await handle.read(line, 0, line.length, place.at);
      return bytesRead === line.length ? pictureOfLine(line.toString('utf8'), place.nth) : undefined;
    } finally {
      await handle.close();
    }
  }

  private get key(): string {
    return `${BORN}.${this.id}.${this.times}`;
  }

  private async begin(size: number): Promise<void> {
    for (;;) {
      this.start = Math.max(0, size - this.window);
      this.end = this.start;
      await this.readTo(size, this.start > 0);
      if (this.start === 0 || this.parser.messages >= ENOUGH || this.window >= WINDOW_ALONE) break;
      this.window *= WINDOW_GROWS;
      this.parser = new ConversationParser(this.cwd);
    }
    this.began = true;
  }

  /** Reads the whole lines up to `size`; what is after the last newline waits for its end. */
  private async readTo(size: number, midLine = false): Promise<void> {
    const handle = await open(this.file, 'r');
    try {
      let rest = Buffer.alloc(0);
      let skip = midLine;
      let at = this.end;
      while (at < size) {
        const piece = Buffer.alloc(Math.min(PIECE, size - at));
        const { bytesRead } = await handle.read(piece, 0, piece.length, at);
        if (bytesRead === 0) break;
        at += bytesRead;
        const data = rest.length > 0 ? Buffer.concat([rest, piece.subarray(0, bytesRead)]) : piece.subarray(0, bytesRead);
        let from = 0;
        for (let to = data.indexOf(NEWLINE); to >= 0; to = data.indexOf(NEWLINE, from)) {
          const line = data.subarray(from, to);
          from = to + 1;
          if (skip) skip = false;
          else if (line.includes(UUID) || line.includes(QUEUE)) this.parser.line(line.toString('utf8'), { at: at - data.length + from - line.length - 1, length: line.length });
        }
        rest = data.subarray(from);
        this.end = at - rest.length;
        await new Promise((next) => setImmediate(next));
      }
    } finally {
      await handle.close();
    }
  }
}

/** The conversations on screen: one reading of each at a time. */
export class Conversations {
  private readonly open = new Map<string, Transcript>();
  private readonly queue = new Map<string, Promise<unknown>>();
  private made = 0;

  read(agentId: string, file: string, cwd: string | undefined, known: { key?: string; version?: number; earlier?: boolean } = {}): Promise<ConversationUpdate> {
    const turn = (this.queue.get(agentId) ?? Promise.resolve()).then(
      () => this.now(agentId, file, cwd, known),
      () => this.now(agentId, file, cwd, known),
    );
    this.queue.set(agentId, turn);
    const done = (): void => {
      if (this.queue.get(agentId) === turn) this.queue.delete(agentId);
    };
    turn.then(done, done);
    return turn;
  }

  /** A picture of the conversation on screen, by the id its item gave. */
  async picture(agentId: string, key: string, id: string): Promise<string | undefined> {
    try {
      return await this.open.get(agentId)?.picture(key, id);
    } catch {
      return undefined;
    }
  }

  /** A session that is gone. */
  forget(agentId: string): void {
    this.open.delete(agentId);
  }

  private now(agentId: string, file: string, cwd: string | undefined, known: { key?: string; version?: number; earlier?: boolean }): Promise<ConversationUpdate> {
    let transcript = this.open.get(agentId);
    if (!transcript?.isOf(file)) transcript = new Transcript(file, cwd, ++this.made);
    // The last one asked goes last: the first is the one to let go.
    this.open.delete(agentId);
    this.open.set(agentId, transcript);
    if (this.open.size > KEPT) this.open.delete(this.open.keys().next().value!);
    return transcript.update(known);
  }
}
