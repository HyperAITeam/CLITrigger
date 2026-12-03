import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import type { AgentStateHints } from './agent-state-detector.js';

export type CliTool = 'claude' | 'antigravity' | 'codex' | 'raw-shell';
export type CliMode = 'headless' | 'interactive' | 'verbose';
export type SandboxMode = 'strict' | 'permissive';

export interface ProbedModel {
  value: string;
  label: string;
}

const PROBE_TIMEOUT_MS = 5_000;

/**
 * Best-effort parse of a CLI --help dump to extract supported model identifiers.
 *
 * Heuristic: looks for lines that mention the `--model` flag and collects any
 * comma/space-separated identifiers on the same (or next) line that match
 * known model naming patterns (e.g. "claude-sonnet-4-6", "gpt-4.1", "o3",
 * "gemini-2.5-pro"). Returns an empty array if nothing plausible is found;
 * callers should treat empty as "probe failed, use registry".
 */
export function parseHelpForModels(helpText: string): ProbedModel[] {
  if (!helpText || typeof helpText !== 'string') return [];

  // Identifier shape CLI vendors tend to use for model slugs
  const modelIdPattern = /\b(?:claude-[a-z0-9-]+|gpt-[0-9][0-9a-z.-]*|o[0-9][0-9a-z.-]*|gemini-[0-9][0-9a-z.-]*)\b/gi;

  const lines = helpText.split(/\r?\n/);
  const collected = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/--model\b/i.test(line)) continue;
    // Scan current line + next 3 lines (help text often puts choices below)
    const window = lines.slice(i, Math.min(i + 4, lines.length)).join(' ');
    const matches = window.match(modelIdPattern);
    if (matches) {
      for (const m of matches) collected.add(m.toLowerCase());
    }
  }

  return Array.from(collected).map((value) => ({ value, label: value }));
}

function runHelp(command: string): Promise<string | null> {
  return new Promise((resolve) => {
    const opts: { timeout: number; shell?: boolean; maxBuffer: number } = {
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    };
    if (process.platform === 'win32') opts.shell = true;
    execFile(command, ['--help'], opts, (error, stdout, stderr) => {
      if (error && !stdout && !stderr) {
        resolve(null);
        return;
      }
      resolve((stdout || '') + '\n' + (stderr || ''));
    });
  });
}

async function probeViaHelp(command: string): Promise<ProbedModel[] | null> {
  try {
    const help = await runHelp(command);
    if (!help) return null;
    const parsed = parseHelpForModels(help);
    return parsed.length > 0 ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The CLI rejected one of our flags — i.e. the user's CLI updated under us
 * (agy 1.5 dropping --headless, --print turning into a value flag). Read from
 * the run's output after a failed exit. Not checked up front against
 * `--help`: CLIs hide valid flags there (claude 2.1 omits --max-turns), so a
 * help-based gate would block working runs.
 */
export function detectRejectedFlag(output: string): string | null {
  const patterns = [
    /unknown option '(-[^']+)'/i, // claude (commander)
    /unexpected argument '(-[^']+)' found/i, // codex (clap)
    /flags? provided but not defined: (-\S+)/i, // agy (Go flag)
    /flag needs an argument: (-\S+)/i, // agy (Go flag)
  ];
  for (const re of patterns) {
    const m = output.match(re);
    if (m) return m[1];
  }
  return null;
}

// Allowed CLI option patterns (flags that are safe to pass through)
const ALLOWED_OPTION_PATTERN = /^--?[a-zA-Z][a-zA-Z0-9_-]*(?:=\S+)?$/;

