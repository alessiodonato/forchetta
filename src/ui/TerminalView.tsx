import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import { type ILink, Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { SessionColor } from '../shared/agent.ts';
import { linksIn } from '../shared/artifacts.ts';
import { openLink } from './links.ts';
import { pastedFiles } from './attach.ts';
import { token } from './connection.ts';
import { GlyphFilter } from './glyphs.ts';
import { clipboardKey, imagePasteKey, isFocusReport, takeKey } from './layout.ts';
import { markMessages } from './marks.ts';
import { commandKey, IS_MAC, keyText } from './platform.ts';
import type { SelectionPlace } from './store.ts';
import { terminalTheme } from './terminal-theme.ts';
import { onThemeChange, resolvedTheme } from './theme.ts';
import { messageMarks, onMessageMarks, onTerminalFontSize, terminalFontSize } from './prefs.ts';

// The terminal of a pane: xterm.js on a WebSocket of the daemon, which runs `tmux attach` for the session. Closing
// the pane closes the socket, and the daemon detaches that tmux client: the session goes on.

// Apple Symbols draws ⏺ and the other symbols of Claude Code as text, one cell wide: without it WebKit falls back
// to the color emoji, two cells wide over the next letter.
const FALLBACK_FONTS = IS_MAC ? 'ui-monospace, "SF Mono", Menlo, "Apple Symbols", monospace' : '"Cascadia Mono", Consolas, "Segoe UI Symbol", ui-monospace, monospace';
const FONTS = `"JetBrains Mono", ${FALLBACK_FONTS}`;

/**
 * The links on line `y` (from 1) of the screen, for xterm.js. A link can go on over the next lines when the terminal
 * wraps a long line: the whole wrapped line is read, and each link is placed by its cells. `over` is told when the
 * pointer comes on a link and when it leaves it.
 */
function linksAt(term: Terminal, y: number, open: (url: string) => void, over: (on: boolean) => void): ILink[] | undefined {
  const buffer = term.buffer.active;
  let first = y - 1;
  while (first > 0 && buffer.getLine(first)?.isWrapped) first--;
  let last = first;
  while (buffer.getLine(last + 1)?.isWrapped) last++;
  let text = '';
  for (let row = first; row <= last; row++) text += buffer.getLine(row)?.translateToString(row === last) ?? '';
  const cols = term.cols;
  const cell = (offset: number) => ({ x: (offset % cols) + 1, y: first + Math.floor(offset / cols) + 1 });
  const links = linksIn(text)
    .map(({ url, index }): ILink => ({
      range: { start: cell(index), end: cell(index + url.length - 1) },
      text: url,
      decorations: { pointerCursor: true, underline: true },
      hover: () => {
        over(true);
        if (term.element) term.element.title = keyText('⌘-click to open in the browser');
      },
      leave: () => {
        over(false);
        if (term.element) term.element.title = '';
      },
      activate: (event: MouseEvent, link: string) => {
        if (commandKey(event)) open(link);
      },
    }))
    .filter((link) => link.range.start.y <= y && y <= link.range.end.y);
  return links.length > 0 ? links : undefined;
}

/**
 * JetBrains Mono, loaded once for all the panes. xterm.js measures its cells with the font it has when it opens:
 * a terminal that opens before the font is there starts with the fallback and switches when it arrives.
 */
let fontReady = false;
const fontLoaded: Promise<void> =
  typeof document === 'undefined' || !document.fonts
    ? Promise.resolve()
    : Promise.all([document.fonts.load('400 13px "JetBrains Mono"'), document.fonts.load('700 13px "JetBrains Mono"')]).then(
        () => {
          fontReady = true;
        },
        () => {
          // No font: the fallback stays.
        },
      );

/** The history of a terminal with no tmux, and the Windows it draws for. */
const HOSTED_HISTORY = 5000;
const WINDOWS_11 = 22000;

/** How far the mouse moves with the button down before it is a drag, not a click: a click selects nothing. */
const DRAG_PX = 5;

/** Ended: tmux closed the client because the session is over. Lost: the daemon cannot be reached. */
export type TerminalStatus = 'connecting' | 'open' | 'ended' | 'lost';

declare global {
  interface Window {
    /** For the tests of the app: the terminals of the open panes. */
    forchettaDebug?: { terminals: Map<string, Terminal>; domRenderer?: boolean; store?: unknown };
  }
}

interface Props {
  /** The session, or the plain terminal (`shell`), it shows. */
  agentId: string;
  /** A plain terminal (Shells.tsx): its own scroll and selection, no tmux under it. */
  shell?: boolean;
  /** The color of the session: a tint in the background of the terminal. */
  color?: SessionColor;
  /** Typing or clicking in the terminal. */
  onUse: () => void;
  onStatus: (status: TerminalStatus) => void;
  /** Windows: no tmux between this terminal and the session. The history is here, and so is what you select. */
  hosted?: boolean;
  /** Focus the terminal when the pane opens or is activated: when this changes, and is not -1 (see layout.ts). */
  focusKey: number;
  /**
   * A drag in the terminal: tmux selects (its mouse is on) and copies when it ends, so the press and the end of the
   * drag are told, and the daemon reads the copy. An Option-drag is selected by xterm.js here: its text comes at once.
   */
  onDragStart?: () => void;
  onDragEnd?: (place: SelectionPlace) => void;
  onSelectText?: (text: string, place: SelectionPlace) => void;
  /** Set while the terminal is open: pastes text into the prompt as you would, and gives it the keyboard. */
  pasteRef?: { current: ((text: string) => void) | undefined };
  /** Files pasted with no text that Claude Code does not take from the clipboard itself: the pane gives them to the session. */
  onPasteFiles?: (files: File[]) => void;
}

export function TerminalView({ agentId, shell = false, color, hosted = false, onUse, onStatus, focusKey, onDragStart, onDragEnd, onSelectText, pasteRef, onPasteFiles }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const callbacks = useRef({ onUse, onStatus, onDragStart, onDragEnd, onSelectText, onPasteFiles });
  // Dark or light, as the page: the terminal follows a change of theme while it is open.
  const [mode, setMode] = useState(resolvedTheme);
  useEffect(() => onThemeChange(setMode), []);
  callbacks.current = { onUse, onStatus, onDragStart, onDragEnd, onSelectText, onPasteFiles };

  useEffect(() => {
    const element = host.current;
    const auth = token();
    if (!element || !auth) return;
    // The pointer on a link, of either kind: xterm.js tells when it comes on one and when it leaves.
    let onLink = false;
    const over = (on: boolean): void => {
      onLink = on;
    };
    const term = new Terminal({
      fontFamily: fontReady ? FONTS : FALLBACK_FONTS,
      fontSize: terminalFontSize(),
      lineHeight: 1.3,
      // A safety net under the colors of terminal-theme.ts: xterm.js lightens any text that would read below this
      // contrast with its background. 3, not 4.5: higher, the subtle grays of Claude Code would become as light
      // as the inactive ones, and the difference between them would go.
      minimumContrastRatio: 3,
      cursorBlink: false,
      // Option must stay Option: on an Italian keyboard it types @, # and the square brackets.
      macOptionIsMeta: false,
      macOptionClickForcesSelection: true,
      // The history is in tmux: the wheel scrolls it (mouse on). A second one here would only show a scrollbar.
      scrollback: hosted || shell ? HOSTED_HISTORY : 0,
      // The pseudo-terminal of Windows draws in its own way when it changes size.
      ...(hosted ? { windowsPty: { backend: 'conpty' as const, buildNumber: WINDOWS_11 } } : {}),
      theme: terminalTheme(color, resolvedTheme()),
      // Links that the program marks itself (OSC 8): ⌘-click opens them, as in the Terminal.
      linkHandler: {
        activate: (event, text) => {
          if (commandKey(event)) openLink(text);
        },
        hover: () => over(true),
        leave: () => over(false),
        allowNonHttpProtocols: false,
      },
    });
    // The links written as plain text: ⌘-click opens them in the browser. A plain click stays with tmux (its mouse is on).
    term.registerLinkProvider({
      provideLinks: (y, callback) => callback(linksAt(term, y, (url) => openLink(url), over)),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(element);
    // WebGL draws faster; the DOM renderer is the fallback, and what the snapshots of the tests can see.
    if (!window.forchettaDebug?.domRenderer) try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      term.loadAddon(webgl);
    } catch {
      // No WebGL: xterm.js draws with the DOM.
    }
    // A ⌘-click on a link (Ctrl elsewhere) is for the link alone. When the program asks for the mouse, as tmux does
    // and Claude Code in fullscreen, xterm.js sends it the click too, and Claude Code opens a link clicked with Ctrl
    // itself: a second time (issue #21). xterm.js 6.0 finds the links on the screen of the terminal and sends the mouse
    // from the element around it, so the press stops in between; the terminal takes the keyboard, as on any press.
    const screen = term.element?.querySelector<HTMLElement>('.xterm-screen');
    const onLinkPress = (event: MouseEvent): void => {
      if (!onLink || !commandKey(event) || term.modes.mouseTrackingMode === 'none') return;
      event.preventDefault();
      event.stopPropagation();
      term.focus();
    };
    screen?.addEventListener('mousedown', onLinkPress);
    fit.fit();
    terminal.current = term;
    window.forchettaDebug?.terminals.set(agentId, term);
    // Your messages, marked on the left (Settings, "This window").
    const marks = markMessages(term, () => !shell && messageMarks());
    const stopMarks = onMessageMarks(marks.update);
    let disposed = false;
    if (!fontReady) {
      void fontLoaded.then(() => {
        if (disposed || !fontReady) return;
        // A new font family makes xterm.js measure its cells again; then the pane fits them.
        term.options.fontFamily = FONTS;
        try {
          fit.fit();
        } catch {
          // Not visible right now: the ResizeObserver fits it later.
        }
      });
    }

    const url = `ws://${location.host}/term?token=${encodeURIComponent(auth)}&${shell ? 'shell' : 'agent'}=${encodeURIComponent(agentId)}&cols=${term.cols}&rows=${term.rows}`;
    const socket = new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    const send = (message: unknown): void => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
    };
    callbacks.current.onStatus('connecting');
    socket.onopen = () => {
      callbacks.current.onStatus('open');
      send({ type: 'resize', cols: term.cols, rows: term.rows });
    };
    const glyphs = new GlyphFilter();
    let answering = !shell;
    socket.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) term.write(glyphs.push(new Uint8Array(event.data)));
      // A plain terminal shown again drew all it had: from here on what xterm.js answers is for the shell.
      else term.write('', () => (answering = true));
    };
    socket.onclose = (event) => callbacks.current.onStatus(event.code === 4000 ? 'ended' : 'lost');

    term.onData((data) => {
      if (!answering) return;
      send({ type: 'input', data });
      if (!isFocusReport(data)) callbacks.current.onUse();
    });
    term.onBinary((data) => send({ type: 'input', data, binary: true }));
    term.onResize(({ cols, rows }) => send({ type: 'resize', cols, rows }));
    term.attachCustomKeyEventHandler((event) => {
      const clipboard = clipboardKey(event, term.hasSelection(), IS_MAC);
      if (clipboard === 'copy') {
        event.preventDefault();
        void navigator.clipboard?.writeText(term.getSelection()).catch(() => undefined);
        term.clearSelection();
        return false;
      }
      // Not read by xterm.js (it would send ^V): the browser pastes, and xterm.js takes the paste.
      if (clipboard === 'paste') return false;
      // Shift+Enter is for the prompt of Claude Code: in a plain terminal it is an Enter.
      if (shell) return true;
      return takeKey(event, (data) => {
        send({ type: 'input', data });
        callbacks.current.onUse();
      });
    });
    // An image pasted with no text, off a Mac: Claude Code takes it from the clipboard itself, at its own key, Alt+V on
    // Windows and Ctrl+V elsewhere (in WSL it takes both). Other files, and on a Mac (⌘V) images too, are given to the
    // session by the pane, as a file dropped on it.
    const onPaste = (event: ClipboardEvent): void => {
      const files = pastedFiles(event.clipboardData);
      if (files.length === 0) return;
      const native = !IS_MAC && files.some((file) => file.type.startsWith('image/'));
      if (!native && !callbacks.current.onPasteFiles) return;
      event.preventDefault();
      event.stopPropagation();
      if (native) send({ type: 'input', data: imagePasteKey(hosted) });
      else callbacks.current.onPasteFiles?.(files);
      callbacks.current.onUse();
    };
    element.addEventListener('paste', onPaste, true);
    // As a paste of yours, and a space: the path of an image, pasted on its own, Claude Code makes an [Image #N], and
    // puts it before the space also when the space comes first.
    if (pasteRef) {
      pasteRef.current = (text) => {
        term.paste(text);
        send({ type: 'input', data: ' ' });
        term.focus();
        callbacks.current.onUse();
      };
    }
    // A press, then a move beyond a few pixels, is a drag: the release may come outside the pane, so it is heard on
    // the window, in the capture phase (xterm.js handles the mouse of the terminal on its own).
    let press: { x: number; y: number; option: boolean; dragging: boolean } | undefined;
    const placeOf = (event: MouseEvent, start: { y: number }): SelectionPlace => {
      const rect = element.getBoundingClientRect();
      const inside = (value: number, size: number): number => Math.round(Math.min(Math.max(value, 0), size));
      const from = inside(start.y - rect.top, rect.height);
      const to = inside(event.clientY - rect.top, rect.height);
      return { x: inside(event.clientX - rect.left, rect.width), top: Math.min(from, to), bottom: Math.max(from, to), width: Math.round(rect.width), height: Math.round(rect.height) };
    };
    const onMove = (event: MouseEvent): void => {
      if (!press || press.dragging) return;
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < DRAG_PX) return;
      press.dragging = true;
    };
    const onRelease = (event: MouseEvent): void => {
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('mouseup', onRelease, true);
      const ended = press;
      press = undefined;
      if (!ended?.dragging) return;
      if (!ended.option) return callbacks.current.onDragEnd?.(placeOf(event, ended));
      const text = term.getSelection();
      if (text.trim()) callbacks.current.onSelectText?.(text, placeOf(event, ended));
    };
    const onPointer = (event: MouseEvent): void => {
      callbacks.current.onUse();
      if (event.button !== 0) return;
      // Selected by xterm.js in the page, not by tmux: with Option on a Mac, with Shift elsewhere.
      // With no tmux, always: unless the program itself wants the mouse, and then Shift selects.
      press = { x: event.clientX, y: event.clientY, option: hosted || (IS_MAC ? event.altKey : event.shiftKey), dragging: false };
      // Told at the press, before tmux can copy anything: the daemon notes where its buffers stand (daemon/selection.ts).
      if (!press.option) callbacks.current.onDragStart?.();
      window.addEventListener('mousemove', onMove, true);
      window.addEventListener('mouseup', onRelease, true);
    };
    // In the capture phase, before xterm.js: for an Option-drag it selects, and the press goes no further.
    element.addEventListener('mousedown', onPointer, true);

    // The pane changes size with the layout and the window: the terminal follows, once per frame.
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        try {
          fit.fit();
        } catch {
          // Not visible right now.
        }
      });
    });
    observer.observe(element);

    // A new size of the text (Settings, the palette): the cells are measured again and the pane fits them.
    const stopFont = onTerminalFontSize((size) => {
      term.options.fontSize = size;
      try {
        fit.fit();
      } catch {
        // Not visible right now: the ResizeObserver fits it later.
      }
      marks.update();
    });
    return () => {
      stopFont();
      stopMarks();
      marks.dispose();
      disposed = true;
      observer.disconnect();
      cancelAnimationFrame(frame);
      element.removeEventListener('mousedown', onPointer, true);
      screen?.removeEventListener('mousedown', onLinkPress);
      element.removeEventListener('paste', onPaste, true);
      if (pasteRef) pasteRef.current = undefined;
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('mouseup', onRelease, true);
      socket.onclose = null;
      socket.close();
      window.forchettaDebug?.terminals.delete(agentId);
      term.dispose();
      terminal.current = null;
    };
  }, [agentId, hosted]);

  useEffect(() => {
    if (focusKey >= 0) terminal.current?.focus();
  }, [focusKey]);

  // A color chosen or taken away, or another theme, while the pane is open: the terminal follows it.
  useEffect(() => {
    if (terminal.current) terminal.current.options.theme = terminalTheme(color, mode);
  }, [color, mode]);

  return <div class="terminal" ref={host} />;
}
