import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, homedir, join } from '../shared/fspath.ts';
import { paths } from '../shared/paths.ts';

// The daemon kept alive by macOS (`forchetta daemon keepalive on`): a LaunchAgent that starts it at login and again
// when it stops by mistake. A daemon stopped on purpose (`forchetta daemon stop`, exit code 0) stays stopped until
// the next login, or until the app or the CLI start it. Only on a Mac: elsewhere the CLI starts the daemon when it needs it.

export const LAUNCH_AGENT_LABEL = 'dev.forchetta.daemon';

export const launchAgentFile = (home = homedir()): string => join(home, 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`);

/**
 * The folder macOS protects (its privacy settings) where this Forchetta or its data are: ~/Desktop, ~/Documents,
 * ~/Downloads, iCloud Drive or a disk under /Volumes. launchd cannot start the daemon from there
 * (`posix_spawn … Operation not permitted`, exit 78) while the app and a terminal can. undefined when none.
 */
export function protectedFolder(places: readonly string[] = [paths.daemonJs, paths.varDir], home = homedir()): string | undefined {
  const guarded = ['Desktop', 'Documents', 'Downloads', 'Library/Mobile Documents'];
  for (const place of places) {
    for (const name of guarded) {
      const folder = join(home, name);
      if (place === folder || place.startsWith(`${folder}/`)) return `~/${name}`;
    }
    if (place.startsWith('/Volumes/')) return place.split('/').slice(0, 3).join('/');
  }
  return undefined;
}

/** What `launchctl print` says of the LaunchAgent: the pid of the daemon it runs, and how its last run ended. */
export function parseLaunchctlPrint(text: string): { pid?: number; lastExit?: string } {
  const pid = /^\s*pid = (\d+)\s*$/m.exec(text)?.[1];
  const lastExit = /^\s*last exit code = (.+?)\s*$/m.exec(text)?.[1];
  return { ...(pid ? { pid: Number(pid) } : {}), ...(lastExit ? { lastExit } : {}) };
}

const xml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The property list of the LaunchAgent: node and the daemon by their full paths, the PATH of who turned it on. */
export function launchAgentPlist(node: string, env: NodeJS.ProcessEnv = process.env): string {
  const variables: Record<string, string> = { PATH: env.PATH ?? '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin' };
  if (env.FORCHETTA_VAR) variables.FORCHETTA_VAR = env.FORCHETTA_VAR;
  if (env.LANG) variables.LANG = env.LANG;
  const entries = Object.entries(variables)
    .map(([name, value]) => `      <key>${xml(name)}</key>\n      <string>${xml(value)}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${LAUNCH_AGENT_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
      <string>${xml(node)}</string>
      <string>${xml(paths.daemonJs)}</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${xml(paths.varDir)}</string>
    <key>EnvironmentVariables</key>
    <dict>
${entries}
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
      <key>SuccessfulExit</key>
      <false/>
    </dict>
    <key>ThrottleInterval</key>
    <integer>10</integer>
    <key>ProcessType</key>
    <string>Interactive</string>
    <key>StandardOutPath</key>
    <string>/dev/null</string>
    <key>StandardErrorPath</key>
    <string>${xml(paths.log)}</string>
  </dict>
</plist>
`;
}

const domain = (): string => `gui/${userInfo().uid}`;

function launchctl(args: string[]): { ok: boolean; output: string } {
  const result = spawnSync('/bin/launchctl', args, { encoding: 'utf8', timeout: 10_000 });
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() };
}

/** Writes the LaunchAgent and loads it: macOS starts the daemon now (no other one must be running) and at login. */
export function installLaunchAgent(node: string): { ok: true } | { ok: false; error: string } {
  if (process.platform !== 'darwin') return { ok: false, error: 'the daemon is kept alive only on a Mac, by launchd' };
  const file = launchAgentFile();
  mkdirSync(dirname(file), { recursive: true });
  // Loaded already (an older copy): unloaded first, so that the new one is read.
  if (existsSync(file)) launchctl(['bootout', `${domain()}/${LAUNCH_AGENT_LABEL}`]);
  writeFileSync(file, launchAgentPlist(node), { mode: 0o644 });
  const loaded = launchctl(['bootstrap', domain(), file]);
  return loaded.ok ? { ok: true } : { ok: false, error: `launchctl bootstrap: ${loaded.output || 'it failed'}` };
}

/** Unloads the LaunchAgent (which stops the daemon it runs) and removes its file. */
export function removeLaunchAgent(): { ok: true; was: boolean } | { ok: false; error: string } {
  const file = launchAgentFile();
  if (!existsSync(file)) return { ok: true, was: false };
  launchctl(['bootout', `${domain()}/${LAUNCH_AGENT_LABEL}`]);
  try {
    rmSync(file);
  } catch (error) {
    return { ok: false, error: `${file} not removed: ${String(error)}` };
  }
  return { ok: true, was: true };
}

/** The LaunchAgent as launchd has it: undefined when it is not loaded. */
export function launchAgentState(): { pid?: number; lastExit?: string } | undefined {
  if (process.platform !== 'darwin') return undefined;
  const printed = launchctl(['print', `${domain()}/${LAUNCH_AGENT_LABEL}`]);
  return printed.ok ? parseLaunchctlPrint(printed.output) : undefined;
}

/** Asks macOS to start the daemon of the LaunchAgent, when there is one; false when it cannot. */
export function kickstartLaunchAgent(): boolean {
  if (process.platform !== 'darwin') return false;
  if (!existsSync(launchAgentFile())) return false;
  return launchctl(['kickstart', `${domain()}/${LAUNCH_AGENT_LABEL}`]).ok;
}
