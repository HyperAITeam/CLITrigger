import { spawn, ChildProcess } from 'child_process';
import { Readable, Writable } from 'stream';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import * as pty from 'node-pty';
import treeKill from 'tree-kill';
import { getAdapter, getShellAdapter, type CliAdapter, type CliTool, type CliMode, type SandboxMode } from './cli-adapters.js';
import { isOnPath } from './cli-status.js';
import { ensureClaudeFolderTrust } from '../lib/claude-trust.js';
import { stripAnsi } from './pty-output-filter.js';

export type ClaudeMode = CliMode;

// ponytail: calibration knob; raise if a CLI still leaves the first prompt unsent at startup
const STDIN_SUBMIT_DELAY_MS = 300;
const AUTO_RESPOND_GRACE_MS = 10_000;
const AUTO_RESPOND_NO_PROMPT_MS = 60_000;
const ARGV_PROMPT_MAX_CHARS = 30_000;

// Environment handed to spawned CLIs / PTYs. Inherits the process env but strips
// server-only secrets so an agent or raw-shell can't read them — otherwise a
// prompt-injected agent could exfiltrate SESSION_SECRET and forge session cookies.
const CHILD_ENV_BLOCKLIST = new Set(['SESSION_SECRET', 'AUTH_PASSWORD', 'TUNNEL_TOKEN']);
function childEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || CHILD_ENV_BLOCKLIST.has(k)) continue;
    out[k] = v;
  }
  return out;
}

// node-pty ships its macOS/Linux `spawn-helper` as a prebuilt binary. Some npm
// extractions drop the executable bit, so `pty.fork` fails with
// "posix_spawnp failed." and every session shows a blank terminal. Restore +x
// once before the first spawn — self-healing covers --ignore-scripts installs
// and bits lost on reinstall. No-op on Windows (no spawn-helper).
let ptyHelperEnsured = false;
function ensurePtyHelperExecutable(): void {
  if (ptyHelperEnsured) return;
  ptyHelperEnsured = true;
  if (process.platform === 'win32') return;
  try {
    const require = createRequire(import.meta.url);
    const prebuildsDir = path.join(path.dirname(require.resolve('node-pty/package.json')), 'prebuilds');
    for (const name of fs.readdirSync(prebuildsDir)) {
      const helper = path.join(prebuildsDir, name, 'spawn-helper');
      try {
        const st = fs.statSync(helper);
        if (!(st.mode & 0o111)) fs.chmodSync(helper, st.mode | 0o111);
      } catch { /* not present for this arch */ }
    }
  } catch { /* best-effort; manual chmod is the fallback */ }
}

interface ManagedProcess {
  kill(signal?: string): void;
  readonly pid: number;
}

interface PtyHandle {
  write(data: string): void;
  resize(cols: number, rows: number): void;
}

export class ClaudeManager {
  private processes: Map<number, ManagedProcess> = new Map();
  private stdinStreams: Map<number, NodeJS.WritableStream> = new Map();
  private rawSubscribers: Map<number, Set<(chunk: string) => void>> = new Map();
  private ptyHandles: Map<number, PtyHandle> = new Map();

  /** Subscribe to the raw (un-stripped, un-filtered) PTY output for a pid. */
  subscribeRaw(pid: number, cb: (chunk: string) => void): () => void {
    let set = this.rawSubscribers.get(pid);
    if (!set) {
      set = new Set();
      this.rawSubscribers.set(pid, set);
    }
    set.add(cb);
    return () => this.unsubscribeRaw(pid, cb);
  }

  unsubscribeRaw(pid: number, cb: (chunk: string) => void): void {
    const set = this.rawSubscribers.get(pid);
    if (!set) return;
    set.delete(cb);
    if (set.size === 0) this.rawSubscribers.delete(pid);
  }

  /** Resize the PTY (cols, rows). No-op if pid is not a PTY. */
  resize(pid: number, cols: number, rows: number): boolean {
    const handle = this.ptyHandles.get(pid);
    if (!handle) return false;
    try { handle.resize(cols, rows); return true; }
    catch { return false; }
  }

