// Forchetta on Windows from end to end, with no WSL: the real Claude Code (with a stand-in for its API, no account), the
// real daemon, hooks and hosts of the sessions, in a home of its own. Run by CI after `pnpm build`, on Windows only;
// what every platform checks is in e2e-core.mjs, and this adds what is of Windows:
//
//   node scripts/dev/windows-e2e.mjs [folder of Forchetta] [--report <file>]
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { argsOf, firstStart, makeHome, plain, shows, sleep, testEnv, tester, until } from './e2e-core.mjs';
import { fakeApi } from './fake-api.mjs';

const { folder, report } = argsOf(process.argv.slice(2), fileURLToPath(new URL('../..', import.meta.url)));
const source = resolve(folder);
const claude = process.env.CLAUDE_BIN ?? spawnSync('where.exe', ['claude.exe'], { encoding: 'utf8' }).stdout.split(/\r?\n/)[0];
// A home with a space in its name, as many have.
const { home, project } = makeHome();
// As the installer puts it: outside git, next to its data.
const root = join(home, '.local', 'lib', 'forchetta');
for (const part of ['package.json', 'dist', 'bin']) cpSync(join(source, part), join(root, part), { recursive: true });
const pty = realpathSync(join(source, 'node_modules', 'node-pty'));
for (const part of ['package.json', 'lib', `prebuilds/win32-${process.arch}`]) cpSync(join(pty, part), join(root, 'node_modules', 'node-pty', part), { recursive: true });
const api = await fakeApi();
const settingsFile = firstStart(home, project);
const env = testEnv(process.env, home, api);
// The status line of a home with a space is the command of the installer, in the PATH.
env.Path = `${join(root, 'bin')};${claude ? resolve(claude, '..') : ''};${process.env.PATH}`;
delete env.PATH;
// A new version, as GitHub would say it: its installer is never run here (linux-archive.yml does).
const releases = join(home, 'releases.json');
writeFileSync(releases, JSON.stringify([{ tag_name: 'v99.0.0', draft: false, prerelease: true, assets: [{ name: 'install.ps1', browser_download_url: join(home, 'install.ps1') }] }]));
env.FORCHETTA_UPDATE_SOURCE = releases;
const varDir = join(home, '.local', 'share', 'forchetta');
const t = tester({ platform: 'windows', claude, home, project, root, env, varDir, api, report });
const { check, forchetta } = t;
await t.keyChecks();

