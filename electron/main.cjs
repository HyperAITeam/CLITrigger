const { app, BrowserWindow, dialog, shell, Menu, nativeTheme, ipcMain, screen } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');
const { pathToFileURL } = require('node:url');

// Windows: Chromium의 네이티브 윈도우 가림 계산이 창을 잘못 "가려짐"으로 판정하면
// 입력/IME가 멎고 IME 조합 창이 화면 좌상단에 고착된다(다른 앱에 포커스를 줬다
// 오면 가림 재계산이 일어나며 풀림). 패키징 exe에서만 재현 — dev는 detached
// DevTools가 떠 있어 가려진다. 이 기능을 끄면 고착이 사라진다.
// 참고: electron/electron#4539, #31917.
if (process.platform === 'win32') {
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
}

let mainWindow = null;
let serverPort = null;
let cleanupStarted = false;
let updateCheckInFlight = false;

const userDataDir = app.getPath('userData');
const configFile = path.join(userDataDir, 'config.json');
const dbPath = path.join(userDataDir, 'clitrigger.db');
const migratedFlag = path.join(userDataDir, '.password-migrated');
const windowStateFile = path.join(userDataDir, 'window-state.json');

// Main window size/position/maximized across launches. The renderer lays out
// floating terminal windows against this viewport, so always opening at the
// default size squeezed a layout arranged on a larger or maximized window.
// Bounds are reused only while they still overlap a connected display.
function readWindowState() {
  try {
    const saved = JSON.parse(fs.readFileSync(windowStateFile, 'utf-8'));
    const b = saved && saved.bounds;
    if (!b || ![b.x, b.y, b.width, b.height].every(Number.isFinite)) return null;
    const visible = screen.getAllDisplays().some(({ workArea: a }) =>
      b.x < a.x + a.width && b.x + b.width > a.x && b.y < a.y + a.height && b.y + b.height > a.y);
    return visible ? { bounds: b, maximized: !!saved.maximized } : null;
  } catch {
    return null;
  }
}

function saveWindowState(win) {
  if (!win || win.isDestroyed()) return;
  try {
    fs.writeFileSync(windowStateFile, JSON.stringify({ bounds: win.getNormalBounds(), maximized: win.isMaximized() }));
  } catch { /* ignore */ }
}

// IME diagnostics — toggleable from Settings ▸ Terminal (the renderer sends
// ime:set-debug), or seeded from the CLITRIGGER_IME_DEBUG env var. When
// enabled, JSON lines are appended to userData/ime-debug.log so the packaged
// exe can be observed without DevTools — opening DevTools un-occludes the
// window and masks the very occlusion bug this log exists to diagnose.
let imeDebugEnabled = !!process.env.CLITRIGGER_IME_DEBUG;
const imeDebugLogFile = path.join(userDataDir, 'ime-debug.log');
function imeDebugLog(source, data) {
  if (!imeDebugEnabled) return;
  try {
    fs.appendFileSync(imeDebugLogFile, `${JSON.stringify({ t: new Date().toISOString(), source, ...data })}\n`);
  } catch { /* best-effort diagnostics */ }
}
function logImeStartup() {
  imeDebugLog('startup', {
    isPackaged: app.isPackaged,
    platform: process.platform,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    disableFeatures: app.commandLine.getSwitchValue('disable-features'),
  });
}
// Attach listeners unconditionally so a runtime toggle takes effect without
// recreating the window — imeDebugLog itself gates on the current flag.
function attachImeWindowLogging(win, label) {
  for (const ev of ['focus', 'blur', 'show', 'hide']) {
    win.on(ev, () => {
      if (win.isDestroyed()) return;
      imeDebugLog(label, { event: ev, visible: win.isVisible(), focused: win.isFocused() });
    });
  }
  // Key arrival at the Chromium layer, before renderer dispatch. Composition
  // events are the first renderer-side log point, so when TSF is stranded the
  // log goes silent — this line distinguishes "key never reached webContents"
  // from "key arrived but composition never started".
  win.webContents.on('before-input-event', (_e, input) => {
    if (!imeDebugEnabled) return;
    if (input.type !== 'keyDown' || input.isAutoRepeat) return;
    imeDebugLog(label, { event: 'key', key: input.key, code: input.code });
  });
}