  /**
   * Write raw bytes/keystrokes to the PTY without the `\n → submitSeq`
   * translation that `writeToStdin` applies. Used by xterm.js terminal input
   * where the client already sends raw key sequences (CR, arrow keys, etc).
   */
  writeStdinRaw(pid: number, data: string): boolean {
    const handle = this.ptyHandles.get(pid);
    if (!handle) return false;
    try { handle.write(data); return true; }
    catch { return false; }
  }

  /**
   * Start a CLI tool in a worktree directory.
   * Uses node-pty for tools that require a TTY (e.g. Codex),
   * falls back to child_process.spawn for others.
   */
  async startClaude(worktreePath: string, prompt: string, model?: string, extraOptions?: string, mode: CliMode = 'headless', tool: CliTool = 'claude', maxTurns?: number, projectPath?: string, sandboxMode?: SandboxMode, continueSession?: boolean, ptyCols?: number, ptyRows?: number, cliSessionId?: string, shellId?: string | null, extraEnv?: Record<string, string>): Promise<{
    pid: number;
    stdout: NodeJS.ReadableStream;
    stderr: NodeJS.ReadableStream;
    stdin: NodeJS.WritableStream | null;
    exitPromise: Promise<number>;
    command: string;
    args: string[];
  }> {
    const adapter = tool === 'raw-shell' ? getShellAdapter(shellId) : getAdapter(tool);
    const args = adapter.buildArgs({ mode, prompt, model, extraOptions, maxTurns, workDir: worktreePath, projectPath: projectPath || worktreePath, sandboxMode, continueSession, cliSessionId });

    // Pre-flight on Windows only: spawn goes through cmd.exe (shell:true), so
    // a missing CLI never fires ENOENT — cmd exits 1 with a localized (often
    // mojibake) message. POSIX already surfaces ENOENT via the 'error' event.
    // A PATH lookup, not `<cli> --version`: that probe launched a process before
    // every AI start and was the lag users felt picking an AI for a new tab.
    if (process.platform === 'win32' && tool !== 'raw-shell' && !(await isOnPath(adapter.command))) {
      throw new Error(
        `${adapter.displayName} ('${adapter.command}') was not found on PATH. `
        + `Install it first — or if it was installed after CLITrigger started, restart CLITrigger to pick up the updated PATH.`
      );
    }

    // Headless --print never shows the folder-trust dialog; the interactive TUI does.
    if (tool === 'claude' && mode === 'interactive') await ensureClaudeFolderTrust(worktreePath);

    if (adapter.requiresTty || mode === 'interactive') {
      // Empty prompt (sessions stash the real prompt in pendingInitialPrompts and
      // deliver it later via writeToStdin) must NOT produce a stdinPrompt — the
      // delayStdinUntilReady path would otherwise write '\n'→submitSeq ('\r' or
      // '\r\n') to the PTY on ready, submitting the user's startupInputBuffer
      // type-ahead as if they pressed Enter.
      const stdinPrompt = adapter.needsStdin(mode) && prompt
        ? adapter.formatStdinPrompt(prompt, mode)
        : undefined;
      const result = await this.startWithPty(adapter, args, worktreePath, stdinPrompt, mode === 'interactive', ptyCols, ptyRows, extraEnv);
      return { ...result, command: adapter.command, args };
    }
    const result = await this.startWithSpawn(adapter, args, worktreePath, prompt, mode);
    return { ...result, command: adapter.command, args };
  }

