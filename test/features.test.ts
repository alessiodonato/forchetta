import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanKey, forgetKey, keyOf, savedKey, saveKey } from '../src/daemon/anthropic-key.ts';
import { cleanFeatureRequest, type FeatureHands, type FeatureResult, setFeature } from '../src/daemon/features.ts';
import { optionalFeatures, type SystemInputs } from '../src/daemon/system.ts';
import { DEFAULT_CONFIG, loadConfig } from '../src/shared/config.ts';
import type { ServerMessage } from '../src/daemon/hub.ts';
import type { FeatureRequest } from '../src/shared/system.ts';
import { NOT_SENT, Store } from '../src/ui/store.ts';
import { tempDir } from './helpers.ts';

// The optional features turned on and off from Settings: the requests of the page, what each button does in the
// daemon, and how Settings shows each feature.

const temp = tempDir('features');
afterAll(() => temp.cleanup());

const KEY = `sk-ant-api03-${'k'.repeat(40)}`;
const OTHER = `sk-ant-api03-${'o'.repeat(40)}`;

describe('the key of the Haiku summaries', () => {
  it('is one word of the length of a key', () => {
    expect(cleanKey(`  ${KEY}\n`)).toEqual({ key: KEY });
    expect(cleanKey('')).toEqual({ error: 'the key is empty' });
    expect(cleanKey(undefined)).toEqual({ error: 'the key is empty' });
    expect(cleanKey('sk-ant two words here and more')).toMatchObject({ error: expect.stringContaining('one word') });
    expect(cleanKey('short')).toMatchObject({ error: expect.stringContaining('one word') });
  });

  it('is saved readable only by you, with no copy left, and forgotten', () => {
    const file = join(temp.dir, 'save', 'anthropic-key');
    expect(savedKey(file)).toBeUndefined();
    saveKey(KEY, file);
    expect(savedKey(file)).toBe(KEY);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    saveKey(OTHER, file);
    expect(savedKey(file)).toBe(OTHER);
    // No temporary file and no backup next to it.
    expect(readdirSync(join(temp.dir, 'save'))).toEqual(['anthropic-key']);
    expect(forgetKey(file)).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(forgetKey(file)).toBe(false);
  });

  it('comes from Settings first, and else from the environment of the daemon', () => {
    const file = join(temp.dir, 'which', 'anthropic-key');
    expect(keyOf({}, file)).toBeUndefined();
    expect(keyOf({ FORCHETTA_ANTHROPIC_API_KEY: ` ${OTHER} ` }, file)).toEqual({ key: OTHER, from: 'environment' });
    saveKey(KEY, file);
    expect(keyOf({ FORCHETTA_ANTHROPIC_API_KEY: OTHER }, file)).toEqual({ key: KEY, from: 'saved' });
    // An empty file is no key.
    writeFileSync(file, '\n');
    expect(keyOf({}, file)).toBeUndefined();
  });
});

describe('a button of an optional feature, as the page sends it', () => {
  it('is checked', () => {
    expect(cleanFeatureRequest({ id: 'haiku', on: true })).toEqual({ request: { id: 'haiku', on: true } });
    expect(cleanFeatureRequest({ id: 'haiku', on: true, key: ` ${KEY} ` })).toEqual({ request: { id: 'haiku', on: true, key: KEY } });
    expect(cleanFeatureRequest({ id: 'haiku', on: false, forgetKey: true })).toEqual({ request: { id: 'haiku', on: false, forgetKey: true } });
    expect(cleanFeatureRequest(undefined)).toEqual({ error: 'no feature' });
    expect(cleanFeatureRequest({ id: 'telemetry', on: true })).toMatchObject({ error: expect.stringContaining('not an optional feature') });
    expect(cleanFeatureRequest({ id: 'haiku', on: 'yes' })).toMatchObject({ error: expect.stringContaining('on or off') });
    expect(cleanFeatureRequest({ id: 'haiku', on: true, key: 'x y' })).toMatchObject({ error: expect.stringContaining('not an API key') });
    // A key goes only with Haiku turned on; forgetting it only with Haiku turned off.
    expect(cleanFeatureRequest({ id: 'keepalive', on: true, key: KEY })).toMatchObject({ error: expect.stringContaining('only turns on') });
    expect(cleanFeatureRequest({ id: 'haiku', on: false, key: KEY })).toMatchObject({ error: expect.stringContaining('only turns on') });
    expect(cleanFeatureRequest({ id: 'haiku', on: true, forgetKey: true })).toMatchObject({ error: expect.stringContaining('forgotten') });
  });
});

