// How long the guard takes to answer a command of Bash, the path Claude Code waits for before each command: a test
// daemon of its own (home, data folder and port of its own), a session that holds N real files, another one that
// sends C commands, one after the other. Prints the median and the 95th percentile of the answers, in milliseconds.
// Run it after `pnpm build`, on a Mac or on Linux (the socket of the hooks); it removes what it made.
//
//   node scripts/dev/guard-latency.mjs [--files 50] [--calls 300] [--folder <Forchetta>]
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : fallback;
};
const FILES = Number(option('files', '50'));
const CALLS = Number(option('calls', '300'));
const root = resolve(option('folder', fileURLToPath(new URL('../..', import.meta.url))));

const varDir = join(root, 'var', `lat-${process.pid}`);
const home = realpathSync(mkdtempSync(join(tmpdir(), 'fk-lat-')));
const project = join(home, 'shop');
mkdirSync(join(project, 'src'), { recursive: true });
spawnSync('git', ['init', '-q', project]);
mkdirSync(varDir, { recursive: true, mode: 0o700 });
const port = await new Promise((done) => {
  const server = createServer();
  server.listen(0, '127.0.0.1', () => {
    const free = server.address().port;
    server.close(() => done(free));
  });
});
// As scripts/dev/sim.sh: a fake claude (`claude agents --json` finds nothing) and a fake arricurdAI, no real program.
writeFileSync(
  join(varDir, 'config.json'),
  JSON.stringify({
    port,
    paths: { node: process.execPath, claude: join(root, 'scripts', 'dev', 'fake-claude.sh') },
    arricurdai: [process.execPath, join(root, 'scripts', 'dev', 'fake-arricurdai.mjs')],
  }),
);
const env = { PATH: process.env.PATH, HOME: home, TMPDIR: process.env.TMPDIR ?? '/tmp', FORCHETTA_VAR: varDir, LANG: 'en_US.UTF-8' };
const forchetta = (...words) => spawnSync(process.execPath, [join(root, 'dist', 'cli.js'), ...words], { env, encoding: 'utf8', timeout: 60_000 });
const socketPath = join(varDir, 'hooks.sock');

function post(path, body) {
  return new Promise((done, fail) => {
    const req = request({ socketPath, method: 'POST', path, headers: { host: 'localhost', 'content-type': 'application/json' }, timeout: 5000 }, (res) => {
      res.resume();
      res.on('end', () => done(res.statusCode));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', fail);
    req.end(JSON.stringify(body));
  });
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const event = (id, name, extra = {}) => ({ session_id: id, cwd: project, transcript_path: join(home, `${id}.jsonl`), hook_event_name: name, ...extra });

function finish(code) {
  forchetta('daemon', 'stop');
  rmSync(varDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(code);
}
process.on('SIGINT', () => finish(1));

try {
  const started = forchetta('daemon', 'start');
  if (started.status !== 0) throw new Error(`daemon start: ${started.stdout}${started.stderr}`);
  // The holder: in its turn, it wrote FILES files of the project.
  await post('/forchetta/hook', event('holder', 'SessionStart', { source: 'startup' }));
  await post('/forchetta/hook', event('holder', 'UserPromptSubmit', { prompt: 'change them all' }));
  for (let n = 0; n < FILES; n++) {
    const file = join(project, 'src', `file${n}.ts`);
    writeFileSync(file, `export const n = ${n};\n`);
    await post('/forchetta/hook', event('holder', 'PostToolUse', { tool_name: 'Write', tool_input: { file_path: file, content: '' }, tool_use_id: `toolu_h${n}` }));
  }
  // The other one, in its turn, runs commands that name none of them: the guard lets them through.
  await post('/forchetta/hook', event('runner', 'SessionStart', { source: 'startup' }));
  await post('/forchetta/hook', event('runner', 'UserPromptSubmit', { prompt: 'run the tests' }));
  await sleep(500);
  const times = [];
  for (let n = 0; n < CALLS + 20; n++) {
    const pre = event('runner', 'PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls src', description: 'list' }, tool_use_id: `toolu_r${n}` });
    const at = process.hrtime.bigint();
    await post('/forchetta/guard', pre);
    const ms = Number(process.hrtime.bigint() - at) / 1e6;
    // The first ones warm the daemon up: not counted.
    if (n >= 20) times.push(ms);
    await post('/forchetta/hook', pre);
    await post('/forchetta/hook', { ...pre, hook_event_name: 'PostToolUse', tool_response: {} });
  }
  times.sort((a, b) => a - b);
  const at = (q) => times[Math.min(times.length - 1, Math.floor(q * times.length))];
  console.log(`${FILES} files held by another session, ${CALLS} commands of Bash: median ${at(0.5).toFixed(2)} ms, 95th percentile ${at(0.95).toFixed(2)} ms, the slowest ${times.at(-1).toFixed(2)} ms`);
  finish(0);
} catch (error) {
  console.error(String(error?.stack ?? error));
  finish(1);
}