// Focus-recovery bridge, shared by the main window and popout children.
//
// A focus that FOLLOWS a real OS blur (lock screen, alt-tab, forced IME
// handoff) leaves the Windows TSF IME context stranded — Hangul commits as
// detached jamo and the candidate window jumps to the corner — even though
// webContents.isFocused() reads stale-true (ime-debug 2026-07-11). Force a
// webContents.focus() rebind on post-blur refocus; keep skipping the
// blur-less redundant focus, whose focus() would instead reset a healthy TSF
// context (the original corner-jump this guard was added to prevent).
//
// Stale-event guard: with two app windows open, a 'focus' event can be
// processed AFTER activation has already moved to the other window (the event
// arrives with win.isFocused() === false). Calling webContents.focus() then is
// not a rebind but an HWND activation STEAL from the sibling window — it blurs
// the sibling, re-arms the sibling's bridge, whose own stale rebind steals
// back: a self-sustaining blur→focus ping-pong between the two bridges, no
// renderer involved (ime-debug 2026-08-05: a forced IME handoff's blur handed
// activation to an open popout and the two bridges flickered at 15–30Hz for
// 28s, ~10,400 window events). Skipping the stale rebind breaks the loop:
// a fresh-focus rebind targets the already-active window and cannot steal.
// wasBlurred stays armed on the skip so the eventual real focus still rebinds.
function attachFocusRebindBridge(win, label) {
  let wasBlurred = false;
  win.on('blur', () => { wasBlurred = true; });
  win.on('focus', () => {
    if (win.isDestroyed()) return;
    if (!win.isFocused()) {
      imeDebugLog(label, { event: 'focus-bridge', skipped: 'stale' });
      return;
    }
    const rebind = wasBlurred;
    wasBlurred = false;
    if (!rebind && win.webContents.isFocused()) return;
    imeDebugLog(label, { event: 'focus-bridge', rebind });
    win.webContents.focus();
  });
}

