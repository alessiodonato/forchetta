import { describe, expect, it } from 'vitest';
import { type Block, blocks, type Inline, inlines } from '../src/ui/markdown.ts';

/** The tree in short, to read the tests. */
const inline = (list: readonly Inline[]): string =>
  list
    .map((item) => {
      if (item.kind === 'code') return `‹${item.text}›`;
      if (item.kind === 'br') return '⏎';
      if (item.kind === 'link') return `link(${inline(item.children)} → ${item.url})`;
      if ('children' in item) return `${item.kind}(${inline(item.children)})`;
      return item.text;
    })
    .join('');
const block = (item: Block): string => {
  switch (item.kind) {
    case 'heading':
      return `h${item.level}: ${inline(item.children)}`;
    case 'paragraph':
      return `p: ${inline(item.children)}`;
    case 'code':
      return `code(${item.lang ?? ''}): ${item.text}`;
    case 'quote':
      return `quote[${item.children.map(block).join(' | ')}]`;
    case 'rule':
      return 'rule';
    case 'table':
      return `table(${item.align.map((align) => align ?? '-').join(',')}) ${[item.head, ...item.rows].map((row) => row.map(inline).join(' ; ')).join(' / ')}`;
    case 'list':
      return `${item.ordered ? `ol${item.start}` : 'ul'}[${item.items.map((entry) => `${entry.checked === undefined ? '' : entry.checked ? '☑ ' : '☐ '}${entry.children.map(block).join(' + ')}`).join(' | ')}]`;
  }
};
const page = (text: string): string[] => blocks(text).map(block);

describe('the blocks of an answer', () => {
  it('reads headings, paragraphs and rules', () => {
    expect(page('# One\ntext\nmore\n\n---\n### Three ###')).toEqual(['h1: One', 'p: text⏎more', 'rule', 'h3: Three']);
    expect(page('#not a heading')).toEqual(['p: #not a heading']);
  });

  it('keeps the code as it is, also without its end', () => {
    expect(page('```ts\nconst a = `**b**`;\n\n# no\n```\nafter')).toEqual(['code(ts): const a = `**b**`;\n\n# no', 'p: after']);
    expect(page('~~~\n```\n~~~')).toEqual(['code(): ```']);
    expect(page('```sh\nnpm test')).toEqual(['code(sh): npm test']);
  });

  it('reads lists, one in another, with tasks and more than a line', () => {
    expect(page('- a\n- b\n  - c\n    - d\n- e')).toEqual(['ul[p: a | p: b + ul[p: c + ul[p: d]] | p: e]']);
    expect(page('3. three\n4. four\n   more\n\n5. five')).toEqual(['ol3[p: three | p: four⏎more | p: five]']);
    expect(page('- [x] done\n- [ ] to do')).toEqual(['ul[☑ p: done | ☐ p: to do]']);
    expect(page('1. first\n\n   ```\n   code\n   ```\n2. second')).toEqual(['ol1[p: first + code(): code | p: second]']);
    expect(page('- a\n\nafter')).toEqual(['ul[p: a]', 'p: after']);
    expect(page('1. one\n- other')).toEqual(['ol1[p: one]', 'ul[p: other]']);
  });

  it('reads tables, with | inside code', () => {
    expect(page('| a | b |\n|:--|--:|\n| `x|y` | **2** |\n| 3 |\n\nafter')).toEqual(['table(left,right) a ; b / ‹x|y› ; strong(2) / 3 ; ', 'p: after']);
    expect(page('a | b\nnot a table')).toEqual(['p: a | b⏎not a table']);
  });

  it('reads quotes', () => {
    expect(page('> one\n> - two\n\nthree')).toEqual(['quote[p: one | ul[p: two]]', 'p: three']);
  });
});

describe('the words of an answer', () => {
  const words = (text: string): string => inline(inlines(text));
  it('reads bold, italic, code and what is struck', () => {
    expect(words('**a `b` c** and *d* and _e_ and ~~f~~')).toBe('strong(a ‹b› c) and em(d) and em(e) and del(f)');
    expect(words('``a ` b``')).toBe('‹a ` b›');
  });
  it('leaves alone what is not a mark', () => {
    for (const text of ['snake_case_name', '2 * 3 * 4', 'a ** b', '**open', '`open', 'src/**/*.ts', '__init__.py is'.slice(2)]) expect(words(text)).toBe(text);
    expect(words('\\*not\\*')).toBe('*not*');
  });
  it('makes links only of the web', () => {
    expect(words('see [the docs](https://a.dev/x_(y)) now')).toBe('see link(the docs → https://a.dev/x_(y)) now');
    expect(words('at https://a.dev/b_c_d.')).toBe('at link(https://a.dev/b_c_d → https://a.dev/b_c_d).');
    expect(words('[Pane.tsx:12](src/ui/Pane.tsx#L12)')).toBe('Pane.tsx:12');
    expect(words('[click](javascript:alert(1)) [x](file:///etc/passwd)')).not.toContain('link(');
  });
  it('has no HTML: a tag is a text', () => {
    expect(inlines('<img src=x onerror=alert(1)>')).toEqual([{ kind: 'text', text: '<img src=x onerror=alert(1)>' }]);
  });
  it('ends in a short time, whatever is written', () => {
    const start = performance.now();
    for (const text of ['*'.repeat(9_000), '**a'.repeat(3_000), '`'.repeat(9_000), '[a]('.repeat(2_400), '_a '.repeat(3_000), '> '.repeat(3_000), '- '.repeat(3_000), '|'.repeat(9_000), '*a **b '.repeat(1_200), `${'  - a\n'.repeat(1_500)}`]) blocks(text);
    expect(performance.now() - start).toBeLessThan(3_000);
  });
});
