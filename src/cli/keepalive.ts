import type { DaemonInfo } from '../shared/daemon-client.ts';

// `forchetta daemon keepalive on|off`, also when the button of Settings asks for it (daemon/features.ts): the daemon
// that runs hands over to the one of macOS (its LaunchAgent, daemon/launch-agent.ts), or the other way round. The
// steps are lent, so that their order, and what happens when macOS does not take the LaunchAgent, are tested without
// launchd.

export interface KeepaliveSteps {
  running: () => Promise<DaemonInfo | undefined>;
  /** Asks the daemon that runs to stop (POST /api/shutdown). */
  stop: (info: DaemonInfo) => Promise<void>;
  install: () => { ok: true } | { ok: false; error: string };
  remove: () => { ok: true; was: boolean } | { ok: false; error: string };
  /** Starts the daemon as `forchetta daemon start` does. */
  start: () => Promise<DaemonInfo | undefined>;
  sleep: (ms: number) => Promise<void>;
}

/**
 * The daemon of now stops first, and macOS starts the one of the LaunchAgent at once. When macOS does not take it, no
 * one is left without a daemon: the LaunchAgent goes, and the daemon starts as before.
 */
export async function keepaliveOn(steps: KeepaliveSteps): Promise<{ ok: true; started?: DaemonInfo } | { ok: false; error: string }> {
  const info = await steps.running();
  if (info) {
    await steps.stop(info);
    for (let attempt = 0; attempt < 30 && (await steps.running()); attempt++) await steps.sleep(100);
  }
  const installed = steps.install();
  if (!installed.ok) {
    steps.remove();
    await steps.start();
    return installed;
  }
  let started: DaemonInfo | undefined;
  for (let attempt = 0; attempt < 50 && !(started = await steps.running()); attempt++) await steps.sleep(100);
  return started ? { ok: true, started } : { ok: true };
}

/** macOS no longer keeps the daemon alive, which stops the daemon it ran; then the daemon starts as before. */
export async function keepaliveOff(steps: KeepaliveSteps): Promise<{ ok: true; was: boolean } | { ok: false; error: string }> {
  const removed = steps.remove();
  if (!removed.ok) return removed;
  if (removed.was) await steps.start();
  return removed;
}
