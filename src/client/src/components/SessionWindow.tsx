// Floating window chrome wrapping a group's layout tree. The window
// itself is one OpenGroup (id, geometry, root layout, colors, intents).
// Chrome handles: group drag (with Aero edge snap + neighbor sticky snap),
// corner resize, viewport clamp, group minimize/close. The body of the
// window delegates to LayoutNodeView, which recursively renders the tree.

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, Minus, ExternalLink, Square, Columns2, Grid2X2, Maximize2, Minimize2 } from 'lucide-react';
import LayoutNodeView from './group/LayoutNodeView';
import StackView from './group/StackView';
import DockOverlay, {
  detectDockZone,
  detectViewportZone,
  viewportZoneToGeom,
  contentAreaLeft,
  ViewportGuide,
  type DockTargetRect,
  type ViewportZone,
} from './group/DockOverlay';
import { CMD, CMD_FONT } from './terminal-theme';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { useI18n } from '../i18n';
import { activeSessionIds, allSessionIds, findStackContaining, getNode, neighborStack } from './group/groupTree';
import { useSessionWindows, type OpenGroup } from './SessionWindowsHost';
import SessionPane from './group/SessionPane';
import type { Path, DockSide, NavDir } from './group/groupTree';
import type { Session } from '../types';
import type { WsEvent } from '../hooks/useWebSocket';

interface Geometry { x: number; y: number; w: number; h: number; }

interface SessionWindowProps {
  group: OpenGroup;
  sessionsById: Map<string, Session>;
  neighbors: Geometry[];
  // True for the visible group with the highest z (the one the user just
  // interacted with). Drives the active-window visual indicator.
  isTopmost?: boolean;
  // Compact stacking rank (1..n) among visible groups, computed by the host.
  // group.z is a persisted ever-growing counter — using it as CSS z-index
  // eventually climbs past the overlay layers (mobile fullscreen 110,
  // z-tooltip 200) and portal popovers render behind the window.
  zIndex: number;
  sendMessage: (event: object) => void;
  subscribeBinary: (sessionId: string, cb: (payload: Uint8Array) => void) => () => void;
  onEvent: (cb: (event: WsEvent) => void) => () => void;
}

const MIN_W = 320;
const MIN_H = 200;
const TITLEBAR_VISIBLE = 80;
const CHROME_HEIGHT = 22;
const COLOR_BAND_HEIGHT = 4;
const SNAP_EDGE_THRESHOLD = 8;
const SNAP_NEIGHBOR_THRESHOLD = 10;
// Distance in screen pixels the cursor must travel outside the main window's
// bounds during a chrome drag before the group is auto-popped out as a
// separate OS window. Generous so a wobble at the edge doesn't trigger.
const TEAR_OUT_THRESHOLD = 60;
// Mousemove distance from drag start before the viewport guide appears, so a
// plain click on the chrome doesn't flash the guide.
const GUIDE_DRAG_THRESHOLD = 12;

type SnapZone = 'left' | 'right' | 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

function clamp(v: number, lo: number, hi: number): number { return Math.max(lo, Math.min(hi, v)); }

// Where a floating window is drawn: its saved geometry pulled inside the
// viewport. Only the drawing is fitted; the saved geometry stays as the user
// left it, so the layout returns once the viewport is large again (app opened
// smaller first, main window shrunk for a moment).
function fitToViewport(g: Geometry, vpW: number, vpH: number): Geometry {
  const w = Math.min(g.w, vpW);
  const h = Math.min(g.h, vpH);
  return {
    x: clamp(g.x, -(w - TITLEBAR_VISIBLE), vpW - TITLEBAR_VISIBLE),
    y: clamp(g.y, 0, vpH - CHROME_HEIGHT),
    w,
    h,
  };
}

const sameGeometry = (a: Geometry, b: Geometry) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

function detectSnapZone(mx: number, my: number, vpW: number, vpH: number): SnapZone | null {
  const nearLeft = mx <= SNAP_EDGE_THRESHOLD;
  const nearRight = mx >= vpW - SNAP_EDGE_THRESHOLD;
  if (!nearLeft && !nearRight) return null;
  const topThird = vpH / 3;
  const bottomThird = (vpH * 2) / 3;
  if (nearLeft) {
    if (my < topThird) return 'top-left';
    if (my > bottomThird) return 'bottom-left';
    return 'left';
  }
  if (my < topThird) return 'top-right';
  if (my > bottomThird) return 'bottom-right';
  return 'right';
}

