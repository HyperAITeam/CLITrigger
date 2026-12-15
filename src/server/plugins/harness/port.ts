import { promises as fs } from 'fs';
import path from 'path';
import { safeJoin } from './io.js';
import { adapters, SKILLS_BASE } from './adapters/index.js';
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

const IMPORT_AGENTS = /^@AGENTS\.md[ \t]*$/m;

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
  const end = text.indexOf(PORT_BLOCK_END);
  return start !== -1 && end > start ? [start, end + PORT_BLOCK_END.length] : null;
}

export function hasPortedBlock(text: string): boolean {
  return blockRange(text) !== null;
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
  | 'sharedSource' // CLAUDE.md already imports AGENTS.md: nothing to copy
  | 'empty'
  | 'same';

export interface PortPlan {
  from: CliId;
  to: CliId;
  changed: boolean;
  memory: MemoryAction;
  /** Instruction files as they will be after the port (only the ones that change). */
  files: { path: string; content: string }[];
  skills: { name: string; action: 'add' | 'update' | 'same' }[];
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
    if (IMPORT_AGENTS.test(source.memory)) plan.memory = 'sharedSource';
    else if (!source.memory.trim()) plan.memory = 'empty';
    else {
      const next = mergePortedMemory(target.memory, buildPortedBlock(source.memory));
      if (next !== target.memory) {
        plan.memory = 'ported';
        writeMemory(to, target.filePaths.memory, next);
      }
    }
  } else if (hasPortedBlock(source.memory) && !mergePortedMemory(source.memory, '').trim()) {
    // AGENTS.md is only the copy of CLAUDE.md: nothing new for Claude ('same').
  } else if (hasPortedBlock(source.memory)) {
    // AGENTS.md holds a copy of CLAUDE.md plus its own content. Importing it
    // as-is would make Claude read the copy twice, so CLAUDE.md's current text
    // takes the block's place (unwrapped) and CLAUDE.md keeps only the import.
    const claudeBody = target.memory.replace(IMPORT_AGENTS, '').trim();
    plan.memory = 'merged';
    writeMemory(from, source.filePaths.memory, mergePortedMemory(source.memory, claudeBody));
    writeMemory(to, target.filePaths.memory, '@AGENTS.md\n');
  } else if (!source.memory.trim()) plan.memory = 'empty';
  else if (!IMPORT_AGENTS.test(target.memory)) {
    plan.memory = 'imported';
    writeMemory(to, target.filePaths.memory, target.memory.trim() ? `@AGENTS.md\n\n${target.memory}` : '@AGENTS.md\n');
  }

  for (const skill of (source.skills ?? []).filter((s) => s.enabled)) {
    const existing = target.skills?.find((s) => s.name === skill.name);
    // ponytail: only SKILL.md is compared; a change to another file in the skill folder alone reads as 'same'.
    const action = !existing ? 'add' : existing.content === skill.content ? 'same' : 'update';
    plan.skills.push({ name: skill.name, action });
    if (action === 'same') continue;
    writes.push(async () => {
      // Scripts and references travel with the skill. SKILL.md itself goes
      // through writeSkill so a skill parked as disabled in the target stays off.
      await fs.cp(path.dirname(skill.path), safeJoin(projectPath, ...SKILLS_BASE[to], skill.name), {
        recursive: true,
        filter: (src) => !/^SKILL\.md(\.disabled)?$/.test(path.basename(src)),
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
        // $CLAUDE_PROJECT_DIR and friends are unset under Codex: the command would run from the wrong path.
        if (from === 'claude' && json.includes('CLAUDE_')) {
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
  // Transport is left out: Codex reads every URL server back as http.
  const key = (s: McpServer) => JSON.stringify([s.command, s.args, s.env, s.url, s.headers]);
  return key(a) === key(b);
}

export interface McpSyncResult {
  cli: CliId;
  added: string[];
  updated: string[];
}

/** Adds or updates `from`'s MCP servers in each target CLI. Never removes a server. */
export async function syncMcpServers(projectPath: string, from: CliId, to: CliId[], dryRun: boolean): Promise<McpSyncResult[]> {
  const servers = (await adapters[from].read(projectPath)).mcp;
  const results: McpSyncResult[] = [];
  for (const cli of to) {
    const current = (await adapters[cli].read(projectPath)).mcp;
    const result: McpSyncResult = { cli, added: [], updated: [] };
    for (const server of servers) {
      const existing = current.find((s) => s.alias === server.alias);
      if (existing && sameServer(existing, server)) continue;
      (existing ? result.updated : result.added).push(server.alias);
      if (!dryRun) await adapters[cli].upsertMcp(projectPath, server);
    }
    results.push(result);
  }
  return results;
}
