import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import SessionWindow from './SessionWindow';
import {
  type LayoutNode,
  type Path,
  type DockSide,
  makeStack,
  findStackContaining,
  getNode,
  removeTab,
  insertAtSide,
  insertIntoStack,
  insertSessionsAt,
  setActiveTab as treeSetActiveTab,
  reorderTab as treeReorderTab,
  setSplitSizes as treeSetSplitSizes,
  pruneInvalid,
  dedupeGroups,
  allSessionIds,
  activeSessionIds,
  simplify,
  applyLayoutPreset as treeApplyLayoutPreset,
  type LayoutPreset,
} from './group/groupTree';
import { assignColor } from './group/colors';
import DockOverlay, {
  detectDockZone,
  detectViewportZone,
  viewportZoneToGeom,
  dockEdgeGeom,
  contentAreaLeft,
  hitTestStackAt,
  ViewportGuide,
  type DockTargetRect,
  type ViewportZone,
} from './group/DockOverlay';
import * as sessionsApi from '../api/sessions';
import { ApiError } from '../api/client';
import { useI18n } from '../i18n';
import { useToast } from '../hooks/useToast';
import { useDialog } from '../hooks/useDialog';
import { useNotification } from '../hooks/useNotification';
import { AgentStatesContext, useAgentStates } from '../hooks/useAgentStates';
import type { Session } from '../types';
import type { WsEvent } from '../hooks/useWebSocket';
import type { NewTabKind } from './group/NewTabMenu';
import {
  openBus,
  MAIN_WINDOW_ID,
  newPopoutId,
  heldPopoutIds,
  registerPopoutWindow,
  focusPopoutWindow,
  screenToClient,
  clientToScreen,
  pageZoom,
  isClientPointInWindow,
  startViewportTracking,
  HEARTBEAT_MS,
  HEARTBEAT_TIMEOUT_MS,
  type BusMessage,
} from './popout/popoutBus';

interface WindowGeom {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type WindowIntent = 'start' | 'open' | 'resume';

// Per-session window placement, surfaced to the session list so each row can
// show where its terminal currently lives and offer the matching action.
//   closed    — no open window for this session
//   floating  — visible floating window in the main app
//   minimized — collapsed into the bottom dock tray
//   popped    — torn out into a separate OS window (window.open)
export type WindowState = 'closed' | 'floating' | 'minimized' | 'popped';

// Content-area edge a group can be docked to via the viewport guide. While
// docked, the app content column reflows around the group (via --dock-inset-*
// CSS variables consumed by Layout's <main>) instead of being covered.
export type DockEdge = 'left' | 'right' | 'top' | 'bottom';

export interface OpenGroup extends WindowGeom {
  id: string;
  z: number;
  minimized: boolean;
  // Minimized only because the user left the project (not by their own
  // click): reopened on the next visit so the layout comes back as it was.
  autoMinimized?: boolean;
  root: LayoutNode;
  colors: Record<string, string>;
  // Per-tab intent so freshly-added tabs auto-start while existing tabs stay
  // in replay-only mode. Bumping the nonce re-triggers a start attempt.
  intents: Record<string, { intent: WindowIntent; nonce: number }>;
  // 'main' = rendered by the primary BrowserRouter window; popout_xxx = owned
  // by a child OS window opened via window.open(). Each window filters the
  // groups array by `ownerWindowId === MY_WINDOW_ID` so the same persisted
  // state can describe both. Optional in the type for backward-compat with
  // pre-popout persisted entries; undefined is treated as 'main'.
  ownerWindowId?: string;
  // Edge this group is docked to (undefined = free-floating overlay). At most
  // one group per edge — docking a new group releases the previous holder.
  dock?: DockEdge;
}

interface DragState {
  groupId: string;
  sessionId: string;
  fromPath: Path;
  startX: number;
  startY: number;
  mouseX: number;
  mouseY: number;
  hoveredGroupId: string | null;
  hoveredPath: Path | null;
  hoveredRect: DockTargetRect | null;
  zone: DockSide | null;
  // Viewport-guide zone under the cursor (screen halves / max / pop out),
  // only sampled once the tab has been eagerly detached and no dock zone
  // is live.
  viewportZone: ViewportZone | null;
}

export interface SessionWindowsAPI {
  // Public, session-id keyed
  openOrFocus: (sessionId: string, intent?: WindowIntent) => void;
  close: (sessionId: string) => void;
  focus: (sessionId: string) => void;
  minimize: (sessionId: string) => void;
  restore: (sessionId: string) => void;
  isOpen: (sessionId: string) => boolean;
  // Bring a popped-out (separate OS window) session back into the main app as
  // a floating window. No-op if the session isn't currently popped out.
  recallPopout: (sessionId: string) => void;
  // Bring a popped-out session's separate OS window to the front, leaving it
  // popped out. No-op if the session isn't currently popped out.
  focusPopout: (sessionId: string) => void;
  // Group-level (used by SessionWindow internals)
  closeGroup: (groupId: string) => void;
  minimizeGroup: (groupId: string) => void;
  restoreGroup: (groupId: string) => void;
  setGroupGeometry: (groupId: string, geom: WindowGeom) => void;
  // Dock the group to a content-area edge (geometry = half the content area,
  // app content reflows around it) or release it (null). One group per edge.
  setGroupDock: (groupId: string, edge: DockEdge | null) => void;
  setSplitSizes: (groupId: string, path: Path, sizes: number[]) => void;
  setActiveTab: (groupId: string, sessionId: string) => void;
  applyLayoutPreset: (groupId: string, preset: LayoutPreset) => void;
  reorderTab: (groupId: string, sessionId: string, newIndex: number) => void;
  // Tab drag interaction
  beginTabDrag: (groupId: string, sessionId: string, fromPath: Path, e: React.MouseEvent) => void;
  // Dock an entire single-stack group into another group.
  dockGroup: (srcGroupId: string, dstGroupId: string, dstPath: Path, side: DockSide) => void;
  // Pop the group out as a separate OS window (window.open). Main hands the
  // group to a popout via the BroadcastChannel bus and removes it from its
  // own rendered set. No-op for split-root groups in Phase 1.
  //
  // `opts.atScreenX/Y` positions the new OS window at those absolute screen
  // coordinates (chrome-offset applied) — used by drag-out so the popout
  // appears under the user's cursor. Omitted → near the source window.
  popOutGroup: (groupId: string, opts?: { atScreenX?: number; atScreenY?: number }) => void;
  // Spawn a fresh session (raw shell by default, or the shell / AI CLI picked
  // in the new-tab menu) and either add it as a tab to the specified group's
  // stack (when `targetGroupId` resolves to a visible main-owned group) or
  // open it as a new floating window. Used by the "+" button next to tabs and
  // by the Ctrl/Cmd+T global shortcut. Returns the new session's id.
  createNewTab: (targetGroupId: string | null, targetPath?: Path, kind?: NewTabKind) => Promise<string>;
  // Inject text into a specific session's terminal without stealing focus.
  sendToSession: (sessionId: string, text: string) => void;
  // Currently-open terminals (main-owned groups), topmost first, with a
  // display label. Used to populate a "send to which terminal?" list.
  listOpenTerminals: () => { sessionId: string; label: string }[];
  // Open a new CLI terminal holding the text as its pending initial prompt
  // (Send/Skip banner — nothing executes until the user confirms).
  sendToNewTerminal: (text: string, title?: string) => Promise<void>;
}

const SessionWindowsContext = createContext<SessionWindowsAPI | null>(null);

// Separate, frequently-changing context for per-session window placement. Kept
// apart from the (stable, memoized) API context so consumers that only need to
// trigger actions don't re-render on every geometry/minimize change.
const SessionWindowStateContext = createContext<Record<string, WindowState>>({});

// sessionId → id of the group (window) it lives in, so the session list can
// cluster rows that share a window.
const SessionWindowGroupContext = createContext<Record<string, string>>({});

export function useSessionWindows(): SessionWindowsAPI {
  const ctx = useContext(SessionWindowsContext);
  if (!ctx) throw new Error('useSessionWindows must be used within SessionWindowsHost');
  return ctx;
}

// Map of sessionId → current window placement. Empty object outside a host.
export function useSessionWindowStates(): Record<string, WindowState> {
  return useContext(SessionWindowStateContext);
}

// Map of sessionId → owning group id. Empty object outside a host.
export function useSessionWindowGroups(): Record<string, string> {
  return useContext(SessionWindowGroupContext);
}

// Variant that returns null when there is no host above (e.g. inside a
// popout OS window, which renders StackView directly without a host).
export function useSessionWindowsOptional(): SessionWindowsAPI | null {
  return useContext(SessionWindowsContext);
}

interface HostProps {
  projectId: string;
  sessions: Session[];
  sendMessage: (event: object) => void;
  subscribeBinary: (sessionId: string, cb: (payload: Uint8Array) => void) => () => void;
  onEvent: (cb: (event: WsEvent) => void) => () => void;
  // Propagate a freshly created session to ProjectDetail's sessions state
  // (mirrors SessionList's onAddSession). Required for the "+" / Ctrl+T
  // flow — without it, the new sessionId would appear in a tab but the
  // sessions array wouldn't know about it and the pane would render empty.
  onAddSession?: (session: Session) => void;
  children: ReactNode;
}

const DEFAULT_W = 720;
const DEFAULT_H = 460;
const MIN_W = 320;
const MIN_H = 200;
const CASCADE_STEP = 30;
const CASCADE_BASE_X = 80;
const CASCADE_BASE_Y = 80;
const TITLEBAR_VISIBLE = 80;
const CHROME_HEIGHT = 28;

// Repair persisted geometry so a corrupt entry (collapsed to 0×0, NaN) can't
// load as an invisible-but-clickable wrapper that steals pointer events from
// the page underneath. Defensive against schema drift and bugs in interrupted
// drag/resize gestures. Not clamped to the viewport: SessionWindow fits the
// drawing to it, and clamping here would save a layout squeezed by a window
// that merely opened smaller this time.
function sanitizeGeom(g: WindowGeom): WindowGeom {
  return {
    x: Number.isFinite(g.x) ? g.x : CASCADE_BASE_X,
    y: Number.isFinite(g.y) ? g.y : CASCADE_BASE_Y,
    w: Number.isFinite(g.w) && g.w >= MIN_W ? g.w : DEFAULT_W,
    h: Number.isFinite(g.h) && g.h >= MIN_H ? g.h : DEFAULT_H,
  };
}
// Pixels of mousemove from drag start that count as "intent to tear" — any
// further and the tab pops out of the docked group as a floating window.
const TAB_DETACH_THRESHOLD = 12;
// Screen-coord distance the cursor must travel outside the main window's
// bounds (after an eager-detach has happened) before the floating group
// is promoted to a separate OS window via popOutGroup.
const TAB_TEAR_OUT_THRESHOLD = 60;

function lsKey(projectId: string) {
  return `sessionGroups:${projectId}`;
}

interface PersistShape {
  groups: OpenGroup[];
  zCounter: number;
  // Snapshot of session.title indexed by session id, captured at the moment
  // we persisted. Needed because the global dock tray reads minimized
  // groups across all projects without loading each project's sessions
  // list, so it has no other way to render real labels.
  titles?: Record<string, string>;
  // Snapshot of session.project_id, same consumer as `titles`: cross-project
  // adoption stores a group's record under whichever project was open at the
  // time, so the record's storage key alone misattributes the workspace —
  // the dock tray needs this to color chips by the session's real workspace.
  sessionProjects?: Record<string, string>;
}

function readPersisted(projectId: string): PersistShape | null {
  try {
    const raw = localStorage.getItem(lsKey(projectId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.groups) && typeof parsed?.zCounter === 'number') {
      return parsed as PersistShape;
    }
  } catch { /* ignore */ }
  return null;
}

function writePersisted(projectId: string, data: PersistShape): void {
  try { localStorage.setItem(lsKey(projectId), JSON.stringify(data)); }
  catch { /* quota etc. */ }
}

// Remove a group from ANOTHER project's persisted snapshot. Used when a
// popped-out group from project A re-docks while the user is viewing project
// B: B's host adopts the group, and A's stale entry must go or it would
// resurrect there as a duplicate (double render + double PTY subscribe) on
// the next visit. Direct cross-project localStorage writes follow the same
// pattern GlobalSessionDockTray already uses.
function removePersistedGroup(projectId: string, groupId: string): void {
  const p = readPersisted(projectId);
  if (!p || !p.groups.some(g => g.id === groupId)) return;
  writePersisted(projectId, { ...p, groups: p.groups.filter(g => g.id !== groupId) });
  window.dispatchEvent(new CustomEvent('session-windows:changed'));
}

// Same, for a popout's group-update when its project isn't mounted: without
// this the origin snapshot keeps tabs the popout already moved elsewhere,
// and the tray resurrects them as a second chip once the popout dies.
function patchPersistedGroup(projectId: string, groupId: string, patch: Partial<OpenGroup>): void {
  const p = readPersisted(projectId);
  if (!p || !p.groups.some(g => g.id === groupId)) return;
  writePersisted(projectId, { ...p, groups: p.groups.map(g => g.id === groupId ? { ...g, ...patch } : g) });
  window.dispatchEvent(new CustomEvent('session-windows:changed'));
}

function cascadeGeom(existingCount: number): WindowGeom {
  const i = existingCount % 8;
  return {
    x: CASCADE_BASE_X + i * CASCADE_STEP,
    y: CASCADE_BASE_Y + i * CASCADE_STEP,
    w: DEFAULT_W,
    h: DEFAULT_H,
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function genId(): string {
  return `g_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`;
}

function findGroupBySessionId(groups: OpenGroup[], sessionId: string): OpenGroup | null {
  for (const g of groups) {
    if (findStackContaining(g.root, sessionId)) return g;
  }
  return null;
}

// A session docked into another project's window (and maybe popped out from
// there) is recorded only in THAT project's snapshot, so this host's groups
// never see it.
function findElsewhere(projectId: string, sessionId: string): { projectId: string; groupId: string; owner: string } | null {
  const prefix = lsKey('');
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(prefix) || key === lsKey(projectId)) continue;
      const otherProjectId = key.slice(prefix.length);
      const g = readPersisted(otherProjectId)?.groups.find(x => !!findStackContaining(x.root, sessionId));
      if (g) return { projectId: otherProjectId, groupId: g.id, owner: g.ownerWindowId || MAIN_WINDOW_ID };
    }
  } catch { /* localStorage blocked */ }
  return null;
}

