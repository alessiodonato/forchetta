import { loadConfig, resolveTool } from '../shared/config.ts';
import { api, ensureDaemon, readDaemonInfo, runningDaemon } from '../shared/daemon-client.ts';
import { UserError } from '../shared/errors.ts';
import { paths } from '../shared/paths.ts';
import { PLATFORM } from '../shared/platform.ts';
import { VERSION } from '../shared/version.ts';
import { closest, code, commandHelp, mainHelp, suggestCommand } from './help.ts';
import { hooksCommand } from './hooks.ts';
import { ago, listSessions } from './ls.ts';
import { type RunIO, runClaude } from './run.ts';
import { openCommand } from './open.ts';
import { defaultAppDir, setupCommand } from './setup.ts';
import { parseDays, statsCommand } from './stats.ts';
import { pairs, styleFor, tildify } from './style.ts';
import { autoCommand } from './auto.ts';
import { reopenCommand } from './reopen.ts';
import { flushingOutput } from './output.ts';
import { updateCommand } from './update.ts';
import { teamCommand } from './team.ts';
import { reportCommand } from './report.ts';
import { doctorCommand } from './doctor.ts';
import { installLaunchAgent, launchAgentFile, launchAgentState, protectedFolder, removeLaunchAgent } from '../daemon/launch-agent.ts';
import { errorInLog, keepaliveOff, keepaliveOn, type KeepaliveSteps } from './keepalive.ts';
import { existsSync } from 'node:fs';

// Everything written goes out before the exit: into a pipe, process.exit() would cut it at 64 KB.
const output = flushingOutput();
const io: RunIO = {
  stdout: output.stdout,
  stderr: output.stderr,
  style: styleFor(process.stdout),
  errorStyle: styleFor(process.stderr),
};

const wantsHelp = (args: readonly string[]): boolean => args.includes('--help') || args.includes('-h');

/** Refuses an option the command does not know, instead of going on without it. */
function checkOptions(command: string, args: readonly string[], known: readonly string[]): void {
  for (const arg of args) {
    if (!arg.startsWith('-') || known.includes(arg)) continue;
    const near = closest(arg, known);
    throw new UserError(`unknown option ${arg} for ${command}`, near ? `did you mean \`${near}\`?` : `see \`forchetta ${command} --help\``);
  }
}

