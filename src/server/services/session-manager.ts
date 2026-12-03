import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { claudeManager } from './claude-manager.js';
import { worktreeManager } from './worktree-manager.js';
import { getAdapter, supportsInteractiveMode, type CliTool, type SandboxMode } from './cli-adapters.js';
import { AgentStateTracker, type AgentState, type AgentStateHints } from './agent-state-detector.js';
import { broadcaster, encodeSessionFrame } from '../websocket/broadcaster.js';
import { applyMemoryInjection, parseRawFilePaths, type MemoryInjectMode } from './memory-inject-hook.js';
import { broadcastProjectStatus } from './project-status.js';
import { claudeConversationPath, hasClaudeConversation, readLastClaudeReply } from '../lib/claude-conversations.js';
import { emitSessionStart } from '../extensions/runtime.js';
import * as queries from '../db/queries.js';

const RAW_FLUSH_BYTES = 4 * 1024;
const RAW_FLUSH_MS = 100;
const RAW_DB_CAP_BYTES = 2 * 1024 * 1024;
// Enforce the DB cap only after this many bytes have been appended since the
// last trim — trimming on every flush scanned the whole per-session chunk
// table every ≤100ms and blocked the event loop under heavy TUI output.
const RAW_TRIM_EVERY_BYTES = 256 * 1024;
// ponytail: calibration knob; how long a submitted prompt may take to show `working` before a wait stops expecting a new turn
const TURN_START_GRACE_MS = 10_000;

export class SessionManager {
  // Per-session pending-flush callback so we can drain the byte buffer when
  // the PTY exits or the user stops the session.
  private pendingFlushers: Map<string, () => void> = new Map();

  // Initial prompts (description + optional injected wiki) that have NOT been
  // submitted to the PTY yet. We hold them so the user gets to review the
  // payload — including any auto-retrieved wiki nodes — and explicitly hit
  // Send (or Skip) instead of having the prompt fire the moment the CLI
  // emits its ready indicator.
  private pendingInitialPrompts: Map<string, string> = new Map();

  // Per-session type-ahead queue. While the session has status='running'
  // but the PTY hasn't spawned yet (process_pid still 0), every
  // terminal-input WS message is appended here instead of being dropped
  // or written to a non-existent PTY. A buffer presence is the gate —
  // `writeTerminalInput` always checks the map first; the drain block at
  // the end of `startSession` deletes the entry atomically with the
  // process_pid DB update so subsequent input goes straight to the PTY
  // without any reordering window.
  private startupInputBuffer: Map<string, string[]> = new Map();

  // sessionId → live PTY pid. Keystroke routing hot path: writeTerminalInput
  // fires on every WS terminal-input message, and looking the pid up in the
  // DB per keystroke stalls input echo whenever SQLite is busy with raw-chunk
  // flushes. Populated by the drain block in startSession, cleared on
  // stop/exit; the DB lookup remains as the fallback for cache misses.
  private livePids: Map<string, number> = new Map();

  // sessionId → heuristic agent-state tracker for the current/last PTY run.
  // Entries survive process exit so REST keeps answering `done` afterwards;
  // a restart replaces the entry.
  private agentTrackers: Map<string, AgentStateTracker> = new Map();

  // sessionId → when a prompt was submitted over REST whose turn has not shown
  // `working` yet. Until it does, the agent state still describes the previous
  // turn, so a wait for `blocked` must not match it.
  private turnPendingSince: Map<string, number> = new Map();

  getAgentState(sessionId: string): AgentState {
    return this.agentTrackers.get(sessionId)?.state ?? 'unknown';
  }

  noteSubmittedInput(sessionId: string): void {
    this.turnPendingSince.set(sessionId, Date.now());
  }

  /** Remaining grace for a submitted prompt's turn to start, 0 when none is pending. */
  private turnStartGraceLeft(sessionId: string): number {
    const since = this.turnPendingSince.get(sessionId);
    if (since === undefined) return 0;
    const left = since + TURN_START_GRACE_MS - Date.now();
    if (left <= 0) this.turnPendingSince.delete(sessionId);
    return Math.max(0, left);
  }

