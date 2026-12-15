import { accessSync, constants } from 'node:fs';
import { CONTEXT_BANDS, cleanBands } from './context.ts';
import { delimiter, homedir, join, slashes, WINDOWS } from './fspath.ts';
import { readDataJson, writeDataJson } from './data-file.ts';
import { UserError } from './errors.ts';
import { ensurePrivateDir, paths } from './paths.ts';
import { onWindowsDrive, PLATFORM, type Platform } from './platform.ts';
import { findExe, windowsClaude, windowsGit } from './windows.ts';

// The settings of Forchetta, in var/config.json. `forchetta hooks install` writes there the full paths of
// node, tmux and claude, because an app opened from the Finder gets a PATH without /usr/local/bin.

export const DEFAULT_PORT = 47821;

export type Tool = 'node' | 'tmux' | 'claude';

export interface Config {
  port: number;
  paths: Partial<Record<Tool, string>>;
  /** The command of arricurdAI, as a list: ["arricurdai"] or ["/usr/local/bin/node", ".../bin.js"]. */
  arricurdai?: string[];
  /**
   * The context window of each model, in tokens, for the percentage in the box. `arricurdai status` gives the
   * tokens, not the window: this table is an estimate. A key matches a model id or its beginning; "*" is the rest.
   */
  contextWindows: Record<string, number>;
  /** The optional one-line summary written by a Haiku model. Off unless turned on here. */
  summaries: { haiku: boolean; model: string; minIntervalSec: number };
  /** The work area: at most 4 panes; a new one replaces the least recently used, or asks which one to replace. */
  panes: { replace: 'lru' | 'chiedi' };
  /** How long a finished session stays in the list. */
  endedRetentionMin: number;
  /** How often `claude agents --json` is read to find sessions that sent no hook. */
  reconcileIntervalMin: number;
  /** A session "al lavoro" with no event for this long is shown as stalled. */
  stallMin: number;
  /** The shares of the window past which the bar of a box says to wrap up soon, then now (shared/context.ts). */
  context: { soon: number; wrap: number };
  /** The sessions at rest restart by themselves on a new Claude Code (daemon/restarts.ts). Off unless turned on. */
  restarts: { auto: boolean };
  /** A new version of Forchetta is looked for once a day (daemon/updates.ts). On unless turned off. */
  updates: { check: boolean };
  /** The shortcut that shows or hides the app from anywhere, read by the app: "ctrl+alt+f", or "" for none. */
  hotkey: string;
  /**
   * The guard (daemon/guard.ts): files stops a session from editing a file that another session is changing in its
   * turn, and once from taking away lines another session added; git asks before a git command that would change
   * the files under another session, and stops once a git add -A that would take its changes; notes tell Claude
   * which files it read were changed by another session, and before tests which files others are halfway through;
   * servers points a session to the dev server already running, and asks before a kill of another session's process.
   */
  guard: { files: boolean; git: boolean; notes: boolean; servers: boolean };
  /**
   * The optional features of arricurdAI, on unless turned off with their buttons in Settings: arricurdai, Forchetta
   * runs it (context and cache of the boxes, the cost of today, the search); clearNote, it asks it for the note of a
   * session before /clear. Turned off, Forchetta does not run arricurdAI for it; arricurdAI itself is not touched.
   */
  features: { arricurdai: boolean; clearNote: boolean };
}

/** Native 1M window for the current models; 200k for those that compact at 200k without extended context. */
export const DEFAULT_CONTEXT_WINDOWS: Record<string, number> = {
  '*': 1_000_000,
  'claude-haiku-4-5': 200_000,
  'claude-sonnet-4-6': 200_000,
  'claude-opus-4-6': 200_000,
};

