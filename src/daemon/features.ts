import type { FeatureRequest, OptionalFeature } from '../shared/system.ts';
import { cleanKey } from './anthropic-key.ts';

// The buttons of the optional features in Settings (shared/system.ts, OptionalFeature.action): what each one does in
// the daemon that runs, with nothing to restart. The daemon (main.ts) lends its hands; the page gets the system again
// after each one, and sees there how it went.

const IDS: readonly OptionalFeature['id'][] = ['arricurdai', 'notes', 'haiku', 'keepalive'];

/** A request of the page, checked. */
export function cleanFeatureRequest(input: unknown): { request: FeatureRequest } | { error: string } {
  if (!input || typeof input !== 'object') return { error: 'no feature' };
  const raw = input as Record<string, unknown>;
  const id = IDS.find((candidate) => candidate === raw.id);
  if (!id) return { error: 'not an optional feature of Forchetta' };
  if (typeof raw.on !== 'boolean') return { error: 'a feature is turned on or off' };
  const request: FeatureRequest = { id, on: raw.on };
  if (raw.key !== undefined) {
    if (id !== 'haiku' || !raw.on) return { error: 'a key only turns on the Haiku summaries' };
    const checked = cleanKey(raw.key);
    if ('error' in checked) return checked;
    request.key = checked.key;
  }
  if (raw.forgetKey === true) {
    if (id !== 'haiku' || raw.on) return { error: 'only the key of the Haiku summaries is forgotten, as they are turned off' };
    request.forgetKey = true;
  }
  return { request };
}

/** restarting: the daemon hands over to another one (the daemon kept alive by macOS), and the page comes back to that. */
export type FeatureResult = { ok: true; restarting?: boolean } | { ok: false; error: string };

export interface FeatureHands {
  haiku: {
    /** The key to use: the one saved from Settings, else FORCHETTA_ANTHROPIC_API_KEY. */
    key: () => string | undefined;
    saveKey: (key: string) => void;
    forgetKey: () => void;
    /** "summaries.haiku" in var/config.json and in the configuration that runs. */
    want: (on: boolean) => void;
    start: (key: string) => Promise<FeatureResult>;
    stop: () => void;
  };
  arricurdai?: {
    /** arricurdAI was found when the daemon started. */
    found: boolean;
    /** "features.arricurdai" as it is now. */
    on: () => boolean;
    /** The arricurdAI installed has the note before /clear; false only once a check said so. */
    notesSupported: () => boolean;
    /** Saves "features.arricurdai" and starts or stops running arricurdAI (turned on, once it said whether it has the note). */
    set: (on: boolean) => Promise<void>;
    /** Saves "features.clearNote". */
    setNote: (on: boolean) => void;
  };
  /** Only on a Mac: the LaunchAgent of the daemon (daemon/launch-agent.ts). */
  keepalive?: {
    on: () => boolean;
    /** The folder macOS protects where this Forchetta is: launchd cannot start it from there. */
    blocked: () => string | undefined;
    /** Runs `forchetta daemon keepalive on|off`, which stops this daemon and starts the next one. */
    handOver: (on: boolean) => FeatureResult;
  };
  log: (message: string, level?: 'info' | 'warn' | 'error') => void;
}

export async function setFeature(request: FeatureRequest, hands: FeatureHands): Promise<FeatureResult> {
  if (request.id === 'haiku') return setHaiku(request, hands);
  if ((request.id === 'arricurdai' || request.id === 'notes') && hands.arricurdai) return await setArricurdai(request, hands.arricurdai, hands.log);
  if (request.id === 'keepalive' && hands.keepalive) {
    // Already as asked (a second window, a second click): nothing restarts.
    if (hands.keepalive.on() === request.on) return { ok: true };
    // Where macOS would not start it, the daemon is not even stopped.
    const blocked = request.on ? hands.keepalive.blocked() : undefined;
    if (blocked) return { ok: false, error: `macOS does not let launchd start Forchetta from ${blocked}, where it is: install it with Homebrew, or move its folder` };
    return hands.keepalive.handOver(request.on);
  }
  return { ok: false, error: 'Forchetta cannot turn this on or off from Settings' };
}

async function setArricurdai(request: FeatureRequest, arricurdai: NonNullable<FeatureHands['arricurdai']>, log: FeatureHands['log']): Promise<FeatureResult> {
  if (!arricurdai.found) return { ok: false, error: 'arricurdAI is not installed: install it, then restart the daemon' };
  if (request.id === 'arricurdai') {
    await arricurdai.set(request.on);
    log(`arricurdAI turned ${request.on ? 'on' : 'off'} from Settings`);
    return { ok: true };
  }
  if (!arricurdai.on()) return { ok: false, error: 'the note comes from arricurdAI: turn it on first' };
  if (request.on && !arricurdai.notesSupported()) return { ok: false, error: 'the note needs arricurdAI 0.5.0 or later' };
  arricurdai.setNote(request.on);
  log(`the note before /clear turned ${request.on ? 'on' : 'off'} from Settings`);
  return { ok: true };
}

async function setHaiku(request: FeatureRequest, hands: FeatureHands): Promise<FeatureResult> {
  const haiku = hands.haiku;
  if (!request.on) {
    haiku.stop();
    haiku.want(false);
    if (request.forgetKey) haiku.forgetKey();
    hands.log(`Haiku summaries turned off from Settings${request.forgetKey ? ', and the key saved there forgotten' : ''}`);
    return { ok: true };
  }
  try {
    if (request.key) haiku.saveKey(request.key);
  } catch (error) {
    return { ok: false, error: `the key was not saved: ${error instanceof Error ? error.message : String(error)}` };
  }
  const key = haiku.key();
  if (!key) return { ok: false, error: 'the summaries need an Anthropic API key: paste it here' };
  const started = await haiku.start(key);
  if (!started.ok) return started;
  haiku.want(true);
  hands.log('Haiku summaries turned on from Settings');
  return { ok: true };
}

/** What the daemon runs for the button of the daemon kept alive by macOS: the CLI, as you would in a terminal. */
export const keepaliveArgs = (cliJs: string, on: boolean): string[] => [cliJs, 'daemon', 'keepalive', on ? 'on' : 'off'];