/** The hands of a daemon, which write down what they were asked to do. */
function hands(start: FeatureResult = { ok: true }, saved?: string, env?: string) {
  const done: string[] = [];
  let key = saved;
  const given: FeatureHands = {
    haiku: {
      key: () => key ?? env,
      saveKey: (typed) => {
        key = typed;
        done.push(`save ${typed === KEY ? 'KEY' : typed}`);
      },
      forgetKey: () => {
        key = undefined;
        done.push('forget');
      },
      want: (on) => done.push(`want ${on}`),
      start: async (used) => {
        done.push(`start ${used === KEY ? 'KEY' : used === OTHER ? 'OTHER' : used}`);
        return start;
      },
      stop: () => done.push('stop'),
    },
    log: () => {},
  };
  return { given, done };
}

const turn = (request: FeatureRequest, at: ReturnType<typeof hands>) => setFeature(request, at.given);

describe('the button of the Haiku summaries', () => {
  it('turns them on with the key typed, saved first, and says so in the configuration once they started', async () => {
    const at = hands();
    expect(await turn({ id: 'haiku', on: true, key: KEY }, at)).toEqual({ ok: true });
    expect(at.done).toEqual(['save KEY', 'start KEY', 'want true']);
  });

  it('turns them on with the key there is, saved or in the environment', async () => {
    const saved = hands({ ok: true }, KEY);
    expect(await turn({ id: 'haiku', on: true }, saved)).toEqual({ ok: true });
    expect(saved.done).toEqual(['start KEY', 'want true']);
    const fromEnv = hands({ ok: true }, undefined, OTHER);
    expect(await turn({ id: 'haiku', on: true }, fromEnv)).toEqual({ ok: true });
    expect(fromEnv.done).toEqual(['start OTHER', 'want true']);
  });

  it('asks for a key when there is none, and changes nothing', async () => {
    const at = hands();
    expect(await turn({ id: 'haiku', on: true }, at)).toEqual({ ok: false, error: expect.stringContaining('API key') });
    expect(at.done).toEqual([]);
  });

  it('leaves the configuration as it was when they did not start', async () => {
    const at = hands({ ok: false, error: 'the summaries did not start: no SDK' });
    expect(await turn({ id: 'haiku', on: true, key: KEY }, at)).toEqual({ ok: false, error: 'the summaries did not start: no SDK' });
    expect(at.done).toEqual(['save KEY', 'start KEY']);
  });

  it('says so when the key cannot be saved', async () => {
    const at = hands();
    at.given.haiku.saveKey = () => {
      throw new Error('EACCES');
    };
    expect(await turn({ id: 'haiku', on: true, key: KEY }, at)).toEqual({ ok: false, error: 'the key was not saved: EACCES' });
    expect(at.done).toEqual([]);
  });

  it('turns them off at once, and forgets the key only when asked', async () => {
    const off = hands({ ok: true }, KEY);
    expect(await turn({ id: 'haiku', on: false }, off)).toEqual({ ok: true });
    expect(off.done).toEqual(['stop', 'want false']);
    const forgot = hands({ ok: true }, KEY);
    expect(await turn({ id: 'haiku', on: false, forgetKey: true }, forgot)).toEqual({ ok: true });
    expect(forgot.done).toEqual(['stop', 'want false', 'forget']);
  });
});

