import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Agent } from '../shared/agent.ts';
import type { CustomAgent, CustomAgents } from '../shared/custom-agents.ts';
import { shell } from './connection.ts';
import { useReturnFocus } from './focus.ts';
import { CHOOSE_FOLDER, keyText, placeText } from './platform.ts';
import type { Store } from './store.ts';

// A new session from the app: a folder and, if you want, a first prompt, a model, a permission mode and a new git
// worktree, and an agent of .claude/agents to run as. The daemon starts it in the tmux of Forchetta, through your
// login shell (daemon/spawn.ts), and the page opens its terminal: a folder never seen before first asks there whether
// you trust it. Model, mode, worktree and agent are options of claude for that session only.

declare global {
  interface Window {
    /** From the app: the folder chosen in the panel of macOS. */
    forchettaFolder?: (path: string) => void;
  }
}

/** The folders of the sessions known, the most recent first; not the worktrees Claude Code makes for a session. */
export function recentFolders(agents: readonly Agent[], max = 6): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const agent of [...agents].sort((a, b) => b.lastEvent.at - a.lastEvent.at)) {
    if (!agent.cwd || seen.has(agent.cwd) || agent.cwd.includes('/.claude/worktrees/')) continue;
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

export function NewSessionPanel({ agents, store, onClose }: { agents: readonly Agent[]; store: Store; onClose: () => void }) {
  const recent = useMemo(() => recentFolders(agents), [agents]);
  const [folder, setFolder] = useState(recent[0] ?? '');
  const [prompt, setPrompt] = useState('');
  const [model, setModel] = useState('');
  const [mode, setMode] = useState('');
  const [worktree, setWorktree] = useState(false);
  const [worktreeName, setWorktreeName] = useState('');
  const [agentName, setAgentName] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLElement>(null);
  useReturnFocus(panel);
  const state = store.state.spawn;
  const busy = state?.busy === true;
  const custom = agentsFor(store.state.customAgents, folder);
  const agent = chosenAgent(custom, agentName);
  const description = custom?.agents.find((one) => one.name === agent)?.description;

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
    store.spawn(folder, prompt, { model, mode, worktree: worktree ? worktreeName.trim() || true : undefined, ...(agent ? { agent } : {}) });
  };

  return (
    <section ref={panel} class="broadcast new-session" aria-label="New session" onKeyDown={(event) => event.key === 'Escape' && onClose()}>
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
          {state?.error ?? placeText('It starts in the tmux of Forchetta, with the environment of your shell, and opens here.', store.state.system?.platform)}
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
