// A single stack node: tab bar at the top + active tab content.
// All panes (one per tab) stay mounted simultaneously — only `display` is
// toggled — so PTY live output never drops when the user switches tabs.

import { useContext, useState } from 'react';
import { X, Minus, Plus, ZoomIn, ZoomOut, ExternalLink, RotateCw, Square, Columns2, Grid2X2, Maximize2, Minimize2 } from 'lucide-react';
import { useI18n } from '../../i18n';
import { CMD, CMD_FONT } from '../terminal-theme';
import SessionPane, { type PaneIntent } from './SessionPane';
import SessionThemePicker from '../SessionThemePicker';
import SessionAliasInserter from '../SessionAliasInserter';
import NewTabMenu from './NewTabMenu';
import { useSessionFontSize } from '../../hooks/useSessionFontSize';
import { AgentStatesContext } from '../../hooks/useAgentStates';
import { useSessionWindowsOptional } from '../SessionWindowsHost';
import type { LayoutPreset, LayoutStack, Path } from './groupTree';
import type { AgentState, Session } from '../../types';
import type { WsEvent } from '../../hooks/useWebSocket';

export interface StackViewProps {
  stack: LayoutStack;
  path: Path;
  groupId: string;
  // Map for O(1) session lookup
  sessionsById: Map<string, Session>;
  // Color for each session in this group
  colors: Record<string, string>;
  // Per-session intent for SessionPane (auto-start vs replay-only)
  intents: Record<string, { intent: PaneIntent; nonce: number }>;
  onTabClick: (sessionId: string) => void;
  onTabClose: (sessionId: string) => void;
  onTabMouseDown: (sessionId: string, path: Path, e: React.MouseEvent) => void;
  onTabReorder: (sessionId: string, newIndex: number) => void;
  // Called by a SessionPane when its session transitions out of running.
  onPaneAutoClose: (sessionId: string) => void;
  // Registers the stack content rect so the host can hit-test drag drops.
  registerRect: (path: Path, rect: { x: number; y: number; w: number; h: number } | null) => void;
  sendMessage: (event: object) => void;
  subscribeBinary: (sessionId: string, cb: (payload: Uint8Array) => void) => () => void;
  onEvent: (cb: (event: WsEvent) => void) => () => void;
  focusedSessionId?: string;
  groupTopmost?: boolean;
  onFocusStack?: (sessionId: string) => void;
  // When this stack is the entire group (no split anywhere), the unified
  // chrome is hidden and the stack's tab bar carries the group's
  // minimize/close buttons. Otherwise these are undefined.
  groupActions?: {
    // Absent in a plain-browser popout (no window.minimize API).
    onMinimizeGroup?: () => void;
    onCloseGroup: () => void;
    // Optional: present only in the main app window, not inside a popout
    // (a popout can't pop itself out further).
    onPopOutGroup?: () => void;
    // Optional: present only inside a popout — hand the group back to main.
    onReDockGroup?: () => void;
    onToggleMaximize?: () => void;
    isMaximized?: boolean;
    onApplyLayoutPreset?: (preset: LayoutPreset) => void;
    // Whole-window drag, started when a tab is pulled off the tab bar.
    onWindowDrag: (e: React.MouseEvent<HTMLDivElement>) => void;
  };
}

const TAB_HEIGHT = 26;
// Vertical tolerance before a tab drag leaves the tab bar.
const TAB_BAR_SLACK = 10;

