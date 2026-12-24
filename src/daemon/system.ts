import { existsSync, readFileSync } from 'node:fs';
import { homedir, join } from '../shared/fspath.ts';
import { type Config, which } from '../shared/config.ts';
import { hookTargets, nodeOfHooks } from '../shared/hook-targets.ts';
import { claudeConfigDir, paths } from '../shared/paths.ts';
import { installHint, PLATFORM, type Platform } from '../shared/platform.ts';
import { isOurStatusLine, withForchettaHooks } from '../shared/settings.ts';
import { type EditableSettings, newerThanTested, type OptionalFeature, PROTOCOL, type SetupCheck, type SystemInfo, TESTED_CLAUDE } from '../shared/system.ts';
import { VERSION } from '../shared/version.ts';
import type { KeySource } from './anthropic-key.ts';
import { launchAgentFile, protectedFolder } from './launch-agent.ts';
import { opensLinks } from './links.ts';
import { opensAtLogin } from './open-at-login.ts';
import { opensAtSignIn } from './sign-in.ts';

// What the daemon knows of the installation, for the checklist of the first start, the settings of the app and
// `forchetta doctor` (shared/system.ts).

export interface SystemInputs {
  config: Config;
  tmux?: string;
  /** Why the terminals of the page cannot open, when they cannot (daemon/terminals.ts). */
  ptyProblem?: string;
  claude?: string;
  claudeVersion?: string;
  arricurdai?: readonly string[];
  notesSupported: boolean;
  haikuOn: boolean;
  /** The Haiku summaries beyond on or off: turned on in the configuration, where the key comes from, a key saved from Settings, a key the API refused. */
  haiku?: { wanted: boolean; key?: KeySource; saved: boolean; refused?: boolean };
  /** The socket of the hooks listens. */
  socket: boolean;
  /** A hook reached this daemon since it started. */
  hookSeen: boolean;
  /** Sessions the daemon knows, running. */
  sessions: number;
  /** ~/.claude/settings.json as text, when it can be read. */
  settingsText?: string;
}

const tilde = (path: string): string => (path.startsWith(homedir()) ? `~${path.slice(homedir().length)}` : path);

/** ~/.claude/settings.json, read again each time: hooks installed while the daemon runs are seen. */
export function readClaudeSettings(): string | undefined {
  try {
    return readFileSync(join(claudeConfigDir(), 'settings.json'), 'utf8');
  } catch {
    return undefined;
  }
}