function readOrInitConfig() {
  fs.mkdirSync(userDataDir, { recursive: true });
  let config = {};
  if (fs.existsSync(configFile)) {
    try { config = JSON.parse(fs.readFileSync(configFile, 'utf-8')); } catch {}
  }
  let mutated = false;
  // Password is set by the user on first launch via the web UI Setup screen.
  // Legacy plaintext field is migrated to a hash on first server boot, then
  // cleaned up here on the next launch via the migrated flag.
  if (fs.existsSync(migratedFlag) && config.password) {
    delete config.password;
    mutated = true;
    try { fs.unlinkSync(migratedFlag); } catch { /* ignore */ }
  }
  if (typeof config.port !== 'number') {
    config.port = 3737;
    mutated = true;
  }
  if (typeof config.tunnel !== 'boolean') {
    config.tunnel = false;
    mutated = true;
  }
  if (mutated) fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
  return config;
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

async function findFreePort(start) {
  for (let p = start; p < start + 50; p++) {
    if (await isPortFree(p)) return p;
  }
  throw new Error('No free port available');
}

async function waitForServer(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Server did not respond on port ${port} within ${timeoutMs}ms`);
}

function resolveServerEntry() {
  const candidates = [
    path.join(__dirname, '..', 'dist', 'server', 'index.js'),
    path.join(process.resourcesPath || '', 'app.asar', 'dist', 'server', 'index.js'),
  ];
  return candidates.find((p) => p && fs.existsSync(p));
}

async function bootServer() {
  const config = readOrInitConfig();
  serverPort = await findFreePort(config.port);

  process.env.PORT = String(serverPort);
  // MCP clients registered against the configured port can't reach a fallback port.
  if (serverPort !== config.port) process.env.CLITRIGGER_PREFERRED_PORT = String(config.port);
  process.env.DB_PATH = dbPath;
  // Only forward a legacy plaintext password so the server can migrate it.
  // Without it, the server enters setup mode and the web UI prompts the user.
  if (config.password) {
    process.env.AUTH_PASSWORD = config.password;
  }
  if (config.tunnel) process.env.TUNNEL_ENABLED = 'true';
  if (config.tunnelName) process.env.TUNNEL_NAME = config.tunnelName;
  if (config.tunnelHostname) process.env.TUNNEL_HOSTNAME = config.tunnelHostname;
  // LAN sharing is opt-in ("bindHost": "0.0.0.0" in config.json); the server
  // otherwise listens on this computer only. An explicit BIND_HOST env wins.
  if (config.bindHost && !process.env.BIND_HOST) process.env.BIND_HOST = config.bindHost;

  const serverEntry = resolveServerEntry();
  if (!serverEntry) {
    throw new Error(
      'Server build not found. Run "npm run build" before launching Electron.'
    );
  }
  await import(pathToFileURL(serverEntry).href);
  await waitForServer(serverPort);
  return { port: serverPort };
}

function createWindow(port) {
  logImeStartup();
  const savedState = readWindowState();
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    ...(savedState ? savedState.bounds : {}),
    minWidth: 800,
    minHeight: 600,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0f0f0f' : '#ffffff',
    // Dev only — packaged build inherits the icon from the embedded .exe.
    ...(app.isPackaged ? {} : { icon: path.join(__dirname, '..', 'build', 'icon.png') }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Planner web panel hosts remote sites (e.g. Notion) in a <webview>.
      // Main window only — popouts below keep the tag off.
      webviewTag: true,
    },
  });

  // Our own pages only. Compare the parsed host — a string prefix test let
  // `http://127.0.0.1:3737@evil.example/popout/x` (host evil.example) and other
  // local ports through, opening attacker pages in a preload-attached window.
  const localHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const isLocalAppUrl = (url) => {
    try {
      const u = new URL(url);
      return u.protocol === 'http:' && localHosts.has(u.host) && !u.username && !u.password;
    } catch { return false; }
  };
  // Parse a `features` CSV string like "popup,width=800,height=540,left=120,top=80"
  // into numeric x/y/width/height we can forward into Electron's
  // overrideBrowserWindowOptions. Electron drops the features-derived sizing
  // when override is returned, so this re-forwards what the renderer asked
  // for; without it the popout would spawn at Electron's default cascade
  // position instead of under the user's cursor (drag-out is unusable).
  const parseFeatures = (features) => {
    const out = {};
    if (typeof features !== 'string') return out;
    for (const part of features.split(',')) {
      const eq = part.indexOf('=');
      if (eq < 0) continue;
      const key = part.slice(0, eq).trim().toLowerCase();
      const val = Number(part.slice(eq + 1).trim());
      if (!Number.isFinite(val)) continue;
      if (key === 'width') out.width = val;
      else if (key === 'height') out.height = val;
      else if (key === 'left') out.x = val;
      else if (key === 'top') out.y = val;
    }
    return out;
  };

  mainWindow.webContents.setWindowOpenHandler(({ url, features }) => {
    if (!isLocalAppUrl(url)) {
      // Only hand safe schemes to the OS — never file:/smb:/custom handlers.
      try {
        const proto = new URL(url).protocol;
        if (proto === 'http:' || proto === 'https:' || proto === 'mailto:') shell.openExternal(url);
      } catch { /* invalid url — ignore */ }
      return { action: 'deny' };
    }
    // Session pop-out windows: open as a real OS child window with the same
    // preload + isolation as the main window. Without overrideBrowserWindowOptions
    // Electron uses small defaults and doesn't apply the preload, which
    // breaks IME reset + auto-updater bridges the popout may also call.
    let popoutPath;
    try { popoutPath = new URL(url).pathname; } catch { popoutPath = ''; }
    if (popoutPath.startsWith('/popout/')) {
      const feat = parseFeatures(features);
      // Hide the native title bar + app menu (File/Edit/…) for popouts.
      // PopoutPage renders its own 28px top bar (label / re-dock / close) and
      // marks it as a -webkit-app-region drag handle so the window can still
      // be moved. thickFrame stays default → edge resize + shadow remain.
      //
      // Platform split: a fully frameless window (`frame: false`) on Windows
      // never establishes an IME context, so OS Hangul/CJK composition events
      // don't fire and the terminal silently drops composed input (ASCII still
      // works). `titleBarStyle: 'hidden'` keeps the window OS-managed (IME
      // works) while hiding the title bar. macOS/Linux keep `frame: false`
      // (IME unaffected there). Main window is unaffected either way.
      const framelessOpts = process.platform === 'win32'
        ? { titleBarStyle: 'hidden' }
        : { frame: false };
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          ...framelessOpts,
          width: feat.width || 800,
          height: feat.height || 540,
          // x/y intentionally only forwarded when supplied — Electron treats
          // an absent x/y as "let the OS place the window" which is the right
          // default for the button-click path.
          ...(typeof feat.x === 'number' ? { x: feat.x } : {}),
          ...(typeof feat.y === 'number' ? { y: feat.y } : {}),
          minWidth: 360,
          minHeight: 240,
          backgroundColor: nativeTheme.shouldUseDarkColors ? '#0f0f0f' : '#ffffff',
          webPreferences: {
            preload: path.join(__dirname, 'preload.cjs'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }
    return { action: 'allow' };
  });

  // Block top-level navigation to off-origin URLs so injected content / links
  // can't load a remote page inside the trusted, preload-attached window.
  const blockOffOriginNav = (contents) => {
    contents.on('will-navigate', (e, navUrl) => {
      if (!isLocalAppUrl(navUrl)) e.preventDefault();
    });
  };
  blockOffOriginNav(mainWindow.webContents);

  // <webview> guests (web panel): no preload / node, http(s) and local file
  // sources only (file: comes from the user typing a path; Chromium itself
  // blocks remote pages from navigating to file:). Popups are denied and
  // handed to the web panel as a new tab (mailto goes to the OS); off-scheme
  // navigation is blocked. Nothing is injected into the guest.
  // ponytail: <webview> over WebContentsView so DOM overlays (dialogs, menus)
  // still paint above it; swap to WebContentsView if Electron drops the tag.
  const isWebScheme = (url) => {
    try { const p = new URL(url).protocol; return p === 'http:' || p === 'https:' || p === 'file:'; } catch { return false; }
  };
  mainWindow.webContents.on('will-attach-webview', (e, prefs, params) => {
    delete prefs.preload;
    prefs.nodeIntegration = false;
    prefs.nodeIntegrationInSubFrames = false;
    prefs.contextIsolation = true;
    prefs.sandbox = true;
    prefs.webSecurity = true;
    // Only the web panel's own partition — never the app's session/cookies.
    if (params.partition !== 'persist:webpanel') e.preventDefault();
    if (!isWebScheme(params.src)) e.preventDefault();
  });
  mainWindow.webContents.on('did-attach-webview', (_e, guest) => {
    guest.setWindowOpenHandler(({ url }) => {
      try {
        const proto = new URL(url).protocol;
        if (proto === 'http:' || proto === 'https:') mainWindow.webContents.send('webpanel:open-url', url);
        else if (proto === 'mailto:') shell.openExternal(url);
      } catch { /* invalid url — ignore */ }
      return { action: 'deny' };
    });
    guest.on('will-navigate', (e, navUrl) => { if (!isWebScheme(navUrl)) e.preventDefault(); });
    // Nothing else can be under the pointer inside a guest, so apply directly.
    guest.on('zoom-changed', (_e, dir) => stepPageZoom(guest, dir));
  });

  // In the exe, Ctrl+wheel never reaches the renderer as a DOM `wheel` event;
  // Chromium reports it browser-side as zoom-changed and Electron applies no
  // zoom itself. Forward the direction and let the renderer route it: over a
  // terminal → font size, elsewhere → page zoom (window:zoom below). Do NOT
  // touch the zoom level here — the old setZoomLevel(0) reset any page zoom
  // the user had set via Ctrl+=/- to 100% on every wheel tick (ime-debug
  // 2026-09-08).
  const wireTerminalZoom = (contents, label) => {
    contents.on('zoom-changed', (_e, zoomDirection) => {
      contents.send('terminal:zoom', zoomDirection);
      imeDebugLog(label, { event: 'zoom-changed', dir: zoomDirection });
    });
  };
  wireTerminalZoom(mainWindow.webContents, 'mainWindow');

  // Newly-created child windows (popouts) inherit the main window's
  // setWindowOpenHandler but not the lock-screen focus-recovery handler.
  // Attach the same focus → webContents.focus() bridge so xterm typing
  // doesn't go dead after resume.
  mainWindow.webContents.on('did-create-window', (childWin) => {
    blockOffOriginNav(childWin.webContents);
    wireTerminalZoom(childWin.webContents, 'popout');
    attachFocusRebindBridge(childWin, 'popout');
    attachImeWindowLogging(childWin, 'popout');
  });

  attachImeWindowLogging(mainWindow, 'mainWindow');

  mainWindow.loadURL(`http://127.0.0.1:${port}`);

  if (!app.isPackaged) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  // Maximize before loadURL so the page's first layout already sees the full size.
  if (savedState?.maximized) mainWindow.maximize();
  mainWindow.on('close', () => saveWindowState(mainWindow));
  mainWindow.on('closed', () => { mainWindow = null; });

  // Windows lock-screen / screensaver hands the native HWND keyboard focus
  // off to the lock UI; on resume it doesn't always return to webContents,
  // leaving every input (SessionForm, SessionTerminal) dead until the user
  // minimizes and restores.
  attachFocusRebindBridge(mainWindow, 'mainWindow');
}

ipcMain.on('ime:log', (_event, payload) => {
  imeDebugLog('renderer', payload && typeof payload === 'object' ? payload : { payload });
});

ipcMain.on('ime:set-debug', (_event, enabled) => {
  const on = !!enabled;
  // Log a fresh startup snapshot on each enable so the log always opens with
  // the runtime state (occlusion switch value, versions) even mid-session.
  if (on && !imeDebugEnabled) {
    imeDebugEnabled = true;
    logImeStartup();
  } else {
    imeDebugEnabled = on;
  }
});

// One Ctrl+wheel tick of page zoom. 0.5-level step matches Electron's
// zoomIn/zoomOut menu roles (Ctrl+=/-), so wheel and keys share one scale.
function stepPageZoom(contents, dir) {
  const next = contents.getZoomLevel() + (dir === 'in' ? 0.5 : -0.5);
  contents.setZoomLevel(Math.max(-4, Math.min(6, next))); // ~48%-299%
}

// Renderer decided the forwarded Ctrl+wheel (terminal:zoom) landed outside a
// terminal → zoom the sender's page. Done main-side so it hits the same
// per-host zoom store the menu roles write, and persists across restarts.
ipcMain.on('window:zoom', (event, dir) => stepPageZoom(event.sender, dir));

// Raise the sender's OS window to the front. Renderers can't do this
// themselves: window.focus() without user activation is ignored by Chromium,
// and popouts reacting to a BroadcastChannel message never have activation.
ipcMain.on('window:focus-self', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  win.moveTop();
  // Programmatic raise: OS focus moves to this window but Windows TSF keeps
  // the IME context on the window where the triggering click landed, so
  // Hangul composition never starts (ime-debug 2026-07-09). The focus-bridge
  // skips webContents.focus() because isFocused() is already true — force it
  // here. Safe: no composition can be in flight in a window that wasn't focused.
  event.sender.focus();
  imeDebugLog('window:focus-self', { event: 'ime-rebind' });
});

// Minimize the sender's OS window. Frameless popouts render their own top bar
// (no native minimize button) and the web platform offers no equivalent.
// Settings → Extensions "Restart now". Goes through the normal before-quit
// cleanup (server shutdown), then the relaunch scheduled here starts a fresh app.
ipcMain.on('app:relaunch', () => {
  app.relaunch();
  app.quit();
});

ipcMain.on('window:minimize-self', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed() || !win.isMinimizable()) return;
  win.minimize();
});

