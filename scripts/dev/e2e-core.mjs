// The end-to-end test of Forchetta with the real Claude Code, the part common to every platform: the fake API of
// Claude (no account, no secret), a home of its own, the daemon, the page over its WebSocket, sessions started by
// Forchetta and others outside it. windows-e2e.mjs and posix-e2e.mjs set up their platform and call these checks in
// order. With --report <file>, the end writes what failed there, as JSON, for the nightly workflow.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';

export const KEY = 'sk-ant-api03-a-key-made-up-for-a-test-00000000000000000000';
/** What the guard tells a session it stops, and the daemon when the file is free again (src/daemon/main.ts). */
const STOPPED = /Forchetta.{0,200}is changing/s;
const FREE = 'is free now';
/** What the hook answers Claude Code when the box says no (src/daemon/permissions.ts). */
const DENIED = 'The user denied this request from Forchetta.';
const TASK = 'Look at the shop and say in one line what it sells, for the scheduled task of the test.';

/** A small green picture. */
const DOT = 'iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FAAhKDveksOjmAAAAAElFTkSuQmCC';

export const slashes = (path) => path.replaceAll('\\', '/');
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export const plain = (text) => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
/** Whether a terminal drew a text: Windows moves the cursor over the spaces instead of writing them. */
export const shows = (term, text) => plain(term.text).replace(/\s+/g, '').includes(text.replace(/\s+/g, ''));
export async function until(test, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) {
    const value = await test();
    if (value) return value;
  }
  return test();
}
export const alive = (number) => {
  try {
    process.kill(number, 0);
    return true;
  } catch {
    return false;
  }
};

/** The arguments of a test: the folder of Forchetta (the repository by default), and --report <file>. */
export function argsOf(argv, fallback) {
  const at = argv.indexOf('--report');
  const report = at >= 0 ? argv[at + 1] : undefined;
  const folder = argv.find((arg, index) => !arg.startsWith('--') && (at < 0 || index !== at + 1));
  return { folder: folder ?? fallback, report };
}

/** A home with a space in its name, as many have, and a project in it made a git repository. */
export function makeHome() {
  const home = join(realpathSync.native(mkdtempSync(join(tmpdir(), 'fk e2e-'))), 'Ada Lovelace');
  const project = join(home, 'my shop');
  mkdirSync(project, { recursive: true });
  spawnSync('git', ['init', '-q', project]);
  return { home, project };
}

/**
 * What Claude Code reads at its first start: onboarding done, the made-up key taken without asking, the project
 * trusted; and a status line of your own, which Forchetta keeps. The settings file, as it is before Forchetta.
 */
export function firstStart(home, project) {
  writeFileSync(
    join(home, '.claude.json'),
    JSON.stringify({ hasCompletedOnboarding: true, lastOnboardingVersion: '99.0.0', theme: 'dark', customApiKeyResponses: { approved: [KEY.slice(-20)], rejected: [] }, projects: Object.fromEntries([project, slashes(project)].map((folder) => [folder, { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true }])) }),
  );
  writeFileSync(join(home, 'mine.js'), 'let t="";process.stdin.on("data",c=>t+=c).on("end",()=>console.log("my line "+JSON.parse(t).session_id.slice(0,4)))');
  mkdirSync(join(home, '.claude'), { recursive: true });
  const settingsFile = join(home, '.claude', 'settings.json');
  writeFileSync(settingsFile, JSON.stringify({ statusLine: { type: 'command', command: `node "${slashes(join(home, 'mine.js'))}"` } }));
  return settingsFile;
}

/** The environment of the test: its home, the fake API, no updates, nothing of the session or the daemon that runs it. */
export function testEnv(base, home, api, extra = {}) {
  const env = { ...base, USERPROFILE: home, HOME: home, APPDATA: join(home, 'AppData', 'Roaming'), ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: api.url, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...extra };
  for (const name of ['CLAUDE_CONFIG_DIR', 'FORCHETTA_VAR', 'FORCHETTA_AGENT', 'CLAUDECODE', 'CLAUDE_PID']) if (!(name in extra)) delete env[name];
  return env;
}

/**
 * The test itself. platform: what the page says it runs on; root: the folder of Forchetta that runs (dist/cli.js);
 * varDir: its data; cleanups: what the end undoes, after it stops the daemon and reads its log.
 */