function snapZoneToGeom(zone: SnapZone, vpW: number, vpH: number): Geometry {
  const halfW = Math.round(vpW / 2);
  const halfH = Math.round(vpH / 2);
  switch (zone) {
    case 'left': return { x: 0, y: 0, w: halfW, h: vpH };
    case 'right': return { x: vpW - halfW, y: 0, w: halfW, h: vpH };
    case 'top-left': return { x: 0, y: 0, w: halfW, h: halfH };
    case 'top-right': return { x: vpW - halfW, y: 0, w: halfW, h: halfH };
    case 'bottom-left': return { x: 0, y: vpH - halfH, w: halfW, h: halfH };
    case 'bottom-right': return { x: vpW - halfW, y: vpH - halfH, w: halfW, h: halfH };
  }
}

function applyNeighborSnap(nx: number, ny: number, w: number, h: number, neighbors: Geometry[]): { x: number; y: number } {
  let x = nx, y = ny;
  const left = x, right = x + w, top = y, bottom = y + h;
  for (const n of neighbors) {
    const nLeft = n.x, nRight = n.x + n.w, nTop = n.y, nBottom = n.y + n.h;
    const vOverlap = top < nBottom && bottom > nTop;
    if (vOverlap) {
      if (Math.abs(left - nRight) <= SNAP_NEIGHBOR_THRESHOLD) x = nRight;
      else if (Math.abs(right - nLeft) <= SNAP_NEIGHBOR_THRESHOLD) x = nLeft - w;
      else if (Math.abs(left - nLeft) <= SNAP_NEIGHBOR_THRESHOLD) x = nLeft;
      else if (Math.abs(right - nRight) <= SNAP_NEIGHBOR_THRESHOLD) x = nRight - w;
    }
    const hOverlap = left < nRight && right > nLeft;
    if (hOverlap) {
      if (Math.abs(top - nBottom) <= SNAP_NEIGHBOR_THRESHOLD) y = nBottom;
      else if (Math.abs(bottom - nTop) <= SNAP_NEIGHBOR_THRESHOLD) y = nTop - h;
      else if (Math.abs(top - nTop) <= SNAP_NEIGHBOR_THRESHOLD) y = nTop;
      else if (Math.abs(bottom - nBottom) <= SNAP_NEIGHBOR_THRESHOLD) y = nBottom - h;
    }
  }
  return { x, y };
}

