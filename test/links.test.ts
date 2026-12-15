import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerMessage } from '../src/daemon/hub.ts';
import { type LinkOpener, linkOpener, MAX_LINK, openInDefaultBrowser, opensLinks, startApart } from '../src/daemon/links.ts';
import { PROTOCOL, type SystemInfo } from '../src/shared/system.ts';
import { system32 } from '../src/shared/windows.ts';
import { openLink, openLinksThrough } from '../src/ui/links.ts';
import { Store } from '../src/ui/store.ts';

// The links of the page, in the default browser, where you are signed in. On a Mac the app opens them. Elsewhere the
// window of `forchetta open` is a browser with a profile of its own, so the daemon hands them to the system.

const nowhere = (): boolean => false;
const nothing = (): undefined => undefined;
const DESKTOP = { DISPLAY: ':0' };
const NOW = 1_800_000_000_000;

describe('the program that opens a link', () => {
  it('is the one of the system, where no app is around the page', () => {
    expect((['windows', 'wsl', 'linux', 'macos'] as const).map((platform) => opensLinks(platform))).toEqual([true, true, true, false]);
  });

  it('on Windows, Windows itself: rundll32 and its handler of addresses, with no shell', () => {
    const env = { SystemRoot: 'C:\\Windows' };
    expect(linkOpener('https://claude.ai/', 'windows', nowhere, nothing, env)).toEqual({ file: system32('rundll32.exe', env), args: ['url.dll,FileProtocolHandler', 'https://claude.ai/'] });
  });

  it('in WSL, the default browser of Windows: wslview, else rundll32 from a folder of Windows, else xdg-open on a desktop', () => {
    const url = 'https://claude.ai/';
    const rundll = '/mnt/c/Windows/System32/rundll32.exe';
    expect(linkOpener(url, 'wsl', () => true, (name) => `/usr/bin/${name}`, DESKTOP)).toEqual({ file: '/usr/bin/wslview', args: [url] });
    expect(linkOpener(url, 'wsl', (path) => path === rundll, (name) => (name === 'xdg-open' ? '/usr/bin/xdg-open' : undefined), DESKTOP)).toEqual({ file: rundll, args: ['url.dll,FileProtocolHandler', url], cwd: '/mnt/c' });
    expect(linkOpener(url, 'wsl', nowhere, (name) => (name === 'xdg-open' ? '/usr/bin/xdg-open' : undefined), DESKTOP)).toEqual({ file: '/usr/bin/xdg-open', args: [url] });
    expect(linkOpener(url, 'wsl', nowhere, nothing, DESKTOP)).toBeUndefined();
  });

  it('on Linux, xdg-open with a desktop only: without one it would start a browser of the terminal that nobody sees', () => {
    const url = 'https://claude.ai/';
    const find = (name: string): string | undefined => (name === 'xdg-open' ? '/usr/bin/xdg-open' : undefined);
    expect(linkOpener(url, 'linux', nowhere, find, DESKTOP)).toEqual({ file: '/usr/bin/xdg-open', args: [url] });
    expect(linkOpener(url, 'linux', nowhere, find, { WAYLAND_DISPLAY: 'wayland-0' })).toEqual({ file: '/usr/bin/xdg-open', args: [url] });
    expect(linkOpener(url, 'linux', nowhere, find, {})).toBeUndefined();
    expect(linkOpener(url, 'linux', nowhere, nothing, DESKTOP)).toBeUndefined();
  });

  it('none on a Mac, where the app opens them', () => {
    expect(linkOpener('https://claude.ai/', 'macos', () => true, (name) => `/usr/bin/${name}`, DESKTOP)).toBeUndefined();
  });
});

