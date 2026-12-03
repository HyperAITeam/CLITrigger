// Child OS-window entry point. Opened via window.open() from the main app
// when the user clicks a group's "Pop out" button. Renders exactly one
// OpenGroup full-screen. A split group gets a thin top bar (label, re-dock,
// close) that doubles as the OS drag handle. A single-stack group has no top
// bar — like the in-app floating window its tab bar IS the title bar: the
// window buttons live there, and dragging it moves the OS window
// (renderer-driven, see handleWindowDragMouseDown) while probing the other
// windows for a dock target, exactly like dragging a floating window in-app.
// Resize/min/max stay with the OS / browser.
//
// Communication with the main window goes through `popoutBus` (a project-
// scoped BroadcastChannel):
//   - mount: post `hello` → main responds with `group-handoff`
//   - active-tab / split-size changes: post `group-update` patches
//   - close tab → if last tab gone, post `group-close` (main also drops it)
//   - Re-dock click: post `group-return` with current OpenGroup payload, then
//     window.close()
//   - beforeunload: post `bye` so main reclaims ownership immediately
//   - heartbeat every HEARTBEAT_MS so main can detect a crashed popout

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { ExternalLink, Maximize2, Minimize2, Minus, X } from 'lucide-react';
import StackView from '../group/StackView';
import LayoutNodeView from '../group/LayoutNodeView';
import DockOverlay, { detectDockZone, hitTestStackAt, type DockTargetRect } from '../group/DockOverlay';
import { assignColor } from '../group/colors';
import { CMD, CMD_FONT } from '../terminal-theme';
import * as sessionsApi from '../../api/sessions';
import { useI18n } from '../../i18n';
import { useDialog } from '../../hooks/useDialog';
import { useNotification } from '../../hooks/useNotification';
import { AgentStatesContext, useAgentStates } from '../../hooks/useAgentStates';
import {
  openBus,
  holdPopoutLock,
  screenToClient,
  clientToScreen,
  pageZoom,
  isClientPointInWindow,
  startViewportTracking,
  HEARTBEAT_MS,
  type BusMessage,
} from './popoutBus';
import {
  type LayoutNode,
  type LayoutPreset,
  type Path,
  type DockSide,
  activeSessionIds,
  allSessionIds,
  applyLayoutPreset as treeApplyLayoutPreset,
  dockTab,
  getNode,
  insertSessionsAt,
  removeTab,
  reorderTab as treeReorderTab,
  setActiveTab as treeSetActiveTab,
  setSplitSizes as treeSetSplitSizes,
} from '../group/groupTree';
import type { Session } from '../../types';
import type { WsEvent } from '../../hooks/useWebSocket';
import type { PaneIntent } from '../group/SessionPane';

interface PopoutPageProps {
  sendMessage: (event: object) => void;
  subscribeBinary: (sessionId: string, cb: (payload: Uint8Array) => void) => () => void;
  onEvent: (cb: (event: WsEvent) => void) => () => void;
}

// Minimal mirror of OpenGroup for popout-local state. We avoid importing
// the host's OpenGroup type to keep this module standalone.
interface PopoutGroup {
  id: string;
  z: number;
  minimized: boolean;
  x: number; y: number; w: number; h: number;
  root: LayoutNode;
  colors: Record<string, string>;
  intents: Record<string, { intent: PaneIntent; nonce: number }>;
  ownerWindowId: string;
}

const CHROME_HEIGHT = 28;