// Dangerous shell characters that could enable injection
const DANGEROUS_CHARS = /[;&|`$(){}[\]<>!#~'"\\]/;

/**
 * Validate and sanitize extra CLI options from user input.
 * Only allows simple flags like --flag or --flag=value.
 */
export function sanitizeExtraOptions(extraOptions: string): string[] {
  if (!extraOptions || typeof extraOptions !== 'string') return [];

  const parts = extraOptions.split(/\s+/).filter(Boolean);
  const sanitized: string[] = [];

  for (const part of parts) {
    if (DANGEROUS_CHARS.test(part)) {
      console.warn(`Rejected dangerous CLI option: ${part}`);
      continue;
    }
    if (!ALLOWED_OPTION_PATTERN.test(part)) {
      console.warn(`Rejected invalid CLI option format: ${part}`);
      continue;
    }
    sanitized.push(part);
  }

  return sanitized;
}

/**
 * A rule for auto-responding to a CLI's in-process prompt (trust dialog,
 * update notice, etc). Matched against PTY stdout after ANSI stripping.
 */
export interface AutoRespondRule {
  /** Label for logs */
  name: string;
  /** Regex to match the prompt in the stripped PTY output */
  pattern: RegExp;
  /** Exact string written to PTY in response (include trailing \r to submit) */
  response: string;
  /**
   * If true, defer initial-prompt delivery until this rule's pattern stops
   * matching AND the ready indicator appears. Use for trust dialogs that
   * steal stdin. Non-blocking rules (e.g. update prompts) get dismissed in
   * place without holding up the initial prompt.
   */
  blocksInitialPrompt?: boolean;
}

export interface CliAdapter {
  /** Executable command name */
  command: string;
  /** Display name for logs */
  displayName: string;
  /** Whether this CLI supports long-lived interactive sessions */
  supportsInteractive?: boolean;
  /** Build the args array for spawning */
  buildArgs(opts: { mode: CliMode; prompt: string; model?: string; extraOptions?: string; maxTurns?: number; workDir?: string; projectPath?: string; sandboxMode?: SandboxMode; continueSession?: boolean; cliSessionId?: string }): string[];
  /** Whether this mode needs stdin pipe */
  needsStdin(mode: CliMode): boolean;
  /** Format prompt for stdin delivery */
  formatStdinPrompt(prompt: string, mode?: CliMode): string;
  /** Whether this CLI requires a TTY (pseudo-terminal) to run */
  requiresTty?: boolean;
  /**
   * Headless spawn runs the binary itself, never through cmd.exe: set when the
   * prompt travels in argv, where a shell would parse `&`/`|` in task text.
   * Requires a real executable on PATH (not a .cmd shim).
   */
  spawnDirect?: boolean;
  /** Output format: 'stream-json' for structured JSON lines, 'text' for plain text */
  outputFormat?: 'text' | 'stream-json';
  /**
   * Defer writing the initial prompt to PTY stdin until the CLI's ready
   * indicator appears (or a fallback timeout elapses). Prevents the prompt
   * from being consumed by startup banners or trust dialogs.
   */
  delayStdinUntilReady?: boolean;
  /**
   * Regex that matches the CLI's "ready for input" state in stripped PTY
   * output. Used both to time initial-prompt delivery and to detect the
   * end of a blocking auto-respond rule (e.g. trust dialog dismissed).
   */
  readyIndicatorPattern?: RegExp;
  /** Ordered list of prompts to auto-respond to while the PTY runs */
  autoRespondRules?: AutoRespondRule[];
  /**
   * Byte sequence written to PTY stdin to submit a line of user input.
   * Replaces a trailing '\n' in writes going through the interactive relay
   * and the initial-prompt delivery. Default: '\r'. Some TUIs (e.g. Antigravity)
   * only treat '\r\n' as Enter; others need '\n'.
   */
  stdinSubmitSequence?: string;
  /** Extra environment for every spawn of this CLI. */
  env?: Record<string, string>;
  /**
   * Regexes the agent-state detector runs over stripped PTY output to tell
   * working (spinner) from blocked (dialog). Absent → state stays `unknown`.
   */
  agentStateHints?: AgentStateHints;
  /**
   * Best-effort probe for currently supported models. Returns null when the
   * CLI is unreachable or its help output yields no recognizable model ids;
   * callers should fall back to the bundled registry.
   */
  probeModels?(): Promise<ProbedModel[] | null>;
}

const TASK_COMPLETION_SUFFIX = `

IMPORTANT: Work efficiently and stop when done.
- Use grep/glob to find target files. Do NOT read every file or use Explore agents for simple tasks.
- Only read files you need to modify. Make edits directly without re-reading.
- Once complete, commit all changes and stop. No additional refactoring, testing, or review.`;

const claudeAdapter: CliAdapter = {
  command: 'claude',
  displayName: 'Claude CLI',
  supportsInteractive: true,
  outputFormat: 'stream-json',
  delayStdinUntilReady: true,
  readyIndicatorPattern: /Welcome\s*back|›|>\s*$/,
  autoRespondRules: [
    {
      name: 'claude-trust',
      pattern: /Yes,\s*I\s*trust\s*this/i,
      response: '\r',
      blocksInitialPrompt: true,
    },
  ],
  // `Yes, I trust` is deliberately absent from `blocked`: the auto-respond rule
  // above answers it within milliseconds, so nothing would flip the state back.
  // `title` is the primary signal (same rules as herdr's claude.toml): Claude
  // Code sets the terminal title to "◐ <name>"/"◑ <name>" while a turn runs and
  // "✳ <name>" when it is back at the prompt. Sticky and independent of how the
  // spinner line is painted, so a minutes-long thinking pause stays `working`.
  // The `working` regex below is the fallback for PTYs where no title arrives.
  // `working` alternatives, in order: legacy "(esc to interrupt)" hint; the
  // long-thinking status "still thinking with xhigh effort", which Claude Code
  // 2.1.x repaints colour-pulsing several times a second with or without the
  // glyph (nothing else matched those frames → 1s quiet timer flapped
  // working→blocked and spammed notifications); the first spinner paint
  // "✻ Kneading…" (glyph + verb + ellipsis); tool status sub-lines; and the
  // ~10Hz repaint frames, which after ANSI stripping are the glyph plus a few
  // words or recoloured single letters (" ✽ d g ", " ✢ still thinking … ").
  // Those last rules are anchored to the whole chunk so prose never matches;
  // ASCII `*`/`·` only take single letters so markdown bullets stay out.
  agentStateHints: {
    title: { working: /^[⠀-⣿◐-◓] /, idle: /^✳ / },
    working: /esc to interrupt|still thinking|[✶✻✽✢✧✦✱✳⊹◈⟡⋆✸✹✺⊛⊕⊗]\s*\S[^\n]{0,60}…|⎿\s*(?:Running|Waiting|Thinking|Working)|^\s*[✶✻✽✢✧✦✱✳](?:\s+\S+){0,8}\s*$|^\s*[·*+](?:\s+\S){0,6}\s*$/,
    blocked: /Do you want to|Would you like to|Yes, allow|Allow once|Yes, I accept|❯\s*1\.|\(y\/n\)|Esc to cancel/i,
  },
  buildArgs({ mode, prompt, model, extraOptions, maxTurns, sandboxMode, continueSession, cliSessionId }) {
    const args: string[] = [];
    if (sandboxMode === 'strict') {
      // Interactive: auto mode's classifier approves safe actions and asks the
      // user otherwise. Headless has nobody to ask, so todos keep dontAsk plus
      // the allowlist the orchestrator writes to .claude/settings.json.
      args.push('--permission-mode', mode === 'interactive' ? 'auto' : 'dontAsk');
    } else {
      args.push('--dangerously-skip-permissions');
    }
    if (mode !== 'interactive') {
      args.push('--print', '--verbose', '--output-format', 'stream-json');
    }
    // Pin the conversation UUID on start so resume can target it exactly;
    // sessions started before the id was stored fall back to --continue.
    if (continueSession) {
      if (cliSessionId) args.push('--resume', cliSessionId);
      else args.push('--continue');
    } else if (cliSessionId) {
      args.push('--session-id', cliSessionId);
    }
    if (model) args.push('--model', model);
    if (maxTurns && maxTurns > 0) args.push('--max-turns', String(maxTurns));
    if (extraOptions) {
      args.push(...sanitizeExtraOptions(extraOptions));
    }
    // Prompt is delivered via stdin pipe (avoids shell escaping issues with newlines)
    return args;
  },
  needsStdin(_mode) {
    return true;
  },
  formatStdinPrompt(prompt, mode) {
    if (mode === 'interactive') return prompt + '\n';
    return prompt + TASK_COMPLETION_SUFFIX + '\n';
  },
  probeModels() {
    return probeViaHelp('claude');
  },
};

const antigravityAdapter: CliAdapter = {
  command: 'agy',
  displayName: 'Antigravity CLI',
  supportsInteractive: true,
  spawnDirect: true,
  delayStdinUntilReady: true,
  // PROVISIONAL (agy not yet installed for verification): Antigravity's TUI is
  // an Ink-based rewrite like Gemini's, so \r\n is the likely Enter sequence.
  // Confirm against a real `agy` session and adjust to '\r' if a lone CR submits.
  stdinSubmitSequence: '\r\n',
  // Turns off the startup update check, so no update screen can take the
  // auto-typed first prompt's Enter (the name is in agy.exe's strings).
  env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
  // PROVISIONAL: welcome/ready tokens. Broadened to also match the generic
  // cursor glyphs; refine once a real `agy` startup is captured in logs.
  readyIndicatorPattern: /Type your message|Shortcuts|ctrl\+y|›|>\s*$/i,
  autoRespondRules: [
    {
      name: 'antigravity-trust-folder',
      // PROVISIONAL: first-run folder trust dialog. Option 1 = trust current dir.
      pattern: /Do you trust the files in this folder\?|Trust folder/i,
      response: '1\r',
      blocksInitialPrompt: true,
    },
    {
      // PROVISIONAL: decline updates to avoid unexpected CLI changes mid-session.
      name: 'antigravity-update-prompt',
      pattern: /update available.*\(y\/n\)|install.*new.*version.*\?/i,
      response: 'n\r',
    },
  ],
  buildArgs({ mode, prompt, model, extraOptions, sandboxMode, continueSession }) {
    // Antigravity CLI (`agy`):
    //   --dangerously-skip-permissions auto-approves all tool actions (file writes, shell).
    //   Strict interactive sessions drop it so agy asks the user. Headless always
    //   keeps it: nobody can answer, and agy 1.1.20's --sandbox hangs headless on Windows.
    //   --print <prompt> runs one turn non-interactively (agy 1.5 dropped --headless).
    //   Verified on agy 1.5.18: --print takes the prompt as its value and ignores
    //   stdin, so the prompt goes in argv — hence spawnDirect (no cmd.exe).
    //   --continue resumes the most recent conversation.
    const args: string[] = [];
    if (mode !== 'interactive' || sandboxMode !== 'strict') args.push('--dangerously-skip-permissions');
    if (mode !== 'interactive') args.push('--print', prompt);
    if (continueSession) args.push('--continue');
    if (model) args.push('--model', model);
    if (extraOptions) {
      args.push(...sanitizeExtraOptions(extraOptions));
    }
    return args;
  },
  needsStdin(mode) {
    return mode === 'interactive';
  },
  formatStdinPrompt(prompt) {
    return prompt + '\n';
  },
  probeModels() {
    return probeViaHelp('agy');
  },
};

const codexAdapter: CliAdapter = {
  command: 'codex',
  displayName: 'Codex CLI',
  supportsInteractive: true,
  delayStdinUntilReady: true,
  // Typical Codex TUI input-cursor glyphs. 5s fallback in claude-manager handles miss.
  readyIndicatorPattern: /▍|›|>\s*$/,
  // No auto-respond rules yet — add once real startup/update prompts are captured.
  autoRespondRules: [],
  buildArgs({ mode, prompt, model, extraOptions, workDir, projectPath, sandboxMode, continueSession }) {
    const args: string[] = [];
    if (mode !== 'interactive') {
      args.push('exec');
      // codex exec aborts in a non-trusted / non-git dir unless this is set;
      // worktrees & untrusted project paths can't show the interactive trust prompt.
      args.push('--skip-git-repo-check');
      if (continueSession) {
        args.push('resume', '--last');
      }
    }
    if (sandboxMode === 'strict') {
      // workspace-write sandbox (codex 0.149 removed the old --full-auto alias) with --add-dir
      // for git metadata: worktree metadata lives at <projectPath>/.git/worktrees/.
      // The TUI also routes approval requests through Codex's automatic review
      // (--approve-for-me implies workspace-write); exec can't prompt anyway.
      args.push(...(mode === 'interactive' ? ['--approve-for-me'] : ['--sandbox', 'workspace-write']));
      if (workDir && projectPath && workDir !== projectPath) {
        const gitDir = path.join(projectPath, '.git');
        args.push('--add-dir', gitDir);
      }
    } else {
      args.push('--dangerously-bypass-approvals-and-sandbox');
    }
    // The TUI's startup "Update available" dialog defaults to "Update now", so the
    // auto-delivered first prompt's Enter ran `npm install -g @openai/codex`.
    if (mode === 'interactive') args.push('-c', 'check_for_update_on_startup=false');
    if (model) args.push('--model', model);
    if (extraOptions) {
      args.push(...sanitizeExtraOptions(extraOptions));
    }
    return args;
  },
  needsStdin(_mode) {
    return true;
  },
  formatStdinPrompt(prompt) {
    return prompt + '\n';
  },
  probeModels() {
    return probeViaHelp('codex');
  },
};

// Raw OS shell session. No AI CLI involved — spawns the platform's default
// interactive shell so the session window doubles as a regular terminal.
// Initial prompt / memory injection / sandbox / --continue are all bypassed
// by session-manager when the tool is raw-shell.
function detectRawShellCommand(): { command: string; args: string[] } {
  if (process.platform === 'win32') {
    return { command: 'cmd.exe', args: [] };
  }
  const sh = process.env.SHELL || '/bin/bash';
  return { command: sh, args: ['-i'] };
}

const rawShellInfo = detectRawShellCommand();

// Friendly name of the shell raw-shell actually spawns, for the UI dropdown
// (e.g. "Raw Shell (PowerShell)"). Derived from the resolved command basename.
export function getRawShellInfo(): { command: string; args: string[]; name: string } {
  const base = rawShellInfo.command.split(/[\\/]/).pop()!.replace(/\.exe$/i, '').toLowerCase();
  const PRETTY: Record<string, string> = {
    powershell: 'PowerShell',
    pwsh: 'PowerShell 7',
    cmd: 'Command Prompt',
    bash: 'bash',
    zsh: 'zsh',
    fish: 'fish',
    sh: 'sh',
  };
  return { ...rawShellInfo, name: PRETTY[base] ?? base };
}

export interface ShellOption { id: string; name: string; command: string; args: string[] }

function findOnPath(exe: string): boolean {
  return (process.env.PATH || '').split(path.delimiter).some((dir) => !!dir && fs.existsSync(path.join(dir, exe)));
}

// Shells offered in the new-tab menu, detected once at startup. The client
// only ever sends back an id, so the spawned command always comes from here.
function detectShells(): ShellOption[] {
  if (process.platform === 'win32') {
    const shells: ShellOption[] = [
      { id: 'cmd', name: 'Command Prompt', command: 'cmd.exe', args: [] },
      { id: 'powershell', name: 'Windows PowerShell', command: 'powershell.exe', args: ['-NoLogo'] },
    ];
    if (findOnPath('pwsh.exe')) shells.push({ id: 'pwsh', name: 'PowerShell 7', command: 'pwsh.exe', args: ['-NoLogo'] });
    const gitBash = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe');
    if (fs.existsSync(gitBash)) shells.push({ id: 'git-bash', name: 'Git Bash', command: gitBash, args: ['--login', '-i'] });
    if (findOnPath('wsl.exe')) shells.push({ id: 'wsl', name: 'WSL', command: 'wsl.exe', args: [] });
    return shells;
  }
  let listed: string[] = [];
  try {
    listed = fs.readFileSync('/etc/shells', 'utf8').split('\n').map((l) => l.trim()).filter((l) => l.startsWith('/'));
  } catch { /* no /etc/shells — $SHELL only */ }
  const shells: ShellOption[] = [];
  for (const p of [rawShellInfo.command, ...listed]) {
    const name = path.basename(p);
    if (shells.some((s) => s.id === name) || !fs.existsSync(p)) continue;
    shells.push({ id: name, name, command: p, args: ['-i'] });
  }
  return shells;
}

const availableShells = detectShells();

export function getAvailableShells(): ShellOption[] {
  return availableShells;
}

const rawShellAdapter: CliAdapter = {
  command: rawShellInfo.command,
  displayName: 'Raw Shell',
  supportsInteractive: true,
  requiresTty: true,
  outputFormat: 'text',
  delayStdinUntilReady: false,
  stdinSubmitSequence: '\r',
  buildArgs() {
    return [...rawShellInfo.args];
  },
  needsStdin() {
    return true;
  },
  formatStdinPrompt() {
    return '';
  },
};

const adapters: Record<CliTool, CliAdapter> = {
  claude: claudeAdapter,
  antigravity: antigravityAdapter,
  codex: codexAdapter,
  'raw-shell': rawShellAdapter,
};

export function getAdapter(tool: CliTool): CliAdapter {
  return adapters[tool] ?? adapters.claude;
}

// Raw-shell adapter for a shell picked in the new-tab menu; unknown or absent
// ids fall back to the platform default shell.
export function getShellAdapter(shellId?: string | null): CliAdapter {
  const shell = availableShells.find((s) => s.id === shellId);
  if (!shell) return rawShellAdapter;
  return { ...rawShellAdapter, command: shell.command, buildArgs: () => [...shell.args] };
}

export function supportsInteractiveMode(tool: CliTool): boolean {
  return !!getAdapter(tool).supportsInteractive;
}