  /**
   * The text Claude wrote in this session's latest turn, read from its saved
   * conversation. Null for non-Claude sessions and before the first message.
   */
  async readClaudeReply(session: queries.Session): Promise<string | null> {
    const project = queries.getProjectById(session.project_id);
    if (!project || (session.cli_tool || project.cli_tool || 'claude') !== 'claude' || !session.cli_session_id) return null;
    // Same cwd rule as startSession: Claude keys the conversation by its cwd.
    const cwd = session.use_worktree && project.is_git_repo && session.worktree_path ? session.worktree_path : project.path;
    return readLastClaudeReply(claudeConversationPath(cwd, session.cli_session_id));
  }

  /**
   * Why `claude --resume` cannot run for this session, or null when it can.
   * Live, not persisted: checks that the saved conversation exists on disk.
   * Single source of truth for the REST guard, startSession and the
   * `resumable` flag the client uses to show the resume button.
   */
  resumeBlocker(session: queries.Session, project = queries.getProjectById(session.project_id)): string | null {
    if (!project) return 'Project not found';
    const cliTool = (session.cli_tool || project.cli_tool || 'claude') as CliTool;
    if (cliTool === 'raw-shell') return 'Resume is not supported for raw shell sessions';
    // Antigravity/Codex have the adapter flag but their interactive resume is
    // not yet validated.
    if (cliTool !== 'claude') return 'Resume is only supported for Claude sessions';
    const worktreeDir = session.use_worktree && project.is_git_repo && session.worktree_path ? session.worktree_path : null;
    if (!session.cli_session_id) {
      // Sessions started before the id was stored fall back to --continue,
      // which picks the latest conversation in the cwd — at the project root
      // that can easily be a todo executor's, so only allow it in a worktree.
      return worktreeDir ? null : 'Resume requires a worktree session';
    }
    // Claude writes the conversation file on the first message; a session
    // stopped before that has nothing to resume.
    return hasClaudeConversation(worktreeDir ?? project.path, session.cli_session_id)
      ? null
      : 'No saved conversation for this session yet — send a message in the session first';
  }

  isResumable(session: queries.Session, project?: queries.Project): boolean {
    return this.resumeBlocker(session, project) === null;
  }

  /**
   * Resolve when the agent state reaches `target`, the process leaves
   * `running`, or `timeoutMs` elapses — whichever comes first. Backs the MCP
   * `wait_session_state` long-poll so a lead agent can block on a helper.
   */
  waitForAgentState(
    sessionId: string,
    target: 'blocked' | 'done' | 'idle',
    timeoutMs: number,
  ): Promise<{ matched: boolean; status: string | null; agent_state: AgentState }> {
    const snapshot = () => {
      const agentState = this.getAgentState(sessionId);
      return {
        matched: agentState === target,
        status: queries.getSessionById(sessionId)?.status ?? null,
        agent_state: agentState,
      };
    };
    const now = snapshot();
    // Right after a submitted prompt the state is still the previous turn's,
    // so wait for the new turn to show `working` first. A prompt that starts
    // no turn (or a CLI whose state can't be seen) ends the wait at the grace.
    const graceLeft = target === 'done' ? 0 : this.turnStartGraceLeft(sessionId);
    if ((now.matched && graceLeft === 0) || now.status !== 'running') return Promise.resolve(now);

    return new Promise((resolve) => {
      let awaitingTurn = graceLeft > 0;
      const finish = (): void => {
        clearTimeout(timer);
        clearTimeout(graceTimer);
        broadcaster.off('session:agent-state', onState);
        broadcaster.off('session:status-changed', onStatus);
        resolve(snapshot());
      };
      const onState = (e: { sessionId: string; state: AgentState }): void => {
        if (e.sessionId !== sessionId) return;
        if (e.state === 'working') awaitingTurn = false;
        else if (e.state === target && !awaitingTurn) finish();
      };
      const onStatus = (e: { sessionId: string; status: string }): void => {
        if (e.sessionId === sessionId && e.status !== 'running') finish();
      };
      // ponytail: no res.close handling; an abandoned waiter is freed by the ≤10min route timeout cap
      const timer = setTimeout(finish, timeoutMs);
      const graceTimer = awaitingTurn ? setTimeout(() => { if (awaitingTurn) finish(); }, graceLeft) : undefined;
      broadcaster.on('session:agent-state', onState);
      broadcaster.on('session:status-changed', onStatus);
    });
  }