// ── setup ────────────────────────────────────────────────────────────────────────────────────────────────────
const mine = readFileSync(settingsFile, 'utf8');
const unasked = forchetta('setup', '--no-restart');
check('setup with nobody to ask changes nothing, and its exit code says so', unasked.status === 2 && readFileSync(settingsFile, 'utf8') === mine && !/Ready/.test(unasked.stdout), `${unasked.status}: ${unasked.stdout}${unasked.stderr}`);
const setup = forchetta('setup', '--yes', '--no-restart');
check('setup', setup.status === 0, setup.status === 0 ? '' : setup.stdout + setup.stderr);
console.log(setup.stdout.split('\n').slice(0, 9).map((line) => `     ${line}`).join('\n'));
const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
check('the hooks start a program, with no shell', settings.hooks.PreToolUse?.some((group) => group.hooks[0]?.args?.[1] === 'guard' && group.matcher?.includes('PowerShell')), JSON.stringify(settings.hooks.PreToolUse?.at(-1)));
check('the status line', Boolean(settings.statusLine?.command), settings.statusLine?.command);
check('setup again changes nothing', /already in/.test(forchetta('setup', '--yes', '--no-restart').stdout));
check('its help has no app to build', !/--app-dir|--force|~\/Applications/.test(forchetta('setup', '--help').stdout));
// An update of Node.js took its folder away: the hooks are on nothing, and so is what the setup saved.
const gone = 'C:/gone/node-v24.20.0-win-x64/node.exe';
const configFile = join(varDir, 'config.json');
const config = JSON.parse(readFileSync(configFile, 'utf8'));
const running = settings.hooks.PreToolUse[0].hooks[0].command;
writeFileSync(configFile, JSON.stringify({ ...config, paths: { ...config.paths, node: gone } }));
const onHooks = (node) => ({ ...settings, hooks: Object.fromEntries(Object.entries(settings.hooks).map(([event, groups]) => [event, groups.map((group) => ({ ...group, hooks: group.hooks.map((hook) => ({ ...hook, command: node })) }))])) });
writeFileSync(settingsFile, JSON.stringify(onHooks(gone)));
check('doctor says that their Node.js is gone', /not there any more/.test(forchetta('doctor').stdout));
check('setup again puts the hooks on the one that runs', forchetta('setup', '--yes', '--no-restart').status === 0 && JSON.stringify(JSON.parse(readFileSync(settingsFile, 'utf8')).hooks) === JSON.stringify(onHooks(running).hooks), JSON.stringify(JSON.parse(readFileSync(settingsFile, 'utf8')).hooks.PreToolUse));
check('daemon start', forchetta('daemon', 'start').status === 0);
t.daemonInfo();
check('the pipe of the hooks', Boolean(await until(() => existsSync(join(varDir, 'hooks-pipe.json')), 5000)));
const acl = spawnSync('icacls', [varDir], { encoding: 'utf8' }).stdout;
check('the private folder is of no other user', !/Everyone|\\Users:|Authenticated Users/i.test(acl), acl.trim().split('\n').slice(0, 5).join(' | '));
const address = forchetta('open', '--print').stdout.trim();
check('open --print', /^http:\/\/127\.0\.0\.1:47821\/#open=/.test(address));

// ── the page ─────────────────────────────────────────────────────────────────────────────────────────────────
await t.servedChecks();
const trade = () => fetch(`${t.origin}/open`, { method: 'POST', headers: { origin: t.origin, 'content-type': 'application/json' }, body: JSON.stringify({ code: address.split('#open=')[1] }) });
const traded = await trade();
check('a code opens it once', traded.status === 200 && (await trade()).status === 403);
const hello = await t.pageChecks();

// Open at the sign-in to Windows: the shortcut of the Start menu, copied into the Startup folder of this home.
check('the settings have the box to open it at the sign-in, off', hello.system.settings.openAtLogin === false, JSON.stringify(hello.system.settings));
const saveSettings = async (patch) => {
  const from = t.messages.length;
  t.send({ type: 'saveSettings', settings: { ...hello.system.settings, ...patch } });
  return until(() => t.messages.slice(from).find((message) => message.type === 'settingsSaved'), 10_000);
};
const startMenu = join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
const refused = await saveSettings({ openAtLogin: true });
check('with no Forchetta in the Start menu, it says so', refused?.ok === false && /Start menu/.test(refused.error), JSON.stringify(refused));
mkdirSync(startMenu, { recursive: true });
writeFileSync(join(startMenu, 'Forchetta.lnk'), 'the shortcut of the installer');
const ticked = await saveSettings({ openAtLogin: true });
check('ticked, its shortcut goes into the Startup folder', ticked?.ok === true && existsSync(join(startMenu, 'Startup', 'Forchetta.lnk')), JSON.stringify(ticked));
check('and the settings say it', Boolean(await until(() => t.messages.findLast((message) => message.type === 'system')?.system.settings.openAtLogin === true, 5000)));
const unticked = await saveSettings({ openAtLogin: false });
check('unticked, it goes away', unticked?.ok === true && !existsSync(join(startMenu, 'Startup', 'Forchetta.lnk')), JSON.stringify(unticked));

// ── a session, its terminal, its permissions ─────────────────────────────────────────────────────────────────
await t.sessionChecks();
const a = t.a;

// ── a plain terminal in its folder ───────────────────────────────────────────────────────────────────────────
const kinds = hello.shells?.kinds.map((kind) => kind.id) ?? [];
check('PowerShell for the plain terminals', kinds[0] === 'powershell', JSON.stringify(hello.shells?.kinds));
for (const kind of kinds) {
  const from = t.messages.length;
  t.send({ type: 'openShell', agentId: a, kind });
  const opened = await until(() => t.messages.slice(from).find((message) => message.type === 'shellOpened'), 10_000);
  if (!check(`${kind}: a plain terminal opens`, opened?.ok, opened?.error)) continue;
  const id = opened.shell.id;
  const shell = { text: '', code: 0, socket: new WebSocket(`ws://127.0.0.1:${t.info.port}/term?token=${t.token}&shell=${id}&cols=110&rows=32`, { origin: t.origin }) };
  shell.socket.on('message', (data, binary) => {
    if (!binary) return;
    const text = data.toString('utf8');
    shell.text += text;
    // As the page does: which terminal it is, where the cursor is.
    if (text.includes('\x1b[c')) shell.socket.send(JSON.stringify({ type: 'input', data: '\x1b[?1;2c' }));
    if (text.includes('\x1b[6n')) shell.socket.send(JSON.stringify({ type: 'input', data: '\x1b[1;1R' }));
  });
  shell.socket.on('close', (code) => (shell.code = code));
  const keys = (data) => shell.socket.send(JSON.stringify({ type: 'input', data }));
  await until(() => plain(shell.text).trim().length > 2, 20_000);
  await sleep(2500);
  keys(kind === 'bash' ? 'echo fo""und-$((6*7)) "[$FORCHETTA_VAR$CLAUDECODE]"; pwd\r' : '"fo" + "und-" + (6*7) + " [" + $env:FORCHETTA_VAR + $env:CLAUDECODE + "]"; (Get-Location).Path\r');
  check(`${kind}: it is in the folder of the session, with nothing of Forchetta in its environment`, Boolean(await until(() => shows(shell, 'found-42 []') && shows(shell, 'my shop'), 20_000)), JSON.stringify(plain(shell.text).slice(-300)));
  check(`${kind}: it is not a session`, ![...t.agents.keys()].some((one) => one.startsWith('shell-')));
  keys('ping -n 60 127.0.0.1\r');
  await sleep(3000);
  t.send({ type: 'closeShell', id });
  const busy = await until(() => t.messages.find((message) => message.type === 'shellBusy' && message.id === id), 12_000);
  check(`${kind}: it says what runs before it closes`, /ping/i.test(busy?.running ?? ''), busy?.running);
  t.send({ type: 'closeShell', id, force: true });
  const pings = () => spawnSync('tasklist', ['/FI', 'IMAGENAME eq PING.EXE', '/NH'], { encoding: 'utf8' }).stdout.includes('PING');
  check(`${kind}: then it closes`, Boolean(await until(() => t.messages.find((message) => message.type === 'shellClosed' && message.id === id) && shell.code, 8000)), shell.code);
  check(`${kind}: with what ran in it`, Boolean(await until(() => !pings(), 8000)));
}
check('closing them leaves no error in the log', !/AttachConsole|conpty_console_list_agent/.test(readFileSync(join(varDir, 'daemon.log'), 'utf8')));

// ── the order of the boxes, the scheduled tasks, the guard, the patches ─────────────────────────────────────
await t.scheduledChecks();
await t.guardChecks();
await t.patchChecks();

// ── a new version, and the pages that are open during it ─────────────────────────────────────────────────────
const newer = await until(() => t.messages.filter((message) => message.type === 'updates').at(-1)?.updates.latest ?? hello.updates?.latest, 75_000);
check('the page says that there is a new version', newer === '99.0.0', newer);
// The installer is not there: it fails, says why, and this version goes on.
t.send({ type: 'update', action: 'install' });
const ownCode = 'ab'.repeat(16);
t.send({ type: 'handover', code: ownCode });
const runs = () => t.messages.filter((message) => message.type === 'updates').at(-1)?.updates.run;
check('an update that cannot be had says why', Boolean(await until(() => runs()?.state === 'failed', 60_000)), JSON.stringify(runs()));
check('and this version goes on', (await fetch(`${t.origin}/`)).status === 200);
check('the code of the page is kept by its hash only', existsSync(join(varDir, 'handover.json')) && !readFileSync(join(varDir, 'handover.json'), 'utf8').includes(ownCode));

// ── the daemon comes and goes: a page that was open gets in again ───────────────────────────────────────────
await t.daemonChecks({
  afterStart: async () => {
    const enter = async (code) => fetch(`http://127.0.0.1:${t.info.port}/open`, { method: 'POST', headers: { origin: t.origin, 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
    const back = await enter(ownCode);
    check('a page that was open gets in again with its code', back.status === 200 && (await back.json()).token === t.token, back.status);
    check('once', (await enter(ownCode)).status === 403);
    check('and what let it in is gone', !existsSync(join(varDir, 'handover.json')));
  },
});

// ── a session typed in a terminal, and the end ───────────────────────────────────────────────────────────────
await t.endChecks(settingsFile);
t.finish();
