import { promises as fs } from 'fs';
import path from 'path';
import { safeJoin } from './io.js';
import { adapters } from './adapters/index.js';
import { SKILL_FOLDERS } from './shared.js';
import type { CliId, McpServer } from './types.js';

// Porting a harness between Claude and Codex/Antigravity (one side is always
// Claude; Codex and Antigravity already share AGENTS.md and .agents/skills).
//
// Claude → Codex/Antigravity: CLAUDE.md goes into AGENTS.md as a marker block
// (re-porting replaces only the block), unless CLAUDE.md already imports
// @AGENTS.md — then AGENTS.md is the shared source and nothing is copied.
// Reverse: CLAUDE.md gets an @AGENTS.md import instead of a copy, so the two
// can't drift. Skills are copied folder by folder; hooks only between Claude
// and Codex, for the events both CLIs fire.

export const PORT_BLOCK_START = '<!-- clitrigger:port-from-claude:start -->';
export const PORT_BLOCK_END = '<!-- clitrigger:port-from-claude:end -->';

/**
 * Whether CLAUDE.md imports AGENTS.md: an `@AGENTS.md` (or `@./AGENTS.md`)
 * token anywhere outside code, which is where Claude Code resolves imports.
 */
export function importsAgents(markdown: string): boolean {
  const prose = markdown.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  return /(^|\s)@(\.\/)?AGENTS\.md(?=\s|$)/.test(prose);
}

const SKILL_FILE = /^SKILL\.md(\.disabled)?$/;

/**
 * A skill folder's other files (scripts, references: relative path → content)
 * and the newest modification time of any file in it, SKILL.md included.
 */
async function readSkillFolder(dir: string): Promise<{ extras: Map<string, Buffer>; newest: number }> {
  const extras = new Map<string, Buffer>();
  let newest = 0;
  const walk = async (relative: string) => {
    const entries = await fs.readdir(path.join(dir, relative), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const child = path.join(relative, entry.name);
      if (entry.isDirectory()) {
        await walk(child);
        continue;
      }
      newest = Math.max(newest, (await fs.stat(path.join(dir, child))).mtimeMs);
      if (relative !== '' || !SKILL_FILE.test(entry.name)) extras.set(child, await fs.readFile(path.join(dir, child)));
    }
  };
  await walk('');
  return { extras, newest };
}

function sameFiles(a: Map<string, Buffer>, b: Map<string, Buffer>): boolean {
  if (a.size !== b.size) return false;
  for (const [file, content] of a) if (!b.get(file)?.equals(content)) return false;
  return true;
}