describe('the Haiku summaries in Settings', () => {
  const inputs = (extra: Partial<SystemInputs> = {}): SystemInputs => ({ config: DEFAULT_CONFIG, notesSupported: false, haikuOn: false, socket: true, hookSeen: false, sessions: 0, settingsText: '{}', ...extra });
  const haiku = (extra: Partial<SystemInputs> = {}) => optionalFeatures(inputs(extra), 'macos').find((feature) => feature.id === 'haiku');

  it('on: the button turns them off', () => {
    expect(haiku({ haikuOn: true, haiku: { wanted: true, key: 'saved', saved: true } })).toMatchObject({ on: true, action: 'off', keySaved: true });
    expect(haiku({ haikuOn: true, haiku: { wanted: true, key: 'environment', saved: false } })).not.toHaveProperty('keySaved');
  });

  it('off with no key: the button asks for one', () => {
    const off = haiku();
    expect(off).toMatchObject({ on: false, action: 'on', needsKey: true, why: 'off: the line of each box comes from its events' });
    expect(off?.how).toContain('Settings');
    expect(haiku({ haiku: { wanted: true, saved: false } })).toMatchObject({ needsKey: true, why: 'off: there is no key for the Anthropic API' });
  });

  it('off with a key: the button turns them on with it, unless the API refused it', () => {
    expect(haiku({ haiku: { wanted: false, key: 'saved', saved: true } })).toMatchObject({ action: 'on', keySaved: true });
    expect(haiku({ haiku: { wanted: false, key: 'saved', saved: true } })).not.toHaveProperty('needsKey');
    expect(haiku({ haiku: { wanted: true, key: 'environment', saved: false, refused: true } })).toMatchObject({ action: 'on', needsKey: true, why: 'off: the Anthropic API refused the key' });
  });
});

describe('the button in the page', () => {
  const hello: ServerMessage = { type: 'hello', now: 1_800_000_000_000, agents: [], settings: { replace: 'lru', arricurdaiNotes: false } };

  it('waits for the daemon, and keeps which feature it was and how it went, never the key', () => {
    const store = new Store();
    store.apply(hello);
    const sent: unknown[] = [];
    store.send = (message) => (sent.push(message), true);
    store.setFeature({ id: 'haiku', on: true, key: KEY });
    expect(sent).toEqual([{ type: 'setFeature', feature: { id: 'haiku', on: true, key: KEY } }]);
    expect(store.state.featureSet).toEqual({ id: 'haiku', on: true, busy: true, at: expect.any(Number) });
    expect(JSON.stringify(store.state)).not.toContain(KEY);
    store.apply({ type: 'featureSet', now: 1_800_000_000_000, ok: false, error: 'the key was not saved: EACCES' });
    expect(store.state.featureSet).toEqual({ id: 'haiku', on: true, busy: false, ok: false, error: 'the key was not saved: EACCES', at: expect.any(Number) });
  });

  it('says "not sent" at once when the daemon is not there', async () => {
    const store = new Store();
    store.apply(hello);
    store.send = () => (store.notSent(), false);
    store.setFeature({ id: 'haiku', on: false });
    await Promise.resolve();
    expect(store.state.featureSet).toMatchObject({ busy: false, ok: false, error: NOT_SENT });
  });
});

