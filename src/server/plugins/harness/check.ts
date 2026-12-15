import os from 'os';
import path from 'path';
import { exists, readTextOrEmpty, safeJoin } from './io.js';
import { adapters } from './adapters/index.js';
import { importsAgents } from './port.js';

// Static harness lint: no AI, just things that are cheap to prove wrong.

export type HarnessIssueCode =
  | 'memoryTooLarge' // detail: "<size> / <limit>"
  | 'missingPath' // detail: the path the file mentions
  | 'skillNoDescription' // detail: skill name
  | 'hookScriptMissing' // detail: script path
  | 'duplicateLines'; // detail: the other file; count: duplicated lines

export interface HarnessIssue {
  code: HarnessIssueCode;
  file: string;
  detail: string;
  count?: number;
  // memoryTooLarge: the numbers behind `detail`, for the UI to format and translate.
  size?: number;
  limit?: number;
  unit?: 'chars' | 'bytes';
}

// Claude Code warns above 40k characters; Codex stops reading AGENTS.md at
// project_doc_max_bytes (32 KiB by default).
const CLAUDE_MD_MAX_CHARS = 40_000;
const AGENTS_MD_MAX_BYTES = 32 * 1024;

/** Relative paths a markdown file names: `inline code` that looks like a path, and Claude @imports. */
export function mentionedPaths(markdown: string): { inline: string[]; imports: string[] } {
  const text = markdown.replace(/```[\s\S]*?```/g, '');
  const inline = new Set<string>();
  for (const [, raw] of text.matchAll(/`([^`\s]+)`/g)) {
    const candidate = raw.replace(/:\d+(:\d+)?$/, '');
    // Needs a separator and a file extension or trailing slash; placeholders,
    // globs, variables, URLs and absolute/home paths are skipped.
    if (!/[\\/]/.test(candidate) || /[<>*{}$|?%]/.test(candidate) || candidate.includes('...')) continue;
    if (/^[a-z][\w+.-]*:/i.test(candidate) || candidate.startsWith('~') || path.isAbsolute(candidate)) continue;
    if (!/\.[A-Za-z0-9]+$/.test(candidate) && !/[\\/]$/.test(candidate)) continue;
    inline.add(candidate);
  }
  const imports = new Set<string>();
  for (const [, target] of text.matchAll(/^@(\S+)[ \t]*$/gm)) {
    if (!target.startsWith('~') && !path.isAbsolute(target)) imports.add(target);
  }
  return { inline: [...inline], imports: [...imports] };
}

/** Script files a hook command runs, with $CLAUDE_PROJECT_DIR resolved to the project root. */
export function hookScripts(command: string): string[] {
  const resolved = command.replace(/"?\$\{?CLAUDE_PROJECT_DIR\}?"?/g, '.');
  return [...resolved.matchAll(/[^\s"'`;|&<>]+\.(?:sh|js|mjs|cjs|ts|py|ps1|bat|cmd)\b/g)]
    .map(([match]) => match)
    // Home (~), other variables ($HOME, %APPDATA%, $(…)) and URLs can't be resolved here.
    .filter((match) => !/[~$%(){}]/.test(match) && !match.includes('://'));
}

function collectCommands(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((item) => collectCommands(item, out));
  else if (value && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) {
      if (key === 'command' && typeof inner === 'string') out.push(inner);
      else collectCommands(inner, out);
    }
  }
  return out;
}

async function pathExists(projectPath: string, target: string): Promise<boolean> {
  try {
    return await exists(path.isAbsolute(target) ? target : safeJoin(projectPath, target));
  } catch {
    return true; // escapes the project: not ours to judge
  }
}