describe('a link the daemon opens', () => {
  const started: LinkOpener[] = [];
  const start = async (opener: LinkOpener): Promise<boolean> => {
    started.push(opener);
    return true;
  };
  const onWindows = { platform: 'windows' as const, env: { SystemRoot: 'C:\\Windows' }, start };
  afterEach(() => {
    started.length = 0;
  });

  it('goes as the URL writes it: no space or quote that would split it on a command line', async () => {
    expect(await openInDefaultBrowser('https://example.com/a b?q="x"&r=1#top', onWindows)).toBe(true);
    expect(started.map((opener) => opener.args[1])).toEqual(['https://example.com/a%20b?q=%22x%22&r=1#top']);
  });

  it('only when the page would open it too: https, http on this computer, without a name and a password', async () => {
    const refused = ['http://example.com/', 'javascript:alert(1)', 'file:///C:/Windows/System32/calc.exe', 'ms-msdt:/id PCWDiagnostic', 'search-ms:query=x', 'https://me:secret@example.com/', '\\\\server\\share\\x.exe', 'C:\\Windows\\System32\\calc.exe', ''];
    for (const text of refused) expect(await openInDefaultBrowser(text, onWindows)).toBe(false);
    expect(started).toEqual([]);
    expect(await openInDefaultBrowser('http://localhost:3000/', onWindows)).toBe(true);
    expect(started.map((opener) => opener.args[1])).toEqual(['http://localhost:3000/']);
  });

  it('not when it is longer than a command line should be', async () => {
    expect(await openInDefaultBrowser(`https://example.com/?q=${'a'.repeat(MAX_LINK)}`, onWindows)).toBe(false);
    expect(started).toEqual([]);
  });

  it('says in the log why it did not open, never the link', async () => {
    const lines: string[] = [];
    const log = (line: string): void => {
      lines.push(line);
    };
    expect(await openInDefaultBrowser('https://example.com/?token=secret', { platform: 'linux', find: nothing, env: DESKTOP, log })).toBe(false);
    expect(await openInDefaultBrowser('https://example.com/?token=secret', { ...onWindows, start: async () => false, log })).toBe(false);
    expect(lines).toEqual(['a link: no program here opens it in the default browser, the page opens it itself', 'a link: rundll32.exe did not start, the page opens it itself']);
  });

  it('starts the program apart from the daemon, and knows when it could not', async () => {
    expect(await startApart({ file: process.execPath, args: ['-e', ''] })).toBe(true);
    expect(await startApart({ file: '/no/such/program', args: [] })).toBe(false);
  });
});

describe('the page', () => {
  const opened: string[] = [];
  beforeEach(() => {
    vi.stubGlobal('window', {
      open: (url: string, target: string, features: string) => {
        opened.push(`${url} ${target} ${features}`);
        return null;
      },
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    openLinksThrough(undefined);
    opened.length = 0;
  });

  it('in the app hands the link to it, as before', () => {
    const posted: unknown[] = [];
    (window as { webkit?: unknown }).webkit = { messageHandlers: { forchetta: { postMessage: (message: unknown) => posted.push(message) } } };
    openLinksThrough(() => true);
    openLink('https://claude.ai/artifact/x');
    expect(posted).toEqual([{ type: 'openUrl', url: 'https://claude.ai/artifact/x' }]);
    expect(opened).toEqual([]);
  });

  it('in a browser sends it to the daemon, and opens a tab itself only when it did not go', () => {
    const sent: string[] = [];
    openLinksThrough((url) => {
      sent.push(url);
      return url.startsWith('https://claude.ai/');
    });
    openLink('https://claude.ai/artifact/x');
    openLink('https://example.com/');
    openLink('http://example.com/');
    expect(sent).toEqual(['https://claude.ai/artifact/x', 'https://example.com/']);
    expect(opened).toEqual(['https://example.com/ _blank noopener,noreferrer']);
  });

  it('with no daemon that opens links, in a new tab', () => {
    openLink('https://claude.ai/');
    expect(opened).toEqual(['https://claude.ai/ _blank noopener,noreferrer']);
  });

  it('sends the link only to a daemon that says it opens them, and opens in a tab one it could not', () => {
    const system = (opens: boolean): SystemInfo => ({ version: '0.13.7', platform: 'windows', ...(opens ? { opensLinks: true } : {}), protocol: PROTOCOL, checks: [], features: [], claude: { tested: '2.1.322' }, settings: {} as SystemInfo['settings'], varDir: '~', logFile: '~/log' });
    const store = new Store();
    store.apply({ type: 'hello', now: NOW, agents: [], settings: { replace: 'lru', arricurdaiNotes: false } });
    const sent: unknown[] = [];
    store.send = (message) => (sent.push(message), true);
    // A daemon of an earlier version, or the demo.
    expect(store.openLink('https://claude.ai/')).toBe(false);
    store.apply({ type: 'system', now: NOW, system: system(false) });
    expect(store.openLink('https://claude.ai/')).toBe(false);
    store.apply({ type: 'system', now: NOW, system: system(true) });
    expect(store.openLink('https://claude.ai/')).toBe(true);
    expect(sent).toEqual([{ type: 'openUrl', url: 'https://claude.ai/' }]);
    // Without the connection.
    store.send = () => false;
    expect(store.openLink('https://claude.ai/')).toBe(false);
    const answer: ServerMessage = { type: 'linkNotOpened', now: NOW, url: 'https://claude.ai/' };
    store.apply(answer);
    expect(opened).toEqual(['https://claude.ai/ _blank noopener,noreferrer']);
  });
});
