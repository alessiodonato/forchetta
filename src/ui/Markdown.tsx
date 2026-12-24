import { memo } from 'preact/compat';
import { useMemo } from 'preact/hooks';
import { type Block, blocks, type Inline } from './markdown.ts';
import { openLink } from './links.ts';

// An answer of Claude, laid out (markdown.ts reads it). The links open in the default browser, as those of the terminal.

function Line({ list }: { list: readonly Inline[] }) {
  return (
    <>
      {list.map((item, index) => {
        switch (item.kind) {
          case 'text':
            return item.text;
          case 'code':
            return <code key={index}>{item.text}</code>;
          case 'br':
            return <br key={index} />;
          case 'strong':
            return (
              <strong key={index}>
                <Line list={item.children} />
              </strong>
            );
          case 'em':
            return (
              <em key={index}>
                <Line list={item.children} />
              </em>
            );
          case 'del':
            return (
              <del key={index}>
                <Line list={item.children} />
              </del>
            );
          case 'link':
            return (
              <a
                key={index}
                href={item.url}
                title={item.url}
                onClick={(event) => {
                  event.preventDefault();
                  openLink(item.url);
                }}
              >
                <Line list={item.children} />
              </a>
            );
        }
      })}
    </>
  );
}

function Blocks({ list }: { list: readonly Block[] }) {
  return (
    <>
      {list.map((block, index) => (
        <Part key={index} block={block} />
      ))}
    </>
  );
}

function Part({ block }: { block: Block }) {
  switch (block.kind) {
    case 'heading': {
      // Under the name of the session, which is the heading of the pane.
      const Tag = `h${Math.min(6, block.level + 2)}` as 'h3';
      return (
        <Tag class={`md-h${Math.min(4, block.level)}`}>
          <Line list={block.children} />
        </Tag>
      );
    }
    case 'paragraph':
      return (
        <p>
          <Line list={block.children} />
        </p>
      );
    case 'code':
      return (
        <pre data-lang={block.lang}>
          <code>{block.text}</code>
        </pre>
      );
    case 'quote':
      return (
        <blockquote>
          <Blocks list={block.children} />
        </blockquote>
      );
    case 'rule':
      return <hr />;
    case 'table':
      return (
        <div class="md-table">
          <table>
            <thead>
              <tr>
                {block.head.map((cell, index) => (
                  <th key={index} scope="col" style={block.align[index] ? { textAlign: block.align[index] } : undefined}>
                    <Line list={cell} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, line) => (
                <tr key={line}>
                  {row.map((cell, index) => (
                    <td key={index} style={block.align[index] ? { textAlign: block.align[index] } : undefined}>
                      <Line list={cell} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'list': {
      const items = block.items.map((item, index) => {
        // An item of one line has no paragraph of its own: the lists stay tight.
        const [first, ...rest] = item.children;
        return (
          <li key={index} class={item.checked === undefined ? undefined : 'md-task'}>
            {item.checked !== undefined && (
              <span class="md-check" role="img" aria-label={item.checked ? 'done' : 'to do'}>
                {item.checked ? '☑' : '☐'}
              </span>
            )}
            {first?.kind === 'paragraph' ? <Line list={first.children} /> : first && <Part block={first} />}
            <Blocks list={rest} />
          </li>
        );
      });
      return block.ordered ? <ol start={block.start}>{items}</ol> : <ul>{items}</ul>;
    }
  }
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const list = useMemo(() => blocks(text), [text]);
  return (
    <div class="md">
      <Blocks list={list} />
    </div>
  );
});