// $CLAUDE_PROJECT_DIR and friends are unset under Codex: a command using them runs from the wrong path.
const CLAUDE_ENV_REFERENCE = /\$\{?CLAUDE_\w+|%CLAUDE_\w+%/;

// ponytail: the events Claude Code and Codex both define; matchers are copied as-is,
// so a tool matcher the other CLI doesn't know (Edit|Write) simply never fires there.
const SHARED_HOOK_EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']);

export function buildPortedBlock(memory: string): string {
  return [
    PORT_BLOCK_START,
    '<!-- Auto-generated from CLAUDE.md. Edits inside this block are overwritten on re-port. -->',
    memory.trim(),
    PORT_BLOCK_END,
  ].join('\n\n');
}

function blockRange(text: string): [number, number] | null {
  const start = text.indexOf(PORT_BLOCK_START);
  const end = start === -1 ? -1 : text.indexOf(PORT_BLOCK_END, start);
  return end === -1 ? null : [start, end + PORT_BLOCK_END.length];
}

export function hasPortedBlock(text: string): boolean {
  return blockRange(text) !== null;
}

/** A marker edited away or duplicated by hand: guessing the block's extent could delete user text. */
export function hasBrokenMarkers(text: string): boolean {
  const starts = text.split(PORT_BLOCK_START).length - 1;
  const ends = text.split(PORT_BLOCK_END).length - 1;
  if (starts === 0 && ends === 0) return false;
  return starts !== 1 || ends !== 1 || !hasPortedBlock(text);
}

/** The ported text inside the block, without the auto-generated note. */
function blockBody(text: string): string {
  const [start, end] = blockRange(text)!;
  return text
    .slice(start + PORT_BLOCK_START.length, end - PORT_BLOCK_END.length)
    .replace(/<!-- Auto-generated from CLAUDE\.md[^>]*-->/, '')
    .trim();
}

/** Puts `block` where the ported block is, or appends it; text outside the markers is kept. */
export function mergePortedMemory(existing: string, block: string): string {
  const range = blockRange(existing);
  if (range) return existing.slice(0, range[0]) + block + existing.slice(range[1]);
  if (!existing.trim()) return block + '\n';
  return existing.trimEnd() + '\n\n' + block + '\n';
}

export type MemoryAction =
  | 'ported' // CLAUDE.md copied into the AGENTS.md block
  | 'imported' // @AGENTS.md added to CLAUDE.md
  | 'merged' // the old block's place in AGENTS.md now holds CLAUDE.md, which only imports AGENTS.md
  | 'unwrapped' // the old block stays in AGENTS.md as plain text; CLAUDE.md imports AGENTS.md
  | 'sharedSource' // CLAUDE.md already imports AGENTS.md: nothing to copy
  | 'brokenMarkers' // AGENTS.md's block markers were edited by hand: left alone
  | 'empty'
  | 'same';

export interface PortPlan {
  from: CliId;
  to: CliId;
  changed: boolean;
  memory: MemoryAction;
  /** Instruction files as they will be after the port (only the ones that change). */
  files: { path: string; content: string }[];
  // targetNewer: the target's copy was edited after the source's, and the update overwrites that edit.
  skills: { name: string; action: 'add' | 'update' | 'same'; targetNewer?: boolean }[];
  hooks: { event: string; count: number }[];
  skippedHooks: { event: string; reason: 'noEquivalent' | 'claudeEnv' | 'unsupported' }[];
}

/** Plans a port and, unless dryRun, applies it. One side must be 'claude' (the router checks). */
export async function portHarness(projectPath: string, from: CliId, to: CliId, dryRun: boolean): Promise<PortPlan> {
  const source = await adapters[from].read(projectPath);
  const target = await adapters[to].read(projectPath);
  const writes: Array<() => Promise<void>> = [];
  const plan: PortPlan = { from, to, changed: false, memory: 'same', files: [], skills: [], hooks: [], skippedHooks: [] };

  const writeMemory = (cli: CliId, filePath: string, content: string) => {
    plan.files.push({ path: filePath, content });
    writes.push(() => adapters[cli].writeMemory(projectPath, content));
  };

  if (from === 'claude') {
    if (importsAgents(source.memory)) plan.memory = 'sharedSource';
    else if (!source.memory.trim()) plan.memory = 'empty';
    else if (hasBrokenMarkers(target.memory)) plan.memory = 'brokenMarkers';
    else {
      const next = mergePortedMemory(target.memory, buildPortedBlock(source.memory));
      if (next !== target.memory) {
        plan.memory = 'ported';
        writeMemory(to, target.filePaths.memory, next);
      }
    }
  } else if (hasBrokenMarkers(source.memory)) plan.memory = 'brokenMarkers';
  else if (hasPortedBlock(source.memory) && !mergePortedMemory(source.memory, '').trim()) {
    // AGENTS.md is only the copy of CLAUDE.md: nothing new for Claude ('same').
  } else if (hasPortedBlock(source.memory)) {
    // AGENTS.md holds a copy of CLAUDE.md plus its own content. Importing it
    // as-is would make Claude read the copy twice, so CLAUDE.md's current text
    // takes the block's place (unwrapped) and CLAUDE.md keeps only the import.
    // If CLAUDE.md is empty or already imports AGENTS.md, the block is the only
    // copy of those rules: its own text stays, just without the markers.
    const imports = importsAgents(target.memory);
    const claudeBody = target.memory.trim();
    const keepBlock = imports || !claudeBody;
    plan.memory = keepBlock ? 'unwrapped' : 'merged';
    writeMemory(from, source.filePaths.memory, mergePortedMemory(source.memory, keepBlock ? blockBody(source.memory) : claudeBody));
    if (!imports) writeMemory(to, target.filePaths.memory, '@AGENTS.md\n');
  } else if (!source.memory.trim()) plan.memory = 'empty';
  else if (!importsAgents(target.memory)) {
    plan.memory = 'imported';
    writeMemory(to, target.filePaths.memory, target.memory.trim() ? `@AGENTS.md\n\n${target.memory}` : '@AGENTS.md\n');
  }

  for (const skill of (source.skills ?? []).filter((s) => s.enabled)) {
    const existing = target.skills?.find((s) => s.name === skill.name);
    const sourceDir = path.dirname(skill.path);
    const targetDir = safeJoin(projectPath, ...SKILL_FOLDERS[to], skill.name);
    const sourceFolder = await readSkillFolder(sourceDir);
    const targetFolder = existing ? await readSkillFolder(targetDir) : { extras: new Map<string, Buffer>(), newest: 0 };
    const sourceExtras = sourceFolder.extras;
    const targetExtras = targetFolder.extras;
    const same = !!existing && existing.content === skill.content && sameFiles(sourceExtras, targetExtras);
    const action = !existing ? 'add' : same ? 'same' : 'update';
    // A port writes every target file, so after one the target is newest until
    // someone edits a side. ponytail: newest-edit-wins guess; edits on both sides
    // are only flagged when the target's was the later one.
    const targetNewer = action === 'update' && targetFolder.newest > sourceFolder.newest;
    plan.skills.push({ name: skill.name, action, ...(targetNewer ? { targetNewer } : {}) });
    if (action === 'same') continue;
    writes.push(async () => {
      // The target folder ends up a copy of the source: files the source no
      // longer has go. SKILL.md itself goes through writeSkill so a skill parked
      // as disabled in the target stays off.
      for (const file of targetExtras.keys()) {
        if (!sourceExtras.has(file)) await fs.rm(path.join(targetDir, file), { force: true });
      }
      await fs.cp(sourceDir, targetDir, {
        recursive: true,
        filter: (src) => path.dirname(src) !== sourceDir || !SKILL_FILE.test(path.basename(src)),
      });
      await adapters[to].writeSkill!(projectPath, skill.name, skill.content);
    });
  }

  if (from === 'antigravity' || to === 'antigravity') {
    // Antigravity names its hook groups and its tool names differ; not converted.
    for (const event of Object.keys(source.hooks ?? {})) plan.skippedHooks.push({ event, reason: 'unsupported' });
  } else {
    const merged: Record<string, unknown> = { ...(target.hooks ?? {}) };
    for (const [event, entries] of Object.entries(source.hooks ?? {})) {
      if (!Array.isArray(entries)) continue;
      if (!SHARED_HOOK_EVENTS.has(event)) {
        plan.skippedHooks.push({ event, reason: 'noEquivalent' });
        continue;
      }
      const current = Array.isArray(merged[event]) ? [...(merged[event] as unknown[])] : [];
      const parked = target.disabledHooks?.[event];
      const known = new Set([...current, ...(Array.isArray(parked) ? parked : [])].map((entry) => JSON.stringify(entry)));
      let count = 0;
      for (const entry of entries) {
        const json = JSON.stringify(entry);
        if (from === 'claude' && CLAUDE_ENV_REFERENCE.test(json)) {
          plan.skippedHooks.push({ event, reason: 'claudeEnv' });
          continue;
        }
        if (known.has(json)) continue;
        current.push(entry);
        count++;
      }
      if (count > 0) {
        merged[event] = current;
        plan.hooks.push({ event, count });
      }
    }
    if (plan.hooks.length > 0) writes.push(() => adapters[to].writeHooks!(projectPath, merged));
  }

  plan.changed = writes.length > 0;
  if (!dryRun) for (const write of writes) await write();
  return plan;
}

function sameServer(a: McpServer, b: McpServer): boolean {
  // Transport is left out: Codex reads every URL server back as http. An empty
  // env/args/headers equals a missing one (Codex/Antigravity drop empty objects on write).
  const clean = (value: unknown) => (value && typeof value === 'object' && Object.keys(value).length === 0 ? undefined : value);
  const key = (s: McpServer) => JSON.stringify([s.command, s.args, s.env, s.url, s.headers].map(clean));
  return key(a) === key(b);
}

export interface McpSyncResult {
  cli: CliId;
  added: string[];
  updated: string[];
  // Servers using ${VAR}: only Claude is known to expand it; copied as-is they'd break.
  skipped: string[];
}

const ENV_REFERENCE = /\$\{[^}]+\}/;

/** Adds or updates `from`'s MCP servers in each target CLI. Never removes a server. */
export async function syncMcpServers(projectPath: string, from: CliId, to: CliId[], dryRun: boolean): Promise<McpSyncResult[]> {
  const servers = (await adapters[from].read(projectPath)).mcp;
  const results: McpSyncResult[] = [];
  for (const cli of to) {
    const current = (await adapters[cli].read(projectPath)).mcp;
    const result: McpSyncResult = { cli, added: [], updated: [], skipped: [] };
    for (const server of servers) {
      if (cli !== 'claude' && ENV_REFERENCE.test(JSON.stringify([server.command, server.args, server.env, server.url, server.headers]))) {
        result.skipped.push(server.alias);
        continue;
      }
      const existing = current.find((s) => s.alias === server.alias);
      if (existing && sameServer(existing, server)) continue;
      (existing ? result.updated : result.added).push(server.alias);
      if (!dryRun) await adapters[cli].upsertMcp(projectPath, server);
    }
    results.push(result);
  }
  return results;
}
