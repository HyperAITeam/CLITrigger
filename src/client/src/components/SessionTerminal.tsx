import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { CanvasAddon } from '@xterm/addon-canvas';
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import '@xterm/xterm/css/xterm.css';
import { CMD, CMD_FONT, DEFAULT_FONT_SIZE } from './terminal-theme';
import { bumpSessionFontSize } from '../hooks/useSessionFontSize';
import { pasteImage, getClipboardImagePath } from '../api/sessions';
import { TERMINAL_PRESETS } from '../lib/terminal-presets';
import { useToast } from '../hooks/useToast';
import { forceImeHandoff } from '../ime-handoff';
import type { WsEvent } from '../hooks/useWebSocket';

// Temporary IME diagnostics (document-level, registered once per window).
// The per-container 'keydown' log below is capture-scoped to each terminal,
// so when DOM focus has left every terminal it goes silent — ime-debug
// 2026-07-14: main logged 'Process' keys but no renderer keydown, leaving
// WHERE the keys landed unknown. These two points close that gap:
//   keydown:outside — a key whose target is outside every [data-term-container];
//                     names the element that swallowed the dead keystrokes.
//   focusin         — every DOM focus move; names what stole focus and when.
// Gated main-side like all imeLog traffic (persisted only when IME debug on).
const globalImeLog = (reason: string, extra: Record<string, unknown>) => {
  try {
    (window as unknown as { electronAPI?: { imeLog?: (p: unknown) => void } })
      .electronAPI?.imeLog?.({ reason, path: window.location.pathname, ...extra });
  } catch { /* best-effort diagnostics */ }
};
const describeEl = (el: unknown) => {
  const e = el instanceof HTMLElement ? el : null;
  if (!e) return null;
  const cls = typeof e.className === 'string' ? e.className.slice(0, 60) : '';
  return `${e.tagName}${e.id ? `#${e.id}` : ''}${cls ? `.${cls}` : ''}`;
};
if (typeof document !== 'undefined') {
  document.addEventListener('keydown', (e) => {
    const t = e.target instanceof HTMLElement ? e.target : null;
    if (t?.closest('[data-term-container]')) return; // container log covers it
    globalImeLog('keydown:outside', {
      key: e.key,
      target: describeEl(t),
      active: describeEl(document.activeElement),
    });
  }, true);
  document.addEventListener('focusin', (e) => {
    globalImeLog('focusin', { target: describeEl(e.target) });
  }, true);
  // Composition outside terminals (form inputs, e.g. the new-session title).
  // keydown:outside shows 'Process' keys arriving there but not whether TSF
  // actually opened a composition — ime-debug 2026-07-14: raw d/KeyD runs on
  // Hangul-intent typing right before session-form submits left that unknown.
  for (const ev of ['compositionstart', 'compositionend']) {
    document.addEventListener(ev, (e) => {
      const t = e.target instanceof HTMLElement ? e.target : null;
      if (t?.closest('[data-term-container]')) return; // container log covers it
      globalImeLog(`${ev}:outside`, {
        target: describeEl(t),
        data: (e as CompositionEvent).data ?? '',
      });
    }, true);
  }
}

interface SessionTerminalProps {
  sessionId: string;
  isRunning: boolean;
  /**
   * Gate for `session:subscribe`. SessionWindow flips this to true only
   * after the PTY has been spawned at the fitted size (POST /start
   * resolved). Prevents binary frames from arriving for a PTY that's
   * still at the wrong size.
   */
  subscribed: boolean;
  /**
   * Fires once after FitAddon settles with the actual cols/rows. The
   * window uses this to POST /start with the right dimensions.
   */
  onFitted?: (cols: number, rows: number) => void;
  sendMessage: (event: object) => void;
  subscribeBinary: (sessionId: string, cb: (payload: Uint8Array) => void) => () => void;
  onEvent: (cb: (event: WsEvent) => void) => () => void;
  height?: number | string;
  /** Per-session terminal font size in px. Defaults to DEFAULT_FONT_SIZE. */
  fontSize?: number;
  /**
   * Per-session xterm.js color theme. Defaults to the cmd-style preset.
   * Can be swapped at runtime — the effect below mirrors the change to
   * the live Terminal instance without re-creating it.
   */
  theme?: ITheme;
  /**
   * When true, swallow keystrokes / paste / clipboard events instead of
   * forwarding them to the PTY. Used while a server-held initial prompt
   * is awaiting Send/Skip — keeps the user's typing from leaking into the
   * CLI before the held prompt is dispatched. Resize / subscribe still
   * pass through.
   */
  inputBlocked?: boolean;
  /**
   * Gate for the mount-time `term.focus()` call. Even with the body-only
   * guard, a hidden pane (display:none StackView tab, restored-but-hidden
   * floating window) shouldn't steal focus from a form input the user is
   * actively typing in. Parents set this to true only when the pane is
   * visibly mounted (StackView's active tab in a non-minimized group).
   */
  autoFocusOnMount?: boolean;
  /**
   * Debounced request for the host to remount this terminal (same effect as
   * the header refresh button). Fired after font-size changes settle while
   * the alt-screen guard skips fit() — glyphs change size but cols/rows stay
   * pinned, so the TUI's bottom rows (input box, statusline) can fall outside
   * the viewport until a rebuild re-fits and SIGWINCHes the PTY.
   */
  onRequestRefresh?: () => void;
  /**
   * When true, skip the image-paste branch (clipboard.read() image MIME +
   * `paste-image` upload + server-side ESC+v). Text paste still works via
   * the normal readText / clipboardData fallback. Set by raw-shell sessions
   * — there's no CLI subprocess waiting for `[Image #N]` to interpret.
   */
  disableImagePaste?: boolean;
  /**
   * Cycle to the next ('next') or previous ('prev') tab in the stack the
   * pane belongs to. Invoked by Ctrl+Tab / Ctrl+Shift+Tab while the
   * terminal has focus. Undefined → shortcut falls through to the PTY.
   */
  onCycleTab?: (dir: 'next' | 'prev') => void;
  /**
   * Ctrl+1..9 (Cmd on Mac) → activate the Nth tab of the parent stack.
   * Bound only for multi-tab stacks; otherwise the chord reaches the PTY.
   */
  onSelectTab?: (index: number) => void;
  /**
   * Toggle the session Diff panel. Invoked by Ctrl+Shift+D (Cmd+Shift+D on
   * Mac) while the terminal has focus. Undefined → shortcut falls through.
   */
  onToggleDiff?: () => void;
}

const TERMINAL_THEME: ITheme = TERMINAL_PRESETS.default.theme;

// Ctrl+F search. Decorations highlight every match (bounded by scrollback:5000
// so a full-buffer scan stays cheap) with the active match brightened; the
// overview-ruler colors mark hits on the scrollbar strip.
const SEARCH_OPTS: ISearchOptions = {
  decorations: {
    matchBackground: '#5a4a00',
    matchBorder: '#cca700',
    matchOverviewRuler: '#cca700',
    activeMatchBackground: '#cca700',
    activeMatchBorder: '#f2f2f2',
    activeMatchColorOverviewRuler: '#f2f2f2',
  },
};

// CLI TUIs assume a dark terminal and emit near-white/dim colors (e.g. diff
// line numbers, often as truecolor — unfixable via the ANSI palette) that
// vanish on light preset backgrounds. Enforce WCAG-AA contrast per cell only
// when the background is light, so dark presets keep their exact colors.
function minContrastFor(theme: ITheme): number {
  const m = /^#([0-9a-f]{6})$/i.exec(theme.background ?? '');
  if (!m) return 1;
  const n = parseInt(m[1], 16);
  const lum = 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 0xff) + 0.114 * (n & 0xff);
  return lum > 128 ? 4.5 : 1;
}

// Wrap multi-line paste content in DEC bracketed paste sequences so modern
// CLI TUIs (Claude / Antigravity / Codex Ink) treat embedded LFs as paste content
// rather than individual Enter keys, which otherwise causes multi-line paste
// to look truncated or scrambled. We only wrap when '\n' is present —
// single-line paste was working as raw input and we don't want to send
// escape sequences for the common case.
function wrapBracketedPaste(text: string): string {
  if (!text.includes('\n')) return text;
  return `\x1b[200~${text}\x1b[201~`;
}