export const DEFAULT_CONFIG: Config = {
  port: DEFAULT_PORT,
  paths: {},
  contextWindows: DEFAULT_CONTEXT_WINDOWS,
  summaries: { haiku: false, model: 'claude-haiku-5-5', minIntervalSec: 30 },
  panes: { replace: 'lru' },
  endedRetentionMin: 10,
  reconcileIntervalMin: 5,
  stallMin: 10,
  context: { ...CONTEXT_BANDS },
  restarts: { auto: false },
  updates: { check: true },
  hotkey: 'ctrl+alt+f',
  guard: { files: true, git: true, notes: true, servers: true },
  features: { arricurdai: true, clearNote: true },
};

const positive = (value: unknown, fallback: number): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback);

export function loadConfig(file = paths.config, log: (message: string, level?: 'info' | 'warn' | 'error') => void = () => {}): Config {
  // A broken file is set aside (config.json.corrupt-<time>), never written over: the version before, or the defaults.
  const read = readDataJson(file, 'configuration', log);
  const raw: Record<string, unknown> = read && typeof read === 'object' && !Array.isArray(read) ? (read as Record<string, unknown>) : {};
  const toolPaths: Partial<Record<Tool, string>> = {};
  const given = raw.paths;
  if (given && typeof given === 'object') {
    for (const tool of ['node', 'tmux', 'claude'] as const) {
      const value = (given as Record<string, unknown>)[tool];
      if (typeof value === 'string' && value) toolPaths[tool] = value;
    }
  }
  const port = raw.port;
  const arricurdai = Array.isArray(raw.arricurdai) && raw.arricurdai.length > 0 && raw.arricurdai.every((part) => typeof part === 'string' && part) ? (raw.arricurdai as string[]) : undefined;
  const windows: Record<string, number> = { ...DEFAULT_CONTEXT_WINDOWS };
  if (raw.contextWindows && typeof raw.contextWindows === 'object') {
    for (const [model, size] of Object.entries(raw.contextWindows as Record<string, unknown>)) {
      if (typeof size === 'number' && Number.isFinite(size) && size > 0) windows[model] = size;
    }
  }
  const summaries = (raw.summaries && typeof raw.summaries === 'object' ? raw.summaries : {}) as Record<string, unknown>;
  const guard = (raw.guard && typeof raw.guard === 'object' ? raw.guard : {}) as Record<string, unknown>;
  const features = (raw.features && typeof raw.features === 'object' ? raw.features : {}) as Record<string, unknown>;
  return {
    port: typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_PORT,
    paths: toolPaths,
    arricurdai,
    contextWindows: windows,
    summaries: {
      haiku: summaries.haiku === true,
      model: typeof summaries.model === 'string' && summaries.model ? summaries.model : DEFAULT_CONFIG.summaries.model,
      minIntervalSec: positive(summaries.minIntervalSec, DEFAULT_CONFIG.summaries.minIntervalSec),
    },
    panes: { replace: (raw.panes as { replace?: unknown } | undefined)?.replace === 'chiedi' ? 'chiedi' : 'lru' },
    endedRetentionMin: positive(raw.endedRetentionMin, DEFAULT_CONFIG.endedRetentionMin),
    reconcileIntervalMin: positive(raw.reconcileIntervalMin, DEFAULT_CONFIG.reconcileIntervalMin),
    stallMin: positive(raw.stallMin, DEFAULT_CONFIG.stallMin),
    context: (() => {
      const bands = cleanBands((raw.context as { soon?: unknown } | undefined)?.soon, (raw.context as { wrap?: unknown } | undefined)?.wrap);
      return 'error' in bands ? { ...DEFAULT_CONFIG.context } : bands;
    })(),
    restarts: { auto: (raw.restarts as { auto?: unknown } | undefined)?.auto === true },
    updates: { check: (raw.updates as { check?: unknown } | undefined)?.check !== false },
    hotkey: typeof raw.hotkey === 'string' ? raw.hotkey : DEFAULT_CONFIG.hotkey,
    // On unless turned off: only false counts.
    guard: { files: guard.files !== false, git: guard.git !== false, notes: guard.notes !== false, servers: guard.servers !== false },
    features: { arricurdai: features.arricurdai !== false, clearNote: features.clearNote !== false },
  };
}