  /**
   * Hook the raw PTY byte stream of `pid` into:
   *   1. live binary WS frames to currently subscribed clients
   *   2. batched (≥4KB or 100ms) appends to `session_raw_chunks` for replay
   *
   * Memory-bounded by the upstream ring buffer in claudeManager and by
   * `trimSessionRawChunks` (~2MB rolling) on the DB side.
   */
  private subscribeRawForSession(sessionId: string, projectId: string, pid: number, hints?: AgentStateHints): void {
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let bytesSinceTrim = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const tracker = new AgentStateTracker(hints, (state, reason) => {
      if (state === 'working') this.turnPendingSince.delete(sessionId);
      broadcaster.broadcast({ type: 'session:agent-state', projectId, sessionId, state, reason });
    });
    this.agentTrackers.set(sessionId, tracker);
    this.turnPendingSince.delete(sessionId);

    const flush = (): void => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (pending.length === 0) return;
      const buf = Buffer.concat(pending);
      pending = [];
      pendingBytes = 0;
      try {
        queries.appendSessionRawChunk(sessionId, buf);
        bytesSinceTrim += buf.length;
        if (bytesSinceTrim >= RAW_TRIM_EVERY_BYTES) {
          bytesSinceTrim = 0;
          queries.trimSessionRawChunks(sessionId, RAW_DB_CAP_BYTES);
        }
      } catch { /* DB may be locked or session deleted; drop chunk */ }
    };

    claudeManager.subscribeRaw(pid, (chunk) => {
      const buf = Buffer.from(chunk, 'utf8');
      pending.push(buf);
      pendingBytes += buf.length;

      // Live broadcast — only currently-subscribed clients receive the bytes.
      try {
        broadcaster.sendBinaryToSubscribers(sessionId, encodeSessionFrame(sessionId, buf));
      } catch { /* ignore */ }
      tracker.feed(chunk);

      if (pendingBytes >= RAW_FLUSH_BYTES) {
        flush();
      } else if (!timer) {
        timer = setTimeout(flush, RAW_FLUSH_MS);
      }
    });