// Maximize/restore toggle for the same frameless top bar.
ipcMain.on('window:toggle-maximize-self', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
});
ipcMain.handle('window:is-maximized-self', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  return !!win && !win.isDestroyed() && win.isMaximized();
});

// Move the sender's OS window (popout tab-bar drag). 'start' snapshots the
// bounds; each 'move' carries the TOTAL cursor delta since then (renderer
// screenX DIPs = bounds DIPs), so a dropped or reordered IPC can't drift the
// window. setBounds rather than setPosition keeps the size pinned — under
// fractional display scaling repeated setPosition can grow/shrink by 1px.
const moveStartBounds = new WeakMap(); // BrowserWindow → bounds at gesture start
ipcMain.on('window:move-self', (event, p) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed() || win === mainWindow) return;
  if (win.isMaximized() || win.isFullScreen()) return;
  if (!p || p.phase === 'start') { moveStartBounds.set(win, win.getBounds()); return; }
  const s = moveStartBounds.get(win);
  if (!s || !Number.isFinite(p.dx) || !Number.isFinite(p.dy)) return;
  win.setBounds({ ...s, x: Math.round(s.x + p.dx), y: Math.round(s.y + p.dy) }, false);
});

ipcMain.on('ime:reset', (event, payload) => {
  // Route the focus call to the sender's webContents so popout child
  // windows reclaim their own keyboard focus, not the main window's.
  // Falls back to mainWindow only if the sender is gone (race during
  // teardown).
  //
  // `force` (form entry / stranded-focus rescue): a plain focus() is a no-op
  // when the window never lost OS focus — Chromium skips the native focus path
  // and the Windows TSF context stays stranded on a just-destroyed terminal
  // helper textarea, so the new form input can't compose Hangul even though DOM
  // focus reads correct. Cycle the whole BrowserWindow (blur → focus): the OS
  // sees a real WM_KILLFOCUS→WM_SETFOCUS pair and the focus-bridge above
  // rebinds webContents, exactly like the alt-tab recovery — the only recovery
  // ime-debug has ever shown working (2026-07-23: five webview-level rescues
  // failed back-to-back, the alt-tab that followed fixed input instantly; the
  // blurWebView() variant shipped 2026-08-03 and form entry was still dead on
  // 2026-08-05, so a webview-internal cycle provably doesn't rebind TSF).
  // Callers only pass force when no composition is in flight, so the blur
  // can't corrupt a healthy context.
  const force = payload && payload.force;
  const sender = event && event.sender;
  if (sender && !sender.isDestroyed()) {
    const win = force ? BrowserWindow.fromWebContents(sender) : null;
    if (win && !win.isDestroyed()) {
      win.blur();
      win.focus();
    }
    sender.focus();
    imeDebugLog('ime:reset', { force: !!force, target: 'sender' });
    return;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (force) {
      mainWindow.blur();
      mainWindow.focus();
    }
    mainWindow.webContents.focus();
    imeDebugLog('ime:reset', { force: !!force, target: 'mainWindow' });
  }
});

