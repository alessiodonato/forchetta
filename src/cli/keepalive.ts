import { appendFileSync } from 'node:fs';
import { logLine } from '../daemon/log.ts';
import type { DaemonInfo } from '../shared/daemon-client.ts';
import { paths } from '../shared/paths.ts';

// `forchetta daemon keepalive on|off`, also when the button of Settings asks for it (daemon/features.ts): the daemon
// that runs hands over to the one of macOS (its LaunchAgent, daemon/launch-agent.ts), or the other way round. The
// steps are lent, so that their order, and what happens when macOS does not start the daemon, are tested without
// launchd.

export interface KeepaliveSteps {
  /** The folder macOS protects where this Forchetta is (launch-agent.ts, protectedFolder): launchd cannot start it. */
  blocked: () => string | undefined;
  running: () => Promise<DaemonInfo | undefined>;
  /** Asks the daemon that runs to stop (POST /api/shutdown). */
  stop: (info: DaemonInfo) => Promise<void>;
  install: () => { ok: true } | { ok: false; error: string };
  /** What launchd says of the LaunchAgent: the pid of the daemon it runs, how its last run ended. */
  launchd: () => { pid?: number; lastExit?: string } | undefined;
  remove: () => { ok: true; was: boolean } | { ok: false; error: string };
  /** Starts the daemon as `forchetta daemon start` does. */
  start: () => Promise<DaemonInfo | undefined>;
  sleep: (ms: number) => Promise<void>;
}

export type KeepaliveOn = { ok: true; started: DaemonInfo } | { ok: false; error: string; blocked?: string };

/**
 * The daemon of now stops first, and macOS starts the one of the LaunchAgent at once: it counts once the daemon that
 * answers is the one launchd runs. When macOS does not take the LaunchAgent, or does not start the daemon (from a
 * folder it protects, say), no one is left without a daemon: the LaunchAgent goes, and the daemon starts as before.
 */
export async function keepaliveOn(steps: KeepaliveSteps): Promise<KeepaliveOn> {
  // Where macOS would not start it, nothing stops.
  const blocked = steps.blocked();
  if (blocked) return { ok: false, error: `macOS does not let launchd start Forchetta from ${blocked}, where it is`, blocked };
  const info = await steps.running();
  if (info) {
    await steps.stop(info);
    for (let attempt = 0; attempt < 30 && (await steps.running()); attempt++) await steps.sleep(100);
  }
  const installed = steps.install();
  if (installed.ok) {
    for (let attempt = 0; attempt < 80; attempt++) {
      const started = await steps.running();
      if (started && steps.launchd()?.pid === started.pid) return { ok: true, started };
      await steps.sleep(100);
    }
  }
  const said = installed.ok ? steps.launchd()?.lastExit : undefined;
  steps.remove();
  await steps.start();
  return { ok: false, error: installed.ok ? `macOS did not start the daemon${said ? ` (last exit ${said})` : ''}` : installed.error };
}

/** macOS no longer keeps the daemon alive, which stops the daemon it ran; then the daemon starts as before. */
export async function keepaliveOff(steps: KeepaliveSteps): Promise<{ ok: true; was: boolean } | { ok: false; error: string }> {
  const removed = steps.remove();
  if (!removed.ok) return removed;
  if (removed.was) await steps.start();
  return removed;
}

/**
 * An error of these commands in the log of the daemon, as an ERROR line that `forchetta doctor` shows: also when the
 * button of Settings started the command, and no terminal shows what it said.
 */
export function errorInLog(message: string, file = paths.log): void {
  try {
    appendFileSync(file, logLine('error', message), { mode: 0o600 });
  } catch {
    // No log to write in: the error is said all the same.
  }
}
