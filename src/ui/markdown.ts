import { linksIn, openableUrl } from '../shared/artifacts.ts';

// The Markdown of the answers of Claude, read into a tree that Markdown.tsx draws with elements of its own: no HTML is
// ever made of a text, so nothing written in an answer can become a part of the page. What Claude writes, and no more:
// headings, lists, tables, code, quotes, bold, italic, links. What is not understood stays as it was written.

export type Inline =
  | { kind: 'text' | 'code'; text: string }
  | { kind: 'strong' | 'em' | 'del'; children: Inline[] }
  | { kind: 'link'; url: string; children: Inline[] }
  | { kind: 'br' };

export type Align = 'left' | 'center' | 'right' | undefined;

export type Block =
  | { kind: 'heading'; level: number; children: Inline[] }
  | { kind: 'paragraph'; children: Inline[] }
  | { kind: 'code'; lang?: string; text: string }
  | { kind: 'quote'; children: Block[] }
  | { kind: 'list'; ordered: boolean; start: number; items: { checked?: boolean; children: Block[] }[] }
  | { kind: 'table'; align: Align[]; head: Inline[][]; rows: Inline[][][] }
  | { kind: 'rule' };

/** Past this, a paragraph is shown as it is: its marks are not looked for (a dump, not prose). */
const INLINE_MAX = 10_000;
const DEPTH_MAX = 8;