function normalizedLines(text: string): Set<string> {
  const lines = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const normalized = line.replace(/^[\s>*#\-+\d.)]+/, '').replace(/\s+/g, ' ').trim();
    // ponytail: short lines (headings, "## Commands") repeat legitimately; only sentence-length lines count.
    if (normalized.length >= 30 && !normalized.startsWith('<!--')) lines.add(normalized);
  }
  return lines;
}

export async function checkHarness(projectPath: string, home = os.homedir()): Promise<HarnessIssue[]> {
  const claude = await adapters.claude.read(projectPath);
  const codex = await adapters.codex.read(projectPath);
  const antigravity = await adapters.antigravity.read(projectPath);
  const issues: HarnessIssue[] = [];
  const agentsPath = codex.filePaths.memory;

  const tooLarge = (file: string, size: number, limit: number, unit: 'chars' | 'bytes') => {
    if (size > limit) issues.push({ code: 'memoryTooLarge', file, detail: `${size} / ${limit} ${unit}`, size, limit, unit });
  };
  tooLarge(claude.filePaths.memory, claude.memory.length, CLAUDE_MD_MAX_CHARS, 'chars');
  tooLarge(agentsPath, Buffer.byteLength(codex.memory, 'utf8'), AGENTS_MD_MAX_BYTES, 'bytes');

  const memoryFiles = [
    { file: claude.filePaths.memory, text: claude.memory },
    { file: claude.filePaths.localMemory ?? '', text: claude.localMemory ?? '' },
    { file: agentsPath, text: codex.memory },
  ];
  for (const { file, text } of memoryFiles) {
    const { inline, imports } = mentionedPaths(text);
    for (const mentioned of inline) {
      // ponytail: only paths whose top folder exists here count: `src/gone.ts` is a stale
      // reference, `userData/config.json` or `dist/` is about some other place.
      const top = mentioned.replace(/^\.[\\/]/, '').split(/[\\/]/)[0];
      if (!(await pathExists(projectPath, top))) continue;
      if (!(await pathExists(projectPath, mentioned))) issues.push({ code: 'missingPath', file, detail: mentioned });
    }
    for (const imported of imports) {
      if (!(await pathExists(projectPath, imported))) issues.push({ code: 'missingPath', file, detail: imported });
    }
  }

  // Codex and Antigravity read the same .agents/skills folder.
  for (const skill of [...(claude.skills ?? []), ...(codex.skills ?? [])]) {
    if (!skill.description) issues.push({ code: 'skillNoDescription', file: skill.path, detail: skill.name });
  }

  for (const snapshot of [claude, codex, antigravity]) {
    const hooksFile = snapshot.filePaths.hooks ?? snapshot.filePaths.settings;
    for (const command of collectCommands(snapshot.hooks)) {
      for (const script of hookScripts(command)) {
        if (!(await pathExists(projectPath, script))) issues.push({ code: 'hookScriptMissing', file: hooksFile, detail: script });
      }
    }
  }

  const claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const codexHome = process.env.CODEX_HOME || path.join(home, '.codex');
  const pairs = [
    { file: claude.filePaths.memory, text: claude.memory, other: path.join(claudeHome, 'CLAUDE.md') },
    { file: agentsPath, text: codex.memory, other: path.join(codexHome, 'AGENTS.md') },
    { file: agentsPath, text: codex.memory, other: path.join(home, '.gemini', 'GEMINI.md') },
  ];
  for (const { file, text, other } of pairs) {
    const otherText = await readTextOrEmpty(other);
    if (otherText) pushDuplicates(issues, file, text, other, otherText);
  }
  // CLAUDE.md importing AGENTS.md: anything in both is read twice by Claude.
  if (importsAgents(claude.memory)) pushDuplicates(issues, claude.filePaths.memory, claude.memory, agentsPath, codex.memory);

  // Project files relative to the project, global ones under ~.
  const display = (file: string) => {
    const relative = path.relative(projectPath, file);
    return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : file.replace(home, '~');
  };
  return issues.map((issue) => ({
    ...issue,
    file: display(issue.file),
    detail: issue.code === 'duplicateLines' ? display(issue.detail) : issue.detail,
  }));
}

function pushDuplicates(issues: HarnessIssue[], file: string, text: string, other: string, otherText: string): void {
  const otherLines = normalizedLines(otherText);
  const count = [...normalizedLines(text)].filter((line) => otherLines.has(line)).length;
  if (count > 0) issues.push({ code: 'duplicateLines', file, detail: other, count });
}
