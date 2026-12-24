import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { logProblems, redact } from '../src/cli/doctor.ts';
import { launchAgentPlist } from '../src/daemon/launch-agent.ts';
import { LogFile, logLine } from '../src/daemon/log.ts';
import { appOfThisForchetta, openAgentFile, openAgentPlist, opensAtLogin, setOpensAtLogin } from '../src/daemon/open-at-login.ts';
import { opensAtSignIn, setOpensAtSignIn, signInShortcut, startMenuShortcut } from '../src/daemon/sign-in.ts';
import { editableSettings, optionalFeatures, setupChecks, type SystemInputs } from '../src/daemon/system.ts';
import { DEFAULT_CONFIG } from '../src/shared/config.ts';
import { hookTargets } from '../src/shared/hook-targets.ts';
import { withForchettaHooks } from '../src/shared/settings.ts';
import { cleanSettings, compareVersions, needsRestart, newerThanTested, TESTED_CLAUDE } from '../src/shared/system.ts';
import { tempDir } from './helpers.ts';

// What tells whether Forchetta is in place: the log of the daemon, `forchetta doctor`, the checklist of the first
// start, the version of Claude Code against the one tested, the settings of the app, the LaunchAgent.

const temp = tempDir('diagnostics');
afterAll(() => temp.cleanup());

describe('the log of the daemon', () => {
  it('has the time and the level of each line, and starts a new file past its size, keeping three', () => {
    expect(logLine('warn', 'socket of the hooks: gone', new Date('2026-11-20T08:00:00Z'))).toBe('2026-11-20T08:00:00.000Z WARN  socket of the hooks: gone\n');
    const file = join(temp.dir, 'daemon.log');
    const log = new LogFile(file, { maxBytes: 200, keep: 3 });
    for (let n = 0; n < 40; n++) log.write('info', `line ${n} ${'x'.repeat(20)}`);
    log.write('info', 'line 40');
    log.close();
    expect(existsSync(`${file}.1`)).toBe(true);
    expect(existsSync(`${file}.3`)).toBe(true);
    expect(existsSync(`${file}.4`)).toBe(false);
    expect(readFileSync(file, 'utf8')).toMatch(/INFO {2}line \d+/);
  });

  it('doctor shows the warnings and errors of the last day', () => {
    const now = Date.parse('2026-11-20T10:00:00Z');
    const text = [
      '2026-11-18T10:00:00.000Z WARN  too old',
      '2026-11-20T09:00:00.000Z INFO  daemon 0.9.14 listening',
      '2026-11-20T09:10:00.000Z WARN  claude agents --json failed: timeout',
      '2026-11-20T09:20:00.000Z ERROR guard: boom',
      'a line from before the levels',
    ].join('\n');
    expect(logProblems(text, now)).toEqual(['2026-11-20T09:10:00.000Z WARN  claude agents --json failed: timeout', '2026-11-20T09:20:00.000Z ERROR guard: boom']);
  });
});

describe('the bundle of doctor', () => {
  it('has no home, user name, e-mail, token or names of projects', () => {
    const text = 'command sent to shop-api (/Users/dev/code/shop-api) by dev, mail dev@example.com, token 0123456789abcdef0123456789abcdef, key sk-ant-api03-abc_DEF';
    const out = redact(text, ['shop-api', 'x'], '/Users/dev', 'dev');
    expect(out).toBe('command sent to name-1 (~/code/name-1) by <user>, mail <email>, token <token>, key <key>');
  });
});