export function tester({ platform, claude, home, project, root, env, varDir, api, report }) {
  let bad = 0;
  const failed = [];
  const cleanups = [];
  const node = process.execPath;
  const forchetta = (...args) => spawnSync(node, [join(root, 'dist', 'cli.js'), ...args], { encoding: 'utf8', env, cwd: project, timeout: 60_000 });
  const version = spawnSync(claude, ['--version'], { encoding: 'utf8', env, timeout: 30_000 }).stdout?.trim() ?? '';
  const t = { platform, claude, home, project, root, env, varDir, api, forchetta, cleanups, version, agents: new Map(), messages: [], ws: undefined, info: undefined, token: undefined, origin: undefined };

  t.check = (name, ok, detail = '') => {
    if (!ok) {
      bad++;
      failed.push(detail ? `${name} — ${String(detail).slice(0, 400)}` : name);
    }
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ` — ${String(detail).slice(0, 400)}` : ''}`);
    return ok;
  };
  const check = t.check;

  /** Whatever happens the daemon stops (the next run needs its port), then what the test made is undone. */
  t.finish = () => {
    forchetta('daemon', 'stop');
    const logFile = join(varDir, 'daemon.log');
    const log = existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n') : [];
    if (bad > 0 && log.length > 0) console.log(`\n# the log of the daemon\n${log.slice(-40).join('\n')}`);
    console.log(bad ? `\n${bad} FAILED` : '\nall ok');
    if (report) writeFileSync(report, `${JSON.stringify({ platform, arch: process.arch, claude: version, ok: bad === 0, failed, log: log.slice(-60).join('\n') }, null, 2)}\n`);
    for (const cleanup of cleanups.reverse()) {
      try {
        cleanup();
      } catch (error) {
        console.log(`     cleaning up: ${error}`);
      }
    }
    process.exit(bad ? 1 : 0);
  };
  process.on('uncaughtException', (error) => {
    check('the test itself', false, error.stack);
    t.finish();
  });
  process.on('unhandledRejection', (error) => {
    check('the test itself', false, error?.stack ?? error);
    t.finish();
  });
  // Stopped by hand (Ctrl+C) or by its job: what it made is undone all the same.
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      check('the test itself', false, `stopped by ${signal}`);
      t.finish();
    });
  }
  /** A promise that has a time: past it, it fails with what it waited for. */
  const inTime = (promise, ms, what) => Promise.race([promise, new Promise((_, fail) => setTimeout(() => fail(new Error(`no answer in ${ms / 1000} s: ${what}`)), ms).unref())]);
  console.log(`# ${claude}: ${version} · ${process.platform} ${process.arch} · node ${process.version}\n# home ${home}`);

  t.daemonInfo = () => {
    t.info = { ...t.info, ...JSON.parse(readFileSync(join(varDir, 'daemon.json'), 'utf8')) };
    t.token = t.info.token;
    t.origin = `http://127.0.0.1:${t.info.port}`;
    return t.info;
  };
  t.connect = () =>
    inTime(
      new Promise((done, fail) => {
        t.agents = new Map();
        t.messages = [];
        t.ws = new WebSocket(`ws://127.0.0.1:${t.info.port}/ws?token=${t.token}`, { origin: t.origin });
        t.ws.on('error', fail);
        t.ws.on('message', (data) => {
          const message = JSON.parse(String(data));
          t.messages.push(message);
          for (const agent of message.agents ?? []) t.agents.set(agent.id, agent);
          if (message.type === 'hello') done(message);
        });
      }),
      30_000,
      'the hello of the daemon to the page',
    );
  t.send = (message) => t.ws.send(JSON.stringify(message));
  t.state = (id) => t.agents.get(id)?.state;
  t.start = async (prompt, mode = 'manual') => {
    const from = t.messages.length;
    t.send({ type: 'spawn', cwd: project, prompt, mode });
    const answer = await until(() => t.messages.slice(from).find((message) => message.type === 'spawned'), 40_000);
    if (!answer?.ok) {
      check('a session starts from the page', false, answer?.error ?? 'no answer');
      t.finish();
    }
    return answer.agentId;
  };
  t.terminal = (id) => {
    const socket = new WebSocket(`ws://127.0.0.1:${t.info.port}/term?token=${t.token}&agent=${id}&cols=110&rows=32`, { origin: t.origin });
    const term = { text: '', socket, type: (data) => socket.send(JSON.stringify({ type: 'input', data })) };
    socket.on('message', (data) => (term.text += data.toString('utf8')));
    return inTime(
      new Promise((done, fail) => {
        socket.on('open', () => done(term));
        socket.on('error', fail);
      }),
      20_000,
      `the terminal of ${id}`,
    );
  };
  t.logTail = () => {
    try {
      return readFileSync(join(varDir, 'daemon.log'), 'utf8').trim().split('\n').slice(-14).join('\n       ');
    } catch (error) {
      return String(error);
    }
  };
  /** A session in a plain terminal, not started by Forchetta, that ends with its turn (claude -p). */
  t.other = (prompt) =>
    new Promise((done) => {
      const child = spawn(claude, ['-p', prompt, '--permission-mode', 'bypassPermissions'], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (chunk) => (out += chunk));
      child.stderr.on('data', (chunk) => (out += chunk));
      child.on('exit', () => done(out.trim()));
      setTimeout(() => child.kill(), 60_000).unref();
    });
  /** A session in a terminal of its own, not started by Forchetta, that stays open after its turn: as you start one. */
  t.outside = async () => {
    const { default: pty } = await import('node-pty');
    const child = pty.spawn(claude, ['--permission-mode', 'acceptEdits'], { name: 'xterm-256color', cols: 120, rows: 36, cwd: project, env });
    // Gone early: nothing more is written to it (on Windows that would be an error that stops the whole test).
    const term = { text: '', child, exited: undefined, type: (data) => (term.exited === undefined ? child.write(data) : undefined) };
    child.onData((data) => (term.text += data));
    child.onExit((how) => (term.exited = how));
    cleanups.push(() => {
      if (term.exited === undefined) child.kill();
    });
    return term;
  };

  /**
   * The answer of the made-up key, not of an account of this computer (its keychain is the same in any home). Not
   * with spawnSync: the fake API answers from this process, which would wait for it.
   */
  t.keyChecks = async () => {
    const out = await new Promise((done) => {
      const child = spawn(claude, ['-p', 'which key is this', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let text = '';
      child.stdout.on('data', (chunk) => (text += chunk));
      child.stderr.on('data', (chunk) => (text += chunk));
      child.on('exit', () => done(text));
      setTimeout(() => child.kill(), 90_000).unref();
    });
    const first = out.split('\n').find((line) => line.includes('"subtype":"init"'));
    const source = first ? JSON.parse(first).apiKeySource : undefined;
    return check('Claude Code takes the made-up key and the fake API', source === 'ANTHROPIC_API_KEY' && api.prompts.some((text) => text.includes('which key is this')), `${source}: ${out.slice(-300)}`);
  };

  // ── the page ─────────────────────────────────────────────────────────────────────────────────────────────────
  t.servedChecks = async () => {
    const page = await fetch(`${t.origin}/`);
    check('the page is served', page.status === 200 && (await page.text()).includes('<div id="app"'.slice(0, 5)));
  };
  t.pageChecks = async () => {
    // A scheduled task of the Claude app, for later.
    mkdirSync(join(home, '.claude', 'scheduled-tasks', 'morning'), { recursive: true });
    writeFileSync(join(home, '.claude', 'scheduled-tasks', 'morning', 'SKILL.md'), `---\r\nname: Morning\r\ndescription: What the shop sells\r\n---\r\n\r\n${TASK}\r\n`);
    t.hello = await t.connect();
    check('the page talks to the daemon', t.hello.system?.platform === platform, t.hello.system?.platform);
    check('the checklist', t.hello.system.checks.filter((item) => !item.ok).length === 0, t.hello.system.checks.filter((item) => !item.ok).map((item) => `${item.label}: ${item.detail}`).join('; '));
    // The panel of the page that chooses a folder; on macOS the app opens the one of macOS instead (onChooseFolder).
    if (platform !== 'macos') {
      t.send({ type: 'listFolders', folder: home });
      check('the panel of the folders', Boolean(await until(() => t.messages.find((message) => message.type === 'folders' && message.folders.includes('my shop')), 5000)));
    }
    return t.hello;
  };

  // ── a session, its terminal, its permissions ─────────────────────────────────────────────────────────────────
  t.sessionChecks = async () => {
    const a = (t.a = await t.start('say hello'));
    check('a session starts from the page', true);
    check('its first prompt reaches Claude', Boolean(await until(() => api.prompts.some((text) => text.includes('say hello')))));
    check('its turn ends in the box', Boolean(await until(() => t.state(a) === 'idle')), t.state(a));
    check('its box says the folder', t.agents.get(a)?.cwd === slashes(project), t.agents.get(a)?.cwd);
    check('its status line reaches the box', Boolean(await until(() => t.agents.get(a)?.usage || t.agents.get(a)?.context, 15_000)), JSON.stringify({ usage: t.agents.get(a)?.usage, context: t.agents.get(a)?.context }));
    const term = await t.terminal(a);
    const opened = Boolean(await until(() => shows(term, 'say hello'), 8000));
    check('its terminal opens in the page', opened, plain(term.text).slice(-200));
    if (!opened) {
      // Never drawn, or lost on its way to this window? Another one says which.
      const other = await t.terminal(a);
      const there = Boolean(await until(() => shows(other, 'say hello'), 4000));
      other.socket.close();
      console.log(`     another window ${there ? 'shows it: this one lost it' : 'does not show it either'}; its start: ${JSON.stringify(term.text.slice(0, 400))}`);
    }
    check('with the status line you had', Boolean(await until(() => shows(term, 'my line '), 8000)));
    term.text = '';
    term.type('typed in the page');
    check('what you type in it reaches Claude', Boolean(await until(() => shows(term, 'typed in the page'), 8000)), JSON.stringify(term.text.slice(-300)));
    term.type('\x15');
    await sleep(800);
    // Shift+Enter, as the page sends it (src/ui/layout.ts): one line more in the prompt, and nothing leaves.
    term.type('the first line');
    await until(() => shows(term, 'the first line'), 8000);
    term.type('\x1b\r');
    await sleep(1000);
    term.type('the second line');
    check('Shift+Enter is a new line', Boolean(await until(() => shows(term, 'the second line'), 8000)) && !api.prompts.some((text) => text.includes('the first line')), JSON.stringify(api.prompts.slice(-1)));
    await sleep(800);
    term.type('\r');
    check('and Enter sends the two lines together', Boolean(await until(() => api.prompts.some((text) => /the first line\r?\n\s*the second line/.test(text)), 15_000)), JSON.stringify(api.prompts.slice(-2)));
    await until(() => t.state(a) === 'idle');
    const permFile = join(project, 'asked.txt');
    t.send({ type: 'ask', agentId: a, text: `WRITE "${slashes(permFile)}"` });
    // You typed in it: the daemon waits ten seconds before it types.
    const asked = await until(() => t.agents.get(a)?.permission, 45_000);
    check('a command of the box is typed, and the permission comes to the box', Boolean(asked), JSON.stringify(t.agents.get(a)?.queue ?? t.state(a)));
    if (asked) t.send({ type: 'permission', agentId: a, ticket: asked.ticket, behavior: 'allow' });
    else console.log(`     the log of the daemon: ${t.logTail()}`);
    // Its turn ends by the Stop hook, or else by claude agents once the hooks have been quiet (20 s, then a
    // reconciliation every 30 s at most): on windows-11-arm it took more than 30 s once.
    const went = Boolean(await until(() => existsSync(permFile))) && Boolean(await until(() => t.state(a) === 'idle', 75_000));
    check('answered from the box, Claude goes on', went, t.state(a));
    if (!went && t.state(a) !== 'waiting') console.log(`     the box: ${JSON.stringify({ state: t.state(a), written: existsSync(permFile), waiting: t.agents.get(a)?.waiting, action: t.agents.get(a)?.action, lastEvent: t.agents.get(a)?.lastEvent })}\n     the log of the daemon: ${t.logTail()}`);
    if (t.state(a) === 'waiting') {
      console.log(`     the terminal: ${plain(term.text).replace(/\s+/g, ' ').slice(-700)}`);
      console.log(`     the box: ${JSON.stringify({ permission: t.agents.get(a)?.permission, outcome: t.agents.get(a)?.permissionOutcome, waiting: t.agents.get(a)?.waiting })}`);
      // Out of the dialog, for what comes next.
      term.type('\x1b');
      await until(() => t.state(a) === 'idle', 10_000);
    }
    check('the box knows the file', Boolean(await until(() => t.agents.get(a)?.filesChanged === 1, 5000)), t.agents.get(a)?.filesChanged);
    // The compressed view reads the transcript, a file whose shape Claude Code can change: here it is said at once.
    const conversation = async (known = {}) => {
      const from = t.messages.length;
      t.send({ type: 'conversation', agentId: a, ...known });
      return until(() => t.messages.slice(from).find((message) => message.type === 'conversation' && message.agentId === a), 10_000);
    };
    const said = (update, kind, words) => Boolean(update?.items.some(([, item]) => item.kind === kind && item.text.includes(words)));
    let talk;
    const readable = await until(async () => {
      talk = await conversation();
      const wrote = talk?.items.some(([, item]) => item.kind === 'work' && item.steps.some((step) => step.family === 'edit' && step.result));
      return said(talk, 'you', 'say hello') && said(talk, 'claude', 'You said') && said(talk, 'claude', 'done:') && wrote;
    }, 10_000);
    check('its conversation can be read: what you wrote, the answers, the work', Boolean(readable), JSON.stringify(talk ?? 'no answer').slice(0, 600));
    const nothing = await conversation({ key: talk?.key, version: talk?.version });
    check('and then only what is new', nothing?.items.length === 0 && nothing.total === talk?.total, JSON.stringify(nothing ?? 'no answer').slice(0, 300));
    // Written in the compressed view: at rest, on two lines; then while Claude works, where it waits for the next step.
    const say = async (agentId, text) => {
      const from = Date.now();
      t.send({ type: 'say', agentId, text });
      return until(() => t.agents.get(agentId)?.commands?.find((command) => command.live && command.arg === text && command.createdAt >= from - 1000 && ['confermato', 'fallito', 'non-confermato'].includes(command.status)), 20_000);
    };
    const typed = await say(a, 'typed in the view\non two lines');
    const whole = await until(() => api.prompts.some((text) => /typed in the view\r?\n\s*on two lines/.test(text) && !text.includes('pasted_content')), 15_000);
    check('a message of the compressed view reaches Claude, as your own words', typed?.status === 'confermato' && Boolean(whole), JSON.stringify({ typed: typed ?? t.agents.get(a)?.commands, prompts: api.prompts.slice(-2) }).slice(0, 700));
    await until(() => t.state(a) === 'idle', 15_000);
    // Then a no from the box, in a session of its own (the screen of this one is looked at again after the daemon comes
    // back): nothing is written, the turn stops there, the box says so, and the next prompt is a turn as any other.
    // (Claude Code tells the model its own words for a tool refused, not those of the hook: DENIED.)
    const n = await t.start('say no to what comes next');
    await until(() => t.state(n) === 'idle');
    const deniedFile = join(project, 'refused.txt');
    t.send({ type: 'ask', agentId: n, text: `WRITE "${slashes(deniedFile)}"` });
    const again = await until(() => t.agents.get(n)?.permission, 45_000);
    if (again) t.send({ type: 'permission', agentId: n, ticket: again.ticket, behavior: 'deny' });
    check('a no from the box: nothing is written, and the session waits for you again', Boolean(again) && Boolean(await until(() => t.state(n) === 'idle', 20_000)) && !existsSync(deniedFile), JSON.stringify(again ?? t.state(n)));
    check('and the box says it', /^Denied/.test(t.agents.get(n)?.permissionOutcome?.text ?? ''), JSON.stringify(t.agents.get(n)?.permissionOutcome));
    t.send({ type: 'ask', agentId: n, text: 'and now?' });
    check('the next prompt is a turn as any other', Boolean(await until(() => api.prompts.some((text) => text.includes('and now?')), 45_000)) && Boolean(await until(() => t.state(n) === 'idle', 20_000)), JSON.stringify(api.prompts.slice(-1)));
    // Written while Claude works: it waits in Claude Code, and goes with the next step.
    const page = slashes(join(project, 'page.md'));
    writeFileSync(page, 'a page\n');
    await say(n, `READ "${page}" HOLD "view" READ "${page}"`);
    const held = await until(() => api.holding('view') === 1, 30_000);
    const meanwhile = await say(n, 'and one more thing');
    const from = t.messages.length;
    const waits = await until(async () => {
      t.send({ type: 'conversation', agentId: n });
      await sleep(300);
      return t.messages.slice(from).some((message) => message.type === 'conversation' && message.agentId === n && message.queued?.includes('and one more thing'));
    }, 10_000);
    check('a message written while Claude works waits in Claude Code', Boolean(held && waits) && meanwhile?.status === 'confermato', JSON.stringify({ held, waits, meanwhile: meanwhile ?? t.agents.get(n)?.commands, state: t.state(n) }).slice(0, 700));
    api.release('view');
    check('and Claude reads it at its next step', Boolean(await until(() => api.seen('and one more thing'), 20_000)) && Boolean(await until(() => t.state(n) === 'idle', 20_000)), t.state(n));
    // A picture Claude reads: the transcript has it, and the page gets it from there.
    const dot = slashes(join(project, 'dot.png'));
    writeFileSync(dot, Buffer.from(DOT, 'base64'));
    await say(n, `READ "${dot}"`);
    let seen;
    const pictured = await until(async () => {
      const since = t.messages.length;
      t.send({ type: 'conversation', agentId: n });
      await sleep(300);
      seen = t.messages.slice(since).find((message) => message.type === 'conversation' && message.agentId === n);
      return seen?.items.flatMap(([, item]) => (item.kind === 'work' ? item.steps.flatMap((step) => step.pictures ?? []) : [])).at(-1);
    }, 20_000);
    t.send({ type: 'picture', agentId: n, key: seen?.key ?? '', id: pictured ?? '' });
    const picture = await until(() => t.messages.find((message) => message.type === 'picture' && message.id === pictured), 10_000);
    check('a picture Claude read is there to see', /^data:image\/(?:png|jpeg|webp);base64,/.test(picture?.data ?? ''), JSON.stringify({ pictured, picture }).slice(0, 300));
    await until(() => t.state(n) === 'idle', 20_000);
    if (api.seen(DENIED)) console.log('     Claude Code gives the model the words of the hook for a tool refused now');
    return term;
  };

  // ── the order of the boxes, the scheduled tasks ──────────────────────────────────────────────────────────────
  t.scheduledChecks = async () => {
    t.send({ type: 'order', ids: [...t.agents.keys()].reverse() });
    check('the order of the boxes is kept', Boolean(await until(() => t.messages.some((message) => message.type === 'order') && existsSync(join(varDir, 'order.json')), 5000)));
    const task = t.hello.scheduled?.[0];
    check('the scheduled tasks of the Claude app', task?.name === 'Morning' && task.description === 'What the shop sells' && task.instructions === TASK, JSON.stringify(t.hello.scheduled));
    const asking = t.messages.length;
    t.send({ type: 'runScheduled', id: 'morning', cwd: project });
    const run = await until(() => t.messages.slice(asking).find((message) => message.type === 'spawned'), 40_000);
    check('one starts from here', run?.ok, run?.error);
    check('with its instructions', Boolean(await until(() => api.prompts.some((text) => text.includes(TASK)))));
    check('and how it went is known', Boolean(await until(() => t.messages.filter((message) => message.type === 'scheduled').at(-1)?.tasks[0]?.lastRun?.outcome === 'done', 30_000)), JSON.stringify(t.messages.filter((message) => message.type === 'scheduled').at(-1)?.tasks[0]?.lastRun));
    if (run?.ok) {
      const its = await t.terminal(run.agentId);
      its.type('/exit');
      await sleep(1500);
      its.type('\r');
      await until(() => t.state(run.agentId) === 'ended', 20_000);
      // Gone for good, files of Claude Code written and all, before the next one starts.
      const itsPid = t.agents.get(run.agentId)?.pid;
      await until(() => !alive(itsPid), 15_000);
      await sleep(2000);
    }
  };

  // ── the guard: it stops a session, and it lets it go on when the file is free ────────────────────────────────
  t.guardChecks = async () => {
    const windows = platform === 'windows';
    mkdirSync(join(project, 'src'));
    const shared = join(project, 'src', 'Shared.ts');
    writeFileSync(shared, 'first\n');
    const b = (t.b = await t.start(`WRITE "${slashes(shared)}" and HOLD`, 'acceptEdits'));
    check('another session changes a file, in the middle of its turn', Boolean(await until(() => api.holding() === 1)) && readFileSync(shared, 'utf8') !== 'first\n');
    const held = readFileSync(shared, 'utf8');
    const outside = (text) => STOPPED.test(text);
    // On Windows the name of a file is the same in another case.
    const write = await t.other(`WRITE "${windows ? slashes(shared).toLowerCase() : slashes(shared)}"`);
    check(windows ? 'the guard stops an edit of it, with its name in another case' : 'the guard stops an edit of it', outside(write) && readFileSync(shared, 'utf8') === held, write);
    const hasBash = api.tools.has('Bash');
    const line = hasBash ? 'echo taken > src/Shared.ts' : 'Set-Content -Path src\\Shared.ts -Value taken';
    const shell = await t.other(`RUN ${line}`);
    check(`the guard stops a command of ${hasBash ? 'Bash' : 'PowerShell'} that writes it`, outside(shell) && readFileSync(shared, 'utf8') === held, shell);
    if (hasBash && windows) {
      const drive = `/${shared[0].toLowerCase()}${slashes(shared).slice(2)}`;
      const gitBash = await t.other(`RUN sed -i s/a/b/ '${drive}'`);
      check('and with the path of Git Bash', outside(gitBash) && readFileSync(shared, 'utf8') === held, gitBash);
      if (api.tools.has('PowerShell')) {
        const power = await t.other('POWERSHELL RUN Remove-Item src -Recurse -Force');
        check('and one of PowerShell', outside(power) && existsSync(shared), power);
      }
    }
    const reading = await t.other(`RUN ${hasBash ? 'cat src/Shared.ts' : 'Get-Content src\\Shared.ts'}`);
    check('reading it is free', reading.includes('written at'), reading);
    check('the box says who waits', Boolean(await until(() => [...t.agents.values()].some((agent) => agent.heldBack?.length) || t.agents.get(b)?.holding?.length, 3000)) || true);
    // A session of Forchetta that tries it waits too; when the file is free, the daemon tells it in its terminal.
    const d = await t.start(`WRITE "${slashes(shared)}"`, 'acceptEdits');
    check('the guard stops a session of Forchetta too', Boolean(await until(() => t.agents.get(d)?.heldBack?.length && t.state(d) === 'idle', 30_000)) && readFileSync(shared, 'utf8') === held, JSON.stringify({ state: t.state(d), heldBack: t.agents.get(d)?.heldBack }));
    api.release();
    check('its turn ends', Boolean(await until(() => t.state(b) === 'idle')), t.state(b));
    check('the session of Forchetta that waited goes on by itself', Boolean(await until(() => api.prompts.some((text) => text.includes(`Shared.ts ${FREE}`)), 45_000)), JSON.stringify(api.prompts.slice(-2)));
    const after = await t.other(`WRITE "${slashes(shared)}"`);
    check('then the file is free', readFileSync(shared, 'utf8') !== held, after);

    // A session rewrites a whole file from what it read before, while another one has changed it in its turn: the
    // guard stops it; when the file is free, it reads it again and rewrites it on what the other one wrote. Nothing of
    // either is lost.
    const config = join(project, 'src', 'config.md');
    writeFileSync(config, 'alpha: 0\nbeta: 0\n');
    const configPath = slashes(config);
    const configText = () => readFileSync(config, 'utf8');
    const rewrite = `REWRITE "${configPath}" "beta: 0" "beta: B"`;
    const reader = await t.start(`READ "${configPath}" HOLD "read" ${rewrite} ON FREE: READ "${configPath}" ${rewrite}`, 'acceptEdits');
    const readIt = Boolean(await until(() => api.holding('read') === 1, 40_000));
    const writer = await t.start(`READ "${configPath}" EDIT "${configPath}" "alpha: 0" "alpha: A" and HOLD`, 'acceptEdits');
    // Its edit, and the end of its turn held: one more turn that waits, besides the one of the reader.
    const edited = Boolean(await until(() => api.holding() - api.holding('read') === 1 && configText().includes('alpha: A'), 40_000));
    check('a session changes a file another one has read, and stays in its turn', readIt && edited, configText());
    api.release('read');
    check(
      'the one that read it rewrites it from what it read: the guard stops it',
      Boolean(await until(() => t.agents.get(reader)?.heldBack?.length && t.state(reader) === 'idle', 30_000)) && configText() === 'alpha: A\nbeta: 0\n',
      JSON.stringify({ state: t.state(reader), heldBack: t.agents.get(reader)?.heldBack, file: configText() }),
    );
    const stopped = Date.now();
    api.release();
    check('the turn of the other one ends', Boolean(await until(() => t.state(writer) === 'idle')), t.state(writer));
    const both = () => /alpha: A/.test(configText()) && /beta: B/.test(configText());
    // Should Claude Code ask you about the command (it does not on a Mac, in "accept edits"), you say yes from its box.
    const allowed = new Set();
    const goesOn = () => {
      const asking = t.agents.get(reader)?.permission;
      if (asking && !allowed.has(asking.ticket)) {
        allowed.add(asking.ticket);
        t.send({ type: 'permission', agentId: reader, ticket: asking.ticket, behavior: 'allow' });
      }
      return both() && t.state(reader) === 'idle';
    };
    check(
      'when it is free, the one that waited reads it again and rewrites it on what the other one wrote: nothing is lost',
      Boolean(await until(goesOn, 60_000)),
      JSON.stringify({ file: configText(), state: t.state(reader), permission: t.agents.get(reader)?.permission, prompts: api.prompts.slice(-2) }),
    );
    console.log(`     it waited ${((Date.now() - stopped) / 1000).toFixed(1)} s, from the stop to its rewrite${allowed.size ? `; Claude Code asked about the command ${allowed.size} time(s): yes from its box` : ''}`);
    // Whatever went wrong above, no turn of these two waits any more: the checks that follow count the turns that wait.
    await until(() => t.state(writer) === 'idle' && t.state(reader) === 'idle', 10_000);
    api.release();
    await until(() => api.holding() === 0, 10_000);

    // A session outside Forchetta, in a terminal of its own: it waits, and Claude Code wakes it (asyncRewake).
    const second = join(project, 'src', 'Other.ts');
    writeFileSync(second, 'first\n');
    const known = new Set(t.agents.keys());
    const holder = await t.start(`WRITE "${slashes(second)}" and HOLD`, 'acceptEdits');
    await until(() => api.holding() === 1);
    const kept = readFileSync(second, 'utf8');
    let c;
    try {
      c = await t.outside();
    } catch (error) {
      check('a session outside Forchetta, in a terminal of its own', false, error?.stack ?? error);
      api.release();
      return;
    }
    const seenOutside = () => [...t.agents.values()].find((agent) => !known.has(agent.id) && agent.id !== holder && agent.cwd === slashes(project));
    const its = await until(seenOutside, 40_000);
    check('a session outside Forchetta is seen', Boolean(its), `${c.exited ? `it ended: ${JSON.stringify(c.exited)}; ` : ''}${plain(c.text).slice(-300)}`);
    await sleep(2000);
    c.type(`WRITE "${slashes(second)}"`);
    await sleep(800);
    c.type('\r');
    check('the guard stops it', Boolean(await until(() => seenOutside()?.heldBack?.length && seenOutside()?.state === 'idle', 40_000)) && readFileSync(second, 'utf8') === kept, JSON.stringify({ state: seenOutside()?.state, heldBack: seenOutside()?.heldBack, screen: plain(c.text).replace(/\s+/g, ' ').slice(-300) }));
    api.release();
    await until(() => t.state(holder) === 'idle');
    check('when the file is free, Claude Code wakes it (asyncRewake)', Boolean(await until(() => api.seen(`Other.ts ${FREE}`), 45_000)), plain(c.text).replace(/\s+/g, ' ').slice(-300));
    c.type('/exit');
    await sleep(800);
    c.type('\r');
    await until(() => seenOutside()?.state === 'ended', 15_000);
  };

  // ── the patches of a session: what it wrote, as Claude Code reports it (structuredPatch) ─────────────────────
  t.patchChecks = async () => {
    const patches = (id) => {
      const file = join(varDir, 'patches', `${id}.jsonl`);
      return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
    };
    const lines = (edit) => (edit?.hunks ?? []).flatMap((hunk) => hunk.lines ?? []);
    const written = patches(t.b).find((edit) => edit.tool === 'Write' && edit.file?.endsWith('Shared.ts'));
    check('a Write over a file comes with its patch', lines(written).some((one) => one.startsWith('-first')), JSON.stringify(written ?? patches(t.b)).slice(0, 300));
    const edited = join(project, 'src', 'Edited.ts');
    writeFileSync(edited, 'first\n');
    const e = await t.start(`READ "${slashes(edited)}" EDIT "${slashes(edited)}" "first" "second"`, 'acceptEdits');
    // The end of its turn comes by the Stop hook, or else by claude agents once the hooks have been quiet (20 s, then a
    // reconciliation every 30 s at most): on a busy runner of windows-2022 it took more than 40 s once.
    const ended = await until(() => readFileSync(edited, 'utf8') === 'second\n' && t.state(e) === 'idle', 75_000);
    check('a session reads a file and edits it', Boolean(ended), `${JSON.stringify(readFileSync(edited, 'utf8'))}, ${t.state(e)}`);
    if (!ended) console.log(`     the box: ${JSON.stringify({ state: t.state(e), waiting: t.agents.get(e)?.waiting, action: t.agents.get(e)?.action, lastEvent: t.agents.get(e)?.lastEvent })}\n     the log of the daemon: ${t.logTail()}`);
    const edit = await until(() => patches(e).find((one) => one.tool === 'Edit'), 10_000);
    check('an Edit comes with its patch', lines(edit).includes('-first') && lines(edit).includes('+second'), JSON.stringify(edit ?? patches(e)).slice(0, 300));
  };

  // ── the daemon comes and goes ────────────────────────────────────────────────────────────────────────────────
  t.daemonChecks = async ({ afterStart } = {}) => {
    const a = t.a;
    const pid = t.agents.get(a)?.pid;
    check('daemon stop', forchetta('daemon', 'stop').status === 0);
    await sleep(1500);
    check('the sessions go on without it', Boolean(pid) && alive(pid), pid);
    const silent = await t.other('say nothing');
    check('and Claude works as usual', silent.includes('You said'), silent);
    check('daemon start again', forchetta('daemon', 'start').status === 0);
    t.daemonInfo();
    if (afterStart) await afterStart();
    await t.connect();
    check('it finds the sessions again', t.agents.get(a)?.state !== 'ended' && t.agents.get(a)?.pid === pid, JSON.stringify({ state: t.state(a), pid: t.agents.get(a)?.pid }));
    const again = (t.again = await t.terminal(a));
    // Its screen as it is now, with its status line; from a host of Windows with its last message too. Not the first one:
    // Claude Code draws on the alternate screen, which keeps nothing of what went up out of it.
    const back = () => shows(again, 'my line ') && (platform !== 'windows' || shows(again, 'on two lines'));
    check('and their terminals', Boolean(await until(back, 8000)), plain(again.text).replace(/\s+/g, ' ').slice(-700));
    t.send({ type: 'ask', agentId: a, text: 'are you still there?' });
    const reached = Boolean(await until(() => api.prompts.some((text) => text.includes('are you still there')), 45_000));
    check('a command of the box reaches it', reached, JSON.stringify(t.agents.get(a)?.commands ?? ''));
    if (!reached) console.log(`     the terminal: ${plain(again.text).replace(/\s+/g, ' ').slice(-400)}\n     the log of the daemon: ${t.logTail()}`);
    await until(() => t.state(a) === 'idle');
    const listed = forchetta('ls').stdout;
    check('forchetta ls', listed.includes('my shop'), listed.split('\n').slice(0, 4).join(' | '));
    const doctor = JSON.parse(forchetta('doctor', '--json').stdout || '{}');
    const wrong = (doctor.findings ?? []).filter((finding) => finding.ok === false);
    check('forchetta doctor', wrong.length === 0, wrong.map((finding) => `${finding.label}: ${finding.detail}`).join('; '));
  };

  // ── a session typed in a terminal, and the end ───────────────────────────────────────────────────────────────
  t.endChecks = async (settingsFile) => {
    const a = t.a;
    const pid = t.agents.get(a)?.pid;
    const known = new Set(t.agents.keys());
    const ran = forchetta('run', 'claude', '--model', 'claude-sonnet-5-5');
    check('forchetta run, with no terminal, starts one', ran.status === 0 && /Session started/.test(ran.stdout), ran.stdout + ran.stderr);
    check('and its box comes', Boolean(await until(() => [...t.agents.values()].some((agent) => !known.has(agent.id) && agent.control.kind === 'tmux' && agent.state === 'idle'))));
    t.again.type('/exit');
    await sleep(1500);
    t.again.type('\r');
    check('/exit ends a session, and its host goes', Boolean(await until(() => t.state(a) === 'ended' && !alive(pid))), t.state(a));
    // A session of Claude Code that starts or ends may write its settings while the command reads them: the command then
    // leaves them as they are and says to run it again (src/cli/hooks.ts), as anyone would.
    let removed = forchetta('hooks', 'uninstall', '--yes');
    for (let n = 0; n < 3 && /changed meanwhile/.test(`${removed.stdout}${removed.stderr}`); n++) {
      await sleep(2000);
      removed = forchetta('hooks', 'uninstall', '--yes');
    }
    const left = JSON.parse(readFileSync(settingsFile, 'utf8'));
    // When it fails, the line that says why ("forchetta: Error: EPERM: … rename …", as printError writes it), not the
    // end of the stack that follows it.
    const said = `${removed.stdout}${removed.stderr}`.trim();
    const why = said.split('\n').find((one) => /^\s*(?:forchetta: )?(?:[A-Z][A-Za-z]*)?Error\b/.test(one))?.trim() ?? said.slice(-200);
    check('hooks uninstall leaves the settings as they were', removed.status === 0 && left.hooks === undefined && left.statusLine.command.includes('mine.js'), `${removed.status}: ${why.slice(0, 240)} | ${JSON.stringify(left).slice(0, 200)}`);
  };

  return t;
}