async function daemonCommand(action: string | undefined, rest: readonly string[] = []): Promise<number> {
  const s = io.style;
  switch (action) {
    case 'start': {
      const info = await ensureDaemon(resolveTool('node', loadConfig()));
      if (!info) throw new UserError('the daemon did not start', `see its log: ${tildify(paths.log)}`);
      io.stdout(`${s.mark('✓', 'green', `Daemon running ${s.dim(`· pid ${info.pid} · port ${info.port}`)}`)}\n`);
      return 0;
    }
    case 'stop': {
      const info = await runningDaemon();
      if (!info) {
        io.stdout(`${s.mark('○', 'gray', 'The daemon is not running.')}\n`);
        return 0;
      }
      await api(info, 'POST', '/api/shutdown');
      for (let attempt = 0; attempt < 30 && (await runningDaemon()); attempt++) await new Promise((resolve) => setTimeout(resolve, 100));
      io.stdout(`${s.mark('✓', 'green', `Daemon stopped. ${s.dim(PLATFORM === 'windows' ? 'The sessions go on.' : 'The Claude and tmux sessions go on.')}`)}\n`);
      return 0;
    }
    case 'status': {
      const info = await runningDaemon();
      if (!info) {
        const stale = readDaemonInfo() ? ` ${s.dim(`(${tildify(paths.daemonInfo)} belongs to a stopped daemon)`)}` : '';
        io.stdout(`${s.mark('○', 'gray', `The daemon is not running.${stale}`)}\n  ${code('Start it with `forchetta daemon start`, or open the app.', s)}\n`);
        return 1;
      }
      const health = await api<{ agents: number; startedAt: number; version: string }>(info, 'GET', '/api/health');
      const rows: [string, string][] = [
        ['version', health.version],
        ['pid', String(info.pid)],
        ['port', String(info.port)],
        ['uptime', ago(Date.now() - health.startedAt)],
        ['sessions', String(health.agents)],
      ];
      if (PLATFORM === 'macos') rows.push(['keepalive', existsSync(launchAgentFile()) ? 'on: macOS starts it at login and again if it stops by mistake' : 'off']);
      io.stdout(`${s.mark('●', 'green', s.bold('Daemon running'))}\n${pairs(rows, s)}\n`);
      if (health.version !== VERSION) {
        io.stdout(
          `\n${s.mark('▲', 'amber', `This forchetta is ${VERSION}, the daemon ${health.version}.`)}\n  ${code('To restart it on the new version: `forchetta daemon stop && forchetta daemon start`', s)}\n`,
        );
      }
      return 0;
    }
    case 'keepalive': {
      const wanted = rest[0];
      if (PLATFORM !== 'macos') throw new UserError('keepalive is only on a Mac, where launchd does it', 'here `forchetta open` and `forchetta run claude` start the daemon when it is off');
      if (wanted !== 'on' && wanted !== 'off') throw new UserError('keepalive is on or off', 'for example `forchetta daemon keepalive on`');
      const node = resolveTool('node', loadConfig());
      const steps: KeepaliveSteps = {
        blocked: () => protectedFolder(),
        running: runningDaemon,
        stop: async (info) => {
          await api(info, 'POST', '/api/shutdown');
        },
        install: () => installLaunchAgent(node),
        launchd: launchAgentState,
        remove: removeLaunchAgent,
        start: () => ensureDaemon(node),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      };
      if (wanted === 'off') {
        const removed = await keepaliveOff(steps);
        if (!removed.ok) {
          errorInLog(`forchetta daemon keepalive off: ${removed.error}`);
          throw new UserError(removed.error);
        }
        io.stdout(`${s.mark('✓', 'green', removed.was ? 'macOS no longer keeps the daemon alive.' : 'It was off.')} ${s.dim('The app and the CLI start it when they need it.')}\n`);
        return 0;
      }
      // The daemon that runs now is stopped first: the one of macOS takes its place at once.
      const done = await keepaliveOn(steps);
      if (!done.ok) errorInLog(`forchetta daemon keepalive on: ${done.error}`);
      if (!done.ok && done.blocked) throw new UserError(done.error, 'install Forchetta with Homebrew, or move its folder out of ~/Desktop, ~/Documents and ~/Downloads');
      if (!done.ok) throw new UserError(done.error, 'the daemon started again as before; `forchetta doctor` shows the log');
      io.stdout(`${s.mark('✓', 'green', `macOS keeps the daemon alive: it starts it at login and again if it stops by mistake ${s.dim(`(pid ${done.started.pid})`)}.`)}\n  ${code('`forchetta daemon stop` still stops it; `forchetta daemon keepalive off` undoes this.', s)}\n`);
      return 0;
    }
    case undefined:
      throw new UserError('daemon needs an action: start, stop, status or keepalive', 'see `forchetta daemon --help`');
    default: {
      const near = closest(action, ['start', 'stop', 'status', 'keepalive']);
      throw new UserError(`unknown action "${action}" for daemon`, near ? `did you mean \`forchetta daemon ${near}\`?` : 'see `forchetta daemon --help`');
    }
  }
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  // `forchetta run claude --help` is the help of claude: only `forchetta run --help` is the one of run.
  const help = command === 'run' ? rest[0] === '--help' || rest[0] === '-h' : wantsHelp(rest);
  if (help && command) {
    const text = commandHelp(command, io.style);
    if (text) {
      io.stdout(text);
      return 0;
    }
  }
  switch (command) {
    case 'run':
      return runClaude(rest, io);
    case 'open':
      checkOptions('open', rest, ['--print']);
      return openCommand({ print: rest.includes('--print') }, io);
    case 'ls':
      checkOptions('ls', rest, ['--json']);
      return listSessions(io, { json: rest.includes('--json') });
    case 'daemon':
      return daemonCommand(rest[0], rest.slice(1));
    case 'doctor':
      return doctorCommand(rest, io);
    case 'stats': {
      const args = rest.flatMap((arg) => (arg.startsWith('--days=') ? ['--days', arg.slice('--days='.length)] : [arg]));
      const at = args.indexOf('--days');
      checkOptions(
        'stats',
        args.filter((_, index) => at < 0 || index !== at + 1),
        ['--json', '--days'],
      );
      return statsCommand({ days: at >= 0 ? parseDays(args[at + 1]) : 7, json: args.includes('--json') }, io);
    }
    case 'setup': {
      const args = rest.flatMap((arg) => (arg.startsWith('--app-dir=') ? ['--app-dir', arg.slice('--app-dir='.length)] : [arg]));
      const at = args.indexOf('--app-dir');
      const appDir = at >= 0 ? args[at + 1] : defaultAppDir();
      if (!appDir) throw new UserError('--app-dir needs a folder', 'for example `forchetta setup --app-dir /Applications`');
      checkOptions(
        'setup',
        args.filter((_, index) => at < 0 || index !== at + 1),
        ['--yes', '--force', '--diff', '--app-dir', '--no-restart'],
      );
      return setupCommand({ yes: args.includes('--yes'), force: args.includes('--force'), diff: args.includes('--diff'), appDir, restart: !args.includes('--no-restart') }, io);
    }
    case 'update':
      checkOptions('update', rest, ['--check', '--page']);
      return updateCommand({ check: rest.includes('--check'), page: rest.includes('--page') }, io);
    case 'team':
      return teamCommand(rest, io);
    case 'auto':
      return autoCommand(rest, io);
    case 'reopen':
      return reopenCommand(rest, io);
    case 'report':
      return reportCommand(rest, io);
    case 'hooks': {
      const action = rest[0];
      if (action !== 'install' && action !== 'uninstall') {
        const near = action ? closest(action, ['install', 'uninstall']) : undefined;
        throw new UserError(
          action ? `unknown action "${action}" for hooks` : 'hooks needs an action: install or uninstall',
          near ? `did you mean \`forchetta hooks ${near}\`?` : 'see `forchetta hooks --help`',
        );
      }
      checkOptions('hooks', rest.slice(1), ['--yes', '--diff']);
      return hooksCommand(action, { yes: rest.includes('--yes'), diff: rest.includes('--diff') }, io);
    }
    case undefined:
    case 'help':
    case '-h':
    case '--help': {
      const topic = command === 'help' ? rest[0] : undefined;
      const text = topic ? commandHelp(topic, io.style) : mainHelp(io.style);
      if (!text) throw new UserError(`no command is called "${topic}"`, 'see `forchetta --help`');
      io.stdout(text);
      return 0;
    }
    case '--version':
    case '-V':
      io.stdout(`${VERSION}\n`);
      return 0;
    default: {
      const near = command.startsWith('-') ? undefined : suggestCommand(command);
      throw new UserError(
        `unknown ${command.startsWith('-') ? 'option' : 'command'} "${command}"`,
        near ? `did you mean \`${near}\`?` : 'see `forchetta --help` for the commands',
      );
    }
  }
}

function printError(error: unknown): void {
  const s = io.errorStyle;
  const head = s.color ? `${s.red('✗')} ` : 'forchetta: ';
  if (error instanceof UserError) {
    const hint = error.hint ? `\n  ${s.color ? `${s.dim('→')} ` : ''}${code(error.hint, s)}` : '';
    io.stderr(`${head}${code(error.message, s)}${hint}\n`);
  } else {
    io.stderr(`${head}${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  }
}

main(process.argv.slice(2)).then(
  (status) => output.exit(status),
  (error: unknown) => {
    printError(error);
    output.exit(1);
  },
);