// Format dropped file paths for terminal insertion: quote paths containing
// whitespace, join with spaces, trailing space to separate from next token.
// ponytail: naive double-quote-on-whitespace; add per-shell escaping only if
// a real path with quotes/backslash-sensitive shell shows up.
export function formatDroppedPaths(paths: string[]): string {
  const parts = paths.filter(Boolean).map((p) => (/\s/.test(p) ? `"${p}"` : p));
  return parts.length ? parts.join(' ') + ' ' : '';
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export default function SessionTerminal({
  sessionId,
  isRunning,
  subscribed,
  onFitted,
  sendMessage,
  subscribeBinary,
  onEvent,
  height = '100%',
  fontSize = DEFAULT_FONT_SIZE,
  theme,
  inputBlocked = false,
  autoFocusOnMount = false,
  onRequestRefresh,
  disableImagePaste = false,
  onCycleTab,
  onSelectTab,
  onToggleDiff,
}: SessionTerminalProps) {
  // Latest theme prop is consumed once on mount (xterm Terminal init takes
  // theme by value) and then reapplied via term.options.theme in a separate
  // effect below. Keep a ref so the mount effect uses the most recent value
  // without re-mounting on every theme change.
  const themeRef = useRef<ITheme | undefined>(theme);
  themeRef.current = theme;
  const inputBlockedRef = useRef(inputBlocked);
  inputBlockedRef.current = inputBlocked;
  const disableImagePasteRef = useRef(disableImagePaste);
  disableImagePasteRef.current = disableImagePaste;
  // Stash the cycle callback in a ref so the mount-only key handler always
  // sees the latest closure (StackView produces a new one whenever activeTab
  // changes, but the handler is registered once per session mount).
  const onCycleTabRef = useRef(onCycleTab);
  onCycleTabRef.current = onCycleTab;
  const onSelectTabRef = useRef(onSelectTab);
  onSelectTabRef.current = onSelectTab;
  const onToggleDiffRef = useRef(onToggleDiff);
  onToggleDiffRef.current = onToggleDiff;
  // Ref'd so the debounced alt-screen refresh timer always calls the latest
  // host callback (the timer outlives the render that scheduled it).
  const onRequestRefreshRef = useRef(onRequestRefresh);
  onRequestRefreshRef.current = onRequestRefresh;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const canvasAddonRef = useRef<CanvasAddon | null>(null);
  const lastResizeRef = useRef<{ cols: number; rows: number }>({ cols: 0, rows: 0 });
  const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Separate timer for fontSize-driven resizes so ResizeObserver's 150ms
  // debounce can't overwrite (and shorten) the fontSize debounce window.
  const fontSizeResizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const subscribedSentRef = useRef(false);
  const onFittedRef = useRef(onFitted);
  onFittedRef.current = onFitted;
  // Exposed so the fontSize-change effect can re-fit and broadcast the new
  // cols/rows to the PTY without duplicating the debounce logic from RO.
  const sendResizeRef = useRef<(() => void) | null>(null);
  const [replaying, setReplaying] = useState(true);
  // Mirror of the in-progress IME composition string. xterm.js doesn't paint
  // composing text into its grid, so on desktop the user previously had to
  // rely on the OS IME candidate panel — which jumps around or disappears
  // when the TUI redraws. We mirror compositionupdate into this state and
  // render it as a fixed overlay in the bottom-left of the session window.
  const [composingText, setComposingText] = useState('');
  const setComposingTextRef = useRef(setComposingText);
  setComposingTextRef.current = setComposingText;
  // Thumbnail of the most recently pasted image, mirrored into a bottom-left
  // overlay (same spot as the IME composition mirror). The CLI only renders
  // an opaque `[Image #N]` token, so without this the user gets no visual
  // confirmation of WHAT was just pasted. Cleared via showPastePreview below.
  const [pastedImage, setPastedImage] = useState<{ dataUrl: string; bytes: number } | null>(null);

  // Ctrl+F word search (xterm's SearchAddon over the visible buffer +
  // scrollback). `searchOpen` toggles the overlay; `searchResult` mirrors the
  // addon's onDidChangeResults for the "current/total" counter.
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResult, setSearchResult] = useState<{ index: number; count: number }>({ index: -1, count: 0 });
  const setSearchResultRef = useRef(setSearchResult);
  setSearchResultRef.current = setSearchResult;
  // Opened from the mount-only keydown handler, so it reaches React state via a
  // ref. Prefills the current single-line selection like a browser's find bar.
  // `searchOpenRef` mirrors `searchOpen` synchronously for the mount-only
  // focusin handler below.
  const searchOpenRef = useRef(false);
  const openSearch = () => {
    const sel = termRef.current?.getSelection() ?? '';
    if (sel && !sel.includes('\n')) setSearchQuery(sel);
    searchOpenRef.current = true;
    setSearchOpen(true);
  };
  const openSearchRef = useRef(openSearch);
  openSearchRef.current = openSearch;
  const closeSearch = () => {
    searchOpenRef.current = false;
    setSearchOpen(false);
    searchAddonRef.current?.clearDecorations();
    setSearchResult({ index: -1, count: 0 });
    try { termRef.current?.focus(); } catch { /* term disposed */ }
  };
  const closeSearchRef = useRef(closeSearch);
  closeSearchRef.current = closeSearch;

  // Show the thumbnail and keep it up only WHILE the paste round-trip is in
  // flight — dismissed when the `pasteImage` promise settles (clipboard write
  // + ESC+v done), not on a fixed timer. A small floor keeps a fast paste from
  // flashing. `done.then(dismiss, dismiss)` so a failed paste clears too. The
  // token guards against a newer paste arriving mid-window: the older promise's
  // dismiss must not nuke the newer preview.
  const pasteTokenRef = useRef(0);
  const showPastePreview = (dataUrl: string, bytes: number, done: Promise<unknown>) => {
    const token = ++pasteTokenRef.current;
    const shownAt = Date.now();
    setPastedImage({ dataUrl, bytes });
    const dismiss = () => {
      const wait = Math.max(0, 600 - (Date.now() - shownAt));
      setTimeout(() => {
        if (pasteTokenRef.current === token) setPastedImage(null);
      }, wait);
    };
    done.then(dismiss, dismiss);
  };
  const showPastePreviewRef = useRef(showPastePreview);
  showPastePreviewRef.current = showPastePreview;

  // useToast must be called from the component body, but pasteFromClipboard
  // lives inside the mount-only useEffect. Stash the dispatcher in a ref so
  // the effect reads the latest reference without re-mounting xterm.
  const { warning: toastWarning } = useToast();
  const toastWarningRef = useRef(toastWarning);
  toastWarningRef.current = toastWarning;

  // Right-click context menu (Copy / Paste / Select All). Position is the
  // raw click point; the menu clamps itself into the viewport when rendered.
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; hasSelection: boolean } | null>(null);
  // pasteFromClipboard lives inside the mount-only effect; expose it so the
  // menu's Paste item can reuse the exact same image+text+ESC+v flow.
  const pasteFnRef = useRef<() => void>(() => {});

  // Dismiss the context menu on Escape / window resize / scroll. Outside
  // clicks + wheel are caught by the menu's own backdrop overlay.
  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [ctxMenu]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    // Wrap sendMessage so any `session:terminal-input` is silently dropped
    // while the server is holding an initial prompt awaiting Send/Skip.
    // Resize / subscribe / unsubscribe still flow through unchanged so the
    // PTY learns about geometry changes and can be subscribed to.
    const guardedSend = (event: object) => {
      const type = (event as { type?: string }).type;
      if (inputBlockedRef.current && type === 'session:terminal-input') return;
      sendMessage(event);
    };

    const term = new Terminal({
      fontFamily: CMD_FONT,
      fontSize,
      lineHeight: 1,
      cursorBlink: isRunning,
      convertEol: false,
      scrollback: 5000,
      theme: themeRef.current ?? TERMINAL_THEME,
      minimumContrastRatio: minContrastFor(themeRef.current ?? TERMINAL_THEME),
      allowProposedApi: true,
      macOptionIsMeta: true,
    });
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = '11';

    // xterm.js core deliberately omits clipboard integration so the host can
    // decide. Without this branch:
    //   - Ctrl/Cmd+C with selection just sends SIGINT (^C) and never copies.
    //   - Ctrl/Cmd+V sends ^V (literal-next) instead of pasting.
    //   - Ctrl/Cmd+X sends ^X.
    //   - On macOS the helper textarea has no text, so the browser's default
    //     Cmd+C/V/X also no-ops.
    // We branch on selection presence (Ctrl+C falls through to SIGINT when
    // nothing is selected, matching iTerm2/Windows Terminal). Alt+V is
    // additionally mapped to paste at the user's request.
    const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform);
    // Timestamp of the last paste gesture the keydown handler claimed. The
    // container's `paste` event fires for the same Ctrl/Cmd+V, so handlePaste
    // checks this to skip re-running the upload + ESC+v flow.
    let pasteHandledAt = 0;
    const pasteFromClipboard = async () => {
      if (inputBlockedRef.current) {
        console.debug('[paste] inputBlocked → ignored');
        return;
      }
      // The browser fires a `paste` ClipboardEvent for the same Ctrl/Cmd+V
      // (preventDefault on keydown doesn't suppress it), so we claim the
      // gesture synchronously to make handlePaste bail. We only claim when
      // the clipboard API will actually work — on non-secure origins
      // (LAN-IP http://) navigator.clipboard.read throws and we'd need
      // handlePaste's clipboardData path as the real handler, so leave
      // the claim cleared there.
      if (!window.isSecureContext) return;
      pasteHandledAt = Date.now();

      // 1) Try image MIME via clipboard.read(). On HTTP/LAN-IP origins this
      //    rejects — we swallow that and fall through to readText() so the
      //    text path isn't lost along with the image probe.
      //    Skipped entirely for raw-shell sessions: there's no AI CLI to
      //    interpret `[Image #N]`, so an image paste just becomes a regular
      //    text paste (whatever text the clipboard also holds, if any).
      if (!disableImagePasteRef.current) {
        try {
          const items = await navigator.clipboard.read();
          for (const item of items) {
            const imageType = item.types.find(t => t.startsWith('image/'));
            if (imageType) {
              const blob = await item.getType(imageType);
              const reader = new FileReader();
              reader.onload = () => {
                const dataUrl = reader.result as string;
                console.debug('[paste] image via clipboard.read(), bytes=', blob.size);
                // Server pushes the image into the host OS clipboard AND injects
                // ESC+v into the PTY in the same transaction (see paste-image
                // route) so two concurrent paste-image requests can't race on
                // the shared OS clipboard. We don't send ESC+v here.
                const done = pasteImage(sessionId, dataUrl);
                done.catch((err) => console.warn('[paste] pasteImage failed:', err));
                showPastePreviewRef.current(dataUrl, blob.size, done);
              };
              reader.readAsDataURL(blob);
              return;
            }
          }
        } catch (err) {
          console.debug('[paste] clipboard.read() rejected, falling through:', err);
        }
      }

      // 2) Try plain text. readText() is more permissive than read() and may
      //    succeed even when read() rejects.
      let text: string | null = null;
      try {
        text = await navigator.clipboard.readText();
      } catch (err) {
        console.warn('[paste] clipboard.readText() failed:', err);
      }
      if (text) {
        const multiline = text.includes('\n');
        console.debug('[paste] sending text, len=', text.length, 'multiline=', multiline);
        guardedSend({ type: 'session:terminal-input', sessionId, input: wrapBracketedPaste(text) });
        return;
      }

      // 3) Text empty — fall back to OS-clipboard image-file-path lookup
      //    (Windows Explorer file copy / recent Screenshots polyfill). Only
      //    runs when the browser clipboard had no usable text/image, so it
      //    can't intercept a real text paste anymore.
      try {
        const clip = await getClipboardImagePath(sessionId);
        if (clip.path) {
          console.debug('[paste] empty browser clipboard, using OS file path:', clip.path);
          guardedSend({ type: 'session:terminal-input', sessionId, input: clip.path });
          return;
        }
      } catch (err) {
        console.debug('[paste] getClipboardImagePath failed:', err);
      }

      // Truly nothing to paste. Surface this so the user knows it wasn't
      // silently dropped — most common cause is HTTP-origin clipboard
      // permission denial; the right-click → Paste menu fires the native
      // paste event and uses the container fallback below.
      console.warn('[paste] no content available (text empty, no image, no file path)');
      toastWarningRef.current?.('붙여넣을 내용을 클립보드에서 읽지 못했습니다. 우클릭 → 붙여넣기를 사용하세요.');
    };
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true;

      const mod = isMac ? ev.metaKey : ev.ctrlKey;
      const otherMod = isMac ? ev.ctrlKey : ev.metaKey;
      const onlyMod = mod && !otherMod && !ev.altKey && !ev.shiftKey;
      const modWithShift = mod && !otherMod && !ev.altKey && ev.shiftKey;
      const key = ev.key.toLowerCase();

      // Ctrl+Tab / Ctrl+Shift+Tab → cycle stack tabs. Only intercepted when
      // a handler is bound (multi-tab stacks); otherwise the key falls
      // through to the PTY as usual.
      if (key === 'tab' && (onlyMod || modWithShift) && onCycleTabRef.current) {
        ev.preventDefault();
        onCycleTabRef.current(modWithShift ? 'prev' : 'next');
        return false;
      }

      // Ctrl+1..9 (Cmd+1..9 on Mac) → jump straight to the Nth tab. Same
      // gating as Ctrl+Tab: single-tab stacks let it through to the PTY.
      if (onlyMod && /^[1-9]$/.test(key) && onSelectTabRef.current) {
        ev.preventDefault();
        onSelectTabRef.current(Number(key) - 1);
        return false;
      }

      // Ctrl+F (Cmd+F on Mac) → open the word-search overlay. Swallowed so the
      // combo doesn't reach the PTY (readline's forward-char). Escape/close
      // returns focus to the terminal.
      if (key === 'f' && onlyMod) {
        ev.preventDefault();
        openSearchRef.current();
        return false;
      }

      // Ctrl+T (Cmd+T on Mac) → new raw-shell tab. The actual creation runs
      // off a window-level keydown handler in SessionWindowsHost; here we
      // just swallow the combo so xterm doesn't also send ^T to the PTY.
      if (key === 't' && onlyMod) {
        ev.preventDefault();
        return false;
      }

      // F5 / Ctrl+Shift+R (Cmd+Shift+R on Mac) → refresh terminal rendering.
      // Handled by StackView's keydown as the event bubbles; swallow here so
      // the PTY doesn't receive it (F5 would send \x1b[15~) and the browser
      // doesn't reload. Plain Ctrl+R stays untouched — shells use it for
      // history search.
      if ((key === 'r' && modWithShift)
        || (key === 'f5' && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey)) {
        ev.preventDefault();
        return false;
      }

      // Ctrl+Shift+D (Cmd+Shift+D on Mac) → toggle the session Diff panel.
      // Swallowed so the combo doesn't reach the PTY. Only intercepted when a
      // handler is bound; otherwise falls through.
      if (key === 'd' && modWithShift && onToggleDiffRef.current) {
        ev.preventDefault();
        onToggleDiffRef.current();
        return false;
      }

      // Ctrl+Shift+A/P/O/M/X/Z and Ctrl+Shift+Arrows (Cmd+Shift on Mac) →
      // stack/group chrome shortcuts: alias inserter, theme picker, pop out,
      // minimize, close, pane zoom, pane navigation. Handled by StackView /
      // SessionWindow as the keydown bubbles up; swallowed here so the PTY
      // never receives them (Ctrl+Shift+Z would otherwise send ^Z = SIGTSTP).
      // Ctrl+Shift+B is the sidebar toggle, handled at window level by Sidebar.
      // Plain Ctrl+letter (^A ^B ^P ^O ^M ^X ^Z) stays untouched for shells/TUIs.
      if (modWithShift && (['a', 'b', 'p', 'o', 'm', 'x', 'z'].includes(key) || key.startsWith('arrow'))) {
        ev.preventDefault();
        return false;
      }

      // Ctrl+C (Cmd+C on Mac) → copy when there's a selection, mirroring
      // Windows Terminal / VS Code. With no selection it falls through: on
      // Windows/Linux the PTY still gets ^C (SIGINT); on Mac Cmd+C is a no-op
      // (Cmd never reaches the PTY anyway). Cut isn't hijacked — there's no
      // editable buffer to cut from in a terminal.
      if (onlyMod && key === 'c') {
        const sel = term.getSelection();
        if (sel) {
          ev.preventDefault();
          navigator.clipboard?.writeText(sel).catch(() => {});
          term.clearSelection();
          return false;
        }
        // No selection → let ^C reach the PTY on Win/Linux; swallow on Mac.
        return !isMac;
      }
      if (onlyMod && key === 'v') {
        ev.preventDefault();
        pasteFromClipboard();
        return false;
      }
      // Alt+V → paste (Linux terminal convention some users prefer).
      // Resolves before macOptionIsMeta's ESC+v conversion.
      if (ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey && key === 'v') {
        ev.preventDefault();
        pasteFromClipboard();
        return false;
      }

      // Ctrl/Cmd + '=' / '+' / '-' adjust the per-session font size.
      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey) {
        if (ev.key === '+' || ev.key === '=') {
          ev.preventDefault();
          bumpSessionFontSize(sessionId, +1);
          return false;
        }
        if (ev.key === '-' || ev.key === '_') {
          ev.preventDefault();
          bumpSessionFontSize(sessionId, -1);
          return false;
        }
      }
      return true;
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);
    termRef.current = term;
    fitAddonRef.current = fitAddon;

    const searchAddon = new SearchAddon();
    term.loadAddon(searchAddon);
    searchAddonRef.current = searchAddon;
    const offSearchResults = searchAddon.onDidChangeResults(({ resultIndex, resultCount }) => {
      setSearchResultRef.current({ index: resultIndex, count: resultCount });
    });
    // Close the search overlay the moment focus returns to the terminal.
    // While a decorated search term is cached, the addon re-scans the whole
    // scrollback and rebuilds every highlight decoration 200ms after EVERY
    // write (onWriteParsed → _updateMatches) — with a TUI redrawing
    // constantly, a search bar left open makes typing (especially IME
    // composition) visibly lag. Inside the terminal Escape goes to the PTY,
    // so refocusing is the natural close signal. focusin bubbles from both
    // xterm's helper textarea and the mobile IME overlay textarea; the search
    // input lives outside `container`, so typing a query never triggers this.
    const onTermFocusIn = () => {
      if (searchOpenRef.current) closeSearchRef.current();
    };
    container.addEventListener('focusin', onTermFocusIn);

    // Ctrl/Cmd + wheel → font zoom.
    //
    // TUI apps (Claude CLI etc.) enable mouse-tracking / alt-screen modes
    // where xterm reports wheel events to the PTY (or converts them to arrow
    // keys) and cancels them with stopPropagation — so they never bubble to
    // the container listener below and zoom went dead exactly in those modes.
    // attachCustomWheelEventHandler is consulted FIRST by every xterm wheel
    // path; handle zoom there and return false so the gesture is neither
    // reported to the PTY nor scrolled. In normal-buffer mode the event still
    // bubbles afterwards, so mark it to keep the container fallback from
    // double-bumping.
    type ZoomWheelEvent = WheelEvent & { __zoomHandled?: boolean };
    term.attachCustomWheelEventHandler((e) => {
      if (!e.ctrlKey && !e.metaKey) return true;
      e.preventDefault();
      (e as ZoomWheelEvent).__zoomHandled = true;
      if (e.deltaY !== 0) bumpSessionFontSize(sessionId, e.deltaY < 0 ? +1 : -1);
      return false;
    });

    // Container fallback: catches Ctrl+wheel outside xterm's screen element
    // (scrollbar strip) and guards page zoom/scroll. React onWheel is passive
    // by default so we attach natively with passive:false to be able to
    // preventDefault. Non-zoom wheel events still get their bubble stopped
    // (page scroll guard) and pass through to xterm's own scrollback handler.
    const onContainerWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        e.stopPropagation();
        if (e.deltaY === 0 || (e as ZoomWheelEvent).__zoomHandled) return;
        bumpSessionFontSize(sessionId, e.deltaY < 0 ? +1 : -1);
        return;
      }
      e.stopPropagation();
    };
    container.addEventListener('wheel', onContainerWheel, { passive: false });

    // In the Electron exe, Chromium eats Ctrl+wheel as a page-zoom gesture and
    // never dispatches the DOM `wheel` event above, so main forwards the
    // gesture over IPC instead. Wheel is a pointer gesture: only the hovered
    // terminal takes it (matches the DOM path). With no terminal under the
    // pointer, main.tsx turns the same event into page zoom — so no focused-
    // terminal fallback here, or both would fire.
    const zoomApi = (window as unknown as {
      electronAPI?: {
        onTerminalZoom?: (cb: (dir: 'in' | 'out') => void) => () => void;
        imeLog?: (p: unknown) => void;
      };
    }).electronAPI;
    const offZoom = zoomApi?.onTerminalZoom?.((dir) => {
      const hovered = container.matches(':hover');
      // Rides the IME debug channel (gated main-side) — diagnoses which link
      // of the Ctrl+wheel chain breaks per window without DevTools.
      zoomApi.imeLog?.({ reason: 'zoom:recv', dir, hovered, path: window.location.pathname });
      if (hovered) bumpSessionFontSize(sessionId, dir === 'in' ? +1 : -1);
    });

    // Right-click → our own context menu (Copy/Paste/Select All). Suppress the
    // browser's native menu. Paste reuses the exact image+text+ESC+v flow.
    pasteFnRef.current = () => { void pasteFromClipboard(); };
    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      setCtxMenu({ x: e.clientX, y: e.clientY, hasSelection: term.hasSelection() });
    };
    container.addEventListener('contextmenu', onContextMenu);

    // Best-effort initial fit so xterm has a sensible cols/rows for any
    // synchronous writes that arrive before the first ResizeObserver tick.
    // We do NOT call onFitted here — the portal/container can still be
    // settling on mount (especially after a workspace switch with state
    // rehydrated from localStorage), so the rect may briefly be tiny or
    // 0×0. Notifying the parent here would SIGWINCH the PTY at a wrong
    // size; the ResizeObserver callback below waits for a stable, non-zero
    // measurement before firing onFitted exactly once.
    try { fitAddon.fit(); } catch { /* container may be 0×0 momentarily */ }

    // Auto-focus the helper textarea so keystrokes (and IME composition)
    // land in xterm immediately on mount. Without this, focus stays on
    // whatever was focused before (form Submit button, or body) and the
    // user's first keystrokes — including a Hangul jamo that would have
    // started a composition — go nowhere. Gated on `autoFocusOnMount` so
    // hidden panes (display:none tabs, minimized floating windows) don't
    // race against a user typing in a form input elsewhere. Also defends
    // against any focusable element below body (input/textarea/select/
    // contenteditable) in case a parent forgot to pass the gate.
    if (autoFocusOnMount) {
      const ae = document.activeElement as HTMLElement | null;
      const isFormish = !!ae && (
        ae.tagName === 'INPUT' ||
        ae.tagName === 'TEXTAREA' ||
        ae.tagName === 'SELECT' ||
        ae.isContentEditable
      );
      if (!isFormish && (ae === null || ae === document.body)) {
        try { term.focus(); } catch { /* ignore */ }
      }
    }

    const sendResize = () => {
      const cols = term.cols;
      const rows = term.rows;
      if (cols === lastResizeRef.current.cols && rows === lastResizeRef.current.rows) return;
      lastResizeRef.current = { cols, rows };
      // Server gates session:resize behind process_pid && running, so
      // a resize fired before subscribe is a safe no-op.
      sendMessage({ type: 'session:resize', sessionId, cols, rows });
    };
    sendResizeRef.current = sendResize;

    // Binary frames may start arriving as soon as session:subscribe lands;
    // attach the subscriber up front so nothing is dropped during replay.
    const unsubBinary = subscribeBinary(sessionId, (payload) => {
      try { term.write(payload); } catch { /* term disposed */ }
    });

    const unsubEvent = onEvent((event) => {
      if (event.type === 'session:replay-end' && event.sessionId === sessionId) {
        setReplaying(false);
      }
    });

    // Input handling diverges by platform. Desktop browsers compose IME inside
    // xterm's helper textarea and fire onData with the composed result, so we
    // can listen on term.onData. Mobile browsers (especially iOS Safari 18)
    // mishandle composition inside xterm — in our overlay textarea, iOS does
    // not fire compositionstart/end at all and instead emits
    // deleteContentBackward + insertText(syllable) pairs to splice partial
    // syllables. setupMobileImeInput hides xterm's helper and runs input
    // through an overlay textarea with a client-side Hangul composer that
    // assembles jamo/syllables into precomposed Hangul before sending to PTY.
    const isPasteAlreadyHandled = () => Date.now() - pasteHandledAt < 300;
    const isImagePasteDisabled = () => disableImagePasteRef.current;
    const onComposingChange = (text: string) => setComposingTextRef.current(text);
    const onImagePasted = (dataUrl: string, bytes: number, done: Promise<unknown>) => showPastePreviewRef.current(dataUrl, bytes, done);
    const inputCleanup = isMobileImeDevice()
      ? setupMobileImeInput({ container, term, sessionId, sendMessage: guardedSend, isPasteAlreadyHandled, isImagePasteDisabled })
      : setupDesktopInput({ container, term, sessionId, sendMessage: guardedSend, isPasteAlreadyHandled, isImagePasteDisabled, onComposingChange, onImagePasted });

    // Defer the fit to the next animation frame so the ResizeObserver
    // callback doesn't synchronously mutate layout (which can trigger a
    // RO loop and leave xterm's DOM-rendered rows at stale Y positions).
    // After a successful fit we force `term.refresh()` — without it, the
    // viewport scrollbar that appears when scrollback exceeds the new
    // visible area paints stale rows when dragged.
    //
    // Fits are additionally throttled to one per 100ms (leading + trailing):
    // term.resize() reflows the entire scrollback buffer, so fitting every
    // frame during a window-resize drag blocks the main thread and makes the
    // drag handle visibly lag behind the cursor. A one-off resize still fits
    // immediately (leading edge), and the trailing fit settles the final size.
    const FIT_THROTTLE_MS = 100;
    let fitTimer: ReturnType<typeof setTimeout> | null = null;
    let lastFitAt = 0;
    let firstFitNotified = false;
    const lastFitRef = { cols: term.cols, rows: term.rows };
    const ro = new ResizeObserver(() => {
      if (fitTimer !== null) return;
      const wait = Math.max(0, FIT_THROTTLE_MS - (performance.now() - lastFitAt));
      fitTimer = setTimeout(() => {
        fitTimer = null;
        requestAnimationFrame(() => {
          lastFitAt = performance.now();
          const rect = container.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) return;
          try {
            fitAddon.fit();
            if (term.cols !== lastFitRef.cols || term.rows !== lastFitRef.rows) {
              lastFitRef.cols = term.cols;
              lastFitRef.rows = term.rows;
              term.refresh(0, term.rows - 1);
            }
          } catch { /* ignore */ }
          // Fire onFitted once with a stable measurement. The parent uses this
          // to either POST /start (new session) or transition a restored
          // running session to 'subscribed' — both paths must see the real
          // viewport dims, not the transient values from the immediate-mount
          // fit. Thresholds guard against the brief sub-cell-grid measurements
          // we've observed during portal mount on workspace switch.
          if (!firstFitNotified && term.cols >= 20 && term.rows >= 5) {
            firstFitNotified = true;
            onFittedRef.current?.(term.cols, term.rows);
          }
          if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
          resizeTimerRef.current = setTimeout(sendResize, 150);
        });
      }, wait);
    });
    ro.observe(container);

    return () => {
      ro.disconnect();
      if (fitTimer !== null) clearTimeout(fitTimer);
      if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
      if (fontSizeResizeTimerRef.current) clearTimeout(fontSizeResizeTimerRef.current);
      container.removeEventListener('wheel', onContainerWheel);
      offZoom?.();
      container.removeEventListener('contextmenu', onContextMenu);
      setCtxMenu(null);
      inputCleanup();
      unsubBinary();
      unsubEvent();
      try { sendMessage({ type: 'session:unsubscribe', sessionId }); } catch { /* ignore */ }
      container.removeEventListener('focusin', onTermFocusIn);
      offSearchResults.dispose();
      searchAddonRef.current = null;
      canvasAddonRef.current?.dispose();
      canvasAddonRef.current = null;
      term.dispose();
      termRef.current = null;
      fitAddonRef.current = null;
      sendResizeRef.current = null;
      subscribedSentRef.current = false;
    };
    // sessionId is stable per mount; props changing wouldn't preserve replay state anyway.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // CanvasAddon draws box/block characters (█ ▀ ▄ ▌ ▐ etc.) as filled
  // cell-sized rects instead of stamping font glyphs, removing both the
  // vertical (font leading) AND horizontal (glyph-vs-cell-width) gaps that
  // the default DOM renderer leaves in ASCII art. Loaded after term.open()
  // (Canvas requires the host DOM to exist). The canvases it inserts may
  // sit above sibling overlays' default z-index — SessionPane bumps its
  // overlay z-index high enough that the "Start" button still receives
  // clicks. Stored in a ref so the fontSize-change effect can rebuild the
  // glyph atlas for the new cell size. Its harmless post-dispose teardown
  // error ("reading 'dimensions'") is suppressed globally in main.tsx —
  // do not remove the addon over that toast again.
  //
  // Only the visible pane holds the addon. Hidden stacked tabs keep their
  // live xterm (so output never drops) but fall back to the DOM renderer,
  // releasing each tab's glyph-atlas canvases. `autoFocusOnMount` is the
  // visibility signal (SessionPane passes `visible`). Declared after the
  // mount effect so termRef is already populated on the same commit.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    if (autoFocusOnMount && !canvasAddonRef.current) {
      try {
        const addon = new CanvasAddon();
        term.loadAddon(addon);
        canvasAddonRef.current = addon;
      } catch {
        canvasAddonRef.current = null;
      }
    } else if (!autoFocusOnMount && canvasAddonRef.current) {
      try { canvasAddonRef.current.dispose(); } catch { /* ignore */ }
      canvasAddonRef.current = null;
    }
  }, [autoFocusOnMount, sessionId]);

  // Send session:subscribe once `subscribed` flips to true (i.e. after the
  // PTY has been spawned at the correct size). Also resend the current size
  // so the freshly-spawned PTY learns about any container changes that
  // happened between mount and subscribe.
  useEffect(() => {
    if (!subscribed || subscribedSentRef.current) return;
    subscribedSentRef.current = true;
    const term = termRef.current;
    if (term && term.cols > 0 && term.rows > 0) {
      lastResizeRef.current = { cols: 0, rows: 0 };
      sendMessage({ type: 'session:resize', sessionId, cols: term.cols, rows: term.rows });
    }
    sendMessage({ type: 'session:subscribe', sessionId });
  }, [subscribed, sessionId, sendMessage]);

  // Reflect running-state cursor blink without re-creating the terminal.
  useEffect(() => {
    if (termRef.current) termRef.current.options.cursorBlink = isRunning;
  }, [isRunning]);

  // Focus when this pane's tab becomes the active one. `autoFocusOnMount`
  // doubles as the visibility signal (SessionPane passes `visible`), but the
  // mount-time focus above only runs once — clicking a tab title or Ctrl+Tab
  // just flips `display`, leaving DOM focus on body (the previously-focused
  // textarea went display:none) or on the clicked "+" button, so keystrokes
  // went nowhere until the user clicked inside the viewport. Laxer guard than
  // mount: stealing from a button is intended here (the click that switched
  // tabs is the user asking for this terminal); form inputs stay protected.
  useEffect(() => {
    if (!autoFocusOnMount) return;
    const ae = document.activeElement as HTMLElement | null;
    // Another terminal's helper textarea is a TEXTAREA but not a form the
    // user is typing in — terminal→terminal tab switches must steal from it
    // (blur timing of the now-hidden pane isn't guaranteed by effect time).
    const isXtermHelper = !!ae && ae.classList.contains('xterm-helper-textarea');
    const isFormish = !isXtermHelper && !!ae && (
      ae.tagName === 'INPUT' ||
      ae.tagName === 'TEXTAREA' ||
      ae.tagName === 'SELECT' ||
      ae.isContentEditable
    );
    if (!isFormish) {
      try { termRef.current?.focus(); } catch { /* term disposed */ }
    }
  }, [autoFocusOnMount]);

  // Apply font-size changes without re-creating the terminal: update xterm
  // option, re-fit (cols/rows shrink/grow at the same container size), then
  // broadcast the new dimensions to the PTY through a long debounce.
  //
  // The PTY resize is debounced 300ms (vs. ResizeObserver's 150ms) because
  // each SIGWINCH causes Claude/Codex/Antigravity to re-emit their welcome banner
  // into the main screen buffer, stacking duplicates in xterm's scrollback.
  // Coalescing rapid Ctrl+=/Ctrl+- presses into a single resize keeps the
  // duplication count bounded. The fontSize timer uses a dedicated ref so
  // ResizeObserver callbacks can't shorten the window.
  //
  // Alternate buffer has no scrollback, and xterm.js truncates from the top
  // when rows shrink there — so a fit() that lowers rows permanently drops
  // the oldest TUI lines (Claude/Codex/Antigravity conversation history above the
  // input box). We only mutate the glyph size in that mode and leave cols/
  // rows pinned to whatever the CLI last drew at; the layout becomes a bit
  // smaller/larger than the viewport but no data is lost. Normal buffer
  // (plain shells) keeps the old fit + refresh + SIGWINCH path because its
  // reflow preserves scrollback.
  useEffect(() => {
    const term = termRef.current;
    const fitAddon = fitAddonRef.current;
    if (!term || !fitAddon) return;
    if (term.options.fontSize === fontSize) return;
    term.options.fontSize = fontSize;
    // CanvasAddon caches a glyph atlas sized for the old cell dimensions; after
    // fontSize changes it keeps stamping old-size glyphs at new-size cell grid
    // positions, producing visibly torn/misaligned ASCII art. Dispose+reload
    // rebuilds the atlas at the new size.
    if (canvasAddonRef.current) {
      try { canvasAddonRef.current.dispose(); } catch { /* ignore */ }
      canvasAddonRef.current = null;
      try {
        const addon = new CanvasAddon();
        term.loadAddon(addon);
        canvasAddonRef.current = addon;
      } catch { /* DOM renderer fallback */ }
    }
    const bufferType = term.buffer.active.type;
    if (bufferType === 'alternate') {
      if (import.meta.env.DEV) {
        console.debug(
          `[session-fontsize] sessionId=${sessionId} type=alternate cols=${term.cols} rows=${term.rows} length=${term.buffer.active.length} cursorY=${term.buffer.active.cursorY} action=skip-alternate`,
        );
      }
      // Cols/rows stay pinned here, so after a zoom-in the TUI's bottom rows
      // (input box, statusline) sit below the visible viewport. Once the zoom
      // gesture settles, ask the host to remount us — the rebuild re-fits at
      // the new font size and the subscribe replay + SIGWINCH make the CLI
      // repaint a correct full-screen layout.
      if (fontSizeResizeTimerRef.current) clearTimeout(fontSizeResizeTimerRef.current);
      fontSizeResizeTimerRef.current = setTimeout(() => {
        onRequestRefreshRef.current?.();
      }, 500);
      return;
    }
    try {
      fitAddon.fit();
      term.refresh(0, term.rows - 1);
    } catch { /* container may be hidden */ }
    if (import.meta.env.DEV) {
      console.debug(
        `[session-fontsize] sessionId=${sessionId} type=${term.buffer.active.type} cols=${term.cols} rows=${term.rows} length=${term.buffer.active.length} cursorY=${term.buffer.active.cursorY} action=fit`,
      );
    }
    // Skip the resize broadcast entirely if the cell grid didn't actually
    // change — avoids a needless SIGWINCH (and CLI redraw) for sub-pixel
    // font tweaks that fit the same cols/rows.
    if (term.cols === lastResizeRef.current.cols && term.rows === lastResizeRef.current.rows) return;
    if (fontSizeResizeTimerRef.current) clearTimeout(fontSizeResizeTimerRef.current);
    fontSizeResizeTimerRef.current = setTimeout(() => {
      sendResizeRef.current?.();
    }, 300);
  }, [fontSize, sessionId]);

  // Apply theme changes without re-creating the terminal. xterm.js repaints
  // on options.theme assignment; refresh() is needed because already-rendered
  // rows otherwise keep their old colors until the next write.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = theme ?? TERMINAL_THEME;
    term.options.minimumContrastRatio = minContrastFor(theme ?? TERMINAL_THEME);
    try { term.refresh(0, term.rows - 1); } catch { /* term disposed */ }
  }, [theme]);

  // Incremental search: re-run on every query change (debounced 120ms) only
  // while the overlay is open. `incremental` keeps the active match anchored
  // near the current selection as the user types instead of jumping forward.
  useEffect(() => {
    if (!searchOpen) return;
    const addon = searchAddonRef.current;
    if (!addon) return;
    const t = setTimeout(() => {
      if (searchQuery) addon.findNext(searchQuery, { ...SEARCH_OPTS, incremental: true });
      else { addon.clearDecorations(); setSearchResult({ index: -1, count: 0 }); }
    }, 120);
    return () => clearTimeout(t);
  }, [searchQuery, searchOpen]);

  // Focus + select the input when the overlay opens so the user can type (or
  // overtype a prefilled selection) immediately.
  useEffect(() => {
    if (searchOpen) searchInputRef.current?.select();
  }, [searchOpen]);

  const wrapperBg = theme?.background ?? CMD.bg;
  const findNext = () => { if (searchQuery) searchAddonRef.current?.findNext(searchQuery, SEARCH_OPTS); };
  const findPrev = () => { if (searchQuery) searchAddonRef.current?.findPrevious(searchQuery, SEARCH_OPTS); };
  return (
    <div
      style={{
        position: 'relative',
        background: wrapperBg,
        // Breathing room so the near-white cursor at the grid edges doesn't sit
        // flush against the (bright, focused) window border and get lost.
        padding: 12,
        height,
        width: '100%',
        boxSizing: 'border-box',
        overflow: 'hidden',
      }}
    >
      {replaying && subscribed && (
        <div
          style={{
            position: 'absolute',
            top: 8,
            right: 12,
            fontFamily: CMD_FONT,
            fontSize: 11,
            color: CMD.dim,
            zIndex: 1,
            pointerEvents: 'none',
          }}
        >
          loading history…
        </div>
      )}
      <div
        ref={containerRef}
        data-term-container
        style={{ height: '100%', width: '100%' }}
      />
      {searchOpen && (
        // Browser-style find bar, top-right inside the terminal. Not a portal:
        // it belongs to (and is clipped with) this terminal, not the viewport.
        <div
          style={{
            position: 'absolute',
            top: 8,
            right: 12,
            zIndex: 5,
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '4px 6px',
            background: 'rgba(0,0,0,0.85)',
            border: `1px solid ${CMD.separator}`,
            borderRadius: 6,
            fontFamily: CMD_FONT,
            fontSize: 12,
            boxShadow: '0 4px 16px rgba(0,0,0,0.5)',
          }}
        >
          <input
            ref={searchInputRef}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); if (e.shiftKey) findPrev(); else findNext(); }
              else if (e.key === 'Escape') { e.preventDefault(); closeSearch(); }
            }}
            placeholder="검색"
            spellCheck={false}
            style={{
              width: 160,
              background: 'transparent',
              border: 'none',
              outline: 'none',
              color: CMD.bright,
              fontFamily: CMD_FONT,
              fontSize: 12,
            }}
          />
          <span style={{ color: CMD.dim, minWidth: 44, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
            {searchQuery
              ? (searchResult.count > 0 ? `${searchResult.index + 1}/${searchResult.count}` : '0/0')
              : ''}
          </span>
          {([
            { label: '↑', title: '이전 (Shift+Enter)', onClick: findPrev },
            { label: '↓', title: '다음 (Enter)', onClick: findNext },
            { label: '×', title: '닫기 (Esc)', onClick: closeSearch },
          ] as const).map((b) => (
            <button
              key={b.label}
              type="button"
              title={b.title}
              onClick={b.onClick}
              className="px-1.5 rounded-md hover:bg-white/10"
              style={{ color: CMD.bright, lineHeight: '18px' }}
            >{b.label}</button>
          ))}
        </div>
      )}
      {(composingText || pastedImage) && (
        // Bottom-right overlay stack: pasted-image thumbnail and the IME
        // composition mirror share the corner without overlapping.
        // pointer-events: none so selection/click in the terminal still work.
        <div
          style={{
            position: 'absolute',
            right: 12,
            bottom: 12,
            maxWidth: 'calc(100% - 24px)',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-end',
            gap: 6,
            zIndex: 2,
            pointerEvents: 'none',
          }}
        >
          {pastedImage && (
            // Thumbnail of the image that was just uploaded via paste — the
            // CLI itself only shows `[Image #N]`, so this is the user's only
            // visual confirmation of what got attached. Dismissed when the
            // paste round-trip settles (see showPastePreview above).
            <div
              style={{
                padding: 4,
                background: 'rgba(0,0,0,0.72)',
                border: `1px solid ${CMD.separator}`,
                borderRadius: 4,
                maxWidth: '100%',
              }}
            >
              <img
                src={pastedImage.dataUrl}
                alt=""
                style={{ display: 'block', maxWidth: 220, maxHeight: 140, borderRadius: 2 }}
              />
              <div style={{ fontFamily: CMD_FONT, fontSize: 11, color: CMD.dim, marginTop: 3 }}>
                이미지 붙여넣음 · {formatBytes(pastedImage.bytes)}
              </div>
            </div>
          )}
          {composingText && (
            // xterm doesn't paint composing text into the grid, so we mirror
            // the compositionupdate string here.
            <div
              style={{
                maxWidth: '100%',
                padding: '3px 8px',
                background: 'rgba(0,0,0,0.72)',
                border: `1px solid ${CMD.separator}`,
                borderRadius: 4,
                fontFamily: CMD_FONT,
                fontSize: Math.max(12, fontSize),
                color: CMD.bright,
                lineHeight: 1.3,
                whiteSpace: 'pre',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {composingText}
            </div>
          )}
        </div>
      )}
      {ctxMenu && createPortal((() => {
        const MENU_W = 184;
        const MENU_H = 116;
        const left = Math.max(8, Math.min(ctxMenu.x, window.innerWidth - MENU_W - 8));
        const top = Math.max(8, Math.min(ctxMenu.y, window.innerHeight - MENU_H - 8));
        const close = () => setCtxMenu(null);
        const doCopy = () => {
          const sel = termRef.current?.getSelection() ?? '';
          if (sel) navigator.clipboard?.writeText(sel).catch(() => {});
          close();
        };
        const doPaste = () => { pasteFnRef.current(); close(); };
        const doSelectAll = () => { termRef.current?.selectAll(); close(); };
        return (
          <>
            <div
              style={{ position: 'fixed', inset: 0, zIndex: 2147483646 }}
              onMouseDown={close}
              onContextMenu={(e) => { e.preventDefault(); close(); }}
            />
            <div
              role="menu"
              style={{
                position: 'fixed',
                left,
                top,
                zIndex: 2147483647,
                minWidth: 168,
                background: CMD.bg,
                border: `1px solid ${CMD.separator}`,
                borderRadius: 6,
                padding: 4,
                fontFamily: CMD_FONT,
                fontSize: 13,
                boxShadow: '0 8px 24px rgba(0,0,0,0.5)',
              }}
            >
              <button
                type="button"
                disabled={!ctxMenu.hasSelection}
                onClick={doCopy}
                className="w-full text-left px-3 py-1.5 rounded-md hover:bg-white/10 disabled:opacity-40 disabled:cursor-not-allowed"
                style={{ color: CMD.bright }}
              >복사</button>
              <button
                type="button"
                onClick={doPaste}
                className="w-full text-left px-3 py-1.5 rounded-md hover:bg-white/10"
                style={{ color: CMD.bright }}
              >붙여넣기</button>
              <button
                type="button"
                onClick={doSelectAll}
                className="w-full text-left px-3 py-1.5 rounded-md hover:bg-white/10"
                style={{ color: CMD.bright }}
              >전체 선택</button>
            </div>
          </>
        );
      })(), document.body)}
    </div>
  );
}

function isMobileImeDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  const iosLike = /iPad|iPhone|iPod/.test(ua) || (/Mac/.test(ua) && navigator.maxTouchPoints > 1);
  return iosLike || /Android/i.test(ua);
}

interface InputSetupArgs {
  container: HTMLDivElement;
  term: Terminal;
  sessionId: string;
  sendMessage: (event: object) => void;
  // True when the xterm keydown handler just claimed this paste gesture.
  // The browser still fires a `paste` ClipboardEvent for the same Ctrl/Cmd+V
  // (preventDefault on keydown doesn't suppress it), so without this gate
  // every image paste runs the upload + ESC+v path twice and the CLI renders
  // `[Image #1]` followed by a duplicate `[Image #2]`.
  isPasteAlreadyHandled: () => boolean;
  // True for raw-shell sessions: skip the image MIME branch of the paste
  // fallback so a clipboard image doesn't get uploaded. Text paste path
  // still runs.
  isImagePasteDisabled?: () => boolean;
  // Mirrors the current IME composition string to the React layer so the
  // session window can render it in a bottom-left overlay. Called with the
  // empty string to clear (compositionend / no in-flight composition).
  onComposingChange?: (text: string) => void;
  // Fires when the paste-event fallback uploads a clipboard image, so the
  // React layer can show the same bottom-left thumbnail preview as the
  // clipboard.read() path.
  onImagePasted?: (dataUrl: string, bytes: number, done: Promise<unknown>) => void;
}