function checkForUpdates({ silent } = { silent: true }) {
  if (!app.isPackaged) {
    if (!silent) {
      dialog.showMessageBox(mainWindow, {
        type: 'info',
        message: '개발 모드에서는 업데이트 확인을 사용할 수 없습니다.',
      });
    }
    return;
  }
  if (updateCheckInFlight) return;
  updateCheckInFlight = true;
  autoUpdater
    .checkForUpdates()
    .catch((err) => {
      console.error('[updater] check failed:', (err && err.message) || err);
      if (!silent && mainWindow && !mainWindow.isDestroyed()) {
        dialog.showMessageBox(mainWindow, {
          type: 'error',
          title: '업데이트 확인 실패',
          message: '업데이트를 확인하는 중 오류가 발생했습니다.',
          detail: String((err && err.message) || err),
        });
      }
    })
    .finally(() => {
      updateCheckInFlight = false;
    });
}

function setupAutoUpdater() {
  if (!app.isPackaged) return;

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('error', (err) => {
    console.error('[updater] error:', (err && err.message) || err);
  });

  autoUpdater.on('update-available', (info) => {
    console.log('[updater] update available:', info && info.version);
  });

  autoUpdater.on('update-not-available', () => {
    console.log('[updater] up-to-date');
  });

  autoUpdater.on('download-progress', (p) => {
    console.log(`[updater] downloading ${Math.round(p.percent)}%`);
  });

  autoUpdater.on('update-downloaded', (info) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    dialog
      .showMessageBox(mainWindow, {
        type: 'info',
        buttons: ['지금 재시작', '나중에'],
        defaultId: 0,
        cancelId: 1,
        title: 'CLITrigger 업데이트 준비 완료',
        message: `새 버전 ${info && info.version}이(가) 다운로드되었습니다.`,
        detail: '지금 재시작하면 업데이트가 적용됩니다. 나중에 선택 시 다음 종료 시점에 자동 설치됩니다.',
      })
      .then((result) => {
        if (result.response === 0) autoUpdater.quitAndInstall();
      });
  });

  setTimeout(() => checkForUpdates({ silent: true }), 5000);
}