export default function StackView({
  stack,
  path,
  groupId,
  sessionsById,
  colors,
  intents,
  onTabClick,
  onTabClose,
  onTabMouseDown,
  onTabReorder,
  onPaneAutoClose,
  registerRect,
  sendMessage,
  subscribeBinary,
  onEvent,
  focusedSessionId,
  groupTopmost,
  onFocusStack,
  groupActions,
}: StackViewProps) {
  const { t } = useI18n();
  const [activeFontSize, , bumpActiveFontSize] = useSessionFontSize(stack.activeTab);
  // Per-tab remount counter. Bumping a tab's value re-keys its SessionTerminal
  // so xterm.js is disposed and recreated. Server-side PTY is untouched —
  // the mount-time `session:subscribe` replays from DB chunks.
  const [remountKeys, setRemountKeys] = useState<Record<string, number>>({});
  const refreshActiveTab = () => {
    const sid = stack.activeTab;
    if (!sid) return;
    setRemountKeys((prev) => ({ ...prev, [sid]: (prev[sid] || 0) + 1 }));
  };
  // Chrome-style tab drag: while the cursor stays on the tab bar the tab is
  // reordered; leaving the bar hands the gesture to the usual drag (window
  // move for a single-stack group, tab detach/dock inside a split).
  const beginTabReorder = (sid: string, e: React.MouseEvent<HTMLDivElement>) => {
    const bar = e.currentTarget.parentElement;
    if (!bar) return;
    e.preventDefault();
    const onMove = (ev: MouseEvent) => {
      const r = bar.getBoundingClientRect();
      if (ev.clientX < r.left || ev.clientX > r.right
        || ev.clientY < r.top - TAB_BAR_SLACK || ev.clientY > r.bottom + TAB_BAR_SLACK) {
        stop();
        if (groupActions) groupActions.onWindowDrag(e);
        else onTabMouseDown(sid, path, e);
        return;
      }
      const tabEls = Array.from(bar.querySelectorAll<HTMLElement>('[data-tab-sid]'));
      let index = 0;
      for (const el of tabEls) {
        if (el.dataset.tabSid === sid) continue;
        const tr = el.getBoundingClientRect();
        if (ev.clientX > tr.left + tr.width / 2) index++;
      }
      if (tabEls[index]?.dataset.tabSid !== sid) onTabReorder(sid, index);
    };
    const stop = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', stop);
      window.removeEventListener('blur', stop);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', stop);
    window.addEventListener('blur', stop);
  };
  // Optional host context — null when StackView is rendered inside a popout
  // OS window (PopoutPage mounts StackView without a SessionWindowsHost
  // above it). In that case there is nothing to raise.
  const sessionWindows = useSessionWindowsOptional();
  // Live agent state per session (working / blocked / done) + the set of
  // sessions that changed state while out of sight and await acknowledgement.
  const { states: agentStates, attention } = useContext(AgentStatesContext);
  const isFocused = groupTopmost === undefined
    ? true
    : groupTopmost && (!focusedSessionId || focusedSessionId === stack.activeTab);
  const isDimmed = groupTopmost === true && !isFocused;
  const activeSession = sessionsById.get(stack.activeTab);
  const activeMeta = [
    [activeSession?.cli_tool, activeSession?.cli_model].filter(Boolean).join('/'),
    activeSession?.branch_name,
    activeSession?.status,
    activeSession?.total_tokens ? `${activeSession.total_tokens.toLocaleString()} tok` : '',
  ].filter(Boolean).join(' · ');

  const onPaneAreaMouseDown = (e: React.MouseEvent) => {
    // Bring the window to the front when the user clicks anywhere inside the
    // terminal viewport, but stop propagation so the group-chrome drag
    // doesn't start.
    if (e.button === 0 && stack.activeTab) {
      if (onFocusStack) onFocusStack(stack.activeTab);
      else sessionWindows?.focus(stack.activeTab);
    }
    e.stopPropagation();
  };

  // Ctrl+Tab / Ctrl+Shift+Tab handler — only meaningful for multi-tab stacks.
  // Wraps around at both ends. Undefined for single-tab so SessionTerminal
  // lets the key fall through to the PTY.
  const cycleTab = stack.tabs.length > 1
    ? (dir: 'next' | 'prev') => {
        const idx = stack.tabs.indexOf(stack.activeTab);
        if (idx < 0) return;
        const n = stack.tabs.length;
        const nextIdx = dir === 'next' ? (idx + 1) % n : (idx - 1 + n) % n;
        onTabClick(stack.tabs[nextIdx]);
      }
    : undefined;
  // Ctrl+1..9 → Nth tab. Same single-tab fall-through as cycleTab.
  const selectTab = stack.tabs.length > 1
    ? (index: number) => {
        const sid = stack.tabs[index];
        if (sid) onTabClick(sid);
      }
    : undefined;

  // Header shortcuts, bound on the stack root so only the stack holding DOM
  // focus reacts (splits / multiple windows stay independent), and they work
  // in popouts too. SessionTerminal swallows the same keys so the PTY never
  // receives them; the keydown still bubbles up to here.
  // F5 / Ctrl+Shift+R → refresh · Ctrl+Shift+A → alias inserter ·
  // Ctrl+Shift+P → theme picker (Cmd+Shift on Mac). Group-level combos
  // (O/M/X) bubble further up to SessionWindow. Note: claiming F5 means TUI
  // apps that bind it (htop, mc) can't see it while the terminal is focused.
  const onStackKeyDown = (e: React.KeyboardEvent) => {
    const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform);
    const mod = isMac ? e.metaKey : e.ctrlKey;
    const otherMod = isMac ? e.ctrlKey : e.metaKey;
    const modShift = mod && !otherMod && !e.altKey && e.shiftKey;
    const key = e.key.toLowerCase();
    const plainF5 = e.key === 'F5' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
    if (plainF5 || (modShift && key === 'r')) {
      e.preventDefault();
      refreshActiveTab();
      return;
    }
    if (!modShift || (key !== 'a' && key !== 'p')) return;
    e.preventDefault();
    // Alias inserter / theme picker manage their popovers internally —
    // toggle by clicking this stack's header button instead of threading
    // open-state props through.
    const label = key === 'a' ? 'alias-inserter' : 'terminal-theme';
    (e.currentTarget.querySelector(`[aria-label="${label}"]`) as HTMLElement | null)?.click();
  };

  return (
    <div
      onKeyDown={onStackKeyDown}
      style={{
        flex: 1,
        display: 'flex',
        flexDirection: 'column',
        background: CMD.bg,
        minWidth: 0,
        minHeight: 0,
        position: 'relative',
        overflow: 'hidden',
        opacity: isDimmed ? (groupTopmost ? 0.78 : 0.88) : 1,
        filter: isDimmed ? 'saturate(0.78)' : 'none',
        boxShadow: isFocused ? `inset 0 0 0 1px ${CMD.info}` : 'inset 0 0 0 1px transparent',
        transition: 'opacity 140ms ease-out, filter 140ms ease-out, box-shadow 140ms ease-out',
      }}
    >
      {/* Tab bar */}
      <div
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest('button')) return;
          groupActions?.onToggleMaximize?.();
        }}
        style={{
          display: 'flex',
          height: TAB_HEIGHT,
          background: isFocused ? '#323a42' : CMD.titleBg,
          borderBottom: `1px solid ${CMD.separator}`,
          flexShrink: 0,
          overflowX: 'auto',
          overflowY: 'hidden',
        }}
      >
        {stack.tabs.map((sid, tabIndex) => {
          const session = sessionsById.get(sid);
          const isActive = sid === stack.activeTab;
          const color = colors[sid] || CMD.titleText;
          const statusColor = session?.status === 'running'
            ? CMD.success
            : session?.status === 'failed'
              ? CMD.error
              : session?.status === 'completed'
                ? CMD.info
                : CMD.dim;
          // Agent state refines the process-level dot: pulsing while the
          // agent works, amber while it waits for a human. Otherwise (idle,
          // done, unknown) the process status colour already says it all.
          const agent: AgentState = agentStates[sid] ?? session?.agent_state ?? 'unknown';
          const dotColor = agent === 'working' ? CMD.info : agent === 'blocked' ? CMD.warning : statusColor;
          const needsAttention = attention.has(sid);
          const hotkey = stack.tabs.length > 1 && tabIndex < 9 ? `Ctrl+${tabIndex + 1}` : '';
          const details = [session?.status, agent !== 'unknown' ? agent : '', session?.cli_tool, session?.cli_model, session?.branch_name, hotkey]
            .filter(Boolean)
            .join(' · ');
          return (
            <div
              key={sid}
              data-tab-sid={sid}
              onMouseDown={(e) => {
                if (e.button !== 0) return;
                if (stack.tabs.length > 1) {
                  e.stopPropagation();
                  onTabClick(sid);
                  beginTabReorder(sid, e);
                  return;
                }
                if (groupActions) {
                  // Single-stack mode: don't start a tab-detach drag here.
                  // Let the mousedown bubble so the whole window drags via
                  // the wrapper's group chrome handler (which also detects
                  // dock targets). Active-tab swap still happens.
                  onTabClick(sid);
                  return;
                }
                e.stopPropagation();
                onTabClick(sid);
                onTabMouseDown(sid, path, e);
              }}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '0 6px 0 10px',
                fontFamily: CMD_FONT,
                fontSize: 11,
                color: isActive ? CMD.bright : CMD.titleText,
                background: isActive ? CMD.bg : 'transparent',
                borderRight: `1px solid ${CMD.separator}`,
                cursor: 'pointer',
                userSelect: 'none',
                whiteSpace: 'nowrap',
                maxWidth: 200,
                position: 'relative',
                // Attention badge: 2px bottom bar in the state colour until the tab is focused.
                boxShadow: needsAttention ? `inset 0 -2px 0 ${dotColor}` : undefined,
              }}
              title={`${session?.title || sid}${details ? `\n${details}` : ''}`}
            >
              <span
                aria-label={agent !== 'unknown' ? agent : (session?.status || 'unknown')}
                className={agent === 'working' ? 'workspace-dot-pulse' : undefined}
                style={{ width: 6, height: 6, borderRadius: '50%', background: dotColor, flexShrink: 0 }}
              />
              <span
                aria-hidden
                style={{
                  flexShrink: 0,
                  fontFamily: CMD_FONT,
                  fontSize: 11,
                  fontWeight: 700,
                  letterSpacing: -0.5,
                  lineHeight: 1,
                  color,
                  width: 16,
                  textAlign: 'center',
                }}
              >
                {'>_'}
              </span>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', flex: 1, color: needsAttention ? dotColor : undefined, fontWeight: needsAttention ? 600 : undefined }}>
                {session?.title || sid}
              </span>
              <button
                data-no-drag
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => { e.stopPropagation(); onTabClose(sid); }}
                aria-label="close-tab"
                title={t('group.closeTab') || 'Close tab'}
                style={{
                  background: 'transparent',
                  border: 'none',
                  color: CMD.titleText,
                  cursor: 'pointer',
                  padding: 1,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  borderRadius: 3,
                  flexShrink: 0,
                }}
              >
                <X size={12} />
              </button>
            </div>
          );
        })}
        {/* New-tab "+" button. Spawns a raw-shell session and inserts it as
            a new tab in this stack; the "▾" next to it picks another shell or
            an AI CLI. Hidden in popouts (no host context).
            Ctrl/Cmd+T triggers the same action globally via the host. */}
        {sessionWindows && (
          <>
            <button
              data-no-drag
              onMouseDown={(e) => e.stopPropagation()}
              onClick={() => { sessionWindows.createNewTab(groupId, path).catch(() => { /* swallow */ }); }}
              aria-label="new-tab"
              title={`${t('group.newTab') || 'New shell tab'} (Ctrl+T)`}
              style={{
                background: 'transparent',
                border: 'none',
                color: CMD.titleText,
                cursor: 'pointer',
                padding: '0 4px 0 8px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
                height: '100%',
              }}
            >
              <Plus size={14} />
            </button>
            <NewTabMenu onPick={(kind) => { sessionWindows.createNewTab(groupId, path, kind).catch(() => { /* swallow */ }); }} />
          </>
        )}
        {/* Spacer so group action buttons (when present) sit at the right
            and the empty area between still bubbles mousedown to the parent
            for group dragging. */}
        <div style={{ flex: 1, minWidth: 8 }} />
        {activeMeta && (
          <span
            title={activeMeta}
            style={{
              maxWidth: 260,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              color: CMD.dim,
              fontFamily: CMD_FONT,
              fontSize: 9,
              padding: '0 7px',
              flexShrink: 1,
            }}
          >
            {activeMeta}
          </span>
        )}
        <SessionAliasInserter sessionId={stack.activeTab} sendMessage={sendMessage} />
        <button
          data-no-drag
          onMouseDown={(e) => e.stopPropagation()}
          onClick={refreshActiveTab}
          aria-label="refresh-terminal"
          title={`${t('session.refresh') || 'Refresh rendering'} (F5 · Ctrl+Shift+R) — ${t('session.refresh.hint') || 'Rebuild the terminal view (PTY stays running)'}`}
          style={groupBtnStyle}
        >
          <RotateCw size={12} />
        </button>
        <button
          data-no-drag
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => bumpActiveFontSize(-1)}
          aria-label="decrease-font"
          title={`${t('session.fontDecrease') || 'Decrease font size'} (${activeFontSize}px) · Ctrl+- · Ctrl+wheel`}
          style={groupBtnStyle}
        >
          <ZoomOut size={14} />
        </button>
        <button
          data-no-drag
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => bumpActiveFontSize(+1)}
          aria-label="increase-font"
          title={`${t('session.fontIncrease') || 'Increase font size'} (${activeFontSize}px) · Ctrl+= · Ctrl+wheel`}
          style={groupBtnStyle}
        >
          <ZoomIn size={14} />
        </button>
        <SessionThemePicker sessionId={stack.activeTab} />
        {groupActions && (
          <>
            {stack.tabs.length > 1 && groupActions.onApplyLayoutPreset && (
              <>
                <button data-no-drag onMouseDown={(e) => e.stopPropagation()} onClick={() => groupActions.onApplyLayoutPreset?.('single')} aria-label="single-pane" title={t('session.layout.single')} style={groupBtnStyle}>
                  <Square size={12} />
                </button>
                <button data-no-drag onMouseDown={(e) => e.stopPropagation()} onClick={() => groupActions.onApplyLayoutPreset?.('columns')} aria-label="two-columns" title={t('session.layout.columns')} style={groupBtnStyle}>
                  <Columns2 size={14} />
                </button>
                <button data-no-drag onMouseDown={(e) => e.stopPropagation()} onClick={() => groupActions.onApplyLayoutPreset?.('grid')} aria-label="grid-layout" title={t('session.layout.grid')} style={groupBtnStyle}>
                  <Grid2X2 size={14} />
                </button>
              </>
            )}
            {groupActions.onToggleMaximize && (
              <button data-no-drag onMouseDown={(e) => e.stopPropagation()} onClick={groupActions.onToggleMaximize} aria-label="toggle-maximize" title={`${groupActions.isMaximized ? t('session.restoreSize') : t('session.maximize')} · ${t('session.maximizeHint')}`} style={groupBtnStyle}>
                {groupActions.isMaximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
              </button>
            )}
            {groupActions.onPopOutGroup && (
              <button
                data-no-drag
                onMouseDown={(e) => e.stopPropagation()}
                onClick={groupActions.onPopOutGroup}
                aria-label="pop-out"
                title={`${t('session.popOut') || 'Pop out to separate window'} (Ctrl+Shift+O)`}
                style={groupBtnStyle}
              >
                <ExternalLink size={14} />
              </button>
            )}
            {groupActions.onReDockGroup && (
              <button
                data-no-drag
                onMouseDown={(e) => e.stopPropagation()}
                onClick={groupActions.onReDockGroup}
                aria-label="redock"
                title={`${t('session.popout.redock') || 'Re-dock to main window'} (Ctrl+Shift+O)`}
                style={groupBtnStyle}
              >
                <ExternalLink size={14} style={{ transform: 'scaleX(-1)' }} />
              </button>
            )}
            {groupActions.onMinimizeGroup && (
              <button
                data-no-drag
                onMouseDown={(e) => e.stopPropagation()}
                onClick={groupActions.onMinimizeGroup}
                aria-label="minimize"
                title={`${t('session.minimize') || 'Minimize'} (Ctrl+Shift+M)`}
                style={groupBtnStyle}
              >
                <Minus size={14} />
              </button>
            )}
            <button
              data-no-drag
              onMouseDown={(e) => e.stopPropagation()}
              onClick={groupActions.onCloseGroup}
              aria-label="close"
              title={`${t('session.close') || 'Close'} (Ctrl+Shift+X)`}
              style={groupBtnStyle}
            >
              <X size={14} />
            </button>
          </>
        )}
      </div>
      {/* Pane area — all panes mounted, only active visible.
          Tagged with data-* attrs so the host's drag flow can hit-test which
          stack the cursor is over via document.elementFromPoint(). */}
      <div
        data-group-id={groupId}
        data-stack-path={path.join('.')}
        ref={(el) => {
          if (!el) {
            registerRect(path, null);
            return;
          }
          const r = el.getBoundingClientRect();
          registerRect(path, { x: r.left, y: r.top, w: r.width, h: r.height });
        }}
        onMouseDown={onPaneAreaMouseDown}
        style={{ flex: 1, position: 'relative', minHeight: 0, minWidth: 0 }}
      >
        {stack.tabs.map((sid) => {
          const session = sessionsById.get(sid);
          if (!session) return null;
          const intentInfo = intents[sid] || { intent: 'open' as PaneIntent, nonce: 0 };
          return (
            <SessionPane
              key={sid}
              session={session}
              visible={sid === stack.activeTab}
              intent={intentInfo.intent}
              intentNonce={intentInfo.nonce}
              onClose={() => onPaneAutoClose(sid)}
              sendMessage={sendMessage}
              subscribeBinary={subscribeBinary}
              onEvent={onEvent}
              onCycleTab={cycleTab}
              onSelectTab={selectTab}
              remountKey={remountKeys[sid] || 0}
            />
          );
        })}
      </div>
    </div>
  );
}

const groupBtnStyle: React.CSSProperties = {
  background: 'transparent',
  border: 'none',
  color: CMD.titleText,
  cursor: 'pointer',
  padding: '0 6px',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  borderRadius: 0,
  flexShrink: 0,
  height: '100%',
};