// === Hangul jamo composer (mobile fallback) ===
// iOS Safari 18 does not fire compositionstart/end on our overlay textarea.
// It delivers per-jamo input(insertText) events and, when it can compose,
// uses deleteContentBackward + insertText(precomposed syllable) pairs to
// splice in the assembled syllable. To produce stable PTY echoes regardless
// of whether iOS chooses to splice (e.g. ㅈ → "자" → "잘") we run a
// client-side dubeolsik composer: jamo accumulate into cho/jung/jong, and
// syllables iOS already composed are decomposed back into the same slots so
// a following jamo can extend them (e.g. "자" set as cho=ㅈ jung=ㅏ, then ㄹ
// fills jong → "잘"). The committed text is sent only when a new syllable
// begins, a non-Hangul char arrives, on Enter / special keys, or after a
// brief idle timeout. Single-jamo / double-medial / double-final clusters
// are not yet handled (covers the common case; rare clusters fall back to
// a separate-syllable commit).

const HANGUL_CHO_CODES = [
  0x3131, 0x3132, 0x3134, 0x3137, 0x3138, 0x3139, 0x3141, 0x3142, 0x3143,
  0x3145, 0x3146, 0x3147, 0x3148, 0x3149, 0x314A, 0x314B, 0x314C, 0x314D, 0x314E,
];
const HANGUL_JUNG_CODES = [
  0x314F, 0x3150, 0x3151, 0x3152, 0x3153, 0x3154, 0x3155, 0x3156, 0x3157,
  0x3158, 0x3159, 0x315A, 0x315B, 0x315C, 0x315D, 0x315E, 0x315F, 0x3160,
  0x3161, 0x3162, 0x3163,
];
const HANGUL_JONG_CODES = [
  0, 0x3131, 0x3132, 0x3133, 0x3134, 0x3135, 0x3136, 0x3137, 0x3139, 0x313A,
  0x313B, 0x313C, 0x313D, 0x313E, 0x313F, 0x3140, 0x3141, 0x3142, 0x3144,
  0x3145, 0x3146, 0x3147, 0x3148, 0x314A, 0x314B, 0x314C, 0x314D, 0x314E,
];

