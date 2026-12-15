import { openableUrl } from '../shared/artifacts.ts';
import { shell } from './connection.ts';

// How the page opens a link: in the default browser, where you are signed in. On a Mac the app asks macOS, and
// checks the link first. On Windows, in WSL and on Linux the window of `forchetta open` is a browser with a profile of
// its own, signed in nowhere and maybe not your default one: the daemon hands the link to the system
// (daemon/links.ts). A new tab of the browser of the page when neither can: in the demo, with a daemon of an earlier
// version, without the connection, or when the daemon found no program to open it.

let throughDaemon: ((url: string) => boolean) | undefined;

/** The daemon that opens the links, while it can; false from it: the link did not go. */
export const openLinksThrough = (open: ((url: string) => boolean) | undefined): void => {
  throughDaemon = open;
};

/** A new tab of the browser that holds the page. */
export function openInTab(url: string): void {
  if (openableUrl(url)) window.open(url, '_blank', 'noopener,noreferrer');
}

/** Opens a link in the default browser: through the app, or the daemon, else in a new tab. */
export function openLink(url: string): void {
  if (!openableUrl(url)) return;
  const app = shell();
  if (app) app.postMessage({ type: 'openUrl', url });
  else if (!throughDaemon?.(url)) openInTab(url);
}