/** The window of a model: its own entry, the longest entry it begins with, or "*". */
export function contextWindowOf(model: string | undefined, windows: Record<string, number>): number {
  const fallback = windows['*'] ?? DEFAULT_CONTEXT_WINDOWS['*']!;
  if (!model) return fallback;
  if (windows[model] !== undefined) return windows[model];
  const prefix = Object.keys(windows)
    .filter((key) => key !== '*' && model.startsWith(key))
    .sort((a, b) => b.length - a.length)[0];
  return prefix ? windows[prefix]! : fallback;
}

/**
 * How to run arricurdAI: from the PATH, or the same command its hooks use in the Claude Code settings
 * (`node /path/to/arricurdai/.../bin.js guard`), with node as a full path.
 */
export function detectArricurdai(settingsText: string | undefined, find: (name: string) => string | undefined = (name) => which(name)): string[] | undefined {
  const onPath = find('arricurdai');
  if (onPath) return [onPath];
  if (!settingsText) return undefined;
  const match = /"command"\s*:\s*"(\S+)\s+\\?"?([^"\\\s]*arricurd[^"\\\s]*\/bin\.js)\\?"?\s+(?:guard|handoff)\b/i.exec(settingsText);
  if (!match) return undefined;
  const [, runner, script] = match;
  if (!runner || !script) return undefined;
  const node = runner.includes('/') ? runner : find(runner);
  return node ? [node, script] : undefined;
}

export function saveConfig(config: Config, file = paths.config): void {
  ensurePrivateDir(paths.varDir);
  writeDataJson(file, config);
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The full path of a program, from the PATH and then from the usual places of Homebrew and of Claude Code. In WSL the
 * PATH has the folders of Windows too: the programs there are not those of Linux (the claude of npm on Windows looks
 * like one, and would run outside WSL), so they do not count.
 */
export function which(name: string, env: NodeJS.ProcessEnv = process.env, platform: Platform | undefined = PLATFORM): string | undefined {
  if (platform === 'windows') return onWindows(name, env);
  const dirs = [...(env.PATH ?? '').split(delimiter), '/usr/local/bin', '/opt/homebrew/bin', join(homedir(), '.local', 'bin')];
  for (const dir of dirs) {
    if (!dir || (platform === 'wsl' && onWindowsDrive(dir))) continue;
    const candidate = join(dir, name);
    if (executable(candidate)) return candidate;
  }
  return undefined;
}

/** A program of Windows, as something that starts without a shell: a .cmd of npm does not. */
function onWindows(name: string, env: NodeJS.ProcessEnv): string | undefined {
  if (name === 'claude') return windowsClaude(env);
  if (name === 'git') return windowsGit(env);
  return findExe(name, [join(homedir(), '.local', 'bin')], env);
}

/**
 * Whether a node is in a folder of its version, as winget, nvm, fnm and Volta keep it (forward slashes): an update takes that
 * folder away. The one docs/install.ps1 puts next to Forchetta stays where it is.
 */
export const nodeOfAVersion = (path: string): boolean => {
  const folder = path.slice(0, path.lastIndexOf('/') + 1);
  return !folder.endsWith('/forchetta-node/') && (/\d+\.\d+\.\d+/.test(folder) || folder.includes('/fnm_multishells/'));
};

/**
 * The node Forchetta runs on: the one a setup saved while it is there (the app looks for it the same way), else the one that
 * runs now. On Windows the hooks name it: between the two, the one an update leaves where it is.
 */
export function lastingNode(saved: string | undefined, current: string, there: (path: string) => boolean = executable, windows = WINDOWS): string {
  if (!saved || !there(saved)) return current;
  return windows && nodeOfAVersion(saved) && !nodeOfAVersion(current) ? current : saved;
}

export function resolveTool(tool: Tool, config: Config): string {
  if (tool === 'node') return lastingNode(config.paths.node, WINDOWS ? slashes(process.execPath) : process.execPath);
  const found = config.paths[tool] ?? which(tool);
  if (!found) throw new UserError(`${tool} not found: install it, or write its path in ${paths.config}`);
  return found;
}
