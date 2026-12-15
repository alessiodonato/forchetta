import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { type Agent, displayName } from '../shared/agent.ts';
import type { CustomAgent, CustomAgents } from '../shared/custom-agents.ts';
import { canMove, closesWhen, workUnderWay } from '../shared/moves.ts';
import { shell } from './connection.ts';
import { useReturnFocus } from './focus.ts';
import { CHOOSE_FOLDER, keyText, placeText } from './platform.ts';
import type { SessionPreset, Store } from './store.ts';

// A new session from the app: a folder and, if you want, a first prompt, a model, a permission mode and a new git
// worktree, and an agent of .claude/agents to run as. The daemon starts it in the tmux of Forchetta, through your
// login shell (daemon/spawn.ts), and the page opens its terminal: a folder never seen before first asks there whether
// you trust it. Model, mode, worktree and agent are options of claude for that session only.
//
// Opened from the ⋯ of a pane ("to another folder…", `from`), it moves that session: the new one opens in its pane, and
// the old one closes with /exit once the new one has started (daemon/moves.ts). With work of it under way, it stays
// open unless you untick "keep it open"; work that comes later keeps it open all the same (shared/moves.ts).

declare global {
  interface Window {
    /** From the app: the folder chosen in the panel of macOS. */
    forchettaFolder?: (path: string) => void;
  }
}

/** The folders of the sessions known, the most recent first; not the worktrees Claude Code makes for a session, nor `but`. */
export function recentFolders(agents: readonly Agent[], max = 6, but?: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const agent of [...agents].sort((a, b) => b.lastEvent.at - a.lastEvent.at)) {
    if (!agent.cwd || seen.has(agent.cwd) || agent.cwd === but || agent.cwd.includes('/.claude/worktrees/')) continue;
    seen.add(agent.cwd);
    out.push(agent.cwd);
    if (out.length === max) break;
  }
  return out;
}

export const lastPart = (path: string): string => path.split('/').filter(Boolean).at(-1) ?? path;

export const MODELS = [
  ['', 'default'],
  ['opus', 'Opus'],
  ['sonnet', 'Sonnet'],
  ['haiku', 'Haiku'],
  ['fable', 'Fable'],
] as const;

export const MODES = [
  ['', 'default'],
  ['manual', 'asks every time'],
  ['acceptEdits', 'accepts edits'],
  ['auto', 'auto'],
  ['plan', 'plan'],
] as const;

/** How long the folder written stays the same before its agents are asked for: not at every key. */
const AGENTS_AFTER_MS = 250;

/** The agents of the folder written, once the daemon has answered for that folder. */
export function agentsFor(list: CustomAgents | undefined, folder: string): CustomAgents | undefined {
  return list && list.asked === folder.trim() ? list : undefined;
}

/** The choice of the menu as it stands: an agent that is not in the folder chosen now is none. */
export function chosenAgent(list: CustomAgents | undefined, name: string): string {
  return name && list?.agents.some((agent) => agent.name === name) ? name : '';
}

function AgentOptions({ agents, label }: { agents: readonly CustomAgent[]; label: string }) {
  if (agents.length === 0) return null;
  return (
    <optgroup label={label}>
      {agents.map((agent) => (
        <option key={agent.name} value={agent.name} title={agent.description}>
          {agent.name}
        </option>
      ))}
    </optgroup>
  );
}

/**
 * What a move does with the session it moves, by what you chose: keep it open, or close it once the new one has started,
 * also with work of it under way (`force`) when that showed and you unticked "keep it open". `keep` is undefined until
 * you touch the box: then work under way keeps it open.
 */
export function moveChoice(from: Agent | undefined, keep: boolean | undefined, work: readonly string[]): { replaces?: string; force?: boolean } {
  if (!from || !canMove(from)) return {};
  if (keep ?? work.length > 0) return {};
  return { replaces: from.id, ...(work.length > 0 ? { force: true } : {}) };
}

