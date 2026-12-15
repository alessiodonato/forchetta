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

export type FeatureResult = { ok: true } | { ok: false; error: string };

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
  log: (message: string, level?: 'info' | 'warn' | 'error') => void;
}

export async function setFeature(request: FeatureRequest, hands: FeatureHands): Promise<FeatureResult> {
  if (request.id === 'haiku') return setHaiku(request, hands);
  return { ok: false, error: 'Forchetta cannot turn this on or off from Settings' };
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