const SPECIAL = /[\\`*_[!~\n]/;
const wordBefore = (text: string, at: number): boolean => at > 0 && /[\p{L}\p{N}]/u.test(text[at - 1]!);

/** A text without marks: the links written out in it, and the rest. */
function plain(text: string): Inline[] {
  const out: Inline[] = [];
  let from = 0;
  for (const { url, index } of linksIn(text)) {
    if (!openableUrl(url)) continue;
    if (index > from) out.push({ kind: 'text', text: text.slice(from, index) });
    out.push({ kind: 'link', url, children: [{ kind: 'text', text: url }] });
    from = index + url.length;
  }
  if (from < text.length) out.push({ kind: 'text', text: text.slice(from) });
  return out;
}

export function inlines(text: string, depth = 0): Inline[] {
  if (text.length > INLINE_MAX || depth > DEPTH_MAX) return [{ kind: 'text', text }];
  const out: Inline[] = [];
  let kept = '';
  const flush = (): void => {
    if (kept) out.push(...plain(kept));
    kept = '';
  };
  let at = 0;
  while (at < text.length) {
    const next = text.slice(at).search(SPECIAL);
    if (next < 0) {
      kept += text.slice(at);
      break;
    }
    kept += text.slice(at, at + next);
    at += next;
    const rest = text.slice(at);
    const char = rest[0]!;
    let match: RegExpExecArray | null;
    if (char === '\n') {
      // A line that ends here ends on the page too, as in the terminal.
      flush();
      out.push({ kind: 'br' });
      at += 1;
    } else if (char === '\\' && /^\\[\\`*_{}[\]()#+\-.!|~<>]/.test(rest)) {
      kept += rest[1]!;
      at += 2;
    } else if (char === '`' && (match = /^(`+)(?!`)([\s\S]*?[^`])\1(?!`)/.exec(rest))) {
      flush();
      out.push({ kind: 'code', text: match[2]!.replace(/^ (.*[^ ].*) $/s, '$1') });
      at += match[0].length;
    } else if ((char === '[' || char === '!') && (match = /^!?\[((?:[^[\]\\]|\\.|\[[^[\]]*\])*)\]\(\s*<?((?:[^\s()<>]|\([^\s()]*\))+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/.exec(rest))) {
      flush();
      const children = inlines(match[1]! || match[2]!, depth + 1);
      // A path of the project, or anything that is not of the web: its words, with nowhere to go.
      if (openableUrl(match[2]!)) out.push({ kind: 'link', url: match[2]!, children: withoutLinks(children) });
      else out.push(...children);
      at += match[0].length;
    } else if ((char === '*' || (char === '_' && !wordBefore(text, at))) && (match = /^(\*\*|__)(?=\S)([\s\S]*?\S)\1(?!\1)/.exec(rest)) && match[1]![0] === char) {
      flush();
      out.push({ kind: 'strong', children: inlines(match[2]!, depth + 1) });
      at += match[0].length;
    } else if (char === '*' && (match = /^\*(?![\s*])((?:[^*]|\*\*[^*]+\*\*)*?[^\s*])\*(?!\*)/.exec(rest))) {
      flush();
      out.push({ kind: 'em', children: inlines(match[1]!, depth + 1) });
      at += match[0].length;
    } else if (char === '_' && !wordBefore(text, at) && (match = /^_(?![\s_])([^_]*?[^\s_])_(?![\p{L}\p{N}_])/u.exec(rest))) {
      flush();
      out.push({ kind: 'em', children: inlines(match[1]!, depth + 1) });
      at += match[0].length;
    } else if (char === '~' && (match = /^~~(?=\S)([\s\S]*?\S)~~/.exec(rest))) {
      flush();
      out.push({ kind: 'del', children: inlines(match[1]!, depth + 1) });
      at += match[0].length;
    } else {
      // A run of the same mark that opens nothing: past all of it at once.
      const run = /^([\\`*_[!~])\1*/.exec(rest)![0];
      kept += run;
      at += run.length;
    }
  }
  flush();
  return out;
}

/** Inside a link nothing is another link. */
const withoutLinks = (list: Inline[]): Inline[] =>
  list.flatMap((item): Inline[] => (item.kind === 'link' ? withoutLinks(item.children) : 'children' in item ? [{ ...item, children: withoutLinks(item.children) }] : [item]));

const FENCE = /^( {0,3})(`{3,}|~{3,})\s*([^`]*)$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(?:\s+(.*))?$/;
const QUOTE = /^ {0,3}>\s?(.*)$/;
const DIVIDER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

/** The cells of a line of a table; a | inside code, or after \, is a part of its cell. */
function cells(line: string): string[] {
  const out: string[] = [];
  let cell = '';
  let code = false;
  const text = line.trim().replace(/^\|/, '');
  for (let at = 0; at < text.length; at++) {
    const char = text[at]!;
    if (char === '\\' && text[at + 1] === '|') {
      cell += '|';
      at += 1;
    } else if (char === '|' && !code) {
      out.push(cell.trim());
      cell = '';
    } else {
      if (char === '`') code = !code;
      cell += char;
    }
  }
  if (cell.trim()) out.push(cell.trim());
  return out;
}

const indentOf = (line: string): number => /^\s*/.exec(line)![0].replace(/\t/g, '    ').length;

/** Whether a line ends the paragraph before it. */
const startsBlock = (line: string, next: string | undefined): boolean =>
  FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || /^\s*(?:[-*+]|1[.)])\s+\S/.test(line) || (line.includes('|') && next !== undefined && next.includes('-') && next.includes('|') && DIVIDER.test(next));

export function blocks(source: string, depth = 0): Block[] {
  return parse(source.replace(/\r\n?/g, '\n').split('\n'), depth);
}

function parse(lines: readonly string[], depth: number): Block[] {
  const out: Block[] = [];
  let at = 0;
  while (at < lines.length) {
    const line = lines[at]!;
    if (!line.trim()) {
      at += 1;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const close = new RegExp(`^ {0,3}${fence[2]![0]}{${fence[2]!.length},}\\s*$`);
      const body: string[] = [];
      at += 1;
      // Without its end, the rest is code: an answer still being written.
      while (at < lines.length && !close.test(lines[at]!)) body.push(lines[at++]!.replace(new RegExp(`^ {0,${fence[1]!.length}}`), ''));
      at += 1;
      const lang = fence[3]!.trim().split(/\s+/)[0];
      out.push({ kind: 'code', text: body.join('\n'), ...(lang ? { lang } : {}) });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      out.push({ kind: 'heading', level: heading[1]!.length, children: inlines(heading[2]!) });
      at += 1;
      continue;
    }
    if (RULE.test(line)) {
      out.push({ kind: 'rule' });
      at += 1;
      continue;
    }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (at < lines.length && QUOTE.test(lines[at]!)) body.push(QUOTE.exec(lines[at++]!)![1]!);
      out.push({ kind: 'quote', children: depth < DEPTH_MAX ? parse(body, depth + 1) : [{ kind: 'paragraph', children: inlines(body.join('\n')) }] });
      continue;
    }
    const divider = lines[at + 1];
    if (line.includes('|') && divider?.includes('-') && divider.includes('|') && DIVIDER.test(divider)) {
      const head = cells(line);
      const align = cells(divider).map((cell): Align => (/^:-+:$/.test(cell) ? 'center' : /-:$/.test(cell) ? 'right' : /^:/.test(cell) ? 'left' : undefined));
      const rows: Inline[][][] = [];
      at += 2;
      while (at < lines.length && lines[at]!.trim() && lines[at]!.includes('|')) {
        const row = cells(lines[at++]!);
        rows.push(head.map((_, index) => inlines(row[index] ?? '')));
      }
      out.push({ kind: 'table', align, head: head.map((cell) => inlines(cell)), rows });
      continue;
    }
    if (ITEM.test(line) && depth < DEPTH_MAX) {
      const [list, next] = listAt(lines, at, depth);
      out.push(list);
      at = next;
      continue;
    }
    const body = [line];
    at += 1;
    while (at < lines.length && lines[at]!.trim() && !startsBlock(lines[at]!, lines[at + 1])) body.push(lines[at++]!);
    out.push({ kind: 'paragraph', children: inlines(body.map((text) => text.trim()).join('\n')) });
  }
  return out;
}

/** A list from the line `from`: its items, each with what is indented under it; and the line after it. */
function listAt(lines: readonly string[], from: number, depth: number): [Block, number] {
  const first = ITEM.exec(lines[from]!)!;
  const base = indentOf(lines[from]!);
  const ordered = /\d/.test(first[2]!);
  const items: { checked?: boolean; children: Block[] }[] = [];
  let at = from;
  while (at < lines.length) {
    const item = ITEM.exec(lines[at]!);
    if (!item || indentOf(lines[at]!) > base + 1 || indentOf(lines[at]!) < base || /\d/.test(item[2]!) !== ordered || RULE.test(lines[at]!)) break;
    const inside = base + item[2]!.length + 1;
    const task = /^\[([ xX])\]\s+(.*)$/.exec(item[3] ?? '');
    const body = [task ? task[2]! : (item[3] ?? '')];
    at += 1;
    while (at < lines.length) {
      const line = lines[at]!;
      if (!line.trim()) {
        // An empty line stays in the item only when what follows is still under it.
        const next = lines.slice(at).find((candidate) => candidate.trim());
        if (next === undefined || indentOf(next) <= base || (ITEM.test(next) && indentOf(next) <= base + 1)) break;
        body.push('');
      } else if (indentOf(line) > base + 1 || (indentOf(line) > base && !ITEM.test(line))) {
        body.push(line.replace(/\t/g, '    ').slice(Math.min(inside, indentOf(line))));
      } else if (!ITEM.test(line) && !startsBlock(line, lines[at + 1]) && body.at(-1)) {
        // The text of the item, gone on without its indent.
        body.push(line.trim());
      } else break;
      at += 1;
    }
    items.push({ ...(task ? { checked: task[1] !== ' ' } : {}), children: parse(body, depth + 1) });
    // Between two items there may be an empty line.
    let next = at;
    while (next < lines.length && !lines[next]!.trim()) next += 1;
    if (next > at && next < lines.length && ITEM.test(lines[next]!) && indentOf(lines[next]!) >= base && indentOf(lines[next]!) <= base + 1) at = next;
  }
  return [{ kind: 'list', ordered, start: ordered ? Number.parseInt(first[2]!, 10) : 1, items }, at];
}
