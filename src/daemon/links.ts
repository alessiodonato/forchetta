import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { openableUrl } from '../shared/artifacts.ts';
import { which } from '../shared/config.ts';
import { basename } from '../shared/fspath.ts';
import { PLATFORM, type Platform } from '../shared/platform.ts';
import { system32 } from '../shared/windows.ts';

// The links of the page, in the default browser of the system. On a Mac the app hands them to macOS. Elsewhere the
// window of `forchetta open` is a browser with a profile of its own (cli/open.ts): a link opened from there would stay
// in it, in a browser that may not be your default one, and where you are signed in nowhere. So the page sends the
// link here (ui/links.ts), and the daemon starts the program of the system with it: after the check the page and the
// app make (https; http only on this computer), as the URL writes it, and without a shell.

/** A longer link is not opened: it would not be cut, and Windows has a limit to a command line. */
export const MAX_LINK = 8192;

/** Where the daemon opens the links of the page: where no app is around it. */
export const opensLinks = (platform: Platform | undefined = PLATFORM): boolean => platform === 'windows' || platform === 'wsl' || platform === 'linux';

export interface LinkOpener {
  file: string;
  args: string[];
  /** A program of Windows started from WSL wants a folder of Windows. */
  cwd?: string;
}

/** A desktop to open a browser on: without one, xdg-open would start a browser of the terminal, that nobody sees. */
const hasDesktop = (env: NodeJS.ProcessEnv): boolean => Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);

/** The program that opens a link in the default browser, with its arguments; undefined when there is none. */
export function linkOpener(
  url: string,
  platform: Platform | undefined = PLATFORM,
  exists: (path: string) => boolean = existsSync,
  find: (name: string) => string | undefined = (name) => which(name),
  env: NodeJS.ProcessEnv = process.env,
): LinkOpener | undefined {
  if (platform === 'windows') return { file: system32('rundll32.exe', env), args: ['url.dll,FileProtocolHandler', url] };
  if (platform === 'wsl') {
    // The default browser of Windows, where the window is.
    const wslview = find('wslview');
    if (wslview) return { file: wslview, args: [url] };
    const rundll = '/mnt/c/Windows/System32/rundll32.exe';
    if (exists(rundll)) return { file: rundll, args: ['url.dll,FileProtocolHandler', url], cwd: '/mnt/c' };
  }
  if ((platform === 'linux' || platform === 'wsl') && hasDesktop(env)) {
    const opener = find('xdg-open');
    if (opener) return { file: opener, args: [url] };
  }
  return undefined;
}

/** Starts a program apart from the daemon: true once it started. */
export function startApart(opener: LinkOpener): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(opener.file, opener.args, { detached: true, stdio: 'ignore', ...(opener.cwd ? { cwd: opener.cwd } : {}) });
    child.on('error', () => resolve(false));
    child.on('spawn', () => {
      child.unref();
      resolve(true);
    });
  });
}

export interface LinkOptions {
  platform?: Platform;
  exists?: (path: string) => boolean;
  find?: (name: string) => string | undefined;
  env?: NodeJS.ProcessEnv;
  start?: (opener: LinkOpener) => Promise<boolean>;
  /** Why a link did not open, for the log; never the link, which may carry what is private. */
  log?: (line: string) => void;
}

/** Opens a link of the page in the default browser; false when it is not one to open, or nothing opened it. */
export async function openInDefaultBrowser(text: string, options: LinkOptions = {}): Promise<boolean> {
  if (text.length > MAX_LINK || !openableUrl(text)) return false;
  // As the URL writes it: no space or quote that would split it on a command line.
  const url = new URL(text).href;
  const opener = linkOpener(url, options.platform, options.exists, options.find, options.env);
  if (!opener) {
    options.log?.('a link: no program here opens it in the default browser, the page opens it itself');
    return false;
  }
  const started = await (options.start ?? startApart)(opener);
  if (!started) options.log?.(`a link: ${basename(opener.file)} did not start, the page opens it itself`);
  return started;
}