function isHangulConsCp(cp: number): boolean { return cp >= 0x3131 && cp <= 0x314E; }
function isHangulVowelCp(cp: number): boolean { return cp >= 0x314F && cp <= 0x3163; }
function isHangulJamoCp(cp: number): boolean { return isHangulConsCp(cp) || isHangulVowelCp(cp); }
function isHangulSyllableCp(cp: number): boolean { return cp >= 0xAC00 && cp <= 0xD7A3; }

interface HangulComposer {
  cho: number;
  jung: number;
  jong: number;
}

function newHangulComposer(): HangulComposer {
  return { cho: -1, jung: -1, jong: 0 };
}

function isComposerEmpty(c: HangulComposer): boolean {
  return c.cho < 0 && c.jung < 0 && c.jong === 0;
}

function composerToString(c: HangulComposer): string {
  if (isComposerEmpty(c)) return '';
  if (c.cho >= 0 && c.jung >= 0) {
    return String.fromCharCode(0xAC00 + (c.cho * 21 + c.jung) * 28 + c.jong);
  }
  if (c.cho >= 0) return String.fromCharCode(HANGUL_CHO_CODES[c.cho]);
  if (c.jung >= 0) return String.fromCharCode(HANGUL_JUNG_CODES[c.jung]);
  return '';
}