export default function PopoutPage({ sendMessage, subscribeBinary, onEvent }: PopoutPageProps) {
  const { projectId = '', groupId = '' } = useParams();
  const [searchParams] = useSearchParams();
  const popoutId = searchParams.get('wid') || '';
  const { t } = useI18n();
  const { confirm } = useDialog();

  const [group, setGroup] = useState<PopoutGroup | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [error, setError] = useState<string | null>(null);
  // Set when main broadcasts `group-reclaimed` for our popoutId — main has
  // declared this popout dead (missed heartbeats / background throttle) and
  // moved ownership back to itself. We must stop rendering immediately so
  // the same session isn't being written to two xterm instances, then close
  // the OS window after a short user-visible notice.
  const [reclaimedNotice, setReclaimedNotice] = useState<string | null>(null);
  // Brief outline flash when this window is raised to the front by a click
  // (see render). Only on click-to-raise — a click that arrives right after
  // the window gains focus. Plain alt-tab / app-switch focus has no
  // accompanying click, so it doesn't flash.
  const [focusFlashKey, setFocusFlashKey] = useState(0);
  const lastFocusAtRef = useRef(0);
  const lastPointerAtRef = useRef(0);
  const flashedForFocusRef = useRef(0);
  useEffect(() => {
    const RAISE_MS = 400;
    const tryFlash = () => {
      const f = lastFocusAtRef.current;
      if (!f || flashedForFocusRef.current === f) return;
      // A focus gain paired with a click within RAISE_MS = the click that
      // brought this window forward from behind another window.
      if (Math.abs(lastPointerAtRef.current - f) <= RAISE_MS) {
        flashedForFocusRef.current = f;
        setFocusFlashKey((k) => k + 1);
      }
    };
    const onFocus = () => { lastFocusAtRef.current = Date.now(); setWinFocused(true); tryFlash(); };
    const onBlur = () => setWinFocused(false);
    const onPointerDown = () => { lastPointerAtRef.current = Date.now(); tryFlash(); };
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, []);
  // Agent attention (same rules as the main window's host): the active tabs
  // are "seen" only while this OS window is focused.
  const [winFocused, setWinFocused] = useState(() => typeof document !== 'undefined' && document.hasFocus());
  const { sendNotification } = useNotification();
  const groupRef = useRef<PopoutGroup | null>(null);
  groupRef.current = group;
  const busRef = useRef<ReturnType<typeof openBus> | null>(null);
  // Set true only by the explicit close-window (X) handler so beforeunload can
  // tell an intentional terminate apart from a redock / refresh.
  const intentionalCloseRef = useRef(false);

  // Fetch the project's session list once for label/status rendering.
  // SessionPane uses session.status to pick its phase, so this is required
  // even though the group payload from main names the session ids.
  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    sessionsApi.getSessions(projectId)
      .then((list) => { if (!cancelled) setSessions(list); })
      .catch((err) => { if (!cancelled) setError(String(err?.message || err)); });
    return () => { cancelled = true; };
  }, [projectId]);

  // Cross-project groups: the handed-off group may contain sessions docked in
  // from OTHER projects, which the project-scoped list above can't see. Fetch
  // each missing id individually and merge, so their panes render instead of
  // staying blank. Failed lookups (deleted sessions) are simply skipped — the
  // pane renders null, same as before this feature.
  const fetchedForeignRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!group || sessions.length === 0) return;
    const known = new Set(sessions.map(s => s.id));
    for (const id of allSessionIds(group.root)) {
      if (known.has(id) || fetchedForeignRef.current.has(id)) continue;
      fetchedForeignRef.current.add(id);
      sessionsApi.getSession(id)
        .then((s) => setSessions((prev) => prev.some(p => p.id === s.id) ? prev : [...prev, s]))
        .catch(() => { /* deleted or unreachable — pane stays empty */ });
    }
  }, [group, sessions]);

  // Live-update the local sessions list from WS events so the popout sees
  // status transitions (running → stopped) without polling — SessionPane's
  // auto-close fires when status leaves running. Mirrors the incremental
  // patch pattern in ProjectDetail (no full refetch). The only session
  // mutation WS event the server actually emits is `session:status-changed`;
  // creation/deletion arrive via REST in this UI.
  useEffect(() => {
    const unsub = onEvent((event) => {
      if (event.type === 'session:status-changed' && event.sessionId) {
        setSessions((prev) => prev.map((s) => {
          if (s.id !== event.sessionId) return s;
          const patch: Partial<Session> = {
            status: event.status as Session['status'],
            updated_at: new Date().toISOString(),
          };
          if (event.worktree_path !== undefined) patch.worktree_path = event.worktree_path;
          if (event.branch_name !== undefined) patch.branch_name = event.branch_name;
          return { ...s, ...patch };
        }));
      }
    });
    return unsub;
  }, [onEvent]);

  // Bus: open, hello on mount, handle handoff. Heartbeat. beforeunload bye.
  useEffect(() => {
    if (!projectId || !groupId || !popoutId) return;
    const bus = openBus();
    busRef.current = bus;
    const unsub = bus.subscribe((msg: BusMessage) => {
      if (msg.t === 'dock-probe' || msg.t === 'dock-probe-result' || msg.t === 'dock-end'
        || msg.t === 'dock-commit' || msg.t === 'dock-commit-ack') {
        // Cross-window drag-dock traffic — handled by a ref-stored closure so
        // this mount-once subscription always sees fresh state.
        handleDockMsgRef.current(msg);
        return;
      }
      if (msg.t === 'group-handoff' && msg.to === popoutId && msg.groupId === groupId) {
        const payload = msg.group as PopoutGroup;
        // Reset geometry to fill the popout's own viewport — the OS window
        // is now in charge of size; the original main-window coords would
        // render mostly off-screen if we kept them. Only split groups have
        // the top bar (see render).
        setGroup({
          ...payload,
          x: 0, y: 0,
          w: window.innerWidth,
          h: Math.max(0, window.innerHeight - (payload.root.kind === 'split' ? CHROME_HEIGHT : 0)),
          minimized: false,
          ownerWindowId: popoutId,
        });
      } else if (msg.t === 'group-recall' && msg.popoutId === popoutId && msg.groupId === groupId) {
        // User clicked "bring to main window" from the main app. Behave just
        // like the Re-dock button: return the latest payload, then close.
        const g = groupRef.current;
        if (g) bus.post({ t: 'group-return', from: popoutId, groupId: g.id, group: g, projectId });
        setTimeout(() => { try { window.close(); } catch { /* blocked */ } }, 50);
      } else if (msg.t === 'group-focus' && msg.popoutId === popoutId && msg.groupId === groupId) {
        // Main app asked to bring this popout window to the front (no recall).
        // Electron: a renderer's window.focus() can't raise/unminimize the OS
        // window — route through the main process (BrowserWindow focus/moveTop).
        // Plain web keeps window.focus(); it only takes effect when the
        // opener's click already targeted us via its WindowProxy, harmless
        // otherwise.
        const eapi = (window as unknown as { electronAPI?: { windowFocus?: () => void } }).electronAPI;
        if (eapi?.windowFocus) eapi.windowFocus();
        else { try { window.focus(); } catch { /* focus blocked */ } }
      } else if (msg.t === 'group-reclaimed' && msg.popoutId === popoutId) {
        // Main reclaimed our ownership. Drop the group immediately so the
        // StackView → SessionPane → SessionTerminal tree unmounts and the
        // binary subscription is released; otherwise main's freshly-mounted
        // SessionTerminal for the same session would share the WS callback
        // set and both xterm instances would receive every frame. Then
        // surface a short notice and close the OS window so the user sees
        // what happened instead of an empty popout.
        setGroup(null);
        setReclaimedNotice(
          t('session.popout.reclaimed')
          || '메인 윈도우가 이 터미널을 회수했습니다. 잠시 후 창이 닫힙니다.'
        );
        setTimeout(() => { try { window.close(); } catch { /* blocked */ } }, 1500);
      }
    });
    bus.post({ t: 'hello', from: popoutId, groupId });

    // Hold a Web Lock for this window's lifetime. Unlike the heartbeat below,
    // it is immune to background timer throttling — main checks it before
    // reclaiming us, so a backgrounded-but-alive popout is never pulled back.
    // Released automatically on real close/crash, or by releaseLock() on unmount.
    const releaseLock = holdPopoutLock(popoutId);

    const beat = setInterval(() => {
      const g = groupRef.current;
      bus.post({ t: 'heartbeat', from: popoutId, ownedGroupIds: g ? [g.id] : [groupId] });
    }, HEARTBEAT_MS);

    const onBeforeUnload = () => {
      const g = groupRef.current;
      // Best-effort: post both group-return (with payload) and bye.
      // BroadcastChannel.postMessage is synchronous so this lands before
      // teardown completes in typical browsers.
      // Skip group-return on an intentional X-close — the handler already
      // posted group-close (main drops the group); re-sending group-return
      // here would race and resurrect it in the center window.
      if (g && !intentionalCloseRef.current) {
        bus.post({
          t: 'group-return',
          from: popoutId,
          groupId: g.id,
          group: g,
          projectId,
        });
      }
      bus.post({ t: 'bye', from: popoutId });
    };
    window.addEventListener('beforeunload', onBeforeUnload);

    return () => {
      clearInterval(beat);
      releaseLock();
      window.removeEventListener('beforeunload', onBeforeUnload);
      unsub();
      bus.close();
      busRef.current = null;
    };
  }, [projectId, groupId, popoutId]);

  // Mirror local state changes back to main as group-update patches so a
  // cold reload of main preserves the popout's edits (active tab, split
  // sizes). Coarse: send the whole tree + colors + intents on each change.
  // No-op until the handoff has populated `group`.
  const postUpdate = useCallback((patch: Partial<PopoutGroup>) => {
    if (!busRef.current || !groupRef.current) return;
    busRef.current.post({
      t: 'group-update',
      from: popoutId,
      groupId: groupRef.current.id,
      patch,
      projectId,
    });
  }, [popoutId, projectId]);

  // ── Tab callbacks ────────────────────────────────────────────────────────
  const handleTabClick = useCallback((sid: string) => {
    setGroup((prev) => {
      if (!prev) return prev;
      const next: PopoutGroup = { ...prev, root: treeSetActiveTab(prev.root, sid) };
      postUpdate({ root: next.root });
      return next;
    });
  }, [postUpdate]);
  const handleTabReorder = useCallback((sid: string, newIndex: number) => {
    setGroup((prev) => {
      if (!prev) return prev;
      const next: PopoutGroup = { ...prev, root: treeReorderTab(prev.root, sid, newIndex) };
      postUpdate({ root: next.root });
      return next;
    });
  }, [postUpdate]);

  // Remove a tab from the local tree. No running-session confirm/stop here —
  // close-tab runs that first, and a cross-window dock MOVE must not touch
  // the PTY at all (the session keeps running in the receiving window).
  const removeTabFromGroup = useCallback((sid: string) => {
    setGroup((prev) => {
      if (!prev) return prev;
      const newRoot = removeTab(prev.root, sid);
      if (!newRoot) {
        // Last tab in the popout — tell main to drop the group and close the
        // OS window. Flag the close as intentional so beforeunload doesn't
        // race a group-return that would resurrect the group in main.
        intentionalCloseRef.current = true;
        busRef.current?.post({ t: 'group-close', from: popoutId, groupId: prev.id, projectId });
        setTimeout(() => window.close(), 50);
        return null;
      }
      const remaining = new Set(allSessionIds(newRoot));
      const colors: Record<string, string> = {};
      for (const k of Object.keys(prev.colors)) if (remaining.has(k)) colors[k] = prev.colors[k];
      const intents: Record<string, { intent: PaneIntent; nonce: number }> = {};
      for (const k of Object.keys(prev.intents)) if (remaining.has(k)) intents[k] = prev.intents[k];
      const next: PopoutGroup = { ...prev, root: newRoot, colors, intents };
      postUpdate({ root: next.root, colors: next.colors, intents: next.intents });
      return next;
    });
  }, [postUpdate, popoutId]);

  const handleTabClose = useCallback(async (sid: string) => {
    const session = sessions.find(s => s.id === sid);
    if (session?.status === 'running') {
      if (!(await confirm({ message: t('session.confirmStop'), danger: true }))) return;
      sessionsApi.stopSession(sid).catch(() => { /* swallow */ });
    }
    removeTabFromGroup(sid);
  }, [sessions, t, removeTabFromGroup, confirm]);

  // ── In-popout tab drag → dock (split groups) ─────────────────────────────
  //
  // Drag a tab over any stack (including its own) and drop on a dock zone to
  // move it / create a split — the same gesture the main window offers; once
  // the cursor leaves this OS window the drag probes the other windows over
  // the bus instead. There is no tear-out: a popout IS already a separate OS
  // window. Unlike main, docking onto the tab's OWN stack with a side zone is
  // allowed. Single-stack groups never get here: like in-app, their tab
  // mousedown bubbles to the whole-window drag below (StackView's
  // `groupActions` branch), and they enter a split via the layout presets.
  const [drag, setDrag] = useState<{
    sessionId: string;
    fromPath: Path;
    hoveredPath: Path | null;
    hoveredRect: DockTargetRect | null;
    zone: DockSide | null;
  } | null>(null);
  const dragRef = useRef<typeof drag>(null);
  dragRef.current = drag;

  // Cross-window dock, sender side — shared by the tab drag and the whole-
  // window drag. Latest dock-probe-result per window (with the hit rect in
  // screen coords so the dragged window can draw the diamond on its own side)
  // and the commit awaiting its ack (tabs are removed locally only on an
  // accepted ack, so a dead receiver can't make a session vanish).
  const remoteHitsRef = useRef<Map<string, {
    hit: boolean; focusAt: number; at: number; rect?: DockTargetRect; zone?: DockSide | null;
  }>>(new Map());
  const pendingDockAckRef = useRef<{ to: string; commitId: string; ids: string[]; timer: ReturnType<typeof setTimeout> } | null>(null);
  const lastProbeAtRef = useRef(0);
  const remote = useMemo(() => ({
    begin() { remoteHitsRef.current.clear(); lastProbeAtRef.current = 0; },
    // Cursor screen position → every other window hit-tests its own stacks.
    probe(ev: MouseEvent) {
      if (Date.now() - lastProbeAtRef.current < 33) return;
      lastProbeAtRef.current = Date.now();
      busRef.current?.post({ t: 'dock-probe', from: popoutId, x: ev.screenX, y: ev.screenY });
    },
    // Freshest hit, preferring the most recently focused window (best proxy
    // for "on top" when windows overlap).
    best(): { id: string; rect?: DockTargetRect; zone?: DockSide | null } | null {
      const now = Date.now();
      let best: { id: string; focusAt: number; rect?: DockTargetRect; zone?: DockSide | null } | null = null;
      for (const [id, info] of remoteHitsRef.current) {
        if (!info.hit || now - info.at > 500) continue;
        if (!best || info.focusAt > best.focusAt) best = { id, focusAt: info.focusAt, rect: info.rect, zone: info.zone };
      }
      return best;
    },
    commit(to: string, ev: MouseEvent, sessions: { id: string; color?: string; intentInfo?: unknown }[], activeId?: string) {
      const commitId = `${popoutId}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      if (pendingDockAckRef.current) clearTimeout(pendingDockAckRef.current.timer);
      pendingDockAckRef.current = {
        to, commitId, ids: sessions.map(s => s.id),
        timer: setTimeout(() => { pendingDockAckRef.current = null; }, 600),
      };
      busRef.current?.post({ t: 'dock-commit', from: popoutId, to, x: ev.screenX, y: ev.screenY, commitId, sessions, activeId });
    },
    end() { remoteHitsRef.current.clear(); busRef.current?.post({ t: 'dock-end', from: popoutId }); },
  }), [popoutId]);
  // Receiver side: overlay for a tab being dragged in FROM another window.
  const [remoteDock, setRemoteDock] = useState<{ rect: DockTargetRect; zone: DockSide | null; path: Path } | null>(null);
  const remoteDockRef = useRef(remoteDock);
  remoteDockRef.current = remoteDock;
  const remoteDockClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Last time this window was focused — receivers report it in probe results
  // so the sender can prefer the most recently focused (≈ topmost) window
  // when overlapping windows both claim the cursor.
  const focusAtRef = useRef(typeof document !== 'undefined' && document.hasFocus() ? Date.now() : 0);
  useEffect(() => {
    const onFocus = () => { focusAtRef.current = Date.now(); };
    window.addEventListener('focus', onFocus);
    // Keep the screen→client offset fresh from real mouse events so a
    // cross-window dock-probe hit-tests at the right spot in this popout.
    const stopTrack = startViewportTracking();
    return () => {
      window.removeEventListener('focus', onFocus);
      stopTrack();
      if (remoteDockClearTimerRef.current) clearTimeout(remoteDockClearTimerRef.current);
    };
  }, []);

  const DRAG_THRESHOLD = 6;
  const handleTabMouseDown = useCallback((sessionId: string, fromPath: Path, e: React.MouseEvent) => {
    if (e.button !== 0) return;
    if (!groupRef.current) return;
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    let active = false;
    remote.begin();

    const onMove = (ev: MouseEvent) => {
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD) return;
        active = true;
      }
      // Outside our OS window: the local DOM can't be a target anymore —
      // switch to probing the other windows over the bus (screen coords).
      // Mousemove keeps firing here while the button is held, so we stay in
      // control of the gesture even over foreign windows.
      const inWindow = ev.clientX >= 0 && ev.clientY >= 0
        && ev.clientX <= window.innerWidth && ev.clientY <= window.innerHeight;
      if (!inWindow) {
        setDrag({ sessionId, fromPath, hoveredPath: null, hoveredRect: null, zone: null });
        remote.probe(ev);
        return;
      }
      let hoveredPath: Path | null = null;
      let hoveredRect: DockTargetRect | null = null;
      let zone: DockSide | null = null;
      const els = document.elementsFromPoint(ev.clientX, ev.clientY) as HTMLElement[];
      for (const node of els) {
        const cand = node.closest('[data-group-id][data-stack-path]') as HTMLElement | null;
        if (!cand) continue;
        const pathStr = cand.dataset.stackPath || '';
        const path = pathStr === '' ? [] : pathStr.split('.').map(Number);
        const isSelf = pathStr === fromPath.join('.');
        if (isSelf) {
          // Splitting the own stack needs a sibling tab to stay behind;
          // a 1-tab stack has nothing to split against.
          const cur = groupRef.current;
          const srcNode = cur ? getNode(cur.root, fromPath) : null;
          if (!srcNode || srcNode.kind !== 'stack' || srcNode.tabs.length < 2) break;
        }
        const r = cand.getBoundingClientRect();
        hoveredPath = path;
        hoveredRect = { x: r.left, y: r.top, w: r.width, h: r.height };
        zone = detectDockZone(ev.clientX, ev.clientY, hoveredRect);
        // Center on the own stack is a no-op re-insert — don't light it up.
        if (isSelf && zone === 'center') zone = null;
        break;
      }
      setDrag({ sessionId, fromPath, hoveredPath, hoveredRect, zone });
    };

    let cleaned = false;
    const detach = () => {
      if (cleaned) return;
      cleaned = true;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onAbort);
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('visibilitychange', onVis);
    };
    const onAbort = () => {
      detach();
      setDrag(null);
      remote.end();
    };
    const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape') onAbort(); };
    const onVis = () => { if (document.hidden) onAbort(); };
    const onUp = (ev: MouseEvent) => {
      detach();
      const cur = dragRef.current;
      setDrag(null);
      const best = remote.best();
      remote.end();
      if (!cur) return;

      // Local dock (cursor over a zone inside this window).
      if (cur.hoveredPath && cur.zone) {
        const g = groupRef.current;
        if (!g) return;
        const newRoot = dockTab(g.root, cur.sessionId, cur.hoveredPath, cur.zone);
        if (!newRoot) return;
        setGroup({ ...g, root: newRoot });
        postUpdate({ root: newRoot });
        return;
      }

      // Remote dock: hand the session over to the best-hit window and wait
      // for the ack before removing it from our own tree.
      if (!best) return;
      const g = groupRef.current;
      remote.commit(
        best.id, ev,
        [{ id: cur.sessionId, color: g?.colors[cur.sessionId], intentInfo: g?.intents[cur.sessionId] }],
        cur.sessionId,
      );
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onAbort);
    window.addEventListener('keydown', onKey);
    document.addEventListener('visibilitychange', onVis);
  }, [postUpdate, remote]);

  // ── Whole-window drag (single-stack groups) ─────────────────────────────
  //
  // Mirrors the in-app floating window: the tab bar is the title bar. Dragging
  // it moves the OS window — renderer-driven, Electron through the move IPC,
  // plain browser through window.moveTo (allowed: this is a popup we opened) —
  // while probing the other windows for a dock target. Dropping on a zone
  // hands the WHOLE group over; the emptied popout then closes itself.
  const [winDragHover, setWinDragHover] = useState<{ rect: DockTargetRect; zone: DockSide | null } | null>(null);
  const handleWindowDragMouseDown = useCallback((e: React.MouseEvent) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('[data-no-drag]')) return;
    const g0 = groupRef.current;
    if (!g0 || g0.root.kind !== 'stack') return;
    e.preventDefault();
    const startSX = e.screenX;
    const startSY = e.screenY;
    // Browser fallback anchor; Electron anchors main-side on 'start'.
    const startWinX = window.screenX;
    const startWinY = window.screenY;
    const eapi = (window as unknown as {
      electronAPI?: { windowMoveStart?: () => void; windowMoveBy?: (dx: number, dy: number) => void };
    }).electronAPI;
    eapi?.windowMoveStart?.();
    remote.begin();
    let moved = false;
    let pending: { dx: number; dy: number } | null = null;
    let raf = 0;
    // mousemove can fire at 1kHz; move the window once per frame.
    const flush = () => {
      raf = 0;
      if (!pending) return;
      if (eapi?.windowMoveBy) eapi.windowMoveBy(pending.dx, pending.dy);
      else { try { window.moveTo(startWinX + pending.dx, startWinY + pending.dy); } catch { /* not a movable popup */ } }
    };
    const onMove = (ev: MouseEvent) => {
      const dx = ev.screenX - startSX;
      const dy = ev.screenY - startSY;
      if (!moved) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
        moved = true;
      }
      pending = { dx, dy };
      if (!raf) raf = requestAnimationFrame(flush);
      // The window follows the cursor, so the cursor is always inside us —
      // the only possible dock targets are other windows.
      remote.probe(ev);
      const b = remote.best();
      if (b?.rect) {
        // Screen → our client space via THIS event's (screen, client) pair:
        // window.screenX lags a programmatic move by a frame, so the tracked
        // anchor would double-count the motion and make the diamond jitter.
        const z = pageZoom();
        setWinDragHover({
          rect: {
            x: ev.clientX + (b.rect.x - ev.screenX) / z,
            y: ev.clientY + (b.rect.y - ev.screenY) / z,
            w: b.rect.w / z,
            h: b.rect.h / z,
          },
          zone: b.zone ?? null,
        });
      } else {
        setWinDragHover(null);
      }
    };
    let cleaned = false;
    const finish = () => {
      if (cleaned) return;
      cleaned = true;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', finish);
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('visibilitychange', onVis);
      if (raf) cancelAnimationFrame(raf);
      setWinDragHover(null);
      remote.end();
    };
    const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape') finish(); };
    const onVis = () => { if (document.hidden) finish(); };
    const onUp = (ev: MouseEvent) => {
      const b = remote.best();
      finish();
      if (!moved || !b?.zone) return;
      const cur = groupRef.current;
      if (!cur || cur.root.kind !== 'stack') return;
      remote.commit(
        b.id, ev,
        cur.root.tabs.map(id => ({ id, color: cur.colors[id], intentInfo: cur.intents[id] })),
        cur.root.activeTab,
      );
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('blur', finish);
    window.addEventListener('keydown', onKey);
    document.addEventListener('visibilitychange', onVis);
  }, [remote]);

  // Layout presets are the single-stack popout's way into a split — a tab
  // drag there moves the window instead of detaching (see groupActions).
  const handleLayoutPreset = useCallback((preset: LayoutPreset) => {
    setGroup((prev) => {
      if (!prev) return prev;
      const next: PopoutGroup = { ...prev, root: treeApplyLayoutPreset(prev.root, preset) };
      postUpdate({ root: next.root });
      return next;
    });
  }, [postUpdate]);

  // ── Cross-window dock message handling ───────────────────────────────────
  // Stored through a ref so the mount-once bus subscription always calls the
  // latest closure (fresh state + callbacks) without re-subscribing.
  const handleDockMsg = (msg: BusMessage) => {
    const bus = busRef.current;
    if (!bus) return;
    if (msg.t === 'dock-probe' && msg.from !== popoutId) {
      // Receiver: does the dragged cursor sit over one of our stacks?
      if (document.visibilityState !== 'visible' || !groupRef.current) return;
      const p = screenToClient(msg.x, msg.y);
      const hit = isClientPointInWindow(p) ? hitTestStackAt(p.x, p.y) : null;
      if (hit && hit.groupId === groupRef.current.id) {
        const prev = remoteDockRef.current;
        if (!prev || prev.zone !== hit.zone || prev.path.join('.') !== hit.path.join('.')) {
          setRemoteDock({ rect: hit.rect, zone: hit.zone, path: hit.path });
        }
        // Safety: clear the overlay if the probes stop arriving (source
        // crashed / message dropped) so it can't get stuck on screen.
        if (remoteDockClearTimerRef.current) clearTimeout(remoteDockClearTimerRef.current);
        remoteDockClearTimerRef.current = setTimeout(() => setRemoteDock(null), 800);
        // Hit rect in screen DIPs so the dragged window can mirror the diamond.
        const z = pageZoom();
        bus.post({
          t: 'dock-probe-result', from: popoutId, to: msg.from, hit: true, focusAt: focusAtRef.current,
          rect: { ...clientToScreen(hit.rect.x, hit.rect.y), w: hit.rect.w * z, h: hit.rect.h * z },
          zone: hit.zone,
        });
      } else {
        if (remoteDockRef.current) setRemoteDock(null);
        bus.post({ t: 'dock-probe-result', from: popoutId, to: msg.from, hit: false, focusAt: focusAtRef.current });
      }
    } else if (msg.t === 'dock-probe-result' && msg.to === popoutId) {
      // Sender: remember each window's verdict for the mouseup arbitration.
      remoteHitsRef.current.set(msg.from, { hit: msg.hit, focusAt: msg.focusAt, at: Date.now(), rect: msg.rect, zone: msg.zone });
    } else if (msg.t === 'dock-end' && msg.from !== popoutId) {
      setRemoteDock(null);
    } else if (msg.t === 'dock-commit' && msg.to === popoutId) {
      // Receiver: adopt the session(s) into our tree at the committed point
      // (recomputed for accuracy; falls back to the last probed hover).
      const g = groupRef.current;
      let accepted = false;
      const ids = msg.sessions.map(s => s.id);
      // Reject when we already hold any of them — a side-insert would put a
      // second pane of the same PTY into the tree (double subscribe).
      if (g && !ids.some(id => allSessionIds(g.root).includes(id))) {
        const p = screenToClient(msg.x, msg.y);
        const hit = isClientPointInWindow(p) ? hitTestStackAt(p.x, p.y) : null;
        const target = (hit && hit.groupId === g.id && hit.zone)
          ? { path: hit.path, zone: hit.zone }
          : (remoteDockRef.current?.zone)
            ? { path: remoteDockRef.current.path, zone: remoteDockRef.current.zone }
            : null;
        if (target) {
          const newRoot = insertSessionsAt(g.root, target.path, target.zone, ids, msg.activeId);
          const colors = { ...g.colors };
          const intents = { ...g.intents };
          for (const s of msg.sessions) {
            if (!colors[s.id]) colors[s.id] = s.color || assignColor(Object.values(colors));
            intents[s.id] = (s.intentInfo as { intent: PaneIntent; nonce: number } | undefined)
              ?? { intent: 'open' as PaneIntent, nonce: 0 };
          }
          setGroup({ ...g, root: newRoot, colors, intents });
          postUpdate({ root: newRoot, colors, intents });
          accepted = true;
        }
      }
      setRemoteDock(null);
      bus.post({ t: 'dock-commit-ack', from: popoutId, to: msg.from, commitId: msg.commitId, accepted });
    } else if (msg.t === 'dock-commit-ack' && msg.to === popoutId) {
      // Sender: the receiver took the sessions — drop our copies. On a
      // rejected or missing ack the tabs simply stay where they were. The
      // functional updates apply in order; when the last one empties the
      // tree, removeTabFromGroup closes this window.
      const pending = pendingDockAckRef.current;
      if (pending && pending.commitId === msg.commitId && pending.to === msg.from) {
        clearTimeout(pending.timer);
        pendingDockAckRef.current = null;
        if (msg.accepted) for (const id of pending.ids) removeTabFromGroup(id);
      }
    }
  };
  const handleDockMsgRef = useRef(handleDockMsg);
  handleDockMsgRef.current = handleDockMsg;

  const handlePaneAutoClose = useCallback((sid: string) => {
    handleTabClose(sid);
  }, [handleTabClose]);

  const handleSplitSizes = useCallback((path: Path, sizes: number[]) => {
    setGroup((prev) => {
      if (!prev) return prev;
      const next: PopoutGroup = { ...prev, root: treeSetSplitSizes(prev.root, path, sizes) };
      postUpdate({ root: next.root });
      return next;
    });
  }, [postUpdate]);

  // Minimize the OS window (Electron only — see preload's windowMinimize).
  // The dock chip in main stays as the handle to bring it back: its focus
  // path already restores a minimized window.
  const electronWindowApi = (window as unknown as {
    electronAPI?: {
      windowMinimize?: () => void;
      windowToggleMaximize?: () => void;
      windowIsMaximized?: () => Promise<boolean>;
    };
  }).electronAPI;
  const canMinimize = !!electronWindowApi?.windowMinimize;
  const handleMinimize = useCallback(() => {
    electronWindowApi?.windowMinimize?.();
  }, [electronWindowApi]);

  // Maximize/restore the OS window (Electron only). Every state change —
  // our button, native double-click on the drag bar, Win+Up — ends in a
  // resize, so re-query there to keep the icon honest.
  const canMaximize = !!electronWindowApi?.windowToggleMaximize;
  const [isWindowMaximized, setIsWindowMaximized] = useState(false);
  useEffect(() => {
    const query = electronWindowApi?.windowIsMaximized;
    if (!query) return;
    const sync = () => { query().then(setIsWindowMaximized).catch(() => {}); };
    sync();
    window.addEventListener('resize', sync);
    return () => window.removeEventListener('resize', sync);
  }, [electronWindowApi]);
  const handleToggleMaximize = useCallback(() => {
    electronWindowApi?.windowToggleMaximize?.();
  }, [electronWindowApi]);

  // Re-dock: hand the group back to main, then close ourselves. The main
  // host's bus listener for group-return restores ownership and re-renders.
  const handleReDock = useCallback(() => {
    const g = groupRef.current;
    if (!g || !busRef.current) { window.close(); return; }
    busRef.current.post({
      t: 'group-return',
      from: popoutId,
      groupId: g.id,
      group: g,
      projectId,
    });
    // Tiny delay so the BroadcastChannel message flushes before unload.
    setTimeout(() => window.close(), 50);
  }, [popoutId, projectId]);

  // Ctrl+Shift+O (Cmd+Shift+O on Mac) re-docks: the same combo that popped the
  // group out. On window, not a wrapper, since this whole window is the group.
  // SessionTerminal swallows the combo, so the PTY never sees it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform);
      const mod = isMac ? e.metaKey : e.ctrlKey;
      const otherMod = isMac ? e.ctrlKey : e.metaKey;
      if (!mod || otherMod || e.altKey || !e.shiftKey || e.key.toLowerCase() !== 'o') return;
      e.preventDefault();
      handleReDock();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleReDock]);

  // Close (X): terminate this window's sessions and close, rather than docking
  // the group back to main (that's Re-dock's job). Confirms first if anything
  // is still running, mirroring handleTabClose / the main window's close.
  const handleCloseWindow = useCallback(async () => {
    const g = groupRef.current;
    if (!g || !busRef.current) { window.close(); return; }
    const ids = allSessionIds(g.root);
    const running = ids.filter(id => sessions.find(s => s.id === id)?.status === 'running');
    if (running.length && !(await confirm({ message: t('session.confirmStop'), danger: true }))) return;
    running.forEach(id => sessionsApi.stopSession(id).catch(() => { /* swallow */ }));
    intentionalCloseRef.current = true;
    busRef.current.post({ t: 'group-close', from: popoutId, groupId: g.id, projectId });
    setTimeout(() => window.close(), 50);
  }, [sessions, t, popoutId, projectId, confirm]);

  const sessionsById = useMemo(() => {
    const map = new Map<string, Session>();
    for (const s of sessions) map.set(s.id, s);
    return map;
  }, [sessions]);

  const focusedKey = winFocused && group ? activeSessionIds(group.root).join(',') : '';
  const focusedIds = useMemo(() => new Set(focusedKey ? focusedKey.split(',') : []), [focusedKey]);
  const agentStates = useAgentStates(onEvent, focusedIds, (sid, state) => {
    const g = groupRef.current;
    if (!g || !allSessionIds(g.root).includes(sid)) return;
    sendNotification(
      t(state === 'blocked' ? 'notification.sessionBlocked' : 'notification.sessionDone'),
      sessionsById.get(sid)?.title || sid,
      () => handleTabClick(sid),
    );
  });

  // ── Render ───────────────────────────────────────────────────────────────

  if (error) {
    return (
      <div style={pageErrorStyle}>
        <p>{t('session.popout.loadFailed') || 'Failed to load popout window.'}</p>
        <p style={{ fontSize: 12, opacity: 0.7 }}>{error}</p>
      </div>
    );
  }
  if (!group) {
    // Reclaim notice trumps the generic "waiting for handoff" message: the
    // window WILL self-close in ~1.5s, no user action needed.
    if (reclaimedNotice) {
      return (
        <div style={pageErrorStyle}>
          <p>{reclaimedNotice}</p>
        </div>
      );
    }
    return (
      <div style={pageErrorStyle}>
        <p>{t('session.popout.waiting') || 'Waiting for main window…'}</p>
        <p style={{ fontSize: 12, opacity: 0.7 }}>
          {t('session.popout.waitingHint') || 'If the main app is not open, this window cannot start. Open the project in the main app and try Pop Out again.'}
        </p>
      </div>
    );
  }

  const allIds = allSessionIds(group.root);
  const firstTitle = allIds.length > 0 ? (sessionsById.get(allIds[0])?.title || allIds[0]) : '';
  const groupLabel = allIds.length === 1
    ? firstTitle
    : `${firstTitle} +${allIds.length - 1}`;
  // Split groups keep a thin top bar as the OS drag handle (like the in-app
  // unified chrome). A single-stack group has none: its tab bar is the title
  // bar, dragged via handleWindowDragMouseDown on the body below.
  const isSplit = group.root.kind === 'split';

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: CMD.bg,
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      {focusFlashKey > 0 && <div key={focusFlashKey} className="popout-focus-flash" aria-hidden />}
      {isSplit && (
      <div
        style={{
          height: CHROME_HEIGHT,
          background: CMD.titleBg,
          borderBottom: `1px solid ${CMD.separator}`,
          display: 'flex',
          alignItems: 'center',
          padding: '0 4px 0 10px',
          color: CMD.titleText,
          fontFamily: CMD_FONT,
          fontSize: 11,
          flexShrink: 0,
          userSelect: 'none',
          // Frameless Electron popout: this bar is the window drag handle.
          // Ignored in plain web browsers.
          WebkitAppRegion: 'drag',
        } as React.CSSProperties}
      >
        <span style={{ color: CMD.info, fontWeight: 600, letterSpacing: 1, marginRight: 8 }} aria-hidden>{'>_'}</span>
        <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {groupLabel}
        </span>
        {/* Frameless Electron popouts have no native titlebar buttons, so the
            bar carries its own minimize. Plain-web popups can't be minimized
            (no such API) — the button is hidden there. */}
        {canMinimize && (
          <button
            onClick={handleMinimize}
            style={chromeBtnStyle}
            aria-label="minimize-popout"
            title={t('session.popout.minimize') || 'Minimize'}
          >
            <Minus size={14} />
          </button>
        )}
        {canMaximize && (
          <button
            onClick={handleToggleMaximize}
            style={chromeBtnStyle}
            aria-label="toggle-maximize-popout"
            title={isWindowMaximized ? t('session.restoreSize') : t('session.maximize')}
          >
            {isWindowMaximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
        )}
        <button
          onClick={handleReDock}
          style={chromeBtnStyle}
          aria-label="redock"
          title={`${t('session.popout.redock') || 'Re-dock to main window'} (Ctrl+Shift+O)`}
        >
          <ExternalLink size={14} style={{ transform: 'scaleX(-1)' }} />
          <span style={{ marginLeft: 4 }}>{t('session.popout.redockShort') || 'Re-dock'}</span>
        </button>
        <button
          onClick={handleCloseWindow}
          style={chromeBtnStyle}
          aria-label="close-popout"
          title={t('session.popout.closeWindow') || 'Close window'}
        >
          <X size={14} />
        </button>
      </div>
      )}
      <div
        onMouseDown={isSplit ? undefined : handleWindowDragMouseDown}
        style={{ flex: 1, display: 'flex', minHeight: 0, minWidth: 0 }}
      >
        <AgentStatesContext.Provider value={agentStates}>
        {group.root.kind === 'split' ? (
          <LayoutNodeView
            node={group.root}
            path={[]}
            groupId={group.id}
            sessionsById={sessionsById}
            colors={group.colors}
            intents={group.intents}
            onTabClick={handleTabClick}
            onTabClose={handleTabClose}
            onTabMouseDown={handleTabMouseDown}
            onTabReorder={handleTabReorder}
            onPaneAutoClose={handlePaneAutoClose}
            registerRect={() => { /* hit-test not used in popout */ }}
            onSplitSizes={handleSplitSizes}
            sendMessage={sendMessage}
            subscribeBinary={subscribeBinary}
            onEvent={onEvent}
          />
        ) : (
          <StackView
            stack={group.root}
            path={[]}
            groupId={group.id}
            sessionsById={sessionsById}
            colors={group.colors}
            intents={group.intents}
            onTabClick={handleTabClick}
            onTabClose={handleTabClose}
            onTabMouseDown={handleTabMouseDown}
            onTabReorder={handleTabReorder}
            onPaneAutoClose={handlePaneAutoClose}
            registerRect={() => { /* unused */ }}
            sendMessage={sendMessage}
            subscribeBinary={subscribeBinary}
            onEvent={onEvent}
            // Single-stack: the tab bar is the title bar, like the in-app
            // floating window — tab mousedown bubbles to the window drag on
            // the body, and the window buttons live in the tab bar.
            groupActions={{
              onMinimizeGroup: canMinimize ? handleMinimize : undefined,
              onToggleMaximize: canMaximize ? handleToggleMaximize : undefined,
              isMaximized: isWindowMaximized,
              onReDockGroup: handleReDock,
              onCloseGroup: handleCloseWindow,
              onApplyLayoutPreset: handleLayoutPreset,
              onWindowDrag: handleWindowDragMouseDown,
            }}
          />
        )}
        </AgentStatesContext.Provider>
      </div>
      {/* Tab drag visual: dock overlay over the hovered stack */}
      {drag && drag.hoveredRect && (
        <DockOverlay targetRect={drag.hoveredRect} activeZone={drag.zone} />
      )}
      {/* Whole-window drag: mirror of the receiver's diamond, drawn here too
          because this OS window may be covering it. */}
      {winDragHover && (
        <DockOverlay targetRect={winDragHover.rect} activeZone={winDragHover.zone} />
      )}
      {/* Receiver-side overlay: a tab dragged in from another OS window */}
      {remoteDock && (
        <DockOverlay targetRect={remoteDock.rect} activeZone={remoteDock.zone} />
      )}
    </div>
  );
}

const pageErrorStyle: React.CSSProperties = {
  position: 'fixed',
  inset: 0,
  background: CMD.bg,
  color: CMD.titleText,
  fontFamily: CMD_FONT,
  fontSize: 12,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 8,
  padding: 24,
  textAlign: 'center',
};

const chromeBtnStyle: React.CSSProperties = {
  background: 'transparent',
  border: 'none',
  color: CMD.titleText,
  cursor: 'pointer',
  padding: '4px 8px',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  borderRadius: 4,
  fontFamily: CMD_FONT,
  fontSize: 11,
  // Keep buttons clickable inside the drag-region top bar (frameless popout).
  WebkitAppRegion: 'no-drag',
} as React.CSSProperties;