async function resetWebPassword() {
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    buttons: ['초기화', '취소'],
    defaultId: 1,
    cancelId: 1,
    message: '비밀번호를 초기화할까요?',
    detail:
      '초기화 후 앱 화면에서 새 비밀번호를 설정합니다. 터널이 켜져 있다면 새 비밀번호를 설정하기 전까지 외부 접속자가 먼저 설정할 수 있습니다.',
  });
  if (response !== 0) return;
  try {
    // The server runs in-process, so reuse its already-open DB connection.
    const connectionJs = path.join(path.dirname(resolveServerEntry()), 'db', 'connection.js');
    const { getDatabase } = await import(pathToFileURL(connectionJs).href);
    const db = getDatabase();
    db.prepare(
      "DELETE FROM app_settings WHERE key IN ('auth.password_hash', 'auth.password_changed_at')"
    ).run();
    db.prepare('DELETE FROM auth_sessions').run();
    mainWindow?.reload();
  } catch (err) {
    dialog.showErrorBox('비밀번호 초기화 실패', String(err));
  }
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    {
      label: 'Help',
      submenu: [
        { label: 'Open config folder', click: () => shell.openPath(userDataDir) },
        { type: 'separator' },
        {
          label: 'Open in browser',
          click: () => {
            if (serverPort) shell.openExternal(`http://127.0.0.1:${serverPort}`);
          },
        },
        { type: 'separator' },
        {
          label: '비밀번호 초기화',
          click: () => resetWebPassword(),
        },
        { type: 'separator' },
        {
          label: '업데이트 확인',
          click: () => checkForUpdates({ silent: false }),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0 && serverPort) {
    createWindow(serverPort);
  }
});

app.on('before-quit', (event) => {
  if (cleanupStarted) return;
  cleanupStarted = true;
  event.preventDefault();
  // Menu/tray Quit ends through app.exit(), which skips the window 'close' event.
  saveWindowState(mainWindow);
  process.emit('SIGTERM');
  setTimeout(() => app.exit(0), 5000);
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    try {
      const { port } = await bootServer();
      buildMenu();
      createWindow(port);
      setupAutoUpdater();
    } catch (err) {
      dialog.showErrorBox(
        'CLITrigger failed to start',
        String((err && err.stack) || err)
      );
      app.exit(1);
    }
  });
}