  /**
   * Spawn using node-pty for CLIs that require a TTY.
   */
  private startWithPty(adapter: CliAdapter, args: string[], cwd: string, stdinPrompt?: string, interactive?: boolean, ptyCols?: number, ptyRows?: number, extraEnv?: Record<string, string>): Promise<{
    pid: number;
    stdout: NodeJS.ReadableStream;
    stderr: NodeJS.ReadableStream;
    stdin: NodeJS.WritableStream | null;
    exitPromise: Promise<number>;
  }> {
    return new Promise((resolve, reject) => {
      const command = adapter.command;
      const displayName = adapter.displayName;
      const delayStdin = !!adapter.delayStdinUntilReady;
      const autoRespondRules = adapter.autoRespondRules ?? [];
      const readyPattern = adapter.readyIndicatorPattern;
      // PTY submit sequence: most Ink-based TUIs accept '\r', but Antigravity
      // needs '\r\n'. Replaces a trailing '\n' on writes going to the PTY.
      const submitSeq = adapter.stdinSubmitSequence ?? '\r';

      let ptyProcess: pty.IPty;
      try {
        ensurePtyHelperExecutable();
        // On Windows, use cmd.exe to resolve .cmd shims (e.g. codex.cmd)
        const ptyCommand = process.platform === 'win32' ? 'cmd.exe' : command;
        const ptyArgs = process.platform === 'win32' ? ['/c', command, ...args] : args;
        ptyProcess = pty.spawn(ptyCommand, ptyArgs, {
          name: 'xterm-256color',
          cols: ptyCols ?? 200,
          rows: ptyRows ?? 50,
          cwd,
          env: { ...childEnv(), ...adapter.env, ...extraEnv },
        });
      } catch (err) {
        reject(new Error(
          `Failed to spawn ${displayName}. Is it installed and on PATH? ${err instanceof Error ? err.message : String(err)}`
        ));
        return;
      }

      const pid = ptyProcess.pid;
      this.ptyHandles.set(pid, {
        write: (d) => { try { ptyProcess.write(d); } catch { /* exited */ } },
        resize: (cols, rows) => { try { ptyProcess.resize(cols, rows); } catch { /* exited */ } },
      });
      // Create a Readable stream from pty data (PTY merges stdout+stderr)
      const stdoutStream = new Readable({ read() {} });
      let stdinDelivered = false;
      let exited = false;

      // Trust prompt tracking: block stdin delivery only while trust prompt is visible
      let trustPending = false;

      // Auto-respond rules exist for startup dialogs (folder trust, update
      // notices). Matched for the whole session, agent output that merely
      // contains e.g. "Yes, I trust this" pressed Enter in a later permission
      // dialog. So they stay armed only until shortly after the initial prompt
      // is delivered (a re-delivery after Antigravity's restart re-arms), or for
      // a startup window when there is no prompt.
      let autoRespondUntil = stdinPrompt ? Infinity : Date.now() + AUTO_RESPOND_NO_PROMPT_MS;

      // Text and submit key as separate writes: Claude Code 2.1.327 strips a CR
      // that arrives in the same chunk as the text while it is still starting up
      // ("Removed 1 invisible character from your prompt"), leaving the prompt unsent.
      const deliverStdinPrompt = (): void => {
        if (!stdinPrompt) return;
        stdinDelivered = true;
        autoRespondUntil = Date.now() + AUTO_RESPOND_GRACE_MS;
        try { ptyProcess.write(stdinPrompt.replace(/\n$/, '')); } catch { /* PTY may have exited */ }
        setTimeout(() => {
          if (exited) return;
          try { ptyProcess.write(submitSeq); } catch { /* PTY may have exited */ }
        }, STDIN_SUBMIT_DELAY_MS);
      };

      ptyProcess.onData((data) => {
        // Raw byte fan-out: feeds xterm.js terminal subscribers (replay comes
        // from DB session_raw_chunks, so nothing is buffered here).
        // Decoupled from stripped/filtered path used by LogViewer/auto-respond.
        const subs = this.rawSubscribers.get(pid);
        if (subs && subs.size > 0) {
          for (const cb of subs) {
            try { cb(data); } catch { /* subscriber errors must not break PTY */ }
          }
        }

        const clean = stripAnsi(data);

        // Run adapter-defined auto-respond rules.
        // Blocking rules (trust dialogs) pin trustPending so the initial prompt is
        // deferred until the ready indicator reappears. Non-blocking rules (update
        // notices) dismiss themselves inline without holding back the main prompt.
        const autoRespondArmed = Date.now() < autoRespondUntil;
        for (const rule of autoRespondArmed ? autoRespondRules : []) {
          if (!rule.pattern.test(clean)) continue;
          if (rule.blocksInitialPrompt) {
            if (!trustPending && !exited) {
              trustPending = true;
              try { ptyProcess.write(rule.response); } catch { /* PTY may have exited */ }
            }
          } else if (!exited) {
            try { ptyProcess.write(rule.response); } catch { /* PTY may have exited */ }
          }
        }

        // Clear blocking flag once the CLI is back at a ready indicator AND no
        // blocking rule still matches. Reset stdinDelivered so the initial prompt
        // is (re)sent — handles Antigravity's in-process restart after trust approval.
        if (trustPending && readyPattern?.test(clean)) {
          const stillBlocking = autoRespondRules.some(r => r.blocksInitialPrompt && r.pattern.test(clean));
          if (!stillBlocking) {
            trustPending = false;
            stdinDelivered = false;
          }
        }

        // Detect CLI ready state and deliver the initial prompt via PTY stdin.
        // Non-delayed adapters send immediately in the fallback block below.
        if (delayStdin && stdinPrompt && !stdinDelivered && !exited && !trustPending) {
          const readyMatched = readyPattern?.test(clean) ?? false;
          if (readyMatched || /[›>$%⏵]\s*$/.test(clean) || /[☰○]\s*$/.test(clean)) {
            deliverStdinPrompt();
          }
        }

        // Push to stream — headless PTY only. Interactive sessions have no
        // consumer for this stream (session-manager subscribes to raw bytes via
        // subscribeRaw instead), and a Readable nobody reads never drains, so
        // pushing here would buffer every filtered chunk for the session's lifetime.
        if (!interactive) stdoutStream.push(clean);
      });

      // Empty stderr (PTY combines both streams)
      const stderrStream = new Readable({ read() {} });
      stderrStream.push(null);

      const managedProcess: ManagedProcess = {
        kill: () => { try { ptyProcess.kill(); } catch { /* ignore */ } },
        pid,
      };
      this.processes.set(pid, managedProcess);

      // For interactive mode, expose PTY write as a stdin stream for relay
      if (interactive) {
        const ptyWritable = new Writable({
          write(chunk: Buffer | string, _encoding: string, callback: () => void) {
            try { ptyProcess.write(chunk.toString().replace(/\n$/, submitSeq)); } catch { /* PTY may have exited */ }
            callback();
          },
        });
        this.stdinStreams.set(pid, ptyWritable);
      }

      const exitPromise = new Promise<number>((resolveExit) => {
        ptyProcess.onExit(({ exitCode }) => {
          exited = true;
          stdoutStream.push(null);
          this.processes.delete(pid);
          this.stdinStreams.delete(pid);
          this.rawSubscribers.delete(pid);
          this.ptyHandles.delete(pid);
          resolveExit(exitCode);
        });
      });

      // Stdin delivery: immediate for adapters without delayStdin, otherwise
      // wait for the ready indicator (handled in onData) with a 5s fallback.
      if (stdinPrompt && !delayStdin) {
        setImmediate(() => {
          if (!stdinDelivered && !exited) deliverStdinPrompt();
        });
      } else if (stdinPrompt && delayStdin) {
        setTimeout(() => {
          if (!stdinDelivered && !exited) deliverStdinPrompt();
        }, 5000);
      }

      setImmediate(() => {
        resolve({
          pid,
          stdout: stdoutStream,
          stderr: stderrStream,
          stdin: null,
          exitPromise,
        });
      });
    });
  }