function flushComposer(c: HangulComposer): string {
  const s = composerToString(c);
  c.cho = -1; c.jung = -1; c.jong = 0;
  return s;
}

function pushJamo(c: HangulComposer, cp: number): string {
  if (isHangulVowelCp(cp)) {
    const j = HANGUL_JUNG_CODES.indexOf(cp);
    if (j < 0) return '';
    if (c.cho < 0 && c.jung < 0) { c.jung = j; return ''; }
    if (c.cho >= 0 && c.jung < 0) { c.jung = j; return ''; }
    if (c.cho < 0 && c.jung >= 0) {
      const out = composerToString(c);
      c.jung = j;
      return out;
    }
    if (c.jong === 0) {
      const out = composerToString(c);
      c.cho = -1; c.jung = j; c.jong = 0;
      return out;
    }
    // jong을 새 음절의 cho로 옮김
    const jongCp = HANGUL_JONG_CODES[c.jong];
    const newCho = HANGUL_CHO_CODES.indexOf(jongCp);
    c.jong = 0;
    const out = composerToString(c);
    if (newCho >= 0) { c.cho = newCho; c.jung = j; c.jong = 0; }
    else { c.cho = -1; c.jung = j; c.jong = 0; }
    return out;
  }
  if (isHangulConsCp(cp)) {
    const choIdx = HANGUL_CHO_CODES.indexOf(cp);
    const jongIdx = HANGUL_JONG_CODES.indexOf(cp);
    if (c.cho < 0 && c.jung < 0) {
      if (choIdx >= 0) { c.cho = choIdx; return ''; }
      return String.fromCharCode(cp);
    }
    if (c.cho >= 0 && c.jung < 0) {
      const out = String.fromCharCode(HANGUL_CHO_CODES[c.cho]);
      if (choIdx >= 0) { c.cho = choIdx; return out; }
      c.cho = -1;
      return out + String.fromCharCode(cp);
    }
    if (c.cho < 0 && c.jung >= 0) {
      const out = composerToString(c);
      c.jung = -1;
      if (choIdx >= 0) { c.cho = choIdx; return out; }
      return out + String.fromCharCode(cp);
    }
    if (c.jong === 0) {
      if (jongIdx > 0) { c.jong = jongIdx; return ''; }
      const out = composerToString(c);
      c.cho = choIdx >= 0 ? choIdx : -1;
      c.jung = -1; c.jong = 0;
      return out;
    }
    const out = composerToString(c);
    c.cho = choIdx >= 0 ? choIdx : -1;
    c.jung = -1; c.jong = 0;
    if (choIdx < 0) return out + String.fromCharCode(cp);
    return out;
  }
  return '';
}

// Decompose a precomposed Hangul syllable into the composer's slots so a
// following jamo can extend it (e.g. iOS sends "자" then user types ㄹ →
// jong=ㄹ → "잘"). Any prior partial in the composer is committed first.
function pushSyllable(c: HangulComposer, cp: number): string {
  const out = composerToString(c);
  const idx = cp - 0xAC00;
  c.cho = Math.floor(idx / (21 * 28));
  c.jung = Math.floor(idx / 28) % 21;
  c.jong = idx % 28;
  return out;
}

// iOS Safari's auto-composition path emits BS to wipe the previous partial
// syllable before sending the new precomposed one, so a backspace event
// must clear the entire composer (not just the last slot). This also
// matches user-facing backspace UX on native Hangul textareas, where one BS
// removes a whole syllable.
function backspaceComposer(c: HangulComposer): boolean {
  if (isComposerEmpty(c)) return false;
  c.cho = -1; c.jung = -1; c.jong = 0;
  return true;
}

