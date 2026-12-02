import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { maybeTriggerSync } from './model-sync.js';
import type { CliTool } from './cli-adapters.js';
import { getRawShellInfo } from './cli-adapters.js';
import { getDatabase } from '../db/connection.js';

export interface CliToolStatus {
  tool: string;
  installed: boolean;
  version: string | null;
}

interface CacheEntry {
  status: CliToolStatus;
  timestamp: number;
}

// Every miss launches all CLIs (`--version`), and the new-tab menu asks on each
// open — at 60s that probe burst landed right before the tab's own spawn. Install
// state rarely changes mid-run (a new install needs a restart for PATH anyway);
// ProjectHeader's refresh button forces a re-check.
const CACHE_TTL = 10 * 60_000;
const CHECK_TIMEOUT = 5_000; // 5 seconds
const cache = new Map<string, CacheEntry>();

const TOOLS = [
  { tool: 'claude', command: 'claude' },
  { tool: 'antigravity', command: 'agy' },
  { tool: 'codex', command: 'codex' },
] as const;

// VCS tools listed alongside AI CLIs but skip model-sync — they're not
// model-bearing CLIs, just installation probes for UI guidance.
const VCS_TOOLS = [
  { tool: 'svn', command: 'svn' },
] as const;

/**
 * True when `command` resolves on this process's PATH (with PATHEXT on
 * Windows) — the lookup the spawning shell does, done in-process so it costs
 * no process launch (seconds on PCs where antivirus/DLP stalls spawns).
 */
export async function isOnPath(command: string): Promise<boolean> {
  const extensions = process.platform === 'win32'
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  const candidates = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
    .flatMap((directory) => extensions.map((extension) => path.join(directory, command + extension)));
  const found = await Promise.all(candidates.map((candidate) =>
    fs.promises.access(candidate, fs.constants.X_OK).then(() => true, () => false)));
  return found.includes(true);
}

function checkTool(tool: string, command: string, isVcs = false): Promise<CliToolStatus> {
  return new Promise((resolve) => {
    const opts: { timeout: number; shell?: boolean } = { timeout: CHECK_TIMEOUT };
    // Windows needs shell:true to resolve .cmd shims (claude.cmd, agy.cmd, etc.)
    if (process.platform === 'win32') opts.shell = true;

    execFile(command, ['--version'], opts, async (error, stdout) => {
      if (error) {
        // A timeout or non-zero exit is not proof the binary is missing: a
        // busy machine or a CLI mid-auto-update also fails here, and a false
        // "not installed" gets cached for CACHE_TTL, greying the CLI out in
        // the new-tab menu until it expires. Only trust the PATH lookup for that verdict.
        resolve({ tool, installed: await isOnPath(command), version: null });
        return;
      }
      // Parse version from stdout (first line, trim whitespace)
      const version = stdout.trim().split('\n')[0].trim() || null;
      if (!isVcs) {
        // Await model reconciliation so clients that read /api/models right
        // after this request see the post-sync cli_models state.
        await maybeTriggerSync(tool as CliTool, version);
      }
      resolve({ tool, installed: true, version });
    });
  });
}

/**
 * VCS tools are only probed when at least one project explicitly opted in.
 * This keeps "no SVN here" installs free of stray svn process spawns and
 * the svn entry out of the API response.
 */
function svnRequested(): boolean {
  try {
    const row = getDatabase()
      .prepare('SELECT 1 FROM projects WHERE svn_enabled = 1 LIMIT 1')
      .get();
    return !!row;
  } catch {
    return false;
  }
}

/**
 * Cached single-tool probe (installed + version). Returns null for tools
 * without an installation probe (e.g. raw-shell). The spawn pre-flight uses
 * `isOnPath` instead — this one launches the CLI.
 */
export async function getToolStatus(tool: string): Promise<CliToolStatus | null> {
  const entry = TOOLS.find((t) => t.tool === tool);
  if (!entry) return null;
  const cached = cache.get(tool);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) return cached.status;
  const status = await checkTool(entry.tool, entry.command, false);
  cache.set(tool, { status, timestamp: Date.now() });
  return status;
}

export async function checkAllTools(): Promise<CliToolStatus[]> {
  const now = Date.now();
  const aiNeeds: typeof TOOLS[number][] = [];
  const vcsNeeds: typeof VCS_TOOLS[number][] = [];
  const results: CliToolStatus[] = [];
  const includeSvn = svnRequested();

  for (const t of TOOLS) {
    const cached = cache.get(t.tool);
    if (cached && now - cached.timestamp < CACHE_TTL) results.push(cached.status);
    else aiNeeds.push(t);
  }
  if (includeSvn) {
    for (const t of VCS_TOOLS) {
      const cached = cache.get(t.tool);
      if (cached && now - cached.timestamp < CACHE_TTL) results.push(cached.status);
      else vcsNeeds.push(t);
    }
  }

  const checked = await Promise.all([
    ...aiNeeds.map((t) => checkTool(t.tool, t.command, false)),
    ...vcsNeeds.map((t) => checkTool(t.tool, t.command, true)),
  ]);
  for (const status of checked) {
    cache.set(status.tool, { status, timestamp: now });
    results.push(status);
  }

  // Return in consistent order: AI tools first, then VCS tools (when included)
  const order = [
    ...TOOLS.map((t) => t.tool),
    ...(includeSvn ? VCS_TOOLS.map((t) => t.tool) : []),
  ];
  const ordered = order.map((tool) => results.find((r) => r.tool === tool)!);
  // raw-shell is always available; report the resolved shell name so the UI
  // can label it "Raw Shell (PowerShell)" etc. No process is spawned.
  ordered.push({ tool: 'raw-shell', installed: true, version: getRawShellInfo().name });
  return ordered;
}

export function clearCache(): void {
  cache.clear();
}
