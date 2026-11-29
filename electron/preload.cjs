const { contextBridge, ipcRenderer, webFrame, webUtils } = require('electron');

// `imeReset` calls `webContents.focus()` in the main process to recover the
// native HWND keyboard focus when it gets stuck on xterm's helper textarea
// after a session has been interacted with — Korean IME on Windows EXE
// otherwise requires the user to alt-tab away and back to type into the
// SessionForm inputs. Pass `force: true` when the caller knows no composition
// is in flight (form entry, stranded-focus rescue) to synthesize a real
// blurWebView()→focus() cycle — a blur-less focus() can't rebind a TSF context
// stranded on an already-focused window (see main's ime:reset handler).
// `imeLog` forwards renderer-side IME diagnostics to the main process, which
// appends them to userData/ime-debug.log — but only when CLITRIGGER_IME_DEBUG
// is set. The packaged exe has no visible console, and opening DevTools masks
// the occlusion bug (an un-occluded window never reproduces it), so a file log
// is the only way to observe compositionstart state during a real repro.
contextBridge.exposeInMainWorld('electronAPI', {
  imeReset: (force) => ipcRenderer.send('ime:reset', force ? { force: true } : undefined),
  imeLog: (payload) => ipcRenderer.send('ime:log', payload),
  // Toggle IME file logging at runtime (Settings ▸ Terminal). Persisted in
  // session settings; the renderer re-sends the saved value on startup.
  imeSetDebug: (enabled) => ipcRenderer.send('ime:set-debug', enabled),
  // Raise this window's BrowserWindow to the front (restore if minimized).
  // A renderer's own window.focus() can't do this — Chromium requires user
  // activation the caller doesn't have when reacting to a bus message. Used
  // by popout windows when the main window's dock chip asks them to front.
  windowFocus: () => ipcRenderer.send('window:focus-self'),
  // Restart the whole app (server included) — extension changes apply on restart.
  relaunchApp: () => ipcRenderer.send('app:relaunch'),
  // Minimize this window's BrowserWindow. Frameless popouts have no native
  // titlebar buttons, so their own top bar needs this bridge — the web
  // platform has no window.minimize().
  windowMinimize: () => ipcRenderer.send('window:minimize-self'),
  windowToggleMaximize: () => ipcRenderer.send('window:toggle-maximize-self'),
  windowIsMaximized: () => ipcRenderer.invoke('window:is-maximized-self'),
  // Move this window by dragging its tab bar (single-stack popouts). The
  // renderer drives the gesture from mousemove screen deltas; main anchors on
  // the bounds captured at 'start', so deltas never accumulate error.
  windowMoveStart: () => ipcRenderer.send('window:move-self', { phase: 'start' }),
  windowMoveBy: (dx, dy) => ipcRenderer.send('window:move-self', { phase: 'move', dx, dy }),
  // Ctrl+wheel / pinch is consumed by Chromium's browser process as a page-zoom
  // gesture and never reaches the renderer as a DOM `wheel` event, so the
  // terminal's own Ctrl+wheel font-zoom silently never fires in the exe. Main
  // forwards the gesture ('in'/'out') here instead; the hovered SessionTerminal
  // bumps its font size, and main.tsx zooms the page when no terminal is
  // hovered (zoomPage). Returns an unsubscribe fn.
  onTerminalZoom: (cb) => {
    const listener = (_e, dir) => cb(dir);
    ipcRenderer.on('terminal:zoom', listener);
    return () => ipcRenderer.removeListener('terminal:zoom', listener);
  },
  // Step this window's page zoom by one Ctrl+wheel tick ('in'/'out'). Applied
  // main-side so it shares the View-menu Ctrl+=/- zoom store.
  zoomPage: (dir) => ipcRenderer.send('window:zoom', dir),
  // Current page zoom (1 = 100%). Cross-window dock geometry needs it:
  // screenX is DIPs but clientX is CSS px, so screen deltas divide by zoom.
  getZoomFactor: () => webFrame.getZoomFactor(),
  // A guest's window.open / target=_blank is denied in main
  // (setWindowOpenHandler) and its URL forwarded here so the web panel can
  // open it as a new tab instead of leaking to the OS browser. Returns an
  // unsubscribe fn.
  onWebPanelOpenUrl: (cb) => {
    const listener = (_e, url) => cb(url);
    ipcRenderer.on('webpanel:open-url', listener);
    return () => ipcRenderer.removeListener('webpanel:open-url', listener);
  },
  // Resolve a dropped File to its absolute OS path (terminal drag-drop).
  // File.path was removed in Electron 30; webUtils is the supported path.
  getDroppedFilePath: (file) => webUtils.getPathForFile(file),
});