export function setupChecks(inputs: SystemInputs, platform: Platform | undefined = PLATFORM, there: (path: string) => boolean = existsSync): SetupCheck[] {
  let settings: Record<string, unknown> | undefined;
  try {
    const parsed = inputs.settingsText ? (JSON.parse(inputs.settingsText) as unknown) : {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) settings = parsed as Record<string, unknown>;
  } catch {
    settings = undefined;
  }
  const file = tilde(join(claudeConfigDir(), 'settings.json'));
  let hooksOk = false;
  /** Windows: the hooks are ours, on a Node.js that is not there any more. */
  let nodeGone: string | undefined;
  if (settings) {
    try {
      const targets = hookTargets(inputs.config);
      // They may run on another Node.js than the one this daemon knows, as long as it is there.
      const node = targets.windows && nodeOfHooks(settings);
      if (targets.windows && node) targets.windows.node = node;
      hooksOk = withForchettaHooks(settings, targets).changes.length === 0;
      if (hooksOk && node && !there(node)) {
        hooksOk = false;
        nodeGone = node;
      }
    } catch {
      hooksOk = false;
    }
  }
  const statusLine = Boolean(settings && isOurStatusLine(settings.statusLine));
  // In place and turned off: Claude Code runs no hook then, nor the status line. Installing them again changes nothing,
  // so there is no command to copy. From 2.1.353 no .claude/settings.json of a project turns them on again.
  const off = settings?.disableAllHooks === true;
  return [
    {
      id: 'hooks',
      ok: hooksOk && !off,
      label: `Hooks in ${file}`,
      detail: hooksOk ? (off ? 'installed, but turned off: take "disableAllHooks": true out of this file' : 'installed, for this copy of Forchetta') : nodeGone ? `their Node.js is not there any more: ${tilde(nodeGone)}` : settings ? 'missing, or of another copy of Forchetta' : `${file} is not valid JSON`,
      ...(hooksOk ? {} : { fix: 'forchetta hooks install' }),
    },
    {
      id: 'statusline',
      ok: statusLine && !off,
      label: 'Status line',
      detail: statusLine && off ? 'turned off with the hooks, by "disableAllHooks"' : statusLine ? 'gives the context, the cost and the limits of each session' : 'without it, context and cost come from arricurdAI, if you use it',
      ...(statusLine ? {} : { fix: 'forchetta hooks install' }),
    },
    // Windows has none: each session has a host of its own, with the terminals below.
    ...(platform === 'windows' ? [] : [{
      id: 'tmux' as const,
      ok: Boolean(inputs.tmux),
      label: 'tmux',
      detail: inputs.tmux ? tilde(inputs.tmux) : 'not found: the sessions cannot open in the app',
      ...(inputs.tmux ? {} : { fix: installHint('tmux', which, platform) }),
    }]),
    // Compiled for this computer or not: on a Mac it comes with Forchetta.
    ...(inputs.ptyProblem ? [{ id: 'terminals' as const, ok: false, label: 'Terminals', detail: `they cannot open: ${inputs.ptyProblem}`, fix: 'forchetta setup' }] : []),
    {
      id: 'claude',
      ok: Boolean(inputs.claude),
      label: 'Claude Code',
      detail: inputs.claude ? `${tilde(inputs.claude)}${inputs.claudeVersion ? ` · ${inputs.claudeVersion}` : ''}` : 'not found: install Claude Code, then restart the daemon',
    },
    {
      id: 'socket',
      ok: inputs.socket,
      label: 'Socket of the hooks',
      detail: inputs.socket ? tilde(paths.hooksSocket) : `not listening: see ${tilde(paths.log)}`,
    },
    {
      id: 'events',
      ok: inputs.hookSeen || inputs.sessions === 0,
      label: 'Events from the sessions',
      detail: inputs.hookSeen
        ? 'the hooks reach the daemon'
        : inputs.sessions === 0
          ? 'no session yet'
          : off
            ? 'none: the hooks are turned off'
            : 'none yet: sessions started before the hooks were installed send none (start them again)',
    },
  ];
}

/**
 * arricurdAI and its note before /clear: their buttons turn them off and on again once arricurdAI is installed (Forchetta
 * does not install it). Turned off, arricurdAI is not run, and its note is off with it.
 */
function arricurdaiFeatures(inputs: SystemInputs): OptionalFeature[] {
  const link = 'https://github.com/alessiodonato/arricurdai';
  const used = inputs.config.features.arricurdai;
  const label = 'arricurdAI';
  const arricurdai: OptionalFeature = !inputs.arricurdai
    ? {
        id: 'arricurdai',
        on: false,
        label,
        why: 'not found: no prompt cache, cost of today and search through earlier sessions',
        how: 'install arricurdAI; Forchetta finds it in the PATH or in the hooks of Claude Code, after a restart of the daemon',
        link,
      }
    : used
      ? { id: 'arricurdai', on: true, label, why: 'the prompt cache of each session, the cost of today, search through earlier sessions', link, action: 'off' }
      : { id: 'arricurdai', on: false, label, why: 'turned off in Settings: Forchetta does not run it, so no prompt cache, cost of today or search through earlier sessions', link, action: 'on' };
  const note = { id: 'notes' as const, label: 'A note before /clear' };
  const notes: OptionalFeature = !inputs.arricurdai
    ? { ...note, on: false, why: 'needs arricurdAI 0.5.0 or later', how: 'update arricurdAI, then restart the daemon', link }
    : !used
      ? { ...note, on: false, why: 'off with arricurdAI', how: 'turn arricurdAI on, above' }
      : !inputs.notesSupported
        ? { ...note, on: false, why: 'needs arricurdAI 0.5.0 or later', how: 'update arricurdAI, then restart the daemon', link }
        : inputs.config.features.clearNote
          ? { ...note, on: true, why: 'the new conversation gets a note on the old one', action: 'off' }
          : { ...note, on: false, why: 'turned off in Settings: /clear starts without a note', action: 'on' };
  return [arricurdai, notes];
}