function setupDesktopInput({ container, term, sessionId, sendMessage, isPasteAlreadyHandled, isImagePasteDisabled, onComposingChange, onImagePasted }: InputSetupArgs): () => void {
  let composing = false;
  const reportComposing = (text: string) => {
    try { onComposingChange?.(text); } catch { /* host setter may have torn down */ }
  };
  // After compositionend with data, xterm.js's helper textarea fires onData
  // with the same composed string. Drop exactly that one onData by
  // string-equality, then resume — a time-window guard would also drop a
  // space/`?` typed within the window (the original symptom).
  let pendingDedup: string | null = null;

  // xterm.js's CompositionHelper only repositions the helper textarea on
  // compositionupdate (not compositionstart), so on the very first Hangul
  // jamo the OS IME candidate window reads the textarea's default
  // `left: -9999em` (xterm.css) and shows the panel far from the cursor —
  // typically clipped to the viewport's bottom-right. Keep the textarea
  // pinned to the cursor at all times (mount + every cursor move + the
  // compositionstart capture phase): Windows TSF can query caret bounds
  // BEFORE the DOM compositionstart event dispatches, and the Korean IME
  // doesn't re-query mid-composition, so repositioning inside the handler
  // alone is too late — an ime-debug capture (2026-07-02) showed the helper
  // parked at mount-time (0,0) for 4s until the first keystroke.
  // Cell width/height are derived from .xterm-screen's bounding rect to
  // avoid touching xterm's private renderService.
  // Temporary IME diagnostics — forwarded to the Electron main process, which
  // only persists them when CLITRIGGER_IME_DEBUG is set. Lets us observe the
  // packaged-exe compositionstart state (which layer fails) without DevTools.
  const imeLog = (reason: string, extra: Record<string, unknown> = {}) => {
    try {
      (window as unknown as { electronAPI?: { imeLog?: (p: unknown) => void } })
        .electronAPI?.imeLog?.({ reason, path: window.location.pathname, ...extra });
    } catch { /* best-effort diagnostics */ }
  };

  // quiet: skip imeLog — cursor-move calls fire per frame during TUI redraws
  // and would flood ime-debug.log.
  const positionHelperAtCursor = (quiet = false) => {
    try {
      const helper = container.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement | null;
      const screen = container.querySelector('.xterm-screen') as HTMLElement | null;
      if (!helper || !screen) { if (!quiet) imeLog('pos:no-dom', { hasHelper: !!helper, hasScreen: !!screen }); return; }
      const cols = term.cols;
      const rows = term.rows;
      if (cols <= 0 || rows <= 0) { if (!quiet) imeLog('pos:no-grid', { cols, rows }); return; }
      const screenRect = screen.getBoundingClientRect();
      if (screenRect.width === 0 || screenRect.height === 0) {
        if (!quiet) imeLog('pos:zero-screen', { w: screenRect.width, h: screenRect.height });
        return;
      }
      const cellW = screenRect.width / cols;
      const cellH = screenRect.height / rows;
      const buf = term.buffer.active;
      const cursorX = Math.min(buf.cursorX, cols - 1);
      const cursorY = Math.max(0, Math.min(buf.cursorY, rows - 1));
      helper.style.left = `${cursorX * cellW}px`;
      helper.style.top = `${cursorY * cellH}px`;
      helper.style.width = `${Math.max(cellW, 1)}px`;
      helper.style.height = `${Math.max(cellH, 1)}px`;
      if (!quiet) imeLog('pos:applied', { cursorX, cursorY, left: cursorX * cellW, top: cursorY * cellH });
    } catch { /* defensive: xterm DOM may not be fully built yet */ }
  };
  positionHelperAtCursor();
  // rAF-coalesced so heavy output doesn't pay a layout read per cursor move.
  let posRaf = 0;
  const schedulePositionHelper = () => {
    if (posRaf) return;
    posRaf = requestAnimationFrame(() => { posRaf = 0; positionHelperAtCursor(true); });
  };
  const cursorMoveDisposable = term.onCursorMove(schedulePositionHelper);

  const handleCompStart = () => {
    composing = true;
    positionHelperAtCursor();
    reportComposing('');
    try {
      const active = document.activeElement as HTMLElement | null;
      const helper = container.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement | null;
      const rect = helper?.getBoundingClientRect();
      imeLog('compositionstart', {
        activeTag: active?.tagName,
        activeClass: active?.className,
        activeIsHelper: !!active && active.classList?.contains('xterm-helper-textarea'),
        helperStyleLeft: helper?.style.left,
        helperStyleTop: helper?.style.top,
        helperRectLeft: rect?.left,
        helperRectTop: rect?.top,
        visibility: document.visibilityState,
        hasFocus: document.hasFocus(),
        cols: term.cols,
        rows: term.rows,
      });
    } catch { /* best-effort diagnostics */ }
  };
  // compositionupdate fires for every keystroke that mutates the in-flight
  // composition (jamo addition / syllable rebuild), so this is what we
  // mirror to the bottom-left overlay. compositionstart only fires once
  // and carries no data.
  const handleCompUpdate = (e: Event) => {
    reportComposing((e as CompositionEvent).data ?? '');
    imeLog('compositionupdate', { data: (e as CompositionEvent).data ?? '' });
  };
  const handleCompEnd = (e: Event) => {
    composing = false;
    reportComposing('');
    const data = (e as CompositionEvent).data;
    // Distinguishes a cancelled composition (empty data, nothing sent) from
    // a committed-but-never-echoed one in ime-debug captures.
    imeLog('compositionend', { data: data ?? '', sent: !!data });
    if (data) {
      pendingDedup = data;
      sendMessage({ type: 'session:terminal-input', sessionId, input: data });
    }
  };
  // Browser paste event fires inside a user gesture even on http:// origins
  // where navigator.clipboard.readText() is blocked, so this catches LAN-IP
  // access via cloudflared-disabled scenarios. It ALSO fires for the same
  // Ctrl/Cmd+V the keydown handler already handled (preventDefault on
  // keydown doesn't suppress the paste event), so we bail when the keydown
  // path just claimed the gesture.
  const handlePaste = (e: ClipboardEvent) => {
    if (isPasteAlreadyHandled()) {
      e.preventDefault();
      return;
    }
    const items = e.clipboardData?.items;
    // Raw-shell sessions skip image upload — there's no AI CLI to interpret
    // `[Image #N]`. Text on the clipboard still pastes through the branch
    // below.
    if (items && !isImagePasteDisabled?.()) {
      for (let i = 0; i < items.length; i++) {
        if (items[i].type.startsWith('image/')) {
          e.preventDefault();
          const file = items[i].getAsFile();
          if (!file) return;
          const reader = new FileReader();
          reader.onload = () => {
            const dataUrl = reader.result as string;
            console.debug('[paste-fallback] image via paste event, bytes=', file.size);
            // Server injects ESC+v after writing the clipboard; see the
            // paste-image route. We don't send it from the client.
            const done = pasteImage(sessionId, dataUrl, file.name);
            done.catch((err) => console.warn('[paste-fallback] pasteImage failed:', err));
            onImagePasted?.(dataUrl, file.size, done);
          };
          reader.readAsDataURL(file);
          return;
        }
      }
    }
    const text = e.clipboardData?.getData('text/plain');
    if (text) {
      e.preventDefault();
      const multiline = text.includes('\n');
      console.debug('[paste-fallback] sending text, len=', text.length, 'multiline=', multiline);
      sendMessage({ type: 'session:terminal-input', sessionId, input: wrapBracketedPaste(text) });
    } else {
      console.debug('[paste-fallback] paste event had no usable text/image');
    }
  };
  // Drag a file from the OS onto the terminal → insert its absolute path.
  // Electron-only: the browser can't read a dropped file's OS path, so the
  // bridge is undefined there and we just swallow the drop (never navigate).
  const handleDrop = (e: DragEvent) => {
    const files = e.dataTransfer?.files;
    if (!files || files.length === 0) return; // text / internal reorder drags fall through
    e.preventDefault();                        // never let the browser navigate to the file
    const bridge = (window as unknown as {
      electronAPI?: { getDroppedFilePath?: (f: File) => string };
    }).electronAPI?.getDroppedFilePath;
    if (!bridge) return;
    const paths: string[] = [];
    for (let i = 0; i < files.length; i++) {
      const p = bridge(files[i]);
      if (p) paths.push(p);
    }
    const text = formatDroppedPaths(paths);
    if (text) sendMessage({ type: 'session:terminal-input', sessionId, input: text });
  };
  const handleDragOver = (e: DragEvent) => {
    if (e.dataTransfer?.types?.includes('Files')) { // only intercept file drags
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    }
  };
  // Stranded-TSF self-heal: a keydown arriving while document.hasFocus() is
  // false means the OS delivers keys to this window but Chromium page focus
  // is dead (ime-debug 2026-07-16: popout teardown during recall-to-main).
  // The Korean IME then eats every key as 'Process' without ever opening a
  // composition. Neither existing defense reaches this state: the main-process
  // focus-bridge only re-fires on a blur→focus cycle, and the App-level
  // focusin→imeReset excludes the helper textarea (and focusin doesn't fire
  // while the page is unfocused anyway). Rebind via the shared forced handoff
  // (OS window blur→focus cycle in main, then refocus the terminal). The
  // triggering keystroke is already lost to the dead IME; everything after it
  // composes normally.
  const rescueStrandedFocus = () => {
    if (composing) return;
    const rescued = forceImeHandoff(() => {
      try { term.focus(); } catch { /* term disposed mid-rescue */ }
    });
    if (rescued) imeLog('focus-rescue');
  };
  // Key arrival at the DOM layer. `key === 'Process'` means the OS IME is
  // handling the keystroke; a raw letter on a Hangul-mode key means the TSF
  // context is detached from the HWND. Together with main's before-input-event
  // ('key') and compositionstart this pinpoints which layer drops the input
  // when the packaged-exe IME bug strikes (ime-debug 2026-07-13: log was
  // silent because composition events were the first log point).
  const handleKeydownLog = (e: KeyboardEvent) => {
    imeLog('keydown', {
      key: e.key,
      composing,
      activeIsHelper: !!(document.activeElement as HTMLElement | null)
        ?.classList?.contains('xterm-helper-textarea'),
      hasFocus: document.hasFocus(),
    });
    if (!document.hasFocus()) rescueStrandedFocus();
  };
  container.addEventListener('keydown', handleKeydownLog, true);
  container.addEventListener('compositionstart', handleCompStart, true);
  container.addEventListener('compositionupdate', handleCompUpdate, true);
  container.addEventListener('compositionend', handleCompEnd, true);
  container.addEventListener('paste', handlePaste, true);
  container.addEventListener('dragover', handleDragOver);
  container.addEventListener('drop', handleDrop);
  const onDataDisposable = term.onData((d) => {
    if (composing) return;
    if (pendingDedup !== null && d === pendingDedup) {
      pendingDedup = null;
      return;
    }
    pendingDedup = null;
    sendMessage({ type: 'session:terminal-input', sessionId, input: d });
  });
  return () => {
    onDataDisposable.dispose();
    cursorMoveDisposable.dispose();
    if (posRaf) cancelAnimationFrame(posRaf);
    container.removeEventListener('keydown', handleKeydownLog, true);
    container.removeEventListener('compositionstart', handleCompStart, true);
    container.removeEventListener('compositionupdate', handleCompUpdate, true);
    container.removeEventListener('compositionend', handleCompEnd, true);
    container.removeEventListener('paste', handlePaste, true);
    container.removeEventListener('dragover', handleDragOver);
    container.removeEventListener('drop', handleDrop);
    reportComposing('');
  };
}