// Drop one session from another project's snapshot (its group goes too once
// empty), so opening it here moves it instead of leaving a second copy there.
function removePersistedSession(projectId: string, sessionId: string): void {
  const p = readPersisted(projectId);
  if (!p) return;
  const groups = p.groups.flatMap((g) => {
    if (!findStackContaining(g.root, sessionId)) return [g];
    const root = removeTab(g.root, sessionId);
    return root ? [{ ...g, root }] : [];
  });
  writePersisted(projectId, { ...p, groups });
  window.dispatchEvent(new CustomEvent('session-windows:changed'));
}

export default function SessionWindowsHost({
  projectId,
  sessions,
  sendMessage,
  subscribeBinary,
  onEvent,
  onAddSession,
  children,
}: HostProps) {
  const { t } = useI18n();
  const { warning: toastWarning } = useToast();
  const { confirm } = useDialog();
  const { sendNotification } = useNotification();
  // Read persisted state synchronously on the very first render. Previously
  // we left `groups` empty until a separate hydrate effect could run after
  // `sessions` arrived, but the persist effect (below) fires on the same
  // first commit and wrote the empty `[]` to localStorage before hydrate
  // got a chance — wiping out the very state we were about to restore.
  // The host is keyed by projectId in ProjectDetail so this initializer
  // runs exactly once per project visit (no cross-project state bleed).
  // Restored tabs are demoted to 'open'/nonce 0 (replay-only) so they don't
  // re-spawn a PTY they never owned; invalid session ids stay in the tree
  // briefly and are removed by the prune effect once `sessions` loads —
  // StackView already renders `null` for missing sessions in the interim.
  const [initialState] = useState<{ groups: OpenGroup[]; zCounter: number }>(() => {
    const p = readPersisted(projectId);
    if (!p) return { groups: [], zCounter: 0 };
    const restored: OpenGroup[] = p.groups.map(g => {
      const ids = allSessionIds(g.root);
      const idsSet = new Set(ids);
      const colors: Record<string, string> = {};
      for (const k of Object.keys(g.colors || {})) {
        if (idsSet.has(k)) colors[k] = g.colors[k];
      }
      const intents: Record<string, { intent: WindowIntent; nonce: number }> = {};
      for (const id of ids) {
        intents[id] = { intent: 'open', nonce: 0 };
        if (!colors[id]) colors[id] = assignColor(Object.values(colors));
      }
      // Clamp persisted geometry so an interrupted drag/resize or schema
      // drift can't restore the group off-screen or with NaN dims that
      // render as an invisible click-trap over the page.
      const safeGeom = sanitizeGeom({ x: g.x, y: g.y, w: g.w, h: g.h });
      // Pre-popout entries have no ownerWindowId — coerce to 'main'. Popout-
      // owned entries keep their owner so a refresh of main doesn't snatch
      // back a group that a popout window still holds; the liveness check
      // below reclaims it after HEARTBEAT_TIMEOUT_MS of silence.
      const ownerWindowId = g.ownerWindowId || MAIN_WINDOW_ID;
      // Windows the last project exit minimized come back open; ones the user
      // minimized stay chips.
      const minimized = !!g.minimized && !g.autoMinimized;
      return { ...g, ...safeGeom, colors, intents, minimized, autoMinimized: undefined, ownerWindowId };
    });
    // Seed liveness tracker: if a popout was alive at the moment main
    // refreshed (or we navigated to another project and back), we have no
    // entry in alivePopoutsRef yet, so the sweep would never time it out.
    // Seeding with `now` gives each owner a HEARTBEAT_TIMEOUT_MS grace
    // window during which the popout must beat at least once to keep its
    // ownership claim; otherwise we reclaim. Both the orphan-popout-crash
    // and cross-project remount cases are covered by the same seed.
    // (alivePopoutsRef itself is declared below; this initializer can't
    // touch it directly. We push these into a separate one-shot effect.)
    // Self-heal a snapshot that already holds a session twice.
    return { groups: dedupeGroups(restored), zCounter: p.zCounter || restored.length };
  });
  const [groups, setGroups] = useState<OpenGroup[]>(initialState.groups);
  const zCounterRef = useRef<number>(initialState.zCounter);
  const groupsRef = useRef<OpenGroup[]>(groups);
  groupsRef.current = groups;
  const sessionsRef = useRef<Session[]>(sessions);
  sessionsRef.current = sessions;
  const [dragState, setDragState] = useState<DragState | null>(null);
  const dragStateRef = useRef<DragState | null>(null);
  dragStateRef.current = dragState;
  // Sessions docked in from OTHER projects, resolved by id. Declared here
  // (above the persist effect that lists it as a dep); the lookup that fills
  // it lives in the "Foreign / missing session resolution" section below.
  const [foreignSessions, setForeignSessions] = useState<Record<string, Session>>({});
  const foreignSessionsRef = useRef(foreignSessions);
  foreignSessionsRef.current = foreignSessions;

  // Persist on every change. Also snapshot session titles (so the global
  // dock tray can render real labels for chips from other projects without
  // having to load those projects' sessions), then notify the tray to
  // re-read (the `storage` event doesn't fire on same-tab writes).
  useEffect(() => {
    const titles: Record<string, string> = {};
    // Ids that resolve neither from the own-project list (still loading) nor
    // from foreign lookups (pending) keep their previously persisted project
    // mapping instead of dropping it, so a mount/navigation blip can't wipe
    // the tray's chip colors. `foreignSessions` is a dep (not read via ref)
    // because adopted sessions resolve asynchronously AFTER the groups
    // change that inserted them — without a re-persist on resolve, the
    // mapping would stay incomplete until some unrelated group update.
    const prevProjects = readPersisted(projectId)?.sessionProjects ?? {};
    const sessionProjects: Record<string, string> = {};
    for (const g of groups) {
      for (const sid of allSessionIds(g.root)) {
        const s = sessions.find(x => x.id === sid) || foreignSessions[sid];
        if (s?.title) titles[sid] = s.title;
        const pid = s?.project_id || prevProjects[sid];
        if (pid) sessionProjects[sid] = pid;
      }
    }
    writePersisted(projectId, { groups, zCounter: zCounterRef.current, titles, sessionProjects });
    window.dispatchEvent(new CustomEvent('session-windows:changed'));
  }, [projectId, groups, sessions, foreignSessions]);

  // Auto-minimize on host unmount (project navigation / workspace switch).
  // The host is keyed by projectId in ProjectDetail, so leaving the project
  // tears this down. Without this hook, groups that were visible at the
  // moment of navigation persist as `minimized:false` in localStorage —
  // GlobalSessionDockTray only renders chips for `minimized:true`, so the
  // user loses any handle to the session until they navigate back. Flip
  // every main-owned group to minimized in the persisted snapshot before
  // unmount so each becomes a chip in the global tray. They are tagged
  // `autoMinimized` so the next visit reopens them (see the initializer above).
  // Popout-owned groups are left alone: a separate OS window is still
  // rendering them, and writing them as minimized would make the chip
  // compete with that live window.
  useEffect(() => {
    return () => {
      const current = groupsRef.current;
      if (current.length === 0) return;
      let changed = false;
      const next = current.map(g => {
        const owner = g.ownerWindowId || MAIN_WINDOW_ID;
        if (owner !== MAIN_WINDOW_ID || g.minimized) return g;
        changed = true;
        return { ...g, minimized: true, autoMinimized: true };
      });
      if (!changed) return;
      const titles: Record<string, string> = {};
      const prevProjects = readPersisted(projectId)?.sessionProjects ?? {};
      const sessionProjects: Record<string, string> = {};
      for (const g of next) {
        for (const sid of allSessionIds(g.root)) {
          const s = sessionsRef.current.find(x => x.id === sid) || foreignSessionsRef.current[sid];
          if (s?.title) titles[sid] = s.title;
          const pid = s?.project_id || prevProjects[sid];
          if (pid) sessionProjects[sid] = pid;
        }
      }
      writePersisted(projectId, { groups: next, zCounter: zCounterRef.current, titles, sessionProjects });
      window.dispatchEvent(new CustomEvent('session-windows:changed'));
    };
  }, [projectId]);

  // ── Docked-group reflow ──────────────────────────────────────────────────
  // Write the docked extents as --dock-inset-* CSS variables on :root;
  // Layout's <main> consumes them as margins so the app content reflows
  // around docked terminals instead of being covered. Cleared on unmount
  // (project navigation) so no stale inset survives the host.
  useEffect(() => {
    const style = document.documentElement.style;
    const inset = { left: 0, right: 0, top: 0, bottom: 0 };
    for (const g of groups) {
      if (!g.dock || g.minimized || (g.ownerWindowId || MAIN_WINDOW_ID) !== MAIN_WINDOW_ID) continue;
      if (g.dock === 'left') inset.left = Math.max(inset.left, g.x + g.w - contentAreaLeft());
      else if (g.dock === 'right') inset.right = Math.max(inset.right, window.innerWidth - g.x);
      else if (g.dock === 'top') inset.top = Math.max(inset.top, g.y + g.h);
      else inset.bottom = Math.max(inset.bottom, window.innerHeight - g.y);
    }
    for (const edge of ['left', 'right', 'top', 'bottom'] as const) {
      style.setProperty(`--dock-inset-${edge}`, `${Math.max(0, Math.round(inset[edge]))}px`);
    }
    return () => {
      for (const edge of ['left', 'right', 'top', 'bottom'] as const) {
        style.removeProperty(`--dock-inset-${edge}`);
      }
    };
  }, [groups]);

  // Keep docked groups glued to their content-area edge when the viewport or
  // the sidebar width changes (SessionWindow's own resize handler only
  // re-clamps free-floating x/y and skips docked groups). The ResizeObserver
  // on <main> catches sidebar expand/collapse, which fires no window resize.
  // Runs once on mount to fix persisted docked geometry after a viewport
  // change. Convergent: dock geometry depends only on the viewport and the
  // sidebar edge, never on <main>'s own (inset-shifted) box.
  useEffect(() => {
    const recompute = () => {
      const vpW = window.innerWidth;
      const vpH = window.innerHeight;
      const contentLeft = contentAreaLeft();
      setGroups((prev) => {
        let changed = false;
        const next = prev.map(g => {
          if (!g.dock) return g;
          const size = g.dock === 'left' || g.dock === 'right' ? g.w : g.h;
          const geom = dockEdgeGeom(g.dock, size, vpW, vpH, contentLeft);
          if (geom.x === g.x && geom.y === g.y && geom.w === g.w && geom.h === g.h) return g;
          changed = true;
          return { ...g, ...geom };
        });
        return changed ? next : prev;
      });
    };
    recompute();
    const main = document.querySelector('main');
    const observer = main ? new ResizeObserver(recompute) : null;
    if (main && observer) observer.observe(main);
    window.addEventListener('resize', recompute);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', recompute);
    };
  }, []);

  // ── Foreign / missing session resolution ─────────────────────────────────
  // A group may hold sessions docked in from OTHER projects (cross-project
  // re-dock), which this project's `sessions` prop can't see. Any group
  // member missing from the own-project list is looked up by id: found →
  // foreignSessions (rendered + kept), 404 → deadIds (pruned below). Other
  // errors (network blip) resolve nothing — the id stays pending and the
  // next effect run retries — so a flaky connection can't nuke a group.
  // Guards: skip while sessions is empty (loading blip) or while it still
  // holds the previous project's data (ProjectDetail reuses the instance
  // during navigation).
  // (`foreignSessions` state itself is declared above the persist effect.)
  const [deadIds, setDeadIds] = useState<Set<string>>(() => new Set());
  const pendingLookupsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (sessions.length === 0) return;
    const ownSessions = sessions.filter(s => s.project_id === projectId);
    if (ownSessions.length === 0) return;
    const ownIds = new Set(ownSessions.map(s => s.id));
    for (const g of groups) {
      for (const id of allSessionIds(g.root)) {
        if (ownIds.has(id) || foreignSessions[id] || deadIds.has(id) || pendingLookupsRef.current.has(id)) continue;
        pendingLookupsRef.current.add(id);
        sessionsApi.getSession(id)
          .then((s) => setForeignSessions(prev => ({ ...prev, [id]: s })))
          .catch((err) => {
            if (err instanceof ApiError && err.status === 404) {
              setDeadIds(prev => new Set(prev).add(id));
            }
          })
          .finally(() => pendingLookupsRef.current.delete(id));
      }
    }
  }, [groups, sessions, projectId, foreignSessions, deadIds]);

  // Keep foreign sessions' status fresh. The WS event stream is app-global,
  // so status transitions for other projects' sessions arrive here too —
  // SessionPane needs them for its phase / auto-close behavior.
  useEffect(() => {
    const unsub = onEvent((event) => {
      if (event.type !== 'session:status-changed' || !event.sessionId) return;
      setForeignSessions((prev) => {
        const s = prev[event.sessionId as string];
        if (!s) return prev;
        const patch: Partial<Session> = { status: event.status as Session['status'] };
        if (event.worktree_path !== undefined) patch.worktree_path = event.worktree_path;
        if (event.branch_name !== undefined) patch.branch_name = event.branch_name;
        return { ...prev, [s.id]: { ...s, ...patch } };
      });
    });
    return unsub;
  }, [onEvent]);

  // Auto-prune groups when a session is confirmed deleted server-side. Ids
  // merely missing from the own-project list are NOT pruned (they may be
  // foreign-project members); only ids whose by-id lookup 404'd are removed.
  useEffect(() => {
    if (deadIds.size === 0) return;
    setGroups((prev) => {
      let changed = false;
      const next: OpenGroup[] = [];
      for (const g of prev) {
        const ids = allSessionIds(g.root);
        if (!ids.some(id => deadIds.has(id))) { next.push(g); continue; }
        changed = true;
        const keep = new Set(ids.filter(id => !deadIds.has(id)));
        const pruned = pruneInvalid(g.root, keep);
        if (!pruned) continue;
        const remaining = new Set(allSessionIds(pruned));
        const colors: Record<string, string> = {};
        for (const k of Object.keys(g.colors)) if (remaining.has(k)) colors[k] = g.colors[k];
        const intents: Record<string, { intent: WindowIntent; nonce: number }> = {};
        for (const k of Object.keys(g.intents)) if (remaining.has(k)) intents[k] = g.intents[k];
        next.push({ ...g, root: pruned, colors, intents });
      }
      return changed ? next : prev;
    });
  }, [deadIds]);

  // ── Helpers ───────────────────────────────────────────────────────────────

  const newGroup = useCallback((sessionId: string, intent: WindowIntent): OpenGroup => {
    const existingCount = groupsRef.current.length;
    const geom = cascadeGeom(existingCount);
    zCounterRef.current += 1;
    const z = zCounterRef.current;
    return {
      id: genId(),
      ...geom,
      z,
      minimized: false,
      root: makeStack([sessionId], sessionId),
      colors: { [sessionId]: assignColor([]) },
      intents: { [sessionId]: { intent, nonce: 0 } },
      ownerWindowId: MAIN_WINDOW_ID,
    };
  }, []);

  // ── Public, sessionId-keyed API ───────────────────────────────────────────

  const openOrFocusHere = useCallback((sessionId: string, intent: WindowIntent) => {
    setGroups((prev) => {
      const existing = findGroupBySessionId(prev, sessionId);
      zCounterRef.current += 1;
      const z = zCounterRef.current;
      if (existing) {
        return prev.map((g) => {
          if (g.id !== existing.id) return g;
          // Activate tab + bump z + minimize off + intent bump if upgrading
          const prevIntent = g.intents[sessionId]?.intent ?? 'open';
          const isStartIntent = intent === 'start' || intent === 'resume';
          const newIntent: WindowIntent = isStartIntent ? intent : prevIntent;
          const intentChanged = newIntent !== prevIntent || isStartIntent;
          return {
            ...g,
            z,
            minimized: false,
            root: treeSetActiveTab(g.root, sessionId),
            intents: {
              ...g.intents,
              [sessionId]: {
                intent: newIntent,
                nonce: intentChanged ? (g.intents[sessionId]?.nonce ?? 0) + 1 : (g.intents[sessionId]?.nonce ?? 0),
              },
            },
          };
        });
      }
      return [...prev, newGroup(sessionId, intent)];
    });
  }, [newGroup]);

  const openOrFocus = useCallback((sessionId: string, intent: WindowIntent = 'open') => {
    const elsewhere = findGroupBySessionId(groupsRef.current, sessionId) ? null : findElsewhere(projectId, sessionId);
    if (!elsewhere) { openOrFocusHere(sessionId, intent); return; }
    const moveHere = () => {
      removePersistedSession(elsewhere.projectId, sessionId);
      openOrFocusHere(sessionId, intent);
    };
    if (elsewhere.owner === MAIN_WINDOW_ID) { moveHere(); return; }
    // Already in a live separate window: raise it rather than open a second
    // copy here. A dead popout's stale record is moved like any other.
    void heldPopoutIds().then((held) => {
      if (!held.has(elsewhere.owner)) { moveHere(); return; }
      focusPopoutWindow(elsewhere.owner);
      busRef.current?.post({ t: 'group-focus', popoutId: elsewhere.owner, groupId: elsewhere.groupId });
    });
  }, [projectId, openOrFocusHere]);

  const focus = useCallback((sessionId: string) => {
    setGroups((prev) => {
      const target = findGroupBySessionId(prev, sessionId);
      if (!target) return prev;
      const max = prev.reduce((m, w) => (w.z > m ? w.z : m), 0);
      if (target.z === max && !target.minimized) return prev;
      zCounterRef.current += 1;
      const z = zCounterRef.current;
      return prev.map((g) => g.id === target.id ? { ...g, z, minimized: false } : g);
    });
  }, []);

  // SessionPane's auto-close only fires when status≠running, so it bypasses this confirm naturally.
  const confirmRunningStop = useCallback(async (sessionIds: string[]): Promise<boolean> => {
    const running = sessionIds
      .map(id => sessionsRef.current.find(s => s.id === id) || foreignSessionsRef.current[id])
      .filter((s): s is Session => !!s && s.status === 'running');
    if (running.length === 0) return true;
    if (!(await confirm({ message: t('session.confirmStop'), danger: true }))) return false;
    for (const s of running) {
      sessionsApi.stopSession(s.id).catch(() => { /* swallow — UI tear-down proceeds */ });
    }
    return true;
  }, [t, confirm]);

  const close = useCallback(async (sessionId: string) => {
    if (!(await confirmRunningStop([sessionId]))) return;
    setGroups((prev) => {
      const target = findGroupBySessionId(prev, sessionId);
      if (!target) return prev;
      const newRoot = removeTab(target.root, sessionId);
      if (!newRoot) return prev.filter(g => g.id !== target.id);
      const remaining = new Set(allSessionIds(newRoot));
      const colors = { ...target.colors };
      delete colors[sessionId];
      const intents = { ...target.intents };
      delete intents[sessionId];
      return prev.map(g => g.id === target.id ? { ...g, root: newRoot, colors, intents } : g);
    });
  }, [confirmRunningStop]);

  const minimize = useCallback((sessionId: string) => {
    setGroups((prev) => {
      const target = findGroupBySessionId(prev, sessionId);
      if (!target) return prev;
      return prev.map(g => g.id === target.id ? { ...g, minimized: true } : g);
    });
  }, []);

  const restore = useCallback((sessionId: string) => {
    setGroups((prev) => {
      const target = findGroupBySessionId(prev, sessionId);
      if (!target) return prev;
      zCounterRef.current += 1;
      const z = zCounterRef.current;
      return prev.map(g => g.id === target.id ? { ...g, minimized: false, z } : g);
    });
  }, []);

  const isOpen = useCallback((sessionId: string) => !!findGroupBySessionId(groupsRef.current, sessionId), []);

  // ── Group-level API ──────────────────────────────────────────────────────

  const closeGroup = useCallback(async (groupId: string) => {
    const group = groupsRef.current.find(g => g.id === groupId);
    if (group && !(await confirmRunningStop(allSessionIds(group.root)))) return;
    setGroups((prev) => prev.filter(g => g.id !== groupId));
  }, [confirmRunningStop]);

  const minimizeGroup = useCallback((groupId: string) => {
    setGroups((prev) => prev.map(g => g.id === groupId ? { ...g, minimized: true } : g));
  }, []);

  // GlobalSessionDockTray dispatches these when a chip is clicked / closed.
  // Same-project chips route through these events so confirmRunningStop /
  // z-ordering go through the canonical paths. Cross-project chips don't
  // reach here — the tray modifies the other project's localStorage directly
  // and the destination host picks up the change on next mount.
  useEffect(() => {
    const onRestoreEvent = (e: Event) => {
      const detail = (e as CustomEvent).detail as { projectId?: string; groupId?: string; sessionId?: string } | undefined;
      if (!detail?.projectId || !detail.groupId) return;
      if (detail.projectId !== projectId) return;
      setGroups((prev) => {
        const target = prev.find(g => g.id === detail.groupId);
        if (!target) return prev;
        zCounterRef.current += 1;
        const z = zCounterRef.current;
        return prev.map(g => g.id === detail.groupId
          ? { ...g, minimized: false, z, root: detail.sessionId ? treeSetActiveTab(g.root, detail.sessionId) : g.root }
          : g);
      });
    };
    const onCloseEvent = async (e: Event) => {
      const detail = (e as CustomEvent).detail as { projectId?: string; groupId?: string } | undefined;
      if (!detail?.projectId || !detail.groupId) return;
      if (detail.projectId !== projectId) return;
      const group = groupsRef.current.find(g => g.id === detail.groupId);
      if (group && !(await confirmRunningStop(allSessionIds(group.root)))) return;
      // If a separate OS window owns this group, tell it to stop and close so
      // we don't leave an orphaned popout running its terminals.
      const owner = group?.ownerWindowId || MAIN_WINDOW_ID;
      if (owner !== MAIN_WINDOW_ID) {
        alivePopoutsRef.current.delete(owner);
        handoffCacheRef.current.delete(detail.groupId);
        busRef.current?.post({ t: 'group-reclaimed', popoutId: owner, groupIds: [detail.groupId], reason: 'late-return' });
      }
      setGroups((prev) => prev.filter(g => g.id !== detail.groupId));
    };
    window.addEventListener('session-windows:restore', onRestoreEvent);
    window.addEventListener('session-windows:close', onCloseEvent);
    return () => {
      window.removeEventListener('session-windows:restore', onRestoreEvent);
      window.removeEventListener('session-windows:close', onCloseEvent);
    };
  }, [projectId, confirmRunningStop]);

  // Cross-project restore handoff: tray writes `pendingSessionRestore` to
  // sessionStorage then navigates; the destination host (this one, after
  // remount via key={projectId}) picks it up here on mount and un-minimizes
  // the requested group. Mismatched projectIds are ignored so the intent
  // survives an accidental wrong-project mount.
  useEffect(() => {
    const raw = sessionStorage.getItem('pendingSessionRestore');
    if (!raw) return;
    try {
      const intent = JSON.parse(raw) as { projectId?: string; groupId?: string; sessionId?: string };
      if (intent.projectId !== projectId || !intent.groupId) return;
      sessionStorage.removeItem('pendingSessionRestore');
      setGroups((prev) => {
        const target = prev.find(g => g.id === intent.groupId);
        if (!target) return prev;
        zCounterRef.current += 1;
        const z = zCounterRef.current;
        return prev.map(g => g.id === intent.groupId
          ? { ...g, minimized: false, z, root: intent.sessionId ? treeSetActiveTab(g.root, intent.sessionId) : g.root }
          : g);
      });
    } catch { /* ignore malformed intent */ }
  }, [projectId]);

  const restoreGroup = useCallback((groupId: string) => {
    setGroups((prev) => {
      const target = prev.find(g => g.id === groupId);
      if (!target) return prev;
      zCounterRef.current += 1;
      const z = zCounterRef.current;
      return prev.map(g => g.id === groupId ? { ...g, minimized: false, z } : g);
    });
  }, []);

  const setGroupGeometry = useCallback((groupId: string, geom: WindowGeom) => {
    setGroups((prev) => prev.map(g => g.id === groupId ? { ...g, ...geom } : g));
  }, []);

  const setGroupDock = useCallback((groupId: string, edge: DockEdge | null) => {
    setGroups((prev) => prev.map(g => {
      if (g.id === groupId) {
        if (!edge) return g.dock ? { ...g, dock: undefined } : g;
        const geom = viewportZoneToGeom(edge, window.innerWidth, window.innerHeight, contentAreaLeft());
        return { ...g, ...geom, dock: edge };
      }
      // One dock per edge: docking a new group releases the previous holder
      // (it stays where it is as a plain floating window).
      if (edge && g.dock === edge) return { ...g, dock: undefined };
      return g;
    }));
  }, []);

  const setSplitSizes = useCallback((groupId: string, path: Path, sizes: number[]) => {
    setGroups((prev) => prev.map(g => g.id === groupId ? { ...g, root: treeSetSplitSizes(g.root, path, sizes) } : g));
  }, []);

  const setActiveTab = useCallback((groupId: string, sessionId: string) => {
    setGroups((prev) => prev.map(g => g.id === groupId ? { ...g, root: treeSetActiveTab(g.root, sessionId) } : g));
  }, []);

  const applyLayoutPreset = useCallback((groupId: string, preset: LayoutPreset) => {
    setGroups((prev) => prev.map((g) =>
      g.id === groupId ? { ...g, root: treeApplyLayoutPreset(g.root, preset) } : g,
    ));
  }, []);

  const reorderTab = useCallback((groupId: string, sessionId: string, newIndex: number) => {
    setGroups((prev) => prev.map(g => g.id === groupId ? { ...g, root: treeReorderTab(g.root, sessionId, newIndex) } : g));
  }, []);

  // ── Tab drag (dock / detach) ─────────────────────────────────────────────
  //
  // Chrome-tab-tearing model: while the cursor stays inside the source group's
  // rect the tab sits in place and we render dock previews over sibling stacks.
  // The instant the cursor leaves the source rect we eagerly tear the tab
  // into a new floating group at the cursor; subsequent mousemoves drag that
  // window. On release, if a dock zone is hovered we re-dock; otherwise the
  // floating window stays where the cursor ended.
  const beginTabDrag = useCallback((groupId: string, sessionId: string, fromPath: Path, e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const startGroup = groupsRef.current.find(g => g.id === groupId);
    if (!startGroup) return;
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;

    // Closure flag: id of the floating group once we've torn the tab off,
    // null while still attached to the source. Captured by onMove/onUp.
    let detachedId: string | null = null;

    setDragState({
      groupId, sessionId, fromPath,
      startX, startY,
      mouseX: startX, mouseY: startY,
      hoveredGroupId: null, hoveredPath: null, hoveredRect: null, zone: null,
      viewportZone: null,
    });

    const performEagerDetach = (mouseX: number, mouseY: number) => {
      const newId = genId();
      detachedId = newId;
      const vpW = window.innerWidth;
      const vpH = window.innerHeight;
      const newGeom: WindowGeom = {
        x: clamp(mouseX - 60, -DEFAULT_W + TITLEBAR_VISIBLE, vpW - TITLEBAR_VISIBLE),
        y: clamp(mouseY - 12, 0, vpH - CHROME_HEIGHT),
        w: DEFAULT_W,
        h: DEFAULT_H,
      };
      setGroups((prev) => {
        const src = prev.find(g => g.id === groupId);
        if (!src) return prev;
        const srcRoot = removeTab(src.root, sessionId);
        const srcColor = src.colors[sessionId] || assignColor([]);
        const srcIntent = src.intents[sessionId] ?? { intent: 'open' as WindowIntent, nonce: 0 };
        zCounterRef.current += 1;
        const z = zCounterRef.current;
        const detached: OpenGroup = {
          id: newId,
          ...newGeom,
          z,
          minimized: false,
          root: makeStack([sessionId], sessionId),
          colors: { [sessionId]: srcColor },
          intents: { [sessionId]: srcIntent },
          ownerWindowId: MAIN_WINDOW_ID,
        };
        const next: OpenGroup[] = [];
        for (const g of prev) {
          if (g.id === groupId) {
            if (srcRoot) {
              const remaining = new Set(allSessionIds(srcRoot));
              const colors: Record<string, string> = {};
              for (const k of Object.keys(g.colors)) if (remaining.has(k)) colors[k] = g.colors[k];
              const intents: Record<string, { intent: WindowIntent; nonce: number }> = {};
              for (const k of Object.keys(g.intents)) if (remaining.has(k)) intents[k] = g.intents[k];
              next.push({ ...g, root: simplify(srcRoot), colors, intents });
            }
            // else drop the empty origin group
          } else {
            next.push(g);
          }
        }
        next.push(detached);
        return next;
      });
    };

    // Once the floating group has been promoted to an OS window we stop
    // sliding it and detach the gesture — the OS owns the window now.
    let tornOut = false;

    const isCursorOutsideMainWindow = (ev: MouseEvent): boolean => {
      const winL = window.screenX;
      const winT = window.screenY;
      const winR = winL + window.outerWidth;
      const winB = winT + window.outerHeight;
      return (
        ev.screenX < winL - TAB_TEAR_OUT_THRESHOLD ||
        ev.screenX > winR + TAB_TEAR_OUT_THRESHOLD ||
        ev.screenY < winT - TAB_TEAR_OUT_THRESHOLD ||
        ev.screenY > winB + TAB_TEAR_OUT_THRESHOLD
      );
    };

    const onMove = (ev: MouseEvent) => {
      if (tornOut) return;
      const cur = dragStateRef.current;
      if (!cur) return;

      if (!detachedId) {
        const movedDist = Math.hypot(ev.clientX - startX, ev.clientY - startY);
        if (movedDist >= TAB_DETACH_THRESHOLD) performEagerDetach(ev.clientX, ev.clientY);
      } else {
        // Slide the floating window with the cursor.
        const vpW = window.innerWidth;
        const vpH = window.innerHeight;
        const newX = clamp(ev.clientX - 60, -(DEFAULT_W - TITLEBAR_VISIBLE), vpW - TITLEBAR_VISIBLE);
        const newY = clamp(ev.clientY - 12, 0, vpH - CHROME_HEIGHT);
        setGroups((prev) => prev.map(g => g.id === detachedId ? { ...g, x: newX, y: newY } : g));
      }

      // Tear-out → OS window: only meaningful once detached (we need an id
      // to hand off). The check is screen-coord-based and multi-monitor
      // tolerant (negative values intentionally not clamped). Bail out of
      // the gesture cleanly: detach listeners, clear hover state, and call
      // popOutGroup which performs the handoff + window.open.
      //
      // Race guard: performEagerDetach above schedules a React state update
      // that may not have flushed yet on the next mousemove tick, so
      // groupsRef wouldn't see the detached group and popOutGroup would
      // no-op. Skip this iteration in that case — the next move will retry
      // (a few ms later) once React has committed.
      if (
        detachedId &&
        isCursorOutsideMainWindow(ev) &&
        groupsRef.current.some(g => g.id === detachedId)
      ) {
        const popFn = popOutGroupRef.current;
        if (popFn) {
          tornOut = true;
          const idToPop = detachedId;
          detachListeners();
          setDragState(null);
          popFn(idToPop, { atScreenX: ev.screenX, atScreenY: ev.screenY });
          return;
        }
      }

      // Hit-test for a dock target. `elementsFromPoint` (plural) walks the
      // z-stack so we can skip our own floating window and still see groups
      // beneath it. Skip same-stack pre-detach and self-group post-detach.
      let hoveredGroupId: string | null = null;
      let hoveredPath: Path | null = null;
      let hoveredRect: DockTargetRect | null = null;
      let zone: DockSide | null = null;
      const els = document.elementsFromPoint(ev.clientX, ev.clientY) as HTMLElement[];
      for (const node of els) {
        const cand = node.closest('[data-group-id][data-stack-path]') as HTMLElement | null;
        if (!cand) continue;
        const gid = cand.dataset.groupId || '';
        const pathStr = cand.dataset.stackPath || '';
        const isSelf = detachedId
          ? gid === detachedId
          : gid === cur.groupId && pathStr === cur.fromPath.join('.');
        if (isSelf) continue;
        const path = pathStr === '' ? [] : pathStr.split('.').map(Number);
        const r = cand.getBoundingClientRect();
        hoveredGroupId = gid;
        hoveredPath = path;
        hoveredRect = { x: r.left, y: r.top, w: r.width, h: r.height };
        zone = detectDockZone(ev.clientX, ev.clientY, hoveredRect);
        break;
      }
      // Viewport guide: only meaningful once detached (the drop acts on the
      // floating group), and suppressed while a dock zone is live so only
      // one target UI is active at a time (dock > guide).
      const viewportZone = zone || !detachedId
        ? null
        : detectViewportZone(ev.clientX, ev.clientY, window.innerWidth, window.innerHeight);
      setDragState({
        ...cur,
        mouseX: ev.clientX, mouseY: ev.clientY,
        hoveredGroupId, hoveredPath, hoveredRect, zone,
        viewportZone,
      });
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
    // Abort: cancel the gesture cleanly when interrupted (alt-tab, tab
    // hide, Escape) before mouseup reaches us. If the tab has already
    // been torn into a floating group, leave it where it is; if not yet
    // detached, the tab simply stays in its original stack.
    const onAbort = () => {
      detachListeners();
      setDragState(null);
    };
    const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape') onAbort(); };
    const onVis = () => { if (document.hidden) onAbort(); };

    const onUp = (ev: MouseEvent) => {
      detachListeners();
      const cur = dragStateRef.current;
      setDragState(null);
      if (!cur) return;

      if (cur.hoveredGroupId && cur.hoveredPath && cur.zone) {
        // Dock into another stack. After eager detach the source is the
        // floating group; pre-detach (cursor never left the source rect) it
        // is still the origin group.
        const srcId = detachedId || cur.groupId;
        applyDock(srcId, cur.sessionId, cur.hoveredGroupId, cur.hoveredPath, cur.zone);
        return;
      }
      // Viewport-guide drop: pop the detached floating group out as a
      // separate OS window, or snap it to a viewport half / content-area
      // max. Same race guard as tear-out: the eager-detach state update may
      // not have flushed yet, in which case popOutGroup would no-op — skip
      // and the group simply stays floating at the cursor.
      const vz = cur.viewportZone;
      if (vz && detachedId && groupsRef.current.some(g => g.id === detachedId)) {
        const idToDrop = detachedId;
        if (vz === 'popout') {
          popOutGroupRef.current?.(idToDrop, { atScreenX: ev.screenX, atScreenY: ev.screenY });
        } else if (vz === 'max') {
          const geom = viewportZoneToGeom(vz, window.innerWidth, window.innerHeight, contentAreaLeft());
          setGroups(prev => prev.map(g => g.id === idToDrop ? { ...g, x: geom.x, y: geom.y, w: geom.w, h: geom.h } : g));
        } else {
          // Edge zones dock: geometry + dock flag, app content reflows.
          setGroupDock(idToDrop, vz);
        }
        return;
      }
      // No dock target. If detached, the floating group is already at the
      // cursor (geometry committed during drag). If not detached, the user
      // never left the source rect — treat as a click and do nothing
      // (active-tab swap already happened on mousedown).
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onAbort);
    window.addEventListener('keydown', onKey);
    document.addEventListener('visibilitychange', onVis);
  }, []);

  const applyDock = useCallback((srcGroupId: string, srcSessionId: string, dstGroupId: string, dstPath: Path, side: DockSide) => {
    setGroups((prev) => {
      const src = prev.find(g => g.id === srcGroupId);
      const dst = prev.find(g => g.id === dstGroupId);
      if (!src || !dst) return prev;

      // Same-group dock: src and dst share one tree. Removing the tab can
      // collapse a sibling split, which would invalidate dstPath — so anchor
      // on a sibling tab in the destination stack and recompute the path
      // after removal.
      if (srcGroupId === dstGroupId) {
        const dstNode = getNode(src.root, dstPath);
        if (!dstNode || dstNode.kind !== 'stack') return prev;
        const anchor = dstNode.tabs.find(t => t !== srcSessionId);
        if (!anchor) return prev;
        const afterRemove = removeTab(src.root, srcSessionId);
        if (!afterRemove) return prev;
        const newDstPath = findStackContaining(afterRemove, anchor);
        if (!newDstPath) return prev;
        let newRoot: LayoutNode;
        if (side === 'center') {
          newRoot = insertIntoStack(afterRemove, newDstPath, srcSessionId);
        } else {
          newRoot = insertAtSide(afterRemove, newDstPath, side, makeStack([srcSessionId]));
        }
        newRoot = treeSetActiveTab(newRoot, srcSessionId);
        return prev.map(g => {
          if (g.id !== srcGroupId) return g;
          zCounterRef.current += 1;
          return { ...g, root: newRoot, z: zCounterRef.current, minimized: false };
        });
      }

      // Cross-group dock: remove from src tree, insert into dst tree.
      const srcRoot = removeTab(src.root, srcSessionId);
      const srcColor = src.colors[srcSessionId];
      const srcIntent = src.intents[srcSessionId] ?? { intent: 'open' as WindowIntent, nonce: 0 };
      let dstRoot: LayoutNode;
      if (side === 'center') {
        dstRoot = insertIntoStack(dst.root, dstPath, srcSessionId);
      } else {
        const newStack = makeStack([srcSessionId]);
        dstRoot = insertAtSide(dst.root, dstPath, side, newStack);
      }
      dstRoot = treeSetActiveTab(dstRoot, srcSessionId);
      const dstColors = { ...dst.colors };
      if (!dstColors[srcSessionId]) dstColors[srcSessionId] = srcColor || assignColor(Object.values(dstColors));
      const dstIntents = { ...dst.intents, [srcSessionId]: srcIntent };
      const next: OpenGroup[] = [];
      for (const g of prev) {
        if (g.id === srcGroupId) {
          if (srcRoot) {
            const remaining = new Set(allSessionIds(srcRoot));
            const colors: Record<string, string> = {};
            for (const k of Object.keys(g.colors)) if (remaining.has(k)) colors[k] = g.colors[k];
            const intents: Record<string, { intent: WindowIntent; nonce: number }> = {};
            for (const k of Object.keys(g.intents)) if (remaining.has(k)) intents[k] = g.intents[k];
            next.push({ ...g, root: srcRoot, colors, intents });
          }
          // else drop the empty group
        } else if (g.id === dstGroupId) {
          zCounterRef.current += 1;
          next.push({ ...g, root: dstRoot, colors: dstColors, intents: dstIntents, z: zCounterRef.current, minimized: false });
        } else {
          next.push(g);
        }
      }
      return next;
    });
  }, []);

// Move an entire single-stack group into another group at the given side.
  // For `center` the source's tabs are appended to the destination stack;
  // for `left|right|top|bottom` the source's stack is wrapped alongside the
  // destination's path in a new split. The source group is dropped after.
  // Source groups whose root is itself a split are not supported by this
  // path (chrome-drag dock is exposed only on single-stack groups).
  const dockGroup = useCallback((srcGroupId: string, dstGroupId: string, dstPath: Path, side: DockSide) => {
    setGroups((prev) => {
      if (srcGroupId === dstGroupId) return prev;
      const src = prev.find(g => g.id === srcGroupId);
      const dst = prev.find(g => g.id === dstGroupId);
      if (!src || !dst) return prev;
      if (src.root.kind !== 'stack') return prev;
      const srcStack = src.root;
      let newDstRoot: LayoutNode;
      if (side === 'center') {
        newDstRoot = srcStack.tabs.reduce<LayoutNode>(
          (root, sid) => insertIntoStack(root, dstPath, sid),
          dst.root,
        );
      } else {
        newDstRoot = insertAtSide(dst.root, dstPath, side, srcStack);
      }
      newDstRoot = treeSetActiveTab(newDstRoot, srcStack.activeTab);
      const dstColors = { ...dst.colors, ...src.colors };
      const dstIntents = { ...dst.intents, ...src.intents };
      const next: OpenGroup[] = [];
      for (const g of prev) {
        if (g.id === srcGroupId) continue;
        if (g.id === dstGroupId) {
          zCounterRef.current += 1;
          next.push({ ...g, root: newDstRoot, colors: dstColors, intents: dstIntents, z: zCounterRef.current, minimized: false });
        } else {
          next.push(g);
        }
      }
      return next;
    });
  }, []);

  // ── Popout (OS-window) integration ───────────────────────────────────────
  //
  // Main holds a project-scoped BroadcastChannel. When the user clicks
  // "Pop out" on a single-stack group, main:
  //   1. assigns a fresh popoutId and writes it to the group's ownerWindowId
  //      (filter side-effect: main no longer renders the group)
  //   2. broadcasts a `group-handoff` with the full OpenGroup payload
  //   3. window.open(/popout/...) — the new BrowserWindow / browser tab
  //      mounts PopoutPage which posts `hello` on mount; if the handoff
  //      already arrived first, fine; if not, our hello handler re-emits.
  //
  // Heartbeat: popouts beat every HEARTBEAT_MS. Main tracks last-seen and
  // reclaims (resets ownerWindowId to 'main') after HEARTBEAT_TIMEOUT_MS.
  // This handles popout crash, user closing without clicking Re-dock, and
  // the case where main refreshes (rehydrates ownership=popout_x) while
  // the popout is gone.
  const busRef = useRef<ReturnType<typeof openBus> | null>(null);
  const alivePopoutsRef = useRef<Map<string, number>>(new Map());
  // Cross-window drag-dock receiver: overlay + insertion target for a tab
  // dragged over from a popout OS window (see popoutBus dock-* protocol).
  const [remoteDock, setRemoteDock] = useState<{ rect: DockTargetRect; zone: DockSide | null; path: Path; groupId: string } | null>(null);
  const remoteDockRef = useRef(remoteDock);
  remoteDockRef.current = remoteDock;
  const remoteDockClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Last focus time, reported in probe results so the sender can prefer the
  // most recently focused (≈ topmost) window when several overlap the cursor.
  const focusAtRef = useRef(typeof document !== 'undefined' && document.hasFocus() ? Date.now() : 0);
  // Whether this OS window has focus — a state change in the topmost pane
  // only counts as "seen" while the user is actually looking at this window.
  const [winFocused, setWinFocused] = useState(() => typeof document !== 'undefined' && document.hasFocus());
  useEffect(() => {
    const onFocus = () => { focusAtRef.current = Date.now(); setWinFocused(true); };
    const onBlur = () => setWinFocused(false);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    // Keep the screen→client offset fresh from real mouse events so a
    // cross-window dock-probe from a popout hit-tests at the right spot here.
    const stopTrack = startViewportTracking();
    return () => {
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
      stopTrack();
      if (remoteDockClearTimerRef.current) clearTimeout(remoteDockClearTimerRef.current);
    };
  }, []);
  // Cache of full OpenGroup payloads keyed by groupId, so we can answer a
  // popout's `hello` after we've already removed the group from React state.
  const handoffCacheRef = useRef<Map<string, OpenGroup>>(new Map());
  // Forward reference to popOutGroup so beginTabDrag (defined earlier) can
  // invoke it for tab-tear-out → OS-window without restructuring the file.
  // Assigned below right after popOutGroup is defined.
  const popOutGroupRef = useRef<((groupId: string, opts?: { atScreenX?: number; atScreenY?: number }) => void) | null>(null);

  const popOutGroup = useCallback((groupId: string, opts?: { atScreenX?: number; atScreenY?: number }) => {
    const group = groupsRef.current.find(g => g.id === groupId);
    if (!group) return;
    // Both single-stack and split-root groups can pop out: PopoutPage renders
    // the full layout tree (LayoutNodeView for splits), and the handoff/return
    // protocol carries the whole OpenGroup so the layout round-trips intact.
    const popoutId = newPopoutId();
    // Docked groups pop out undocked — the OS window has no content to reflow
    // and a stale flag would re-dock the group on return.
    const handoffPayload: OpenGroup = { ...group, ownerWindowId: popoutId, dock: undefined };
    handoffCacheRef.current.set(groupId, handoffPayload);
    alivePopoutsRef.current.set(popoutId, Date.now());
    setGroups((prev) => prev.map(g => g.id === groupId ? { ...g, ownerWindowId: popoutId, dock: undefined } : g));
    busRef.current?.post({ t: 'group-handoff', to: popoutId, groupId, group: handoffPayload });
    // Position the new OS window. Drag-out path supplies cursor screen
    // coords so the popout opens under the user's pointer with a small
    // chrome offset. Button-click path falls back to the source window's
    // position in screen space. Negative values are clamped to 0 because
    // window.open rejects negative left/top on most platforms.
    const cursorMode = opts && (typeof opts.atScreenX === 'number' || typeof opts.atScreenY === 'number');
    const left = cursorMode
      ? Math.max(0, (opts?.atScreenX ?? window.screenX + group.x) - 40)
      : Math.max(0, window.screenX + group.x);
    const top = cursorMode
      ? Math.max(0, (opts?.atScreenY ?? window.screenY + group.y) - 12)
      : Math.max(0, window.screenY + group.y);
    const feat = [
      'popup',
      `width=${Math.max(400, group.w)}`,
      `height=${Math.max(300, group.h + 40)}`,
      `left=${left}`,
      `top=${top}`,
    ].join(',');
    const url = `/popout/${encodeURIComponent(projectId)}/${encodeURIComponent(groupId)}?wid=${encodeURIComponent(popoutId)}`;
    const w = window.open(url, '_blank', feat);
    if (!w) {
      // Popup blocked. Roll back ownership so the group reappears in main.
      handoffCacheRef.current.delete(groupId);
      alivePopoutsRef.current.delete(popoutId);
      setGroups((prev) => prev.map(g => g.id === groupId ? { ...g, ownerWindowId: MAIN_WINDOW_ID } : g));
      toastWarning(t('session.popout.blocked'));
      return;
    }
    // Keep the proxy so a later user click in main (dock chip) can raise the
    // popout via proxy.focus() — the popout can't raise itself on the web.
    registerPopoutWindow(popoutId, w);
  }, [projectId, t, toastWarning]);
  // Keep the forward ref pointed at the latest popOutGroup callback so
  // beginTabDrag (defined earlier) can invoke it for tear-out → OS window.
  popOutGroupRef.current = popOutGroup;

  // Bring a popped-out group back into the main window. Ask its owning popout
  // to return (it replies with group-return → the bus handler restores it as a
  // floating window). A fallback timer force-reclaims if the popout is dead or
  // too slow to answer, so the action always succeeds from the user's view.
  const recallGroup = useCallback((groupId: string) => {
    const g = groupsRef.current.find(x => x.id === groupId);
    if (!g) return;
    const owner = g.ownerWindowId || MAIN_WINDOW_ID;
    if (owner === MAIN_WINDOW_ID) {
      // Already in main — just un-minimize and raise it.
      restoreGroup(groupId);
      return;
    }
    busRef.current?.post({ t: 'group-recall', popoutId: owner, groupId });
    setTimeout(() => {
      const cur = groupsRef.current.find(x => x.id === groupId);
      if (!cur || (cur.ownerWindowId || MAIN_WINDOW_ID) === MAIN_WINDOW_ID) return; // popout already returned it
      // Popout never answered — reclaim like the heartbeat sweep does so the
      // (possibly still-alive) popout stops rendering before we re-show here.
      alivePopoutsRef.current.delete(owner);
      handoffCacheRef.current.delete(groupId);
      busRef.current?.post({ t: 'group-reclaimed', popoutId: owner, groupIds: [groupId], reason: 'late-return' });
      zCounterRef.current += 1;
      const z = zCounterRef.current;
      setGroups(prev => prev.map(x => x.id === groupId ? { ...x, ownerWindowId: MAIN_WINDOW_ID, minimized: false, z } : x));
    }, 1500);
  }, [restoreGroup]);

  const recallPopout = useCallback((sessionId: string) => {
    const g = findGroupBySessionId(groupsRef.current, sessionId);
    if (g) recallGroup(g.id);
  }, [recallGroup]);

  // Raise a popped-out session's OS window without recalling it. Same two
  // channels as the dock tray's popped chip (GlobalSessionDockTray.handleRestore).
  const focusPopout = useCallback((sessionId: string) => {
    const g = findGroupBySessionId(groupsRef.current, sessionId);
    const owner = g?.ownerWindowId;
    if (!g || !owner || owner === MAIN_WINDOW_ID) return;
    focusPopoutWindow(owner);
    busRef.current?.post({ t: 'group-focus', popoutId: owner, groupId: g.id });
  }, []);

  // Cross-window recall: GlobalSessionDockTray dispatches this for same-project
  // popped chips; cross-project ones route through pendingSessionRecall below.
  useEffect(() => {
    const onRecall = (e: Event) => {
      const detail = (e as CustomEvent).detail as { projectId?: string; groupId?: string } | undefined;
      if (!detail?.projectId || !detail.groupId || detail.projectId !== projectId) return;
      recallGroup(detail.groupId);
    };
    window.addEventListener('session-windows:recall', onRecall);
    return () => window.removeEventListener('session-windows:recall', onRecall);
  }, [projectId, recallGroup]);

  // Cross-project recall handoff: tray stashes the intent then navigates here;
  // we pick it up after mount (the bus is open by now) and recall.
  useEffect(() => {
    const raw = sessionStorage.getItem('pendingSessionRecall');
    if (!raw) return;
    try {
      const intent = JSON.parse(raw) as { projectId?: string; groupId?: string };
      if (intent.projectId !== projectId || !intent.groupId) return;
      sessionStorage.removeItem('pendingSessionRecall');
      // Defer past this mount's other effects so the popout bus (opened in a
      // separate effect) is live before recallGroup posts group-recall.
      const gid = intent.groupId;
      setTimeout(() => recallGroup(gid), 0);
    } catch { /* ignore malformed intent */ }
  }, [projectId, recallGroup]);

  // Resolve the path of the first stack in DFS order. Used by Ctrl/Cmd+T
  // when adding a raw-shell tab to a group whose root may be a split — we
  // pick the leftmost/topmost stack as a sensible default target.
  const firstStackPath = useCallback((node: LayoutNode): Path => {
    if (node.kind === 'stack') return [];
    return [0, ...firstStackPath(node.children[0])];
  }, []);

  // Attach a freshly-created session as a tab in the target group's stack
  // (when it resolves to a visible main-owned group) or open it as a new
  // floating window. Intent 'start' triggers auto-start in SessionPane.
  const openSessionTab = useCallback((sessionId: string, targetGroupId: string | null, targetPath?: Path) => {
    const target = targetGroupId
      ? groupsRef.current.find(g => g.id === targetGroupId)
      : null;
    const targetIsMainOwned = target && (target.ownerWindowId || MAIN_WINDOW_ID) === MAIN_WINDOW_ID;

    if (!target || !targetIsMainOwned) {
      // No host group to attach to (or popout owns it) — spawn a new
      // floating window.
      openOrFocus(sessionId, 'start');
      return;
    }

    // Insert into the target stack. Falls back to the first stack in DFS
    // order when no path is supplied (Ctrl/Cmd+T path) or the supplied
    // path doesn't resolve to a stack (defensive).
    const resolvedPath = (() => {
      if (targetPath) {
        const node = getNode(target.root, targetPath);
        if (node && node.kind === 'stack') return targetPath;
      }
      return firstStackPath(target.root);
    })();

    zCounterRef.current += 1;
    const z = zCounterRef.current;
    setGroups((prev) => prev.map(g => {
      if (g.id !== target.id) return g;
      const newRoot = treeSetActiveTab(insertIntoStack(g.root, resolvedPath, sessionId), sessionId);
      return {
        ...g,
        root: newRoot,
        z,
        minimized: false,
        colors: { ...g.colors, [sessionId]: assignColor(Object.values(g.colors)) },
        intents: { ...g.intents, [sessionId]: { intent: 'start' as WindowIntent, nonce: 0 } },
      };
    }));
  }, [openOrFocus, firstStackPath]);

  const createNewTab = useCallback(async (
    targetGroupId: string | null,
    targetPath?: Path,
    kind: NewTabKind = { cliTool: 'raw-shell', label: 'Shell' },
  ) => {
    // Title needs to be unique-ish so the sidebar / session list doesn't
    // show a wall of identical "Shell" rows. Time-of-day is enough.
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const ss = String(now.getSeconds()).padStart(2, '0');
    const session = await sessionsApi.createSession(projectId, {
      title: `${kind.label} ${hh}:${mm}:${ss}`,
      cli_tool: kind.cliTool,
      shell: kind.shell,
      use_worktree: false,
      memory_inject_mode: 'none',
    });
    onAddSession?.(session);
    openSessionTab(session.id, targetGroupId, targetPath);
    return session.id;
  }, [projectId, onAddSession, openSessionTab]);

  // Bus subscription: handle messages from popout children. Lives in the
  // host so we can mutate the React `groups` state directly. Survives the
  // host's lifetime and is torn down on unmount.
  useEffect(() => {
    const bus = openBus();
    busRef.current = bus;
    const onMsg = (msg: BusMessage) => {
      if (msg.t === 'hello') {
        // A popout has mounted and is asking for its group. Look up in cache
        // (we keep the payload after handoff for exactly this re-ask).
        const cached = handoffCacheRef.current.get(msg.groupId);
        if (cached && cached.ownerWindowId === msg.from) {
          bus.post({ t: 'group-handoff', to: msg.from, groupId: msg.groupId, group: cached });
        } else {
          // Maybe the popout just relaunched after main refreshed — find the
          // current group in React state by id and resend.
          const live = groupsRef.current.find(g => g.id === msg.groupId);
          if (live && live.ownerWindowId === msg.from) {
            bus.post({ t: 'group-handoff', to: msg.from, groupId: msg.groupId, group: live });
          }
        }
      } else if (msg.t === 'group-return' || msg.t === 'bye') {
        // Popout returned ownership. Re-render in main. For group-return we
        // accept the popout's latest payload (active tab, geometry changes
        // they may have made). For `bye` without a payload we keep whatever
        // we have but flip the owner back to main.
        if (msg.t === 'group-return') {
          const payload = msg.group as OpenGroup | undefined;
          if (payload && payload.id === msg.groupId) {
            handoffCacheRef.current.delete(msg.groupId);
            alivePopoutsRef.current.delete(msg.from);
            // Cross-project re-dock: the bus is app-global, so a popout from
            // another project lands here when its project isn't mounted.
            // Adopt the group into THIS workspace (the window the user is
            // actually looking at — also how terminals from different
            // projects get docked together) and scrub the origin project's
            // persisted entry so it can't resurrect there as a duplicate.
            if (msg.projectId && msg.projectId !== projectId) {
              removePersistedGroup(msg.projectId, msg.groupId);
            }
            setGroups((prev) => {
              // Replace main's (never rendered) popout-owned copy, or append if
              // it's gone. Appended LAST so a session that already sits in a
              // main-owned group — e.g. the popout docked it over but missed
              // the ack and kept its tab — stays where the user dropped it
              // and is pruned from the returned payload instead.
              const restored: OpenGroup = { ...payload, ownerWindowId: MAIN_WINDOW_ID, dock: undefined };
              return dedupeGroups([...prev.filter(g => g.id !== msg.groupId), restored]);
            });
          }
        } else {
          alivePopoutsRef.current.delete(msg.from);
          setGroups((prev) => prev.map(g =>
            g.ownerWindowId === msg.from ? { ...g, ownerWindowId: MAIN_WINDOW_ID } : g,
          ));
        }
      } else if (msg.t === 'group-close') {
        // Popout closed the group entirely (e.g. user closed the tab inside
        // the popout). Drop it from main as well.
        handoffCacheRef.current.delete(msg.groupId);
        // Origin project not mounted → the group lives only in its snapshot.
        if (msg.projectId && msg.projectId !== projectId) removePersistedGroup(msg.projectId, msg.groupId);
        setGroups((prev) => prev.filter(g => g.id !== msg.groupId));
      } else if (msg.t === 'heartbeat') {
        // Mark popout alive. ownedGroupIds is informational; the popoutId is
        // the key for liveness.
        alivePopoutsRef.current.set(msg.from, Date.now());
      } else if (msg.t === 'group-update') {
        // Popout edited the group locally (active tab, geometry). Mirror the
        // patch into main's persisted state so a cold reload preserves it.
        const patch = msg.patch as Partial<OpenGroup>;
        if (msg.projectId && msg.projectId !== projectId) patchPersistedGroup(msg.projectId, msg.groupId, patch);
        setGroups((prev) => prev.map(g => g.id === msg.groupId ? { ...g, ...patch } : g));
      } else if (msg.t === 'dock-probe') {
        // A popout is dragging a tab across OS windows — report whether the
        // cursor sits over one of our floating stacks and preview the zone.
        if (document.visibilityState !== 'visible') return;
        const p = screenToClient(msg.x, msg.y);
        const hit = isClientPointInWindow(p) ? hitTestStackAt(p.x, p.y) : null;
        if (hit) {
          const prev = remoteDockRef.current;
          if (!prev || prev.zone !== hit.zone || prev.groupId !== hit.groupId || prev.path.join('.') !== hit.path.join('.')) {
            setRemoteDock({ rect: hit.rect, zone: hit.zone, path: hit.path, groupId: hit.groupId });
          }
          if (remoteDockClearTimerRef.current) clearTimeout(remoteDockClearTimerRef.current);
          remoteDockClearTimerRef.current = setTimeout(() => setRemoteDock(null), 800);
          // Hit rect in screen DIPs so the dragged window can mirror the diamond.
          const z = pageZoom();
          bus.post({
            t: 'dock-probe-result', from: MAIN_WINDOW_ID, to: msg.from, hit: true, focusAt: focusAtRef.current,
            rect: { ...clientToScreen(hit.rect.x, hit.rect.y), w: hit.rect.w * z, h: hit.rect.h * z },
            zone: hit.zone,
          });
        } else {
          if (remoteDockRef.current) setRemoteDock(null);
          bus.post({ t: 'dock-probe-result', from: MAIN_WINDOW_ID, to: msg.from, hit: false, focusAt: focusAtRef.current });
        }
      } else if (msg.t === 'dock-end') {
        setRemoteDock(null);
      } else if (msg.t === 'dock-commit' && msg.to === MAIN_WINDOW_ID) {
        // Adopt the dragged session(s) into the committed stack. Recompute the
        // target at the commit coords; fall back to the last probed hover.
        const p = screenToClient(msg.x, msg.y);
        const hit = isClientPointInWindow(p) ? hitTestStackAt(p.x, p.y) : null;
        const target = (hit && hit.zone) ? hit : (remoteDockRef.current?.zone ? remoteDockRef.current : null);
        let accepted = false;
        const ids = msg.sessions.map(s => s.id);
        // Reject only when a session is already open in a MAIN-OWNED group —
        // that would double-subscribe the same PTY binary stream. A session
        // handed over from a popout is still tracked here as ownerWindowId=its
        // popout (we keep the popped-out group in `groups` but never render it),
        // so checking all groups would wrongly reject every popout→main dock.
        const mainOwned = groupsRef.current.filter(
          (g) => (g.ownerWindowId || MAIN_WINDOW_ID) === MAIN_WINDOW_ID,
        );
        if (target && target.zone && !ids.some(id => findGroupBySessionId(mainOwned, id))) {
          const dst = groupsRef.current.find(g => g.id === target.groupId);
          const node = dst ? getNode(dst.root, target.path) : null;
          if (dst && node && node.kind === 'stack') {
            accepted = true;
            const zone = target.zone;
            const path = target.path;
            zCounterRef.current += 1;
            const z = zCounterRef.current;
            setGroups(prev => prev.map(g => {
              if (g.id !== dst.id) return g;
              const root = insertSessionsAt(g.root, path, zone, ids, msg.activeId);
              const colors = { ...g.colors };
              const intents = { ...g.intents };
              for (const s of msg.sessions) {
                if (!colors[s.id]) colors[s.id] = s.color || assignColor(Object.values(colors));
                intents[s.id] = (s.intentInfo as { intent: WindowIntent; nonce: number } | undefined)
                  ?? { intent: 'open' as WindowIntent, nonce: 0 };
              }
              return { ...g, root, colors, intents, z, minimized: false };
            }));
            // Cross-project sessions resolve through the foreign-session
            // lookup (groups change retriggers it); same-project ids render
            // straight from the sessions prop.
          }
        }
        setRemoteDock(null);
        bus.post({ t: 'dock-commit-ack', from: MAIN_WINDOW_ID, to: msg.from, commitId: msg.commitId, accepted });
      }
    };
    const unsub = bus.subscribe(onMsg);
    return () => {
      unsub();
      bus.close();
      busRef.current = null;
    };
  }, [projectId]);

  // One-shot seed for liveness tracking on mount. Covers two cases:
  // (1) main refreshed while a popout was alive — persisted state still
  //     names the popoutId as owner but alivePopoutsRef is empty.
  // (2) cross-project navigation: this host unmounts/remounts with a new
  //     projectId, same persisted shape.
  // Without seeding, the sweep would never time these out and orphaned
  // groups would be invisible forever in main. Seeding with `now` starts
  // the HEARTBEAT_TIMEOUT_MS grace clock — popouts that are actually alive
  // will beat at least once before the deadline.
  useEffect(() => {
    const now = Date.now();
    for (const g of initialState.groups) {
      if (g.ownerWindowId && g.ownerWindowId !== MAIN_WINDOW_ID) {
        alivePopoutsRef.current.set(g.ownerWindowId, now);
      }
    }
    // Intentionally one-shot: subsequent renders' groups updates come from
    // popOutGroup / bus messages which manage alivePopoutsRef themselves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Liveness sweep: reclaim popouts that haven't beaten in HEARTBEAT_TIMEOUT_MS.
  // Runs every HEARTBEAT_MS. Also a grace period for the very-first popout
  // mount: we seed last-seen=now in popOutGroup before opening the window.
  useEffect(() => {
    const tick = async () => {
      const now = Date.now();
      const candidates: string[] = [];
      for (const [pid, last] of alivePopoutsRef.current.entries()) {
        if (now - last > HEARTBEAT_TIMEOUT_MS) candidates.push(pid);
      }
      if (candidates.length === 0) return;
      // A missed heartbeat may just be Chromium intensive throttling (a popout
      // backgrounded >5min beats only ~once/min). Confirm death via Web Locks,
      // which throttling does not affect: any candidate still holding its lock
      // is alive — refresh its clock and spare it from reclaim.
      const held = await heldPopoutIds();
      const dead = candidates.filter((pid) => {
        if (held.has(pid)) {
          alivePopoutsRef.current.set(pid, now);
          return false;
        }
        return true;
      });
      if (dead.length === 0) return;
      for (const pid of dead) alivePopoutsRef.current.delete(pid);
      // Clear cached handoff payloads for groups whose owner just died.
      // The cache is keyed by groupId, so we have to scan; small N (≤ open
      // popouts in this project), runs at most every HEARTBEAT_MS.
      const deadSet = new Set(dead);
      for (const g of groupsRef.current) {
        if (g.ownerWindowId && deadSet.has(g.ownerWindowId)) {
          handoffCacheRef.current.delete(g.id);
        }
      }
      // Notify each (potentially) still-running popout that we've reclaimed
      // its groups so it tears down its xterm subscription and closes
      // before the reclaim makes those groups visible in main again. Without
      // this the popout keeps rendering its cached group state and both
      // windows subscribe to the same session binary stream, which makes
      // term.write() fire twice per frame and corrupts the cursor.
      // Heartbeat timeout doesn't mean the popout is necessarily dead — it
      // may just be background-throttled or briefly unresponsive.
      for (const pid of dead) {
        const reclaimedGroupIds = groupsRef.current
          .filter(g => g.ownerWindowId === pid)
          .map(g => g.id);
        if (reclaimedGroupIds.length > 0) {
          busRef.current?.post({
            t: 'group-reclaimed',
            popoutId: pid,
            groupIds: reclaimedGroupIds,
            reason: 'heartbeat-timeout',
          });
        }
      }
      setGroups((prev) => prev.map(g =>
        g.ownerWindowId && dead.includes(g.ownerWindowId)
          ? { ...g, ownerWindowId: MAIN_WINDOW_ID }
          : g,
      ));
    };
    const timer = setInterval(() => { void tick(); }, HEARTBEAT_MS);
    return () => clearInterval(timer);
  }, []);

  // Inject text into a specific session's terminal without stealing focus.
  const sendToSession = useCallback((sessionId: string, text: string) => {
    sendMessage({ type: 'session:terminal-input', sessionId, input: text });
  }, [sendMessage]);

  // Currently-open terminals in main-owned groups, topmost (highest z) first.
  const listOpenTerminals = useCallback((): { sessionId: string; label: string }[] => {
    const ordered = groupsRef.current
      .filter(g => (g.ownerWindowId || MAIN_WINDOW_ID) === MAIN_WINDOW_ID)
      .slice()
      .sort((a, b) => b.z - a.z);
    const out: { sessionId: string; label: string }[] = [];
    for (const g of ordered) {
      for (const sid of allSessionIds(g.root)) {
        const label = sessionsRef.current.find(s => s.id === sid)?.title
          || foreignSessionsRef.current[sid]?.title || sid;
        out.push({ sessionId: sid, label });
      }
    }
    return out;
  }, []);

  // New CLI session with the text held as its initial prompt (session
  // description). cli_tool omitted → project default CLI. On start the
  // prompt is held for the Send/Skip banner in SessionPane, so nothing
  // executes until the user confirms. No worktree: the injected doc paths
  // are project-root-relative.
  const sendToNewTerminal = useCallback(async (text: string, title?: string) => {
    const visible = groupsRef.current.filter(g =>
      !g.minimized && (g.ownerWindowId || MAIN_WINDOW_ID) === MAIN_WINDOW_ID,
    );
    const topmost = visible.reduce<OpenGroup | null>(
      (acc, g) => (acc && acc.z >= g.z ? acc : g),
      null,
    );
    const session = await sessionsApi.createSession(projectId, {
      title: title || '',
      description: text,
      use_worktree: false,
      memory_inject_mode: 'none',
    });
    onAddSession?.(session);
    openSessionTab(session.id, topmost?.id ?? null);
  }, [projectId, onAddSession, openSessionTab]);

  const api = useMemo<SessionWindowsAPI>(() => ({
    openOrFocus, close, focus, minimize, restore, isOpen, recallPopout, focusPopout,
    closeGroup, minimizeGroup, restoreGroup, setGroupGeometry, setGroupDock,
    setSplitSizes, setActiveTab, applyLayoutPreset, reorderTab,
    beginTabDrag, dockGroup, popOutGroup, createNewTab,
    sendToSession, listOpenTerminals, sendToNewTerminal,
  }), [openOrFocus, close, focus, minimize, restore, isOpen, recallPopout, focusPopout,
       closeGroup, minimizeGroup, restoreGroup, setGroupGeometry, setGroupDock,
       setSplitSizes, setActiveTab, applyLayoutPreset, reorderTab, beginTabDrag, dockGroup, popOutGroup, createNewTab,
       sendToSession, listOpenTerminals, sendToNewTerminal]);

  // Per-session placement, derived from the live groups. Drives the session
  // list badges + actions; recomputed on every groups change.
  const windowStates = useMemo<Record<string, WindowState>>(() => {
    const m: Record<string, WindowState> = {};
    for (const g of groups) {
      const owner = g.ownerWindowId || MAIN_WINDOW_ID;
      const state: WindowState = owner !== MAIN_WINDOW_ID ? 'popped' : g.minimized ? 'minimized' : 'floating';
      for (const sid of allSessionIds(g.root)) m[sid] = state;
    }
    return m;
  }, [groups]);

  const windowGroups = useMemo<Record<string, string>>(() => {
    const m: Record<string, string> = {};
    for (const g of groups) {
      for (const sid of allSessionIds(g.root)) m[sid] = g.id;
    }
    return m;
  }, [groups]);

  // Global Ctrl+T / Cmd+T → new raw-shell tab in the topmost main-owned
  // visible group, or a new floating window when none exists. preventDefault
  // so the browser / Electron doesn't open a real new tab. Single-key combo
  // (no shift / alt / opposite mod) to avoid stomping on other shortcuts.
  // The matching xterm customKeyEventHandler swallows the same combo so the
  // PTY doesn't also receive ^T while the terminal has focus.
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform);
      const mod = isMac ? ev.metaKey : ev.ctrlKey;
      const otherMod = isMac ? ev.ctrlKey : ev.metaKey;
      if (!mod || otherMod || ev.altKey || ev.shiftKey) return;
      if (ev.key.toLowerCase() !== 't') return;
      ev.preventDefault();
      const visible = groupsRef.current.filter(g =>
        !g.minimized && (g.ownerWindowId || MAIN_WINDOW_ID) === MAIN_WINDOW_ID,
      );
      const topmost = visible.reduce<OpenGroup | null>(
        (acc, g) => (acc && acc.z >= g.z ? acc : g),
        null,
      );
      createNewTab(topmost?.id ?? null).catch(() => { /* swallow — user-visible error surfaced via toast layer if any */ });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [createNewTab]);

  const sessionsById = useMemo(() => {
    const map = new Map<string, Session>();
    // Foreign first so an own-project entry wins if an id somehow appears in
    // both (e.g. a just-created session briefly resolved through the by-id
    // lookup before the project list refreshed).
    for (const s of Object.values(foreignSessions)) map.set(s.id, s);
    for (const s of sessions) map.set(s.id, s);
    return map;
  }, [sessions, foreignSessions]);

  // Minimized chips are now rendered by GlobalSessionDockTray at the App
  // level so they stay visible across workspace switches. This host only
  // renders the visible (non-minimized) floating windows for its project,
  // and only those it owns — popout-owned groups are rendered by their
  // respective OS child window via PopoutPage.
  const visibleGroups = groups.filter(g =>
    !g.minimized && (g.ownerWindowId || MAIN_WINDOW_ID) === MAIN_WINDOW_ID,
  );
  // The topmost (= highest z) visible group is treated as the "active" window.
  // Used purely as a visual hint so the user can tell which floating terminal
  // their next keystroke will land in.
  const topmostGroupId = visibleGroups.reduce<{ id: string | null; z: number }>(
    (acc, g) => (g.z > acc.z ? { id: g.id, z: g.z } : acc),
    { id: null, z: -Infinity },
  ).id;

  // Agent attention: sessions "in plain sight" are the active tabs of the
  // topmost group while this window is focused; anything else that turns
  // blocked/done gets a tab badge + browser notification.
  // ponytail: every active tab of the topmost group counts as focused (which split pane has DOM focus is ignored)
  const topmostGroup = visibleGroups.find((g) => g.id === topmostGroupId);
  const focusedKey = winFocused && topmostGroup ? activeSessionIds(topmostGroup.root).join(',') : '';
  const focusedIds = useMemo(() => new Set(focusedKey ? focusedKey.split(',') : []), [focusedKey]);
  const agentStates = useAgentStates(onEvent, focusedIds, (sid, state) => {
    // Only sessions whose tab THIS window renders — minimized groups belong
    // to the dock tray, popped groups to their popout window.
    const g = findGroupBySessionId(groupsRef.current, sid);
    if (!g || g.minimized || (g.ownerWindowId || MAIN_WINDOW_ID) !== MAIN_WINDOW_ID) return;
    sendNotification(
      t(state === 'blocked' ? 'notification.sessionBlocked' : 'notification.sessionDone'),
      sessionsById.get(sid)?.title || sid,
      () => openOrFocus(sid),
    );
  });

  return (
    <SessionWindowsContext.Provider value={api}>
      <SessionWindowStateContext.Provider value={windowStates}>
      <SessionWindowGroupContext.Provider value={windowGroups}>
      <AgentStatesContext.Provider value={agentStates}>
      {children}
      {(() => {
        // Compact CSS stacking rank (1..n) from the logical z order. group.z
        // itself is a persisted ever-growing counter — passing it straight to
        // CSS eventually exceeds the overlay layers (z-tooltip = 200) and
        // portal popovers (theme picker etc.) render behind the windows.
        const zRank = new Map(
          visibleGroups.slice().sort((a, b) => a.z - b.z).map((g, i) => [g.id, i + 1]),
        );
        return visibleGroups.map((g) => {
          const neighborGeoms = visibleGroups
            .filter(v => v.id !== g.id)
            .map(({ x, y, w, h }) => ({ x, y, w, h }));
          return (
            <SessionWindow
              key={g.id}
              group={g}
              sessionsById={sessionsById}
              neighbors={neighborGeoms}
              isTopmost={g.id === topmostGroupId}
              zIndex={zRank.get(g.id) ?? 1}
              sendMessage={sendMessage}
              subscribeBinary={subscribeBinary}
              onEvent={onEvent}
            />
          );
        });
      })()}
      {/* Tab drag visual: dock overlay over hovered stack */}
      {dragState && dragState.hoveredRect && (
        <DockOverlay targetRect={dragState.hoveredRect} activeZone={dragState.zone} />
      )}
      {/* Tab drag visual: viewport guide (snap halves / max / pop out).
          Hidden while a dock zone is live, and until the drag has actually
          torn the tab off so a plain tab click doesn't flash the guide. */}
      {dragState && !dragState.zone
        && Math.hypot(dragState.mouseX - dragState.startX, dragState.mouseY - dragState.startY) >= TAB_DETACH_THRESHOLD && (
        <ViewportGuide activeZone={dragState.viewportZone} />
      )}
      {/* Cross-window drag: a popout's tab hovering over one of our stacks */}
      {remoteDock && (
        <DockOverlay targetRect={remoteDock.rect} activeZone={remoteDock.zone} />
      )}
      </AgentStatesContext.Provider>
      </SessionWindowGroupContext.Provider>
      </SessionWindowStateContext.Provider>
    </SessionWindowsContext.Provider>
  );
}
