import { useEffect, useRef, useState } from 'preact/hooks';
import { type Agent, displayName, STATE_LABEL } from '../shared/agent.ts';
import { canMove } from '../shared/moves.ts';
import { activity } from '../shared/present.ts';
import { type Ask, CommandAsk, CommandButtons, CommandStatus, currentCommand } from './Commands.tsx';
import { GuardLines } from './Guard.tsx';
import { ArtifactsButton } from './Artifacts.tsx';
import { carriesFiles, uploadAttachment } from './attach.ts';
import { FilesButton } from './Files.tsx';
import { useFold } from './fold.ts';
import { ViewIcon } from './icons.tsx';
import { PaneMenu } from './PaneMenu.tsx';
import { Reading } from './Reading.tsx';
import { SubagentsButton } from './Subagents.tsx';
import { SelectionMenu } from './SelectionMenu.tsx';
import { ShellButton } from './ShellButton.tsx';
import { ColorDot } from './Team.tsx';
import type { Store } from './store.ts';
import { terminalTheme } from './terminal-theme.ts';
import { type TerminalStatus, TerminalView } from './TerminalView.tsx';

// A pane of the work area: a header with the session and its state, and its terminal. The ✕ closes the pane
// only: the session goes on, in tmux, and stays in the column on the left.
//
// Files go to the session from here: dropped on the terminal, chosen with "attach…", or pasted. The daemon keeps
// them where the session reads them, and their paths go into the prompt as a paste of yours (ui/attach.ts).

/** The steps of the header, as its room goes: the actions into ⋯; then what the session shows as a glyph and a number; then that too. */
const FOLD_ACTIONS = 1;
const FOLD_SHORT = 2;
const FOLD_SHOWN = 3;

interface Props {
  agent: Agent;
  area: string;
  focusKey: number;
  now: number;
  store: Store;
  onClose: (id: string) => void;
  onUse: (id: string) => void;
  /** Into the large place, from the menu: only for a pane that is not in it, in the layout of three. */
  onToLarge?: (id: string) => void;
}