    this.pendingFlushers.set(sessionId, flush);
  }

  private flushAndForgetRaw(sessionId: string): void {
    const flusher = this.pendingFlushers.get(sessionId);
    if (flusher) {
      try { flusher(); } catch { /* ignore */ }
      this.pendingFlushers.delete(sessionId);
    }
  }

  /**
   * Drain any in-flight raw bytes for `sessionId` to `session_raw_chunks`
   * without tearing down the subscription. Call this immediately before
   * reading DB chunks for replay so the persisted history is the single
   * source of truth — otherwise the in-memory PTY ring would still hold
   * the most recent ~100ms of bytes and replaying both would duplicate.
   */
  flushPendingRaw(sessionId: string): void {
    const flusher = this.pendingFlushers.get(sessionId);
    if (!flusher) return;
    try { flusher(); } catch { /* ignore */ }
  }

  /**
   * Start a session (always interactive mode).
   *
   * `opts.cols` / `opts.rows` come from the client xterm.js after FitAddon
   * resolves. Spawning the PTY at the actual rendered size avoids the
   * 200x50-default-then-resize race where Claude Code's TUI banner ends up
   * misaligned in scrollback. If the caller doesn't supply dims (e.g.
   * plugin or curl direct hit), fall back to 100x30 — small enough that a
   * later wider client still renders the welcome banner cleanly.
   */
  async startSession(sessionId: string, opts?: { cols?: number; rows?: number; continueSession?: boolean; autoSubmit?: boolean }): Promise<void> {
    const session = queries.getSessionById(sessionId);
    if (!session) throw new Error('Session not found');

    const project = queries.getProjectById(session.project_id);
    if (!project) throw new Error('Project not found');

    const cliTool = (session.cli_tool || project.cli_tool || 'claude') as CliTool;
    if (!supportsInteractiveMode(cliTool)) {
      throw new Error(`${cliTool} does not support interactive mode`);
    }
    const isRawShell = cliTool === 'raw-shell';

    const useWorktree = !!session.use_worktree && !!project.is_git_repo;
    const resume = !!opts?.continueSession;
    if (resume) {
      const blocker = this.resumeBlocker(session, project);
      if (blocker) throw new Error(blocker);
    }
    const cliSessionId = cliTool !== 'claude' ? undefined
      : resume ? (session.cli_session_id ?? undefined) : randomUUID();

    const adapter = getAdapter(cliTool);
    // Model selection was removed — always the CLI's default model; legacy
    // session.cli_model / project.claude_model values are ignored.
    const cliModel = undefined;
    let prompt = session.description || '';

    // Inject long-term memory if configured for this session. Mirrors the
    // todo/discussion flow: prepend a <long_term_memory> block to the initial
    // PTY prompt so the CLI sees both the wiki context and the user's request
    // as one combined first turn. Skipped on resume — the prior conversation
    // already contains the same block, and we don't want to fire a fresh
    // initial prompt on top of restored history.
    // Raw-shell never consumes a prompt at all — it's a regular OS shell —
    // so memory injection is unconditionally skipped.
    const memMode = ((session.memory_inject_mode as MemoryInjectMode | null) || 'none') as MemoryInjectMode;
    const rawFilePaths = parseRawFilePaths(session.memory_raw_file_paths);
    if (!isRawShell && !resume && (memMode !== 'none' || rawFilePaths.length > 0)) {
      const memBlock = await applyMemoryInjection({
        project,
        mode: memMode,
        vaultFilePaths: rawFilePaths,
        query: `${session.title}\n${session.description ?? ''}`.trim(),
        log: (type, message) => queries.createSessionLog(sessionId, type, message),
      });
      if (memBlock) {
        prompt = prompt ? `${memBlock}\n\n${prompt}` : memBlock;
      }
    }

    // Decide whether to hold the initial prompt for Send/Skip BEFORE flipping
    // status='running' so the WS handler's gate-1 (`hasPendingPrompt`) covers
    // the entire spawn window. Otherwise type-ahead arriving in the
    // [status=running, pendingPrompt-not-yet-set] window would slip past the
    // gate, land in startupInputBuffer, then get drained into the PTY
    // before the held description is dispatched.
    // Raw-shell never auto-submits an initial prompt — running an arbitrary
    // string in a shell would execute it as a command, which is unsafe and
    // not what "session description" means for raw shells.
    // autoSubmit (MCP spawn_session) skips the hold: claudeManager delivers the
    // prompt itself once the CLI shows its ready indicator, as for todos.
    const initialPrompt = !isRawShell && !resume && prompt.trim() ? prompt : '';
    if (initialPrompt && !opts?.autoSubmit) {
      this.pendingInitialPrompts.set(sessionId, initialPrompt);
    } else {
      this.pendingInitialPrompts.delete(sessionId);
    }

    // Mark as running and open the type-ahead buffer in lockstep. From this
    // point until the drain block below, every terminal-input WS message
    // lands in the buffer so the user can start typing while the PTY is
    // still spawning.
    queries.updateSessionStatus(sessionId, 'running');
    this.startupInputBuffer.set(sessionId, []);

    let workDir = project.path;
    let worktreePath: string | null = null;
    let branchName: string | null = null;

    // Worktree setup
    if (useWorktree) {
      // Reuse existing worktree if available
      if (session.worktree_path && session.branch_name && await worktreeManager.isValidWorktree(session.worktree_path)) {
        worktreePath = session.worktree_path;
        branchName = session.branch_name;
        workDir = worktreePath;
        queries.createSessionLog(sessionId, 'output', `Reusing existing worktree on branch ${branchName}`);
      } else {
        const requestedBranch = worktreeManager.sanitizeBranchName(`session-${session.title}`);
        try {
          const created = await worktreeManager.createWorktree(project.path, requestedBranch, !!project.npm_auto_install);
          worktreePath = created.worktreePath;
          branchName = created.branchName;
          workDir = worktreePath;
          queries.createSessionLog(sessionId, 'output', `Created worktree on branch ${branchName}`);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.startupInputBuffer.delete(sessionId);
          this.pendingInitialPrompts.delete(sessionId);
          queries.updateSessionStatus(sessionId, 'failed');
          queries.createSessionLog(sessionId, 'error', `Failed to create worktree: ${message}`);
          broadcaster.broadcast({ type: 'session:status-changed', sessionId, status: 'failed' });
          broadcastProjectStatus(session.project_id);
          return;
        }
      }
    }

    // Extensions (e.g. SnapDiff) take their diff baseline here, before the CLI
    // process exists. Awaited (capped, see emitSessionStart): a scan still
    // running when the CLI's first write lands would bake that write into the
    // baseline and hide it from the Diff.
    await emitSessionStart({ id: sessionId, projectId: session.project_id, workDir: workDir.replace(/\\/g, '/'), resume });

    let pid: number;
    let exitPromise: Promise<number>;

    try {
      const result = await claudeManager.startClaude(
        workDir, opts?.autoSubmit ? initialPrompt : '', cliModel, undefined, 'interactive', cliTool,
        undefined, project.path, (project.session_sandbox_mode as SandboxMode) || 'strict', resume,
        opts?.cols ?? 100, opts?.rows ?? 30, cliSessionId, session.shell,
        // Lets an agent in this terminal name itself as parent_session_id in MCP spawn_session.
        { CLITRIGGER_SESSION_ID: sessionId, CLITRIGGER_PROJECT_ID: project.id },
      );
      pid = result.pid;
      exitPromise = result.exitPromise;

      // Subscribe to raw PTY bytes for the xterm.js terminal channel. Sessions
      // show the real terminal; classified session_logs per output line were
      // dropped as wasted DB churn.
      this.subscribeRawForSession(sessionId, project.id, pid, adapter.agentStateHints);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.startupInputBuffer.delete(sessionId);
      this.pendingInitialPrompts.delete(sessionId);
      queries.updateSessionStatus(sessionId, 'failed');
      queries.createSessionLog(sessionId, 'error', `Failed to start ${adapter.displayName}: ${message}`);
      // Clean up worktree on failure
      if (useWorktree && worktreePath && !session.worktree_path) {
        try { await worktreeManager.removeWorktree(project.path, worktreePath); } catch { /* ignore */ }
      }
      broadcaster.broadcast({ type: 'session:status-changed', sessionId, status: 'failed' });
      broadcastProjectStatus(session.project_id);
      return;
    }

    // Atomic drain: persist process_pid, remove the buffer, replay queued
    // bytes — all in a single synchronous block. JS being single-threaded
    // guarantees no WS message can sneak between the DB update and the
    // map.delete, so a message arriving on the next event-loop tick will
    // see process_pid set and no buffer, and write straight to the PTY in
    // correct order after the replayed bytes.
    // base_commit intentionally absent: the pre-spawn snapshot's completion
    // handler owns that column — writing the (possibly stale-null) value here
    // could overwrite a snapshot that already landed.
    queries.updateSession(sessionId, { process_pid: pid, branch_name: branchName, worktree_path: worktreePath });
    this.livePids.set(sessionId, pid);
    const queued = this.startupInputBuffer.get(sessionId);
    this.startupInputBuffer.delete(sessionId);
    if (queued && queued.length > 0) {
      for (const input of queued) {
        try { claudeManager.writeStdinRaw(pid, input); } catch { /* ignore */ }
      }
    }

    const logMsg = useWorktree
      ? `Started ${adapter.displayName} (PID: ${pid}) on branch ${branchName} [interactive]`
      : `Started ${adapter.displayName} (PID: ${pid}) [interactive]`;
    queries.createSessionLog(sessionId, 'output', logMsg);
    if (resume) {
      queries.createSessionLog(
        sessionId,
        'output',
        cliSessionId
          ? `Resumed Claude session via --resume ${cliSessionId}`
          : `Resumed Claude session via --continue (cwd: ${workDir}) — picks latest conversation in this directory`,
      );
    } else if (cliSessionId) {
      queries.updateSession(sessionId, { cli_session_id: cliSessionId });
    }
    broadcaster.broadcast({ type: 'session:status-changed', sessionId, status: 'running', worktree_path: worktreePath, branch_name: branchName, cli_session_id: cliSessionId });
    broadcastProjectStatus(session.project_id);

    // Handle process exit
    exitPromise.then((exitCode) => {
      // Flush any pending raw bytes before status update so re-opening the
      // session immediately shows the final output.
      this.flushAndForgetRaw(sessionId);
      // Guard: a stop-then-restart may have already mapped a NEW pid.
      if (this.livePids.get(sessionId) === pid) {
        this.livePids.delete(sessionId);
        this.agentTrackers.get(sessionId)?.exit('exit');
      }
      this.pendingInitialPrompts.delete(sessionId);
      this.startupInputBuffer.delete(sessionId);
      const current = queries.getSessionById(sessionId);
      // pid guard: a session stopped-then-restarted during the kill window has
      // a new process_pid — the old process's exit must not clobber it.
      if (current && current.status === 'running' && current.process_pid === pid) {
        const status = exitCode === 0 ? 'completed' : 'failed';
        const msg = exitCode === 0
          ? `${adapter.displayName} session completed.`
          : `${adapter.displayName} exited with code ${exitCode}.`;
        try {
          queries.updateSessionStatus(sessionId, status);
          queries.createSessionLog(sessionId, exitCode === 0 ? 'output' : 'error', msg);
          queries.updateSession(sessionId, { process_pid: 0 });
        } catch {
          try { queries.updateSessionStatus(sessionId, status); } catch { /* ignore */ }
        }
        broadcaster.broadcast({ type: 'session:log', sessionId, message: msg, logType: exitCode === 0 ? 'output' : 'error' });
        broadcaster.broadcast({ type: 'session:status-changed', sessionId, status, resumable: this.isResumable(current, project) });
        broadcastProjectStatus(session.project_id);
        // Auto-commit leftover changes so the branch is mergeable from the Git panel.
        if (worktreePath && fs.existsSync(worktreePath) && queries.getProjectById(session.project_id)?.auto_commit) {
          worktreeManager.commitIfDirty(worktreePath, `Auto-commit: ${session.title}`)
            .then((hash) => { if (hash) queries.createSessionLog(sessionId, 'commit', `Auto-committed leftover changes (${hash.slice(0, 7)})`); })
            .catch((err) => { queries.createSessionLog(sessionId, 'error', `Auto-commit failed: ${err instanceof Error ? err.message : String(err)}`); });
        }
      }
    }).catch(() => {
      this.flushAndForgetRaw(sessionId);
      if (this.livePids.get(sessionId) === pid) {
        this.livePids.delete(sessionId);
        this.agentTrackers.get(sessionId)?.exit('exit');
      }
      this.pendingInitialPrompts.delete(sessionId);
      this.startupInputBuffer.delete(sessionId);
      try {
        queries.updateSessionStatus(sessionId, 'failed');
        queries.updateSession(sessionId, { process_pid: 0 });
      } catch { /* ignore */ }
      broadcaster.broadcast({
        type: 'session:status-changed', sessionId, status: 'failed',
        resumable: this.isResumable(queries.getSessionById(sessionId) ?? session, project),
      });
      broadcastProjectStatus(session.project_id);
    });
  }

  /**
   * Stop a running session.
   */
  async stopSession(sessionId: string): Promise<void> {
    const session = queries.getSessionById(sessionId);
    if (!session) throw new Error('Session not found');
    const pid = session.process_pid;

    // Mark stopped + broadcast BEFORE the (up to 7s) graceful kill so the UI
    // updates immediately; the exit handler's guards then skip this session.
    this.livePids.delete(sessionId);
    this.agentTrackers.get(sessionId)?.exit('stopped');
    queries.updateSessionStatus(sessionId, 'stopped');
    queries.updateSession(sessionId, { process_pid: 0 });
    queries.createSessionLog(sessionId, 'output', 'Session stopped by user.');
    broadcaster.broadcast({ type: 'session:status-changed', sessionId, status: 'stopped', resumable: this.isResumable(session) });
    broadcastProjectStatus(session.project_id);

    if (pid) {
      await claudeManager.stopClaude(pid);
    }
    this.flushAndForgetRaw(sessionId);
    this.pendingInitialPrompts.delete(sessionId);
    this.startupInputBuffer.delete(sessionId);
  }

  /**
   * Route a `session:terminal-input` WS payload to the right destination.
   * If the session is mid-spawn (`startupInputBuffer` has an entry) the
   * bytes are queued for the drain block at the end of `startSession`,
   * preserving the user's type-ahead in order. Otherwise the bytes are
   * written straight to the PTY — but only if the session is actually
   * running with a live process_pid, so a stray write to a dead session
   * is silently dropped.
   *
   * Note: the WS handler still gates on `hasPendingPrompt` before calling
   * this, so type-ahead never leaks past the Send/Skip pre-flight.
   */
  writeTerminalInput(sessionId: string, input: string): void {
    const buf = this.startupInputBuffer.get(sessionId);
    if (buf) {
      buf.push(input);
      return;
    }
    // Hot path: avoid a synchronous DB read per keystroke.
    const pid = this.livePids.get(sessionId);
    if (pid) {
      try { claudeManager.writeStdinRaw(pid, input); } catch { /* ignore */ }
      return;
    }
    const session = queries.getSessionById(sessionId);
    if (!session || session.status !== 'running' || !session.process_pid) return;
    try { claudeManager.writeStdinRaw(session.process_pid, input); } catch { /* ignore */ }
  }

  /**
   * Submit the held initial prompt to the running PTY. The payload is
   * terminated with `\n` so claudeManager's ptyWritable converts it to the
   * adapter's submit sequence (\r for Claude/Codex, \r\n for Antigravity).
   * Returns false if there's no pending prompt or the PTY is gone.
   */
  submitInitialPrompt(sessionId: string): boolean {
    const prompt = this.pendingInitialPrompts.get(sessionId);
    if (!prompt) return false;

    const session = queries.getSessionById(sessionId);
    if (!session?.process_pid) return false;

    const payload = prompt.endsWith('\n') ? prompt : `${prompt}\n`;
    const ok = claudeManager.writeToStdin(session.process_pid, payload);
    if (ok) {
      this.pendingInitialPrompts.delete(sessionId);
      queries.createSessionLog(
        sessionId,
        'output',
        `[memory] initial prompt submitted (${prompt.length} chars)`,
      );
    }
    return ok;
  }

  /** Discard the held initial prompt without sending anything to the PTY. */
  skipInitialPrompt(sessionId: string): void {
    if (this.pendingInitialPrompts.has(sessionId)) {
      this.pendingInitialPrompts.delete(sessionId);
      queries.createSessionLog(sessionId, 'output', '[memory] initial prompt skipped by user');
    }
  }

  /** Full body of the held initial prompt, or null if none. */
  getPendingPrompt(sessionId: string): string | null {
    return this.pendingInitialPrompts.get(sessionId) ?? null;
  }

  hasPendingPrompt(sessionId: string): boolean {
    return this.pendingInitialPrompts.has(sessionId);
  }
}

export const sessionManager = new SessionManager();