describe('Claude Code against the version tested', () => {
  it('a newer minor version is said; a newer patch only noted', () => {
    expect(compareVersions('2.1.322', '2.1.40')).toBeGreaterThan(0);
    expect(compareVersions('2.1.322 (Claude Code)', '2.1.322')).toBe(0);
    expect(newerThanTested('2.2.0', '2.1.322')).toBe('minor');
    expect(newerThanTested('3.0.1', '2.1.322')).toBe('minor');
    expect(newerThanTested('2.1.400', '2.1.322')).toBe('patch');
    expect(newerThanTested('2.1.322', '2.1.322')).toBeUndefined();
    expect(newerThanTested('2.0.9', '2.1.322')).toBeUndefined();
    expect(newerThanTested(undefined)).toBeUndefined();
    expect(TESTED_CLAUDE).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe('the settings of the app', () => {
  const good = { guard: { files: true, git: false, notes: true, servers: true }, stallMin: 10, endedRetentionMin: 10, contextSoon: 35, contextWrap: 70, autoRestart: true, checkUpdates: true, replace: 'lru', hotkey: 'Ctrl+Alt+F', port: 47821 };
  it('are checked, and say what takes effect only after a restart', () => {
    const checked = cleanSettings(good);
    expect(checked).toEqual({ settings: { ...good, hotkey: 'ctrl+alt+f' } });
    // The Haiku summaries have their own button now: a page of an older Forchetta that still sends them changes nothing.
    expect(cleanSettings({ ...good, haiku: true })).toEqual(checked);
    // A page of an older Forchetta does not know it: off.
    expect(cleanSettings({ ...good, autoRestart: undefined })).toMatchObject({ settings: { autoRestart: false } });
    expect(cleanSettings({ ...good, hotkey: '' })).toMatchObject({ settings: { hotkey: '' } });
    expect(cleanSettings({ ...good, hotkey: 'f' })).toMatchObject({ error: expect.stringContaining('ctrl+alt+f') });
    expect(cleanSettings({ ...good, stallMin: 0 })).toMatchObject({ error: expect.stringContaining('stuck after') });
    expect(cleanSettings({ ...good, port: 80 })).toMatchObject({ error: expect.stringContaining('port') });
    if (!('settings' in checked)) throw new Error('not valid');
    expect(needsRestart(checked.settings, { ...checked.settings, port: 47900, guard: { ...checked.settings.guard, git: true } })).toEqual(['the port']);
  });
  it('open Forchetta at login only where the daemon says so', () => {
    expect(cleanSettings({ ...good, openAtLogin: true })).toMatchObject({ settings: { openAtLogin: true } });
    const odd = cleanSettings({ ...good, openAtLogin: 'yes' });
    expect('settings' in odd && 'openAtLogin' in odd.settings).toBe(false);
    expect(editableSettings(DEFAULT_CONFIG, 'linux')).not.toHaveProperty('openAtLogin');
    expect(editableSettings(DEFAULT_CONFIG, 'wsl')).not.toHaveProperty('openAtLogin');
    expect(editableSettings(DEFAULT_CONFIG, 'macos')).toHaveProperty('openAtLogin', expect.any(Boolean));
    expect(editableSettings(DEFAULT_CONFIG, 'windows')).toHaveProperty('openAtLogin', expect.any(Boolean));
  });
});

describe('Forchetta opened at login', () => {
  it('a LaunchAgent opens the app of this Forchetta, and goes away when unticked', () => {
    const home = join(temp.dir, 'home');
    const root = join(temp.dir, 'my forchetta');
    const app = join(home, 'Applications', 'Forchetta.app');
    mkdirSync(join(app, 'Contents'), { recursive: true });
    writeFileSync(join(app, 'Contents', 'Info.plist'), `<plist><dict><key>ForchettaRoot</key>\n  <string>${root}</string></dict></plist>`);
    expect(appOfThisForchetta(home, root)).toBe(app);
    expect(appOfThisForchetta(home, join(temp.dir, 'another forchetta'))).toBeUndefined();
    expect(setOpensAtLogin(true, home, () => undefined)).toMatchObject({ ok: false, error: expect.stringContaining('forchetta setup') });
    expect(opensAtLogin(home)).toBe(false);
    expect(setOpensAtLogin(true, home, () => app)).toEqual({ ok: true });
    expect(readFileSync(openAgentFile(home), 'utf8')).toBe(openAgentPlist(app));
    expect(opensAtLogin(home)).toBe(true);
    expect(setOpensAtLogin(false, home)).toEqual({ ok: true });
    expect(opensAtLogin(home)).toBe(false);
    expect(setOpensAtLogin(false, home)).toEqual({ ok: true });
  });
  it('opens it with open, once, and macOS names it Forchetta', () => {
    const plist = openAgentPlist('/Users/dev/Applications/Forchetta & co.app');
    expect(plist).toContain('<string>/usr/bin/open</string>');
    expect(plist).toContain('<string>/Users/dev/Applications/Forchetta &amp; co.app</string>');
    expect(plist).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    expect(plist).not.toContain('KeepAlive');
    expect(plist).toContain('<string>local.forchetta.app</string>');
  });
});

describe('Forchetta opened at the sign-in to Windows', () => {
  const env = (): NodeJS.ProcessEnv => ({ APPDATA: join(temp.dir, 'Roaming') });
  const programs = (): string => join(temp.dir, 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  it('copies the shortcut of the Start menu into the Startup folder, and takes it away', () => {
    const forgotten: string[] = [];
    const forget = (): void => void forgotten.push('Forchetta.lnk');
    expect(setOpensAtSignIn(true, env(), forget)).toMatchObject({ ok: false, error: expect.stringContaining('Start menu') });
    expect(opensAtSignIn(env())).toBe(false);
    mkdirSync(programs(), { recursive: true });
    writeFileSync(startMenuShortcut(env()), 'the shortcut');
    expect(setOpensAtSignIn(true, env(), forget)).toEqual({ ok: true });
    expect(signInShortcut(env())).toBe(join(programs(), 'Startup', 'Forchetta.lnk'));
    expect(readFileSync(signInShortcut(env()), 'utf8')).toBe('the shortcut');
    expect(opensAtSignIn(env())).toBe(true);
    // Turned off in Settings → Apps → Startup before: forgotten, so that it opens again.
    expect(forgotten).toEqual(['Forchetta.lnk']);
    expect(setOpensAtSignIn(false, env(), forget)).toEqual({ ok: true });
    expect(opensAtSignIn(env())).toBe(false);
    expect(existsSync(startMenuShortcut(env()))).toBe(true);
    expect(setOpensAtSignIn(false, env(), forget)).toEqual({ ok: true });
  });
});

describe('the checklist of the first start', () => {
  const inputs = (extra: Partial<SystemInputs> = {}): SystemInputs => ({
    config: DEFAULT_CONFIG,
    tmux: '/usr/local/bin/tmux',
    claude: '/usr/local/bin/claude',
    claudeVersion: '2.1.322',
    notesSupported: false,
    haikuOn: false,
    socket: true,
    hookSeen: false,
    sessions: 0,
    settingsText: '{}',
    ...extra,
  });
  it('says what is missing and how to fix it', () => {
    const checks = setupChecks(inputs({ tmux: undefined }), 'macos');
    expect(checks.find((check) => check.id === 'hooks')).toMatchObject({ ok: false, fix: 'forchetta hooks install' });
    expect(checks.find((check) => check.id === 'tmux')).toMatchObject({ ok: false, fix: 'brew install tmux' });
    expect(checks.find((check) => check.id === 'claude')).toMatchObject({ ok: true, detail: expect.stringContaining('2.1.322') });
    expect(checks.find((check) => check.id === 'events')).toMatchObject({ ok: true, detail: 'no session yet' });
    expect(setupChecks(inputs({ sessions: 2 })).find((check) => check.id === 'events')).toMatchObject({ ok: false });
    expect(setupChecks(inputs({ settingsText: '{ nope' })).find((check) => check.id === 'hooks')).toMatchObject({ ok: false, detail: expect.stringContaining('not valid JSON') });
  });
  it('hooks in place but turned off by disableAllHooks are not fine, and installing them again is not the way', () => {
    const installed = { ...withForchettaHooks({}, hookTargets(DEFAULT_CONFIG)).settings, statusLine: { type: 'command', command: '/x/Forchetta/bin/forchetta-statusline 47821' } };
    const check = (id: string, extra: Record<string, unknown>) =>
      setupChecks(inputs({ settingsText: JSON.stringify({ ...installed, ...extra }), sessions: 2 }), 'macos', () => true).find((candidate) => candidate.id === id);
    expect(check('hooks', {})).toMatchObject({ ok: true });
    expect(check('statusline', {})).toMatchObject({ ok: true });
    expect(check('hooks', { disableAllHooks: false })).toMatchObject({ ok: true });
    const off = check('hooks', { disableAllHooks: true });
    expect(off).toMatchObject({ ok: false, detail: expect.stringContaining('"disableAllHooks": true') });
    expect(off?.fix).toBeUndefined();
    expect(check('statusline', { disableAllHooks: true })).toMatchObject({ ok: false });
    expect(check('events', { disableAllHooks: true })).toMatchObject({ ok: false, detail: 'none: the hooks are turned off' });
    // Not installed at all: that comes first, with its command.
    expect(setupChecks(inputs({ settingsText: '{"disableAllHooks":true}' })).find((candidate) => candidate.id === 'hooks')).toMatchObject({ ok: false, fix: 'forchetta hooks install' });
  });
  it('the optional features say why they are off and how to turn them on', () => {
    const features = optionalFeatures(inputs());
    expect(features.find((feature) => feature.id === 'arricurdai')).toMatchObject({ on: false, how: expect.any(String), link: expect.stringContaining('github.com') });
    expect(optionalFeatures(inputs({ arricurdai: ['arricurdai'], notesSupported: true })).filter((feature) => feature.on).map((feature) => feature.id)).toEqual(expect.arrayContaining(['arricurdai', 'notes']));
  });
});

describe('the LaunchAgent', () => {
  it('runs the daemon with node, again only when it stopped by mistake', () => {
    const plist = launchAgentPlist('/usr/local/bin/node', { PATH: '/usr/local/bin:/usr/bin', FORCHETTA_VAR: '/tmp/a&b' });
    expect(plist).toContain('<string>dev.forchetta.daemon</string>');
    expect(plist).toContain('<string>/usr/local/bin/node</string>');
    expect(plist).toMatch(/<key>SuccessfulExit<\/key>\s*<false\/>/);
    expect(plist).toContain('<string>/tmp/a&amp;b</string>');
  });
});