function setupMobileImeInput({ container, term, sessionId, sendMessage }: InputSetupArgs): () => void {
  // Hide xterm's helper textarea so it can't intercept input and so its
  // CompositionHelper can't draw the decomposed-jamo overlay.
  const helperTa = container.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement | null;
  let prevHelperDisplay = '';
  let prevHelperTabIndex = 0;
  if (helperTa) {
    prevHelperDisplay = helperTa.style.display;
    prevHelperTabIndex = helperTa.tabIndex;
    helperTa.style.display = 'none';
    helperTa.tabIndex = -1;
  }

  if (getComputedStyle(container).position === 'static') {
    container.style.position = 'relative';
  }

  // Our overlay textarea. Idle: full-size transparent — covers the terminal
  // so taps focus it and bring up the keyboard. Composing: small box at the
  // xterm cursor cell with visible text, so the partial Hangul syllable
  // appears at the cursor position. lang/inputmode are explicit hints; the
  // off-by-default IME-blocking attributes (autocorrect/autocapitalize/
  // spellcheck) are intentionally left unset so they don't disable IME on
  // iOS. caretColor is near-transparent rather than fully transparent —
  // iOS appears to track caret position to decide whether composition can
  // continue.
  const overlay = document.createElement('textarea');
  overlay.setAttribute('autocomplete', 'off');
  overlay.setAttribute('lang', 'ko');
  overlay.setAttribute('inputmode', 'text');
  overlay.rows = 1;
  Object.assign(overlay.style, {
    position: 'absolute',
    background: 'transparent',
    border: 'none',
    outline: 'none',
    padding: '0',
    margin: '0',
    fontFamily: CMD_FONT,
    // 16px to suppress iOS Safari's auto-zoom on focus.
    fontSize: '16px',
    lineHeight: '1.2',
    resize: 'none',
    overflow: 'hidden',
    whiteSpace: 'pre',
    caretColor: 'rgba(255,255,255,0.001)',
    zIndex: '5',
  });

  const setIdleSize = () => {
    Object.assign(overlay.style, {
      inset: '0',
      left: 'auto',
      top: 'auto',
      width: '100%',
      height: '100%',
      color: 'transparent',
    });
  };

  const setComposingSize = () => {
    const screen = container.querySelector('.xterm-screen') as HTMLElement | null;
    if (!screen) return;
    const cols = term.cols;
    const rows = term.rows;
    if (cols <= 0 || rows <= 0) return;
    const cellW = screen.clientWidth / cols;
    const cellH = screen.clientHeight / rows;
    const cursorX = term.buffer.active.cursorX;
    const cursorY = term.buffer.active.cursorY;
    const screenRect = screen.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    Object.assign(overlay.style, {
      inset: 'auto',
      left: `${(screenRect.left - containerRect.left) + cursorX * cellW}px`,
      top: `${(screenRect.top - containerRect.top) + cursorY * cellH}px`,
      width: `${Math.max(cellW * 30, 240)}px`,
      height: `${Math.max(cellH, 20)}px`,
      color: CMD.text,
    });
  };

  setIdleSize();
  container.appendChild(overlay);

  let composing = false;
  const composer = newHangulComposer();
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const cancelFlushTimer = () => {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  };
  const sendText = (text: string) => {
    if (!text) return;
    sendMessage({ type: 'session:terminal-input', sessionId, input: text });
  };
  const flushComposerAndSend = () => {
    const out = flushComposer(composer);
    if (out) sendText(out);
  };
  const updateOverlayPartial = () => {
    const partial = composerToString(composer);
    overlay.value = partial;
    if (partial) setComposingSize(); else setIdleSize();
  };
  const scheduleFlush = () => {
    cancelFlushTimer();
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushComposerAndSend();
      overlay.value = '';
      setIdleSize();
    }, 600);
  };

  const handleCompStart = () => {
    composing = true;
    cancelFlushTimer();
    // OS-native IME took over (Android etc.) — drain composer so we don't
    // double-emit when compositionend resolves.
    flushComposerAndSend();
    setComposingSize();
  };
  const handleCompEnd = (e: CompositionEvent) => {
    composing = false;
    if (e.data) sendText(e.data);
    overlay.value = '';
    setIdleSize();
  };
  overlay.addEventListener('compositionstart', handleCompStart);
  overlay.addEventListener('compositionend', handleCompEnd);

  const handleInput = (e: Event) => {
    if (composing) return;
    const ie = e as InputEvent;
    switch (ie.inputType) {
      case 'insertCompositionText':
      case 'insertFromComposition':
        return;
      case 'deleteContentBackward':
        cancelFlushTimer();
        if (backspaceComposer(composer)) {
          updateOverlayPartial();
        } else {
          sendText('\x7f');
          overlay.value = '';
          setIdleSize();
        }
        return;
      case 'insertLineBreak':
      case 'insertParagraph':
        cancelFlushTimer();
        flushComposerAndSend();
        sendText('\r');
        overlay.value = '';
        setIdleSize();
        return;
      default:
        if (!ie.data) {
          updateOverlayPartial();
          return;
        }
        cancelFlushTimer();
        let toSend = '';
        for (const ch of ie.data) {
          const cp = ch.codePointAt(0)!;
          if (isHangulJamoCp(cp)) {
            toSend += pushJamo(composer, cp);
          } else if (isHangulSyllableCp(cp)) {
            toSend += pushSyllable(composer, cp);
          } else {
            toSend += flushComposer(composer);
            toSend += ch;
          }
        }
        sendText(toSend);
        updateOverlayPartial();
        if (!isComposerEmpty(composer)) scheduleFlush();
    }
  };
  overlay.addEventListener('input', handleInput);

  const handleKeyDown = (e: KeyboardEvent) => {
    if (composing || e.isComposing) return;
    let seq: string | null = null;
    switch (e.key) {
      case 'Enter': seq = '\r'; break;
      case 'Backspace': seq = '\x7f'; break;
      case 'Tab': seq = '\t'; break;
      case 'Escape': seq = '\x1b'; break;
      case 'ArrowUp': seq = '\x1b[A'; break;
      case 'ArrowDown': seq = '\x1b[B'; break;
      case 'ArrowRight': seq = '\x1b[C'; break;
      case 'ArrowLeft': seq = '\x1b[D'; break;
      case 'Home': seq = '\x1b[H'; break;
      case 'End': seq = '\x1b[F'; break;
    }
    if (seq) {
      e.preventDefault();
      cancelFlushTimer();
      if (e.key === 'Backspace') {
        if (backspaceComposer(composer)) {
          updateOverlayPartial();
          return;
        }
      } else {
        flushComposerAndSend();
      }
      sendText(seq);
      overlay.value = '';
      setIdleSize();
      return;
    }
    if (e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1) {
      const c = e.key.toUpperCase().charCodeAt(0);
      if (c >= 64 && c <= 95) {
        e.preventDefault();
        cancelFlushTimer();
        flushComposerAndSend();
        sendText(String.fromCharCode(c - 64));
        overlay.value = '';
        setIdleSize();
      }
    }
  };
  overlay.addEventListener('keydown', handleKeyDown);

  // The idle overlay covers the terminal, so touch drags never reach xterm's
  // viewport and the scrollback is unreachable. Scroll it ourselves.
  // ponytail: no momentum, and alt-screen TUIs (no scrollback) still need a desktop wheel
  let touchY: number | null = null;
  let pendingPixels = 0;
  const handleTouchStart = (e: TouchEvent) => {
    touchY = e.touches.length === 1 ? e.touches[0].clientY : null;
    pendingPixels = 0;
  };
  const handleTouchMove = (e: TouchEvent) => {
    // baseY 0 = nothing above the screen; leave the page free to scroll.
    if (touchY === null || e.touches.length !== 1 || term.buffer.active.baseY === 0) return;
    e.preventDefault();
    const y = e.touches[0].clientY;
    pendingPixels += touchY - y;
    touchY = y;
    const screenHeight = (container.querySelector('.xterm-screen') as HTMLElement | null)?.clientHeight ?? 0;
    if (screenHeight <= 0 || term.rows <= 0) return;
    const rowHeight = screenHeight / term.rows;
    const lines = Math.trunc(pendingPixels / rowHeight);
    if (lines === 0) return;
    pendingPixels -= lines * rowHeight;
    term.scrollLines(lines);
  };
  overlay.addEventListener('touchstart', handleTouchStart, { passive: true });
  overlay.addEventListener('touchmove', handleTouchMove, { passive: false });

  return () => {
    cancelFlushTimer();
    flushComposerAndSend();
    overlay.remove();
    if (helperTa) {
      helperTa.style.display = prevHelperDisplay;
      helperTa.tabIndex = prevHelperTabIndex;
    }
  };
}