export function NewSessionPanel({ agents, store, from, preset, onClose }: { agents: readonly Agent[]; store: Store; from?: Agent; preset?: SessionPreset; onClose: () => void }) {
  // A session that ended, or one Forchetta cannot close, moves no more: the panel is the one of a new session.
  const moving = from && canMove(from) ? from : undefined;
  const recent = useMemo(() => recentFolders(agents, 6, moving?.cwd), [agents, moving?.cwd]);
  const [folder, setFolder] = useState(preset?.folder ?? recent[0] ?? '');
  const [prompt, setPrompt] = useState(preset?.prompt ?? '');
  const [model, setModel] = useState('');
  const [mode, setMode] = useState(preset?.mode ?? '');
  const [worktree, setWorktree] = useState(false);
  const [worktreeName, setWorktreeName] = useState('');
  const [agentName, setAgentName] = useState('');
  const [keep, setKeep] = useState<boolean | undefined>(undefined);
  const field = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLElement>(null);
  useReturnFocus(panel);
  const state = store.state.spawn;
  const busy = state?.busy === true;
  const custom = agentsFor(store.state.customAgents, folder);
  const agent = chosenAgent(custom, agentName);
  const description = custom?.agents.find((one) => one.name === agent)?.description;
  const work = moving ? workUnderWay(moving, Date.now()) : [];
  const keepIt = keep ?? work.length > 0;
  const name = moving ? displayName(moving) : '';

  useEffect(() => {
    field.current?.focus();
    window.forchettaFolder = (path: string) => setFolder(path);
    return () => {
      window.forchettaFolder = undefined;
    };
  }, []);

  useEffect(() => {
    const typed = folder.trim();
    if (!typed) return;
    const timer = setTimeout(() => store.listCustomAgents(typed), AGENTS_AFTER_MS);
    return () => clearTimeout(timer);
  }, [folder, store]);

  const start = (): void => {
    if (busy || !folder.trim()) return;
    store.spawn(folder, prompt, { model, mode, worktree: worktree ? worktreeName.trim() || true : undefined, ...(agent ? { agent } : {}), ...moveChoice(moving, keep, work) });
  };

  return (
    <section ref={panel} class="broadcast new-session" aria-label={moving ? `${name} to another folder` : 'New session'} onKeyDown={(event) => event.key === 'Escape' && onClose()}>
      {moving && (
        <div class="broadcast-row top move-row">
          <span class="broadcast-label">From</span>
          <div class="move-from">
            <p>
              <strong>{name}</strong>
              {moving.cwd && <span class="mono"> {moving.cwd}</span>}
              {keepIt ? ': it stays open, next to the new session.' : ': it closes (/exit) once the new session has started. Its conversation stays: claude --resume in its folder finds it.'}
            </p>
            {!keepIt && closesWhen(moving) && <p class="move-note">{closesWhen(moving)}.</p>}
            {work.length > 0 && <p class="move-work" role="status">Under way: {work.join(', ')}. Closing it stops {work.length === 1 ? 'it' : 'them'}.</p>}
            <label class="spawn-option">
              <input type="checkbox" checked={keepIt} onChange={() => setKeep(!keepIt)} />
              keep it open
            </label>
          </div>
        </div>
      )}
      <div class="broadcast-row">
        <label class="broadcast-label" for="new-session-folder">
          Folder
        </label>
        <input
          ref={field}
          id="new-session-folder"
          class="command-input mono"
          type="text"
          value={folder}
          placeholder="~/projects/app"
          spellcheck={false}
          onInput={(event) => setFolder((event.target as HTMLInputElement).value)}
          onKeyDown={(event) => event.key === 'Enter' && start()}
        />
        <button type="button" title={CHOOSE_FOLDER} onClick={() => store.chooseFolder(folder)}>
          Choose…
        </button>
      </div>
      {recent.length > 0 && (
        <div class="broadcast-row">
          <span class="broadcast-label" />
          {recent.map((path) => (
            <button key={path} type="button" class={`chip${path === folder ? ' on' : ''}`} title={path} aria-pressed={path === folder} onClick={() => setFolder(path)}>
              {lastPart(path)}
            </button>
          ))}
        </div>
      )}
      <div class="broadcast-row">
        <span class="broadcast-label">Options</span>
        <label class="spawn-option">
          model
          <select value={model} onChange={(event) => setModel((event.target as HTMLSelectElement).value)}>
            {MODELS.map(([value, text]) => (
              <option key={value} value={value}>
                {text}
              </option>
            ))}
          </select>
        </label>
        <label class="spawn-option">
          permissions
          <select value={mode} onChange={(event) => setMode((event.target as HTMLSelectElement).value)}>
            {MODES.map(([value, text]) => (
              <option key={value} value={value}>
                {text}
              </option>
            ))}
          </select>
        </label>
        {custom && custom.agents.length > 0 && (
          <label class="spawn-option" title={description ?? 'Claude Code starts as one of the agents of .claude/agents, with its prompt, tools and model (claude --agent)'}>
            agent
            <select class="spawn-agent" value={agent} onChange={(event) => setAgentName((event.target as HTMLSelectElement).value)}>
              <option value="">{custom.preset ? `default (${custom.preset})` : 'default'}</option>
              <AgentOptions agents={custom.agents.filter((one) => one.scope === 'project')} label="this project" />
              <AgentOptions agents={custom.agents.filter((one) => one.scope === 'user')} label="yours (~/.claude/agents)" />
            </select>
          </label>
        )}
        <label class="spawn-option" title="Claude Code creates a new git worktree for the session: it works on a copy, without touching the files of the others">
          <input type="checkbox" checked={worktree} onChange={() => setWorktree(!worktree)} />
          new worktree
        </label>
        {worktree && (
          <input
            class="command-input mono worktree-name"
            type="text"
            aria-label="Name of the worktree (optional)"
            value={worktreeName}
            maxLength={40}
            placeholder="name (optional)"
            spellcheck={false}
            onInput={(event) => setWorktreeName((event.target as HTMLInputElement).value)}
          />
        )}
      </div>
      <div class="broadcast-row top">
        <label class="broadcast-label" for="new-session-prompt">
          Prompt
        </label>
        <textarea
          id="new-session-prompt"
          class="command-input prompt-input"
          rows={4}
          value={prompt}
          maxLength={20_000}
          placeholder={keyText('The first message for Claude (optional). ⌘↩ starts it.')}
          onInput={(event) => setPrompt((event.target as HTMLTextAreaElement).value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) start();
          }}
        />
      </div>
      <div class="broadcast-row end">
        <span class={`broadcast-note${state?.error ? ' error' : ''}`}>
          {state?.error ??
            (moving
              ? placeText(`It starts in the tmux of Forchetta, with the environment of your shell, and opens in the pane of ${name}.`, store.state.system?.platform)
              : placeText('It starts in the tmux of Forchetta, with the environment of your shell, and opens here.', store.state.system?.platform))}
        </span>
        <button type="button" class="primary" disabled={busy || !folder.trim()} onClick={start}>
          {busy ? 'Starting…' : 'Start'}
        </button>
        <button type="button" class="quiet" onClick={onClose}>
          Cancel
        </button>
      </div>
    </section>
  );
}