  /**
   * Spawn using child_process for standard CLIs.
   */
  private startWithSpawn(adapter: ReturnType<typeof getAdapter>, args: string[], cwd: string, prompt: string, mode: CliMode): Promise<{
    pid: number;
    stdout: NodeJS.ReadableStream;
    stderr: NodeJS.ReadableStream;
    stdin: NodeJS.WritableStream | null;
    exitPromise: Promise<number>;
  }> {
    return new Promise((resolve, reject) => {
      let child: ChildProcess;
      const needsStdin = adapter.needsStdin(mode);

      // Prompt in argv (spawnDirect): stay under the Windows 32K command line.
      if (adapter.spawnDirect && args.reduce((n, a) => n + a.length + 3, adapter.command.length) > ARGV_PROMPT_MAX_CHARS) {
        reject(new Error(`${adapter.displayName}: prompt too long to pass on the command line (limit ~${ARGV_PROMPT_MAX_CHARS} chars) — shorten the task or memory injection`));
        return;
      }

      try {
        child = spawn(adapter.command, args, {
          cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          // shell needed on Windows to resolve .cmd shims (claude.cmd, codex.cmd).
          // Safe there: those prompts go via stdin. spawnDirect CLIs carry the
          // prompt in argv, so they must never pass through cmd.exe.
          shell: process.platform === 'win32' && !adapter.spawnDirect,
          windowsHide: true,
          env: { ...childEnv(), ...adapter.env },
        });
      } catch (err) {
        reject(new Error(
          `Failed to spawn ${adapter.displayName}. Is it installed and on PATH? ${err instanceof Error ? err.message : String(err)}`
        ));
        return;
      }

      child.on('error', (err) => {
        reject(new Error(
          `Failed to start ${adapter.displayName}. Is it installed and on PATH? ${err.message}`
        ));
      });

      const pid = child.pid;
      if (pid === undefined) {
        reject(new Error(`Failed to get PID for ${adapter.displayName} process`));
        return;
      }

      const managedProcess: ManagedProcess = {
        kill: (signal?: string) => child.kill(signal as NodeJS.Signals),
        pid,
      };
      this.processes.set(pid, managedProcess);

      // Handle stdin based on mode
      if (needsStdin && child.stdin) {
        child.stdin.write(adapter.formatStdinPrompt(prompt, mode));
        if (mode === 'interactive') {
          this.stdinStreams.set(pid, child.stdin);
        } else {
          child.stdin.end();
        }
      } else if (child.stdin) {
        child.stdin.end();
      }

      const exitPromise = new Promise<number>((resolveExit) => {
        child.on('exit', (code) => {
          this.processes.delete(pid);
          this.stdinStreams.delete(pid);
          resolveExit(code ?? 1);
        });
      });

      setImmediate(() => {
        resolve({
          pid,
          stdout: child.stdout!,
          stderr: child.stderr!,
          stdin: child.stdin ?? null,
          exitPromise,
        });
      });
    });
  }