export default function SessionWindow({
  group,
  sessionsById,
  neighbors,
  isTopmost,
  zIndex,
  sendMessage,
  subscribeBinary,
  onEvent,
}: SessionWindowProps) {
  const { t } = useI18n();
  const isMobile = useMediaQuery('(max-width: 767px)');
  const api = useSessionWindows();
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const [isMaximized, setIsMaximized] = useState(false);
  const restoreGeomRef = useRef<Geometry | null>(null);
  const [focusedSessionId, setFocusedSessionId] = useState<string | null>(null);

  const [viewport, setViewport] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  useEffect(() => {
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  // Docked groups are glued to their edge by the host; only free-floating
  // ones are fitted. Gestures start from (and commit) what is on screen.
  const savedGeom = { x: group.x, y: group.y, w: group.w, h: group.h };
  const shownGeom = group.dock ? savedGeom : fitToViewport(savedGeom, viewport.w, viewport.h);
  const geomRef = useRef<Geometry>(shownGeom);
  geomRef.current = shownGeom;
  const [snapZone, setSnapZone] = useState<SnapZone | null>(null);
  const snapZoneRef = useRef<SnapZone | null>(null);
  // Viewport guide (cross at the viewport center + pop-out icon), shown once
  // the chrome drag has actually moved. Refs mirror state for the
  // window-level listeners.
  const [chromeDragging, setChromeDragging] = useState(false);
  const [guideZone, setGuideZone] = useState<ViewportZone | null>(null);
  const guideZoneRef = useRef<ViewportZone | null>(null);
  const neighborsRef = useRef<Geometry[]>(neighbors);
  neighborsRef.current = neighbors;
  // Dock hover preview (only used by single-stack chrome drag)
  const [dockHover, setDockHover] = useState<{ rect: DockTargetRect; zone: DockSide | null } | null>(null);
  const dockHoverRef = useRef<{ groupId: string; path: Path; rect: DockTargetRect; zone: DockSide | null } | null>(null);

  // ── Chrome drag (group move + optional dock detection) ────────────────────
  // `detectDock=true`: also sample other groups' stacks under the cursor and
  //   commit a `dockGroup` on mouseup if the user dropped on a dock zone.
  //   Used for single-stack groups where the entire window is the chrome.
  // `detectDock=false`: pure group move with edge-snap preview. Used for the
  //   unified chrome of split groups (which should not dock further).
  const startGroupChromeDrag = useCallback((e: React.MouseEvent<HTMLDivElement>, detectDock: boolean) => {
    if (isMobile || isMaximized) return;
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest('[data-no-drag]')) return;
    e.preventDefault();
    api.focus(allSessionIds(group.root)[0] || '');
    const startMouseX = e.clientX;
    const startMouseY = e.clientY;
    const startGeom = { ...geomRef.current };
    const wrapper = wrapperRef.current;
    const vpW = window.innerWidth;
    const vpH = window.innerHeight;
    const contentLeft = contentAreaLeft();
    // Guide appears only once the gesture has actually moved (closure flag,
    // mirrored into chromeDragging state for the render).
    let guideShown = false;

    // For dock detection we need elementFromPoint to see *other* groups'
    // stacks. Since this very window is being dragged under the cursor,
    // it would otherwise hit-test as itself every frame and shadow the
    // destination underneath. Disable our own pointer events for the
    // duration of the drag — mousemove/mouseup are window-level
    // listeners so the gesture isn't affected.
    let prevPointerEvents = '';
    if (detectDock && wrapper) {
      prevPointerEvents = wrapper.style.pointerEvents;
      wrapper.style.pointerEvents = 'none';
    }
    let cleaned = false;
    const detachListeners = () => {
      if (cleaned) return;
      cleaned = true;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onAbort);
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('visibilitychange', onVis);
      if (detectDock && wrapper) {
        wrapper.style.pointerEvents = prevPointerEvents;
      }
    };
    // Abort path: fires when the gesture is interrupted (window blur, tab
    // hide, Escape) before mouseup reaches us. Commits the current
    // geometry to React state and drops any preview overlays, so the
    // wrapper doesn't leak pointer-events:none past the gesture.
    const onAbort = () => {
      detachListeners();
      dockHoverRef.current = null;
      setDockHover(null);
      snapZoneRef.current = null;
      setSnapZone(null);
      guideZoneRef.current = null;
      setGuideZone(null);
      setChromeDragging(false);
      if (!sameGeometry(geomRef.current, startGeom)) api.setGroupGeometry(group.id, { ...geomRef.current });
    };
    const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape') onAbort(); };
    const onVis = () => { if (document.hidden) onAbort(); };

    // Any group (single-stack or split) can pop itself out as a separate OS
    // window when dragged outside the main window's bounds. The split-root
    // chrome drags with `detectDock=false`, but tear-out only relies on screen
    // coords (not the dock-detection pointerEvents trick), so it works for both.
    // We guard with a closure flag so the gesture completes its abort path once.
    let tornOut = false;
    const canTearOut = true;
    const onMove = (ev: MouseEvent) => {
      if (tornOut) return;
      if (canTearOut) {
        // Screen-coord based out-of-bounds check. window.screenX/Y is the
        // outer-frame top-left in OS screen coords; outerWidth/Height
        // covers the OS frame. Multi-monitor negatives are valid — do not
        // clamp. `screenX/Y` on the event is in those same coords.
        const winL = window.screenX;
        const winT = window.screenY;
        const winR = winL + window.outerWidth;
        const winB = winT + window.outerHeight;
        const outside =
          ev.screenX < winL - TEAR_OUT_THRESHOLD ||
          ev.screenX > winR + TEAR_OUT_THRESHOLD ||
          ev.screenY < winT - TEAR_OUT_THRESHOLD ||
          ev.screenY > winB + TEAR_OUT_THRESHOLD;
        if (outside) {
          tornOut = true;
          // Commit the geometry we have, then tear out. Detach listeners
          // before calling popOutGroup so we don't see another mousemove
          // after the group has been handed off.
          detachListeners();
          dockHoverRef.current = null;
          setDockHover(null);
          snapZoneRef.current = null;
          setSnapZone(null);
          guideZoneRef.current = null;
          setGuideZone(null);
          setChromeDragging(false);
          if (!sameGeometry(geomRef.current, startGeom)) api.setGroupGeometry(group.id, { ...geomRef.current });
          api.popOutGroup(group.id, { atScreenX: ev.screenX, atScreenY: ev.screenY });
          return;
        }
      }
      const dx = ev.clientX - startMouseX;
      const dy = ev.clientY - startMouseY;
      let nx = clamp(startGeom.x + dx, -(startGeom.w - TITLEBAR_VISIBLE), vpW - TITLEBAR_VISIBLE);
      let ny = clamp(startGeom.y + dy, 0, vpH - CHROME_HEIGHT);
      const ns = neighborsRef.current;
      if (ns.length > 0) {
        const snapped = applyNeighborSnap(nx, ny, startGeom.w, startGeom.h, ns);
        nx = snapped.x; ny = snapped.y;
      }
      if (wrapper) {
        wrapper.style.left = `${nx}px`;
        wrapper.style.top = `${ny}px`;
      }
      geomRef.current.x = nx;
      geomRef.current.y = ny;

      // Dock zone detection (single-stack groups only). Skip when the cursor
      // is over our own group's stack — we don't dock a group into itself.
      if (detectDock) {
        let hover: { groupId: string; path: Path; rect: DockTargetRect; zone: DockSide | null } | null = null;
        const el = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
        const stackEl = el?.closest('[data-group-id][data-stack-path]') as HTMLElement | null;
        if (stackEl) {
          const gid = stackEl.dataset.groupId || '';
          if (gid !== group.id) {
            const pathStr = stackEl.dataset.stackPath || '';
            const path = pathStr === '' ? [] : pathStr.split('.').map(Number);
            const r = stackEl.getBoundingClientRect();
            const rect = { x: r.left, y: r.top, w: r.width, h: r.height };
            hover = { groupId: gid, path, rect, zone: detectDockZone(ev.clientX, ev.clientY, rect) };
          }
        }
        dockHoverRef.current = hover;
        setDockHover(hover ? { rect: hover.rect, zone: hover.zone } : null);
      }

      if (!guideShown && Math.hypot(ev.clientX - startMouseX, ev.clientY - startMouseY) >= GUIDE_DRAG_THRESHOLD) {
        guideShown = true;
        setChromeDragging(true);
        // Dragging a docked window un-docks it — the app content reflows
        // back immediately (Aero-style). The wrapper's live left/top are
        // direct DOM writes, so the re-render doesn't fight the gesture.
        if (group.dock) api.setGroupDock(group.id, null);
      }

      // Viewport-guide + edge-snap previews, suppressed while a dock zone is
      // live so only one target UI is active at a time (dock > guide > edge).
      const dockActive = detectDock && dockHoverRef.current && dockHoverRef.current.zone;
      const gz = dockActive || !guideShown ? null : detectViewportZone(ev.clientX, ev.clientY, vpW, vpH);
      if (gz !== guideZoneRef.current) {
        guideZoneRef.current = gz;
        setGuideZone(gz);
      }
      const edgeZone = dockActive || gz ? null : detectSnapZone(ev.clientX, ev.clientY, vpW, vpH);
      if (edgeZone !== snapZoneRef.current) {
        snapZoneRef.current = edgeZone;
        setSnapZone(edgeZone);
      }
    };
    const onUp = (ev: MouseEvent) => {
      detachListeners();
      setChromeDragging(false);
      const gz = guideZoneRef.current;
      guideZoneRef.current = null;
      setGuideZone(null);
      // Resolution priority: dock > viewport guide > edge snap > free move.
      if (detectDock && dockHoverRef.current && dockHoverRef.current.zone) {
        const dh = dockHoverRef.current;
        api.dockGroup(group.id, dh.groupId, dh.path, dh.zone!);
        dockHoverRef.current = null;
        setDockHover(null);
        snapZoneRef.current = null;
        setSnapZone(null);
        return; // group dissolved into dst — no geometry commit needed
      }
      if (gz === 'popout') {
        dockHoverRef.current = null;
        setDockHover(null);
        snapZoneRef.current = null;
        setSnapZone(null);
        // Same sequence as the tear-out path: commit geometry, then hand off.
        if (!sameGeometry(geomRef.current, startGeom)) api.setGroupGeometry(group.id, { ...geomRef.current });
        api.popOutGroup(group.id, { atScreenX: ev.screenX, atScreenY: ev.screenY });
        return;
      }
      if (gz && gz !== 'max') {
        // Edge zones dock: geometry + dock flag committed by the host, the
        // app content reflows around the window. The wrapper is ALSO moved
        // imperatively: mid-drag left/top are direct DOM writes React can't
        // see, so when the docked rect equals the pre-drag state (re-dock to
        // the same edge) React's style diff writes nothing and the window
        // would stay stuck at the drop position.
        const docked = viewportZoneToGeom(gz, vpW, vpH, contentLeft);
        if (wrapper) {
          wrapper.style.left = `${docked.x}px`;
          wrapper.style.top = `${docked.y}px`;
          wrapper.style.width = `${docked.w}px`;
          wrapper.style.height = `${docked.h}px`;
        }
        geomRef.current = docked;
        dockHoverRef.current = null;
        setDockHover(null);
        snapZoneRef.current = null;
        setSnapZone(null);
        api.setGroupDock(group.id, gz);
        return;
      }
      const target = gz
        ? viewportZoneToGeom(gz, vpW, vpH, contentLeft)
        : snapZoneRef.current
          ? snapZoneToGeom(snapZoneRef.current, vpW, vpH)
          : null;
      if (target) {
        if (wrapper) {
          wrapper.style.left = `${target.x}px`;
          wrapper.style.top = `${target.y}px`;
          wrapper.style.width = `${target.w}px`;
          wrapper.style.height = `${target.h}px`;
        }
        geomRef.current = target;
        snapZoneRef.current = null;
        setSnapZone(null);
      }
      dockHoverRef.current = null;
      setDockHover(null);
      if (!sameGeometry(geomRef.current, startGeom)) api.setGroupGeometry(group.id, { ...geomRef.current });
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onAbort);
    window.addEventListener('keydown', onKey);
    document.addEventListener('visibilitychange', onVis);
  }, [isMobile, isMaximized, api, group.id, group.root, group.dock]);

  const onChromeMouseDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => startGroupChromeDrag(e, false),
    [startGroupChromeDrag],
  );
  const onChromeWithDockMouseDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => startGroupChromeDrag(e, true),
    [startGroupChromeDrag],
  );

  // ── Resize (8-direction: 4 edges + 4 corners) ────────────────────────────
  const onResizeMouseDown = useCallback(
    (dir: ResizeDir) => (e: React.MouseEvent<HTMLDivElement>) => {
      if (isMobile || isMaximized) return;
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const startMouseX = e.clientX;
      const startMouseY = e.clientY;
      const startGeom = { ...geomRef.current };
      const wrapper = wrapperRef.current;
      const vpW = window.innerWidth;
      const vpH = window.innerHeight;

      const onMove = (ev: MouseEvent) => {
        const dx = ev.clientX - startMouseX;
        const dy = ev.clientY - startMouseY;
        let nx = startGeom.x;
        let ny = startGeom.y;
        let nw = startGeom.w;
        let nh = startGeom.h;

        if (dir.includes('e')) {
          nw = clamp(startGeom.w + dx, MIN_W, Math.max(MIN_W, vpW - startGeom.x));
        } else if (dir.includes('w')) {
          nx = clamp(startGeom.x + dx, 0, startGeom.x + startGeom.w - MIN_W);
          nw = startGeom.x + startGeom.w - nx;
        }

        if (dir.includes('s')) {
          nh = clamp(startGeom.h + dy, MIN_H, Math.max(MIN_H, vpH - startGeom.y));
        } else if (dir.includes('n')) {
          ny = clamp(startGeom.y + dy, 0, startGeom.y + startGeom.h - MIN_H);
          nh = startGeom.y + startGeom.h - ny;
        }

        if (wrapper) {
          wrapper.style.left = `${nx}px`;
          wrapper.style.top = `${ny}px`;
          wrapper.style.width = `${nw}px`;
          wrapper.style.height = `${nh}px`;
        }
        geomRef.current = { x: nx, y: ny, w: nw, h: nh };
      };
      let cleaned = false;
      const detachListeners = () => {
        if (cleaned) return;
        cleaned = true;
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        window.removeEventListener('blur', onAbort);
        window.removeEventListener('keydown', onKey);
        document.removeEventListener('visibilitychange', onVis);
      };
      // Abort: commit whatever geometry we have so the window doesn't get
      // stuck mid-resize if the gesture is interrupted (alt-tab, etc.).
      const onAbort = () => {
        detachListeners();
        if (!sameGeometry(geomRef.current, startGeom)) api.setGroupGeometry(group.id, { ...geomRef.current });
      };
      const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape') onAbort(); };
      const onVis = () => { if (document.hidden) onAbort(); };
      const onUp = () => {
        detachListeners();
        if (!sameGeometry(geomRef.current, startGeom)) api.setGroupGeometry(group.id, { ...geomRef.current });
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      window.addEventListener('blur', onAbort);
      window.addEventListener('keydown', onKey);
      document.addEventListener('visibilitychange', onVis);
    },
    [isMobile, isMaximized, api, group.id],
  );

  // ── Tab callbacks (delegated to host) ────────────────────────────────────
  const handleTabClick = useCallback((sid: string) => {
    setFocusedSessionId(sid);
    api.setActiveTab(group.id, sid);
    api.focus(sid);
  }, [api, group.id]);
  const handleFocusStack = useCallback((sid: string) => {
    setFocusedSessionId(sid);
    api.focus(sid);
  }, [api]);
  const handleTabClose = useCallback((sid: string) => {
    api.close(sid);
  }, [api]);
  const handleTabMouseDown = useCallback((sid: string, path: Path, e: React.MouseEvent) => {
    api.beginTabDrag(group.id, sid, path, e);
  }, [api, group.id]);
  const handleTabReorder = useCallback((sid: string, newIndex: number) => {
    api.reorderTab(group.id, sid, newIndex);
  }, [api, group.id]);
  const handlePaneAutoClose = useCallback((sid: string) => {
    api.close(sid);
  }, [api]);
  const handleSplitSizes = useCallback((path: Path, sizes: number[]) => {
    api.setSplitSizes(group.id, path, sizes);
  }, [api, group.id]);

  const activeIds = activeSessionIds(group.root);
  const allIds = allSessionIds(group.root);

  useEffect(() => {
    if (focusedSessionId && allIds.includes(focusedSessionId)) return;
    setFocusedSessionId(activeIds[0] || allIds[0] || null);
  }, [focusedSessionId, activeIds, allIds]);

  // Pane zoom (Ctrl+Shift+Z): temporarily show only the stack holding this
  // session. Window-local like isMaximized — never persisted. Drops itself
  // when the tab leaves the group or the split collapses to a single stack.
  const [zoomedSessionId, setZoomedSessionId] = useState<string | null>(null);
  const zoomPath = zoomedSessionId && group.root.kind === 'split'
    ? findStackContaining(group.root, zoomedSessionId)
    : null;
  const zoomLost = !!zoomedSessionId && !zoomPath;
  useEffect(() => {
    if (zoomLost) setZoomedSessionId(null);
  }, [zoomLost]);

  const toggleMaximize = useCallback(() => {
    if (isMaximized) {
      const restore = restoreGeomRef.current;
      if (restore) api.setGroupGeometry(group.id, restore);
      restoreGeomRef.current = null;
      setIsMaximized(false);
      return;
    }
    restoreGeomRef.current = { ...geomRef.current };
    if (group.dock) api.setGroupDock(group.id, null);
    api.setGroupGeometry(group.id, {
      x: 6,
      y: 6,
      w: Math.max(MIN_W, window.innerWidth - 12),
      h: Math.max(MIN_H, window.innerHeight - 12),
    });
    setIsMaximized(true);
  }, [api, group.id, isMaximized, group.dock]);

  // Group-chrome shortcuts (Ctrl+Shift, Cmd+Shift on Mac): O → pop out,
  // M → minimize, X → close, Z → pane zoom, Arrows → focus neighbouring
  // pane. Bound on the wrapper so keydowns bubbling out of any stack (single
  // or split) reach it; SessionTerminal swallows the same combos so the PTY
  // never sees them.
  const onWrapperKeyDown = (e: React.KeyboardEvent) => {
    const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform);
    const mod = isMac ? e.metaKey : e.ctrlKey;
    const otherMod = isMac ? e.ctrlKey : e.metaKey;
    if (!mod || otherMod || e.altKey || !e.shiftKey) return;
    const key = e.key.toLowerCase();
    if (key === 'o') { e.preventDefault(); api.popOutGroup(group.id); }
    else if (key === 'm') { e.preventDefault(); api.minimizeGroup(group.id); }
    else if (key === 'x') { e.preventDefault(); api.closeGroup(group.id); }
    else if (key === 'z') {
      e.preventDefault();
      // ponytail: nothing to zoom inside a single stack; window maximize is the nearest useful thing
      if (group.root.kind === 'split') setZoomedSessionId((z) => (z ? null : focusedSessionId));
      else toggleMaximize();
    }
    else if (key.startsWith('arrow')) {
      e.preventDefault();
      const from = focusedSessionId ? findStackContaining(group.root, focusedSessionId) : null;
      const to = from ? neighborStack(group.root, from, key.slice('arrow'.length) as NavDir) : null;
      const target = to ? getNode(group.root, to) : null;
      if (!to || !target || target.kind !== 'stack') return;
      handleFocusStack(target.activeTab);
      if (zoomedSessionId) setZoomedSessionId(target.activeTab);
      // Move DOM focus into that pane's xterm so typing lands there. Only the
      // visible (active-tab) helper textarea has a layout box; wait a frame so
      // a zoom hand-off has un-hidden the target first.
      const selector = `[data-stack-path="${to.join('.')}"] .xterm-helper-textarea`;
      requestAnimationFrame(() => {
        const textareas = Array.from(wrapperRef.current?.querySelectorAll<HTMLElement>(selector) ?? []);
        textareas.find((el) => el.offsetParent !== null)?.focus();
      });
    }
  };

  // ── Mobile: fullscreen single active session, no chrome interactions ─────
  if (isMobile) {
    const activeId = activeIds[0];
    const session = activeId ? sessionsById.get(activeId) : null;
    if (!session) return null;
    const intentInfo = group.intents[activeId] ?? { intent: 'open' as const, nonce: 0 };
    return createPortal(
      <div style={{ position: 'fixed', inset: 0, background: CMD.bg, display: 'flex', flexDirection: 'column', zIndex: 110 }}>
        <div
          style={{
            background: CMD.titleBg, height: CHROME_HEIGHT,
            display: 'flex', alignItems: 'center', borderBottom: `1px solid ${CMD.separator}`,
          }}
        >
          <span style={{ flex: 1, color: CMD.titleText, fontFamily: CMD_FONT, fontSize: 12, paddingLeft: 8, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {session.title}
          </span>
          <button data-no-drag onClick={() => api.closeGroup(group.id)} style={closeBtnStyle} aria-label="close">
            <X size={14} />
          </button>
        </div>
        <div style={{ flex: 1, position: 'relative', minHeight: 0 }}>
          <SessionPane
            session={session}
            visible
            intent={intentInfo.intent}
            intentNonce={intentInfo.nonce}
            onClose={() => api.close(activeId)}
            sendMessage={sendMessage}
            subscribeBinary={subscribeBinary}
            onEvent={onEvent}
          />
        </div>
      </div>,
      document.body,
    );
  }

  // ── Desktop: floating, draggable, resizable, with group chrome ───────────
  const snapPreview = snapZone ? (() => {
    const vpW = window.innerWidth;
    const vpH = window.innerHeight;
    const target = snapZoneToGeom(snapZone, vpW, vpH);
    return createPortal(
      <div
        style={{
          position: 'fixed',
          left: target.x, top: target.y, width: target.w, height: target.h,
          background: `${CMD.info}33`,
          border: `2px dashed ${CMD.info}`,
          borderRadius: 8,
          pointerEvents: 'none',
          zIndex: 2000,
          transition: 'left 80ms ease-out, top 80ms ease-out, width 80ms ease-out, height 80ms ease-out',
          boxSizing: 'border-box',
        }}
      />,
      document.body,
    );
  })() : null;

  // Group label: single-tab → that tab's title; multi-tab → first title + count
  const groupLabel = (() => {
    if (allIds.length === 0) return '';
    const first = sessionsById.get(allIds[0])?.title || allIds[0];
    if (allIds.length === 1) return first;
    return `${first} +${allIds.length - 1}`;
  })();

  // The unified group chrome only appears once the group has been split
  // (i.e. it actually contains multiple stacks). For a single-stack group
  // the chrome would just duplicate the stack's tab bar, so we hide it and
  // let the stack's tab bar host the group's minimize/close buttons.
  const isSplitRoot = group.root.kind === 'split';

  const desktopWindow = createPortal(
    <div
      ref={wrapperRef}
      onKeyDown={onWrapperKeyDown}
      onMouseDown={isSplitRoot ? () => api.focus(allIds[0] || '') : onChromeWithDockMouseDown}
      style={{
        position: 'fixed',
        left: shownGeom.x, top: shownGeom.y, width: shownGeom.w, height: shownGeom.h,
        zIndex,
        background: CMD.bg,
        border: `1px solid ${isTopmost ? CMD.info : CMD.separator}`,
        borderRadius: 8,
        boxShadow: isTopmost
          ? `0 10px 40px rgba(0,0,0,0.45), 0 2px 6px rgba(0,0,0,0.3), 0 0 0 1px ${CMD.info}66, 0 0 18px ${CMD.info}33`
          : '0 10px 40px rgba(0,0,0,0.45), 0 2px 6px rgba(0,0,0,0.3)',
        display: 'flex', flexDirection: 'column',
        overflow: 'hidden',
        opacity: isTopmost ? 1 : 0.88,
        filter: isTopmost ? 'none' : 'saturate(0.82)',
        transition: 'box-shadow 120ms ease-out, border-color 120ms ease-out, opacity 140ms ease-out, filter 140ms ease-out',
      }}
    >
      {isSplitRoot && (
        /* Unified chrome: color band + group label + minimize/close.
           Shown only when the group is actually a multi-stack arrangement. */
        <div
          onMouseDown={onChromeMouseDown}
          onDoubleClick={(e) => {
            if ((e.target as HTMLElement).closest('button')) return;
            toggleMaximize();
          }}
          style={{
            height: CHROME_HEIGHT, flexShrink: 0,
            display: 'flex', flexDirection: 'column',
            background: CMD.titleBg,
            borderBottom: `1px solid ${CMD.separator}`,
            userSelect: 'none', cursor: 'move',
          }}
        >
          <div style={{ display: 'flex', height: COLOR_BAND_HEIGHT, flexShrink: 0 }}>
            {activeIds.map((id, idx) => (
              <div key={idx} style={{ flex: 1, background: group.colors[id] || CMD.titleText }} />
            ))}
          </div>
          <div
            style={{
              flex: 1, display: 'flex', alignItems: 'center',
              padding: '0 4px 0 8px', color: CMD.titleText, fontFamily: CMD_FONT, fontSize: 11,
            }}
          >
            <span style={{ color: CMD.info, fontWeight: 600, letterSpacing: 1, marginRight: 8 }} aria-hidden>{'>_'}</span>
            <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {groupLabel}
            </span>
            {allIds.length > 1 && (
              <>
                <button data-no-drag onMouseDown={(e) => e.stopPropagation()} onClick={() => api.applyLayoutPreset(group.id, 'single')} style={closeBtnStyle} aria-label="single-pane" title={t('session.layout.single')}><Square size={12} /></button>
                <button data-no-drag onMouseDown={(e) => e.stopPropagation()} onClick={() => api.applyLayoutPreset(group.id, 'columns')} style={closeBtnStyle} aria-label="two-columns" title={t('session.layout.columns')}><Columns2 size={14} /></button>
                <button data-no-drag onMouseDown={(e) => e.stopPropagation()} onClick={() => api.applyLayoutPreset(group.id, 'grid')} style={closeBtnStyle} aria-label="grid-layout" title={t('session.layout.grid')}><Grid2X2 size={14} /></button>
              </>
            )}
            <button
              data-no-drag
              onMouseDown={(e) => e.stopPropagation()}
              onClick={() => api.popOutGroup(group.id)}
              style={closeBtnStyle}
              aria-label="pop-out"
              title={`${t('session.popOut') || 'Pop out to separate window'} (Ctrl+Shift+O)`}
            >
              <ExternalLink size={14} />
            </button>
            <button
              data-no-drag
              onClick={() => api.minimizeGroup(group.id)}
              style={closeBtnStyle}
              aria-label="minimize"
              title={`${t('session.minimize') || 'Minimize'} (Ctrl+Shift+M)`}
            >
              <Minus size={14} />
            </button>
            <button data-no-drag onMouseDown={(e) => e.stopPropagation()} onClick={toggleMaximize} style={closeBtnStyle} aria-label="toggle-maximize" title={`${isMaximized ? t('session.restoreSize') : t('session.maximize')} · ${t('session.maximizeHint')}`}>
              {isMaximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </button>
            <button
              data-no-drag
              onClick={() => api.closeGroup(group.id)}
              style={closeBtnStyle}
              aria-label="close"
              title={`${t('session.close') || 'Close'} (Ctrl+Shift+X)`}
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}
      {/* Layout body */}
      <div style={{ flex: 1, display: 'flex', minHeight: 0, minWidth: 0 }}>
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
            registerRect={() => { /* hit-test uses elementFromPoint, no registry needed */ }}
            onSplitSizes={handleSplitSizes}
            zoomPath={zoomPath ?? undefined}
            sendMessage={sendMessage}
            subscribeBinary={subscribeBinary}
            onEvent={onEvent}
            focusedSessionId={focusedSessionId || undefined}
            groupTopmost={isTopmost}
            onFocusStack={handleFocusStack}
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
            focusedSessionId={focusedSessionId || undefined}
            groupTopmost={isTopmost}
            onFocusStack={handleFocusStack}
            groupActions={{
              onMinimizeGroup: () => api.minimizeGroup(group.id),
              onCloseGroup: () => api.closeGroup(group.id),
              onPopOutGroup: () => api.popOutGroup(group.id),
              onToggleMaximize: toggleMaximize,
              isMaximized,
              onApplyLayoutPreset: (preset) => api.applyLayoutPreset(group.id, preset),
              onWindowDrag: onChromeWithDockMouseDown,
            }}
          />
        )}
      </div>
      {/* Resize handles (8-direction: 4 edges + 4 corners) */}
      <div onMouseDown={onResizeMouseDown('n')}  style={{ position: 'absolute', top: 0, left: 6, right: 6, height: 4, cursor: 'ns-resize', zIndex: 3 }} />
      <div onMouseDown={onResizeMouseDown('s')}  style={{ position: 'absolute', bottom: 0, left: 6, right: 6, height: 4, cursor: 'ns-resize', zIndex: 3 }} />
      <div onMouseDown={onResizeMouseDown('w')}  style={{ position: 'absolute', top: 6, bottom: 6, left: 0, width: 4, cursor: 'ew-resize', zIndex: 3 }} />
      <div onMouseDown={onResizeMouseDown('e')}  style={{ position: 'absolute', top: 6, bottom: 6, right: 0, width: 4, cursor: 'ew-resize', zIndex: 3 }} />
      <div onMouseDown={onResizeMouseDown('nw')} style={{ position: 'absolute', top: 0, left: 0, width: 10, height: 10, cursor: 'nwse-resize', zIndex: 4 }} />
      <div onMouseDown={onResizeMouseDown('ne')} style={{ position: 'absolute', top: 0, right: 0, width: 10, height: 10, cursor: 'nesw-resize', zIndex: 4 }} />
      <div onMouseDown={onResizeMouseDown('sw')} style={{ position: 'absolute', bottom: 0, left: 0, width: 10, height: 10, cursor: 'nesw-resize', zIndex: 4 }} />
      <div
        onMouseDown={onResizeMouseDown('se')}
        title="resize"
        style={{
          position: 'absolute', right: 0, bottom: 0,
          width: 14, height: 14, cursor: 'nwse-resize',
          background: 'linear-gradient(135deg, transparent 50%, rgba(255,255,255,0.2) 50%)',
          zIndex: 4,
        }}
      />
    </div>,
    document.body,
  );

  return (
    <>
      {desktopWindow}
      {snapPreview}
      {chromeDragging && !dockHover?.zone && <ViewportGuide activeZone={guideZone} />}
      {dockHover && <DockOverlay targetRect={dockHover.rect} activeZone={dockHover.zone} />}
    </>
  );
}

const closeBtnStyle: React.CSSProperties = {
  background: 'transparent',
  border: 'none',
  color: CMD.titleText,
  cursor: 'pointer',
  padding: 4,
  display: 'flex', alignItems: 'center', justifyContent: 'center',
  borderRadius: 4,
};