export function Pane({ agent, area, focusKey, now, store, onClose, onUse, onToLarge }: Props) {
  const [status, setStatus] = useState<TerminalStatus>('connecting');
  const [ask, setAsk] = useState<Ask>();
  const head = useRef<HTMLElement>(null);
  const main = useRef<HTMLDivElement>(null);
  const ended = agent.state === 'ended' || status === 'ended';
  const canAttach = !ended && agent.control.kind === 'tmux';
  const paste = useRef<((text: string) => void) | undefined>(undefined);
  const picker = useRef<HTMLInputElement>(null);
  const [dropping, setDropping] = useState(false);
  const [attaching, setAttaching] = useState<{ text: string; failed?: boolean }>();
  /** One after the other, each path pasted when its file is saved; what fails is said, and the others go on. */
  const attach = async (files: File[]): Promise<void> => {
    if (!canAttach || files.length === 0) return;
    const failed: string[] = [];
    for (const [index, file] of files.entries()) {
      const name = file.name || 'the image';
      setAttaching({ text: files.length > 1 ? `Attaching ${name} (${index + 1} of ${files.length})…` : `Attaching ${name}…` });
      try {
        const text = await uploadAttachment(agent.id, file);
        // In the compressed view the message is written there.
        if (store.state.compressed.has(agent.id)) {
          store.addToDraft(agent.id, `${text.trim()} `);
          continue;
        }
        if (!paste.current) throw new Error('the terminal of the pane is closed');
        paste.current(text);
      } catch (error) {
        failed.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    setAttaching(failed.length > 0 ? { text: `Not attached — ${failed.join('; ')}`, failed: true } : undefined);
  };
  const choose = (): void => picker.current?.click();
  const fold = useFold(
    head,
    main,
    FOLD_SHOWN,
    [displayName(agent), agent.state, ended, agent.subagents?.length, agent.filesChanged, agent.artifacts?.length, store.state.shellKinds?.length].join('|'),
  );
  const body = useRef<HTMLDivElement>(null);
  const selection = store.state.selection?.agentId === agent.id && !ended ? store.state.selection : undefined;
  // Text put into the prompt from the menu of a selection: the keyboard comes here, to finish the question.
  const inserted = store.state.inserted?.agentId === agent.id ? store.state.inserted.at : undefined;
  useEffect(() => {
    if (inserted === undefined) return;
    store.compress(agent.id, false);
    (body.current?.querySelector('.xterm-helper-textarea') as HTMLElement | null)?.focus();
  }, [inserted]);
  // The conversation to read, over the terminal: which stays there, of the same size, and takes no keys.
  const compressed = store.state.canCompress === true && store.state.compressed.has(agent.id);
  const was = useRef(compressed);
  useEffect(() => {
    if (was.current && !compressed) (body.current?.querySelector('.xterm-helper-textarea') as HTMLElement | null)?.focus();
    was.current = compressed;
  }, [compressed]);
  /** The commands whose answer is drawn in the terminal bring it back. */
  const askFor = (next: Ask): void => {
    if (next === 'btw') store.compress(agent.id, false);
    setAsk(next);
  };
  // The color of the session tints its terminal, and the pane around it.
  const color = agent.team?.color;
  return (
    <section
      class="pane"
      data-id={agent.id}
      data-state={agent.state}
      style={{ gridArea: area, ...(color ? { '--terminal': terminalTheme(color).background } : {}) }}
    >
      {/* What has no room folds, what matters least first; the ✕ is apart, and is always there. */}
      <header class="pane-head" ref={head} data-fold={fold}>
        <div class="pane-head-main" ref={main}>
          <span class="pane-project" title={`${displayName(agent)}${agent.cwd ? `\n${agent.cwd}` : ''}`}>
            <ColorDot agent={agent} />
            {displayName(agent)}
          </span>
          <span class="pane-state">{STATE_LABEL[agent.state]}</span>
          <span class="pane-activity" title={activity(agent)}>
            {activity(agent)}
          </span>
          {fold < FOLD_SHOWN && (
            <>
              <SubagentsButton agent={agent} store={store} className="pane-files" short={fold >= FOLD_SHORT} />
              <FilesButton agent={agent} store={store} className="pane-files" short={fold >= FOLD_SHORT} />
              <ArtifactsButton agent={agent} className="pane-files" short={fold >= FOLD_SHORT} />
            </>
          )}
          {fold < FOLD_ACTIONS && (
            <>
              <ShellButton agent={agent} store={store} className="pane-files" />
              {canAttach && (
                <button
                  type="button"
                  class="pane-files"
                  title="Attach files or images: their paths go into the prompt, and Claude reads them. You can also drop them on the terminal."
                  onClick={(event) => {
                    event.stopPropagation();
                    choose();
                  }}
                >
                  attach…
                </button>
              )}
              {!ended && <CommandButtons agent={agent} store={store} onAsk={askFor} />}
            </>
          )}
        </div>
        {store.state.canCompress && (
          <button
            type="button"
            class="pane-view"
            aria-pressed={compressed}
            aria-label="Compressed view"
            title={compressed ? 'Expanded: back to the terminal' : 'Compressed: the conversation to read, without the terminal'}
            onClick={() => store.compress(agent.id, !compressed)}
          >
            <ViewIcon compressed={compressed} />
          </button>
        )}
        <PaneMenu
          agent={agent}
          store={store}
          ended={ended}
          folded={fold >= FOLD_ACTIONS}
          withShown={fold >= FOLD_SHOWN}
          onAsk={askFor}
          onAttach={canAttach ? choose : undefined}
          onLarge={onToLarge ? () => onToLarge(agent.id) : undefined}
          onMove={!ended && canMove(agent) ? () => store.requestMove(agent.id) : undefined}
          onPractices={agent.cwd ? () => store.requestPractices(agent.cwd!) : undefined}
        />
        <button class="pane-close" type="button" title="Close the pane: the session goes on" aria-label="Close the pane" onClick={() => onClose(agent.id)}>
          ✕
        </button>
      </header>
      {ask && !ended && (
        <div class="pane-ask">
          <CommandAsk key={ask} agent={agent} store={store} ask={ask} onDone={() => setAsk(undefined)} />
        </div>
      )}
      {/* Of a message written in the compressed view, it is said there. */}
      {!(compressed && currentCommand(agent, now)?.live) && <CommandStatus agent={agent} store={store} now={now} />}
      {(agent.heldBack || agent.holding) && !ended && (
        <div class="pane-guard">
          <GuardLines agent={agent} store={store} />
        </div>
      )}
      {agent.scrolledBack && !ended && !compressed && (
        <p class="pane-scrolled" role="status">
          <span>Scrolled back in the history: the keys go to tmux, not to Claude.</span>
          <button
            type="button"
            class="link"
            onClick={(event) => {
              store.scrollEnd(agent.id);
              // The keyboard back to the terminal, to type at once.
              (event.currentTarget.closest('.pane')?.querySelector('.xterm-helper-textarea') as HTMLElement | null)?.focus();
            }}
          >
            back to the end
          </button>
          <span>or press q</span>
        </p>
      )}
      {attaching && (
        <p class={`pane-attach${attaching.failed ? ' failed' : ''}`} role="status">
          <span>{attaching.text}</span>
          {attaching.failed && (
            <button type="button" class="link" onClick={() => setAttaching(undefined)}>
              ok
            </button>
          )}
        </p>
      )}
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          const input = event.currentTarget;
          const files = [...(input.files ?? [])];
          // The same file can be chosen again.
          input.value = '';
          void attach(files);
        }}
      />
      <div
        class={`pane-body${dropping ? ' dropping' : ''}`}
        ref={body}
        onDragOver={(event) => {
          if (!canAttach || !carriesFiles(event.dataTransfer)) return;
          event.preventDefault();
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
          if (!dropping) setDropping(true);
        }}
        onDragLeave={(event) => {
          if (!body.current?.contains(event.relatedTarget as Node | null)) setDropping(false);
        }}
        onDrop={(event) => {
          setDropping(false);
          if (!canAttach || !carriesFiles(event.dataTransfer)) return;
          event.preventDefault();
          void attach([...(event.dataTransfer?.files ?? [])]);
        }}
      >
        <div class="pane-terminal" inert={compressed}>
          <TerminalView
            agentId={agent.id}
            color={color}
            hosted={store.state.system?.platform === 'windows'}
            focusKey={compressed ? -1 : focusKey}
            onUse={() => {
              onUse(agent.id);
              // Typing or clicking in the terminal closes the menu of a selection.
              if (store.state.selection?.agentId === agent.id) store.closeSelection();
            }}
            onStatus={setStatus}
            onDragStart={() => store.selectionStart(agent.id)}
            onDragEnd={(place) => store.selectionEnd(agent.id, place)}
            onSelectText={(text, place) => store.showSelection(agent.id, text, place)}
            pasteRef={paste}
            onPasteFiles={canAttach ? (files) => void attach(files) : undefined}
          />
        </div>
        {compressed && <Reading agent={agent} store={store} focusKey={focusKey} ended={ended} onUse={() => onUse(agent.id)} onAsk={askFor} onAttach={canAttach ? (files) => void attach(files) : undefined} onTerminal={() => store.compress(agent.id, false)} />}
        {dropping && <p class="pane-drop">Drop to attach: the path goes into the prompt</p>}
        {selection && (
          // Over the terminal, with its coordinates: the menu opens where the mouse was let go.
          <div class="selection-layer">
            <SelectionMenu key={selection.at} agent={agent} selection={selection} store={store} />
          </div>
        )}
        {ended && !compressed && <p class="pane-note">Session ended. The pane shows its last screen.</p>}
        {!ended && status === 'lost' && <p class="pane-note">Lost the connection to the daemon: close the pane and open it again.</p>}
      </div>
    </section>
  );
}