  /**
   * Write data to the stdin of an interactive process.
   */
  writeToStdin(pid: number, data: string): boolean {
    const stdin = this.stdinStreams.get(pid);
    if (!stdin || (stdin as any).destroyed) return false;
    stdin.write(data);
    return true;
  }

  /**
   * Stop a CLI process. Uses tree-kill to kill the entire process tree
   * (necessary on Windows where shell: true wraps CLIs in cmd.exe).
   * Sends SIGTERM first, escalates to SIGKILL after 5 seconds.
   */
  async stopClaude(pid: number): Promise<void> {
    const proc = this.processes.get(pid);
    if (!proc) {
      return;
    }

    // End stdin stream before killing
    const stdin = this.stdinStreams.get(pid);
    if (stdin) {
      try { stdin.end(); } catch { /* ignore */ }
      this.stdinStreams.delete(pid);
    }

    // Try graceful tree-kill first (kills entire process tree)
    try { treeKill(pid, 'SIGTERM'); } catch { /* ignore */ }

    return new Promise<void>((resolve) => {
      // Poll for process exit (exit handler in startWithSpawn/startWithPty deletes from map)
      const checkInterval = setInterval(() => {
        if (!this.processes.has(pid)) {
          clearInterval(checkInterval);
          clearTimeout(killTimer);
          clearTimeout(deadline);
          resolve();
        }
      }, 200);

      // Escalate to SIGKILL after 5 seconds if still alive
      const killTimer = setTimeout(() => {
        try { treeKill(pid, 'SIGKILL'); } catch { /* ignore */ }
      }, 5000);

      // Final deadline: force-cleanup and resolve after 7 seconds
      const deadline = setTimeout(() => {
        clearInterval(checkInterval);
        clearTimeout(killTimer);
        this.processes.delete(pid);
        resolve();
      }, 7000);
    });
  }

  isRunning(pid: number): boolean {
    return this.processes.has(pid);
  }

  async killAll(): Promise<void> {
    const pids = Array.from(this.processes.keys());
    await Promise.all(pids.map((pid) => this.stopClaude(pid)));
  }
}

export const claudeManager = new ClaudeManager();
