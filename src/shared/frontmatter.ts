// The frontmatter of a Markdown file of Claude Code (a SKILL.md, an agent of .claude/agents): the simple fields it
// has, one per line, and the text under it. Not a reader of YAML: lists and objects are not read. No Node module
// here: the page uses it too.

export interface Frontmatter {
  /** A field as text: unquoted, a block (">" or "|") joined into one line; undefined when absent or empty. */
  field: (name: string) => string | undefined;
  /** The text after the frontmatter, or all of it when there is none. */
  body: string;
  /** Whether the file starts with a frontmatter. */
  found: boolean;
}

export function frontmatter(text: string, max = 500): Frontmatter {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  const lines = (match?.[1] ?? '').split(/\r?\n/);
  const field = (name: string): string | undefined => {
    const at = lines.findIndex((line) => line.startsWith(`${name}:`));
    if (at < 0) return undefined;
    let value = lines[at]!.slice(name.length + 1).trim();
    // A block (">" or "|"), or a text that goes on: the lines under it, indented.
    if (/^[>|][+-]?$/.test(value) || value === '') {
      const under: string[] = [];
      for (const line of lines.slice(at + 1)) {
        if (!/^\s+\S/.test(line)) break;
        under.push(line.trim());
      }
      value = under.join(' ');
    }
    const quoted = /^(["'])([\s\S]*)\1$/.exec(value);
    if (quoted) value = quoted[1] === '"' ? quoted[2]!.replace(/\\(["\\])/g, '$1') : quoted[2]!.replace(/''/g, "'");
    return value.trim().slice(0, max) || undefined;
  };
  return { field, body: match ? text.slice(match[0].length) : text, found: match !== null };
}
