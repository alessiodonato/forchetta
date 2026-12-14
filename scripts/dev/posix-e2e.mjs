// Forchetta on macOS and Linux from end to end: the real Claude Code (with a stand-in for its API, no account), the
// real daemon with its own tmux, its hooks and its sessions, in a home of its own. Run by the nightly workflow after
// `pnpm build`, and by hand: it takes nothing of yours (its home, its data folder, its port and its tmux are its own,
// the hooks go into its home only), and it removes what it made at the end (FORCHETTA_E2E_KEEP=1 keeps it).
//
//   node scripts/dev/posix-e2e.mjs [folder of Forchetta] [--report <file>]
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { argsOf, firstStart, makeHome, testEnv, tester, until } from './e2e-core.mjs';
import { fakeApi } from './fake-api.mjs';

const { folder, report } = argsOf(process.argv.slice(2), fileURLToPath(new URL('../..', import.meta.url)));
const source = resolve(folder);
const claude = process.env.CLAUDE_BIN ?? spawnSync('/bin/sh', ['-c', 'command -v claude'], { encoding: 'utf8' }).stdout.trim();
// Its data in the folder of Forchetta, under var/ (which git ignores), short: the socket of the hooks takes 103 bytes.
const varDir = join(source, 'var', `e2e-${process.pid}`);
mkdirSync(varDir, { recursive: true, mode: 0o700 });
// A port of its own: another Forchetta may run on this computer.
const port = await new Promise((done) => {
  const server = createServer();
  server.listen(0, '127.0.0.1', () => {
    const free = server.address().port;
    server.close(() => done(free));
  });
});
// And a fake arricurdAI, as the simulation has: the real one, if this computer has it, keeps its archive.
writeFileSync(join(varDir, 'config.json'), JSON.stringify({ port, arricurdai: [process.execPath, join(source, 'scripts', 'dev', 'fake-arricurdai.mjs')] }));
const { home, project } = makeHome();
const api = await fakeApi();
// Nothing of the terminal that runs this: an environment as `env -i` would give, plus what tmux and Claude Code need.
const base = Object.fromEntries(['PATH', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL'].filter((name) => process.env[name]).map((name) => [name, process.env[name]]));
const env = testEnv({ TERM: 'xterm-256color', LANG: 'en_US.UTF-8', ...base }, home, api, { FORCHETTA_VAR: varDir, PATH: `${join(source, 'bin')}:${claude ? dirname(claude) : ''}:${process.env.PATH}` });
const settingsFile = firstStart(home, project);
const t = tester({ platform: process.platform === 'darwin' ? 'macos' : 'linux', claude, home, project, root: source, env, varDir, api, report });
t.cleanups.push(() => {
  // The sessions of the test, in its own tmux; then its folders, and only those. Claude Code may still be writing its
  // files for a moment after its tmux goes: the removal tries again.
  spawnSync('tmux', ['-S', join(varDir, 'tmux.sock'), 'kill-server'], { stdio: 'ignore' });
  if (process.env.FORCHETTA_E2E_KEEP) return console.log(`     kept: ${varDir} and ${home}`);
  spawnSync('/bin/sleep', ['2']);
  const remove = (path) => rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  if (basename(dirname(varDir)) === 'var' && basename(varDir).startsWith('e2e-')) remove(varDir);
  if (basename(dirname(home)).startsWith('fk e2e-')) remove(dirname(home));
});
t.cleanups.push(() => api.close());

// ── the key, before anything else: the fake API, never an account of this computer ──────────────────────────
if (!(await t.keyChecks())) t.finish();

// ── the hooks, in the home of the test ───────────────────────────────────────────────────────────────────────
const installed = t.forchetta('hooks', 'install', '--yes');
t.check('hooks install', installed.status === 0, installed.status === 0 ? '' : installed.stdout + installed.stderr);
const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
const stops = (settings.hooks?.Stop ?? []).flatMap((group) => group.hooks ?? []);
t.check('the hooks of the guard and of the permissions', Boolean(settings.hooks?.PreToolUse?.length && settings.hooks?.PermissionRequest?.length), JSON.stringify(Object.keys(settings.hooks ?? {})));
t.check('the hook that wakes a session, in the background', stops.some((hook) => hook.async === true && hook.asyncRewake === true && hook.timeout === 3600), JSON.stringify(stops));
t.check('the status line', Boolean(settings.statusLine?.command), settings.statusLine?.command);
t.check('hooks install again changes nothing', /already in/.test(t.forchetta('hooks', 'install', '--yes').stdout));
t.check('daemon start', t.forchetta('daemon', 'start').status === 0);
t.daemonInfo();
t.check('its own port', t.info.port === port, t.info.port);
t.check('the socket of the hooks', Boolean(await until(() => existsSync(join(varDir, 'hooks.sock')), 5000)));

// ── the rest, as on every platform ───────────────────────────────────────────────────────────────────────────
await t.servedChecks();
await t.pageChecks();
await t.sessionChecks();
await t.scheduledChecks();
await t.guardChecks();
await t.patchChecks();
await t.daemonChecks();
await t.endChecks(settingsFile);
t.finish();