describe('the buttons of arricurdAI and of its note', () => {
  it('are on in the configuration unless turned off', () => {
    const file = join(temp.dir, 'config.json');
    writeFileSync(file, '{}');
    expect(loadConfig(file).features).toEqual({ arricurdai: true, clearNote: true });
    writeFileSync(file, JSON.stringify({ features: { arricurdai: false, clearNote: 'no' } }));
    expect(loadConfig(file).features).toEqual({ arricurdai: false, clearNote: true });
    expect(DEFAULT_CONFIG.features).toEqual({ arricurdai: true, clearNote: true });
  });

  const arricurdai = (options: { found?: boolean; on?: boolean; notes?: boolean } = {}) => {
    const done: string[] = [];
    let on = options.on ?? true;
    const given: FeatureHands = {
      ...hands().given,
      arricurdai: {
        found: options.found ?? true,
        on: () => on,
        notesSupported: () => options.notes ?? true,
        set: async (value) => {
          on = value;
          done.push(`arricurdai ${value}`);
        },
        setNote: (value) => done.push(`note ${value}`),
      },
    };
    return { given, done };
  };

  it('turn arricurdAI off and on, once it is installed', async () => {
    const at = arricurdai();
    expect(await setFeature({ id: 'arricurdai', on: false }, at.given)).toEqual({ ok: true });
    expect(await setFeature({ id: 'arricurdai', on: true }, at.given)).toEqual({ ok: true });
    expect(at.done).toEqual(['arricurdai false', 'arricurdai true']);
    const missing = arricurdai({ found: false });
    expect(await setFeature({ id: 'arricurdai', on: true }, missing.given)).toEqual({ ok: false, error: expect.stringContaining('not installed') });
    expect(await setFeature({ id: 'notes', on: true }, missing.given)).toEqual({ ok: false, error: expect.stringContaining('not installed') });
    expect(missing.done).toEqual([]);
  });

  it('turn the note off and on while arricurdAI is on and has it', async () => {
    const at = arricurdai();
    expect(await setFeature({ id: 'notes', on: false }, at.given)).toEqual({ ok: true });
    expect(await setFeature({ id: 'notes', on: true }, at.given)).toEqual({ ok: true });
    expect(at.done).toEqual(['note false', 'note true']);
    const off = arricurdai({ on: false });
    expect(await setFeature({ id: 'notes', on: true }, off.given)).toEqual({ ok: false, error: expect.stringContaining('turn it on first') });
    const old = arricurdai({ notes: false });
    expect(await setFeature({ id: 'notes', on: true }, old.given)).toEqual({ ok: false, error: expect.stringContaining('0.5.0') });
    // Turning it off needs no check.
    expect(await setFeature({ id: 'notes', on: false }, old.given)).toEqual({ ok: true });
    expect([...off.done, ...old.done]).toEqual(['note false']);
  });

  const inputs = (features: { arricurdai: boolean; clearNote: boolean }, extra: Partial<SystemInputs> = {}): SystemInputs => ({
    config: { ...DEFAULT_CONFIG, features },
    arricurdai: ['/usr/local/bin/arricurdai'],
    notesSupported: true,
    haikuOn: false,
    socket: true,
    hookSeen: false,
    sessions: 0,
    settingsText: '{}',
    ...extra,
  });
  const shown = (given: SystemInputs) => Object.fromEntries(optionalFeatures(given, 'macos').filter((feature) => feature.id === 'arricurdai' || feature.id === 'notes').map((feature) => [feature.id, feature]));

  it('in Settings: on with a button that turns them off', () => {
    const both = shown(inputs({ arricurdai: true, clearNote: true }));
    expect(both.arricurdai).toMatchObject({ on: true, action: 'off' });
    expect(both.notes).toMatchObject({ on: true, action: 'off', why: 'the new conversation gets a note on the old one' });
  });

  it('in Settings: turned off, with a button that turns them on again; the note off with arricurdAI', () => {
    const noNote = shown(inputs({ arricurdai: true, clearNote: false }));
    expect(noNote.notes).toMatchObject({ on: false, action: 'on', why: expect.stringContaining('turned off in Settings') });
    const none = shown(inputs({ arricurdai: false, clearNote: true }));
    expect(none.arricurdai).toMatchObject({ on: false, action: 'on', why: expect.stringContaining('turned off in Settings') });
    expect(none.notes).toMatchObject({ on: false, why: 'off with arricurdAI', how: 'turn arricurdAI on, above' });
    expect(none.notes).not.toHaveProperty('action');
  });

  it('in Settings: no button where arricurdAI is not installed, or has no note', () => {
    const missing = shown(inputs({ arricurdai: true, clearNote: true }, { arricurdai: undefined, notesSupported: false }));
    expect(missing.arricurdai).toMatchObject({ on: false, how: expect.stringContaining('install arricurdAI') });
    expect(missing.arricurdai).not.toHaveProperty('action');
    expect(missing.notes).not.toHaveProperty('action');
    const old = shown(inputs({ arricurdai: true, clearNote: true }, { notesSupported: false }));
    expect(old.notes).toMatchObject({ on: false, why: 'needs arricurdAI 0.5.0 or later' });
    expect(old.notes).not.toHaveProperty('action');
  });

  it('in the page: the settings the daemon sends again take the place of the old ones, and the cost of today can go', () => {
    const store = new Store();
    store.apply({ type: 'hello', now: 1, agents: [], settings: { replace: 'lru', arricurdaiNotes: true }, today: { usd: 1.2 } as never });
    store.apply({ type: 'settings', now: 2, settings: { replace: 'lru', arricurdaiNotes: false } });
    expect(store.state.settings).toEqual({ replace: 'lru', arricurdaiNotes: false });
    store.apply({ type: 'today', now: 3 });
    expect(store.state.today).toBeUndefined();
  });
});