/** Haiku: its button turns it on (asking for a key where there is none, or the API refused it) or off. */
function haikuFeature(inputs: SystemInputs): OptionalFeature {
  const { wanted, key, saved, refused } = { wanted: false, saved: false, ...inputs.haiku };
  const on = inputs.haikuOn;
  const why = on
    ? 'a short summary of what each session does, written by a Haiku model: it calls the Anthropic API'
    : refused
      ? 'off: the Anthropic API refused the key'
      : wanted && !key
        ? 'off: there is no key for the Anthropic API'
        : 'off: the line of each box comes from its events';
  return {
    id: 'haiku',
    on,
    label: 'One-line summaries by Haiku',
    why,
    ...(on ? {} : { how: 'turn it on in Settings, with an Anthropic API key' }),
    action: on ? 'off' : 'on',
    ...(!on && (!key || refused) ? { needsKey: true } : {}),
    ...(saved ? { keySaved: true } : {}),
  };
}

/**
 * The daemon kept alive by macOS: its button restarts the daemon, under macOS or as before (cli/keepalive.ts). There
 * is none to turn it on where this Forchetta is in a folder macOS protects (launch-agent.ts, protectedFolder).
 */
export function keepaliveFeature(kept: boolean, blocked?: string): OptionalFeature {
  const feature = { id: 'keepalive' as const, label: 'Daemon kept alive by macOS' };
  if (kept) return { ...feature, on: true, why: 'macOS starts it at login and again if it stops by mistake', action: 'off' };
  if (blocked) return { ...feature, on: false, why: `not here: macOS does not let launchd start Forchetta from ${blocked}, where it is`, how: 'install Forchetta with Homebrew, or move its folder out of ~/Desktop, ~/Documents and ~/Downloads' };
  return { ...feature, on: false, why: 'off: the app or the CLI start the daemon when they need it', how: 'forchetta daemon keepalive on', action: 'on' };
}

export function optionalFeatures(inputs: SystemInputs, platform: Platform | undefined = PLATFORM): OptionalFeature[] {
  const features: OptionalFeature[] = [
    ...arricurdaiFeatures(inputs),
    haikuFeature(inputs),
    keepaliveFeature(existsSync(launchAgentFile()), protectedFolder()),
  ];
  // launchd keeps the daemon alive, and only a Mac has it.
  return platform === 'macos' ? features : features.filter((feature) => feature.id !== 'keepalive');
}

export const editableSettings = (config: Config, platform: Platform | undefined = PLATFORM): EditableSettings => ({
  guard: { ...config.guard },
  stallMin: config.stallMin,
  endedRetentionMin: config.endedRetentionMin,
  contextSoon: config.context.soon,
  contextWrap: config.context.wrap,
  autoRestart: config.restarts.auto,
  checkUpdates: config.updates.check,
  replace: config.panes.replace,
  hotkey: config.hotkey,
  port: config.port,
  // Not in the file: the LaunchAgent, or the shortcut in the Startup folder, is there or not.
  ...(platform === 'macos' ? { openAtLogin: opensAtLogin() } : platform === 'windows' ? { openAtLogin: opensAtSignIn() } : {}),
});

export function systemInfo(inputs: SystemInputs): SystemInfo {
  return {
    version: VERSION,
    ...(PLATFORM ? { platform: PLATFORM } : {}),
    ...(opensLinks() ? { opensLinks: true } : {}),
    protocol: PROTOCOL,
    checks: setupChecks(inputs),
    features: optionalFeatures(inputs),
    claude: { ...(inputs.claudeVersion ? { installed: inputs.claudeVersion } : {}), tested: TESTED_CLAUDE, ...(newerThanTested(inputs.claudeVersion) ? { newer: newerThanTested(inputs.claudeVersion) } : {}) },
    settings: editableSettings(inputs.config),
    varDir: tilde(paths.varDir),
    logFile: tilde(paths.log),
  };
}
