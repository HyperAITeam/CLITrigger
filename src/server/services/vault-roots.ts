import fs from 'fs';
import os from 'os';
import path from 'path';
import * as queries from '../db/queries.js';
import { scanVault, scanVaultFiles, type VaultFile } from './file-scanner.js';

// The Documents tab can include folders outside the project ("linked
// folders", projects.vault_links). Each shows up as a virtual top-level
// folder `@<alias>`, so a vault path stays one plain project-relative string:
// tag rows, injection paths and MCP arguments keep their shape. Each linked
// folder is its own root — its own .vaultignore, and app tags stored by
// absolute path so every project linking it shares them.
export const LINK_PREFIX = '@';

/** CLITrigger's own docs folder in every project, always shown in the Documents tab. */
export const APP_DOCS_DIR = '.clitrigger';

/** Creates <project>/.clitrigger; skipped when the project folder is missing (unplugged drive). */
export function ensureAppDocsDir(projectPath: string): void {
  try {
    if (fs.existsSync(projectPath)) fs.mkdirSync(path.join(projectPath, APP_DOCS_DIR), { recursive: true });
  } catch { /* read-only folder: the tab just doesn't show it */ }
}
const ALIAS_RE = /^[\p{L}\p{N}_.-]{1,40}$/u;

export interface VaultLink {
  alias: string;
  /** Canonical absolute folder path, forward slashes. */
  path: string;
  /** An agent CLI's memory folder linked by default (never stored, can't be unlinked). */
  builtin?: true;
  /** Only these files (relative to `path`) are listed, scanned and reachable: a link to the home folder. */
  only?: string[];
}

/** The agent CLIs' global instruction files (CLAUDE.md, AGENTS.md, GEMINI.md), linked by default. */
export const GLOBAL_INSTRUCTIONS_ALIAS = 'global-instructions';

type VaultProject = Pick<queries.Project, 'id' | 'path' | 'vault_links'>;

// Each agent CLI's own auto-memory folder, linked into every project by
// default so its memory shows up in the Documents tab. Computed, not stored in
// vault_links: the MCP doc-writing flow picks a vault_links folder to write
// into, and agent memory must not become that target. Shown only when it exists.
// ponytail: existence cached 5s per project (6 disk checks ≈ 0.6ms per @-path resolve
// otherwise); a folder that appears or vanishes shows up within that window.
const AGENT_LINK_TTL_MS = 5000;
const agentLinkCache = new Map<string, { at: number; links: VaultLink[] }>();

function agentMemoryLinks(projectPath: string): VaultLink[] {
  const hit = agentLinkCache.get(projectPath);
  if (hit && Date.now() - hit.at < AGENT_LINK_TTL_MS) return hit.links;
  const home = os.homedir();
  const project = path.resolve(projectPath);
  const claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const codexHome = process.env.CODEX_HOME || path.join(home, '.codex');
  const candidates = [
    // ponytail: Claude names the folder after the project path with every non-alphanumeric
    // char as '-'; if that differs (e.g. very long paths) the folder isn't found and isn't linked.
    { alias: 'claude-memory', dir: path.join(claudeHome, 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'), 'memory') },
    { alias: 'codex-memory', dir: path.join(codexHome, 'memories') },
    { alias: 'antigravity-knowledge', dir: path.join(home, '.gemini', 'antigravity-cli', 'knowledge') },
  ];
  const links = candidates
    .filter(({ dir }) => fs.existsSync(dir) && !isInside(dir, project) && !isInside(project, dir))
    .map(({ alias, dir }): VaultLink => ({ alias, path: tagKey(dir), builtin: true }));
  // Global instruction files: the home folder limited to them, since those config
  // folders also hold credentials and every project's history.
  // ponytail: a CLAUDE_CONFIG_DIR/CODEX_HOME outside home is skipped.
  const only = [path.join(claudeHome, 'CLAUDE.md'), path.join(codexHome, 'AGENTS.md'), path.join(home, '.gemini', 'GEMINI.md')]
    .filter((file) => isInside(home, file) && fs.existsSync(file))
    .map((file) => tagKey(path.relative(home, file)));
  if (only.length > 0) links.push({ alias: GLOBAL_INSTRUCTIONS_ALIAS, path: tagKey(home), builtin: true, only });
  agentLinkCache.set(projectPath, { at: Date.now(), links });
  return links;
}

/** Stored linked folders plus the agent memory folders (a stored alias or folder wins). */
export function projectVaultLinks(project: Pick<queries.Project, 'path' | 'vault_links'>): VaultLink[] {
  const stored = parseVaultLinks(project.vault_links);
  const taken = (link: VaultLink) => stored.some((s) => s.alias.toLowerCase() === link.alias.toLowerCase() || s.path === link.path);
  return [...stored, ...agentMemoryLinks(project.path).filter((link) => !taken(link))];
}

export function parseVaultLinks(raw: string | null | undefined): VaultLink[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((l): l is VaultLink => typeof l?.alias === 'string' && typeof l?.path === 'string')
      : [];
  } catch {
    return [];
  }
}

export interface ResolvedVaultPath {
  /** Absolute root the path lives under: the project folder or a linked folder. */
  root: string;
  /** Path relative to `root`, forward slashes ('' = the root itself). */
  rel: string;
  abs: string;
  link: VaultLink | null;
}

/** Vault paths picked for prompt injection: forward slashes, trimmed, no `..` (resolveVaultPath also refuses escapes). */
export function cleanVaultPaths(input: unknown[]): string[] {
  return input
    .map((v) => (typeof v === 'string' ? v.replace(/\\/g, '/').trim() : ''))
    .filter((p) => p && !p.includes('..'));
}

/** Maps a vault path to its real location; null when it escapes its root. */
export function resolveVaultPath(project: VaultProject, vaultPath: string): ResolvedVaultPath | null {
  let rel = (vaultPath ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  let root = project.path;
  let link: VaultLink | null = null;
  const slash = rel.indexOf('/');
  const head = slash < 0 ? rel : rel.slice(0, slash);
  if (head.startsWith(LINK_PREFIX)) {
    link = projectVaultLinks(project).find((l) => LINK_PREFIX + l.alias === head) ?? null;
    if (link) {
      root = link.path;
      rel = slash < 0 ? '' : rel.slice(slash + 1);
      if (link.only && rel && !link.only.includes(rel)) return null;
    }
  }
  const rootResolved = path.resolve(root);
  const abs = path.resolve(rootResolved, rel);
  const rootWithSep = rootResolved.endsWith(path.sep) ? rootResolved : rootResolved + path.sep;
  if (abs !== rootResolved && !abs.startsWith(rootWithSep)) return null;
  return { root: rootResolved, rel, abs, link };
}

/** Project docs plus every linked folder's docs (paths prefixed `@alias/`). */
export async function scanProjectVault(project: VaultProject, excludePatterns?: string[]): Promise<VaultFile[]> {
  const links = projectVaultLinks(project);
  const [files, ...linked] = await Promise.all([
    scanVault(project.path, excludePatterns),
    ...links.map((link) => (link.only ? scanVaultFiles(link.path, link.only) : scanVault(link.path, excludePatterns))),
  ]);
  links.forEach((link, i) => {
    // Agent memory gets tags computed here, never written to the agent's file:
    // the agent name (`claude`) and its frontmatter type (`claude-feedback`).
    const agent = link.builtin ? link.alias.split('-')[0] : null;
    for (const f of linked[i]) {
      const tags = agent ? [agent, ...(f.frontmatterType ? [`${agent}-${f.frontmatterType}`] : []), ...f.tags] : f.tags;
      files.push({ ...f, tags: [...new Set(tags)], relativePath: `${LINK_PREFIX}${link.alias}/${f.relativePath}` });
    }
  });
  return files;
}

// ── App-DB tags: project files in vault_file_tags, linked files shared by absolute path ──

const tagKey = (abs: string) => abs.replace(/\\/g, '/');

export function getProjectVaultTags(project: VaultProject): { files: Record<string, string[]>; colors: Record<string, string> } {
  const tags = queries.getVaultTags(project.id);
  for (const link of projectVaultLinks(project)) {
    const base = `${LINK_PREFIX}${link.alias}`;
    for (const [rel, list] of Object.entries(queries.getLinkedVaultTags(tagKey(path.resolve(link.path))))) {
      if (link.only && !link.only.includes(rel)) continue;
      tags.files[rel ? `${base}/${rel}` : base] = list;
    }
  }
  return tags;
}

export function setVaultPathTags(project: VaultProject, vaultPath: string, tags: string[]): void {
  const r = resolveVaultPath(project, vaultPath);
  if (!r) return;
  if (r.link) queries.setLinkedVaultFileTags(tagKey(r.abs), tags);
  else queries.setVaultFileTags(project.id, vaultPath, tags);
}

export function addVaultPathTag(project: VaultProject, vaultPaths: string[], tag: string): void {
  const own: string[] = [];
  const linked: string[] = [];
  for (const p of vaultPaths) {
    const r = resolveVaultPath(project, p);
    if (!r) continue;
    if (r.link) linked.push(tagKey(r.abs));
    else own.push(p);
  }
  if (own.length > 0) queries.addVaultTagToFiles(project.id, own, tag);
  if (linked.length > 0) queries.addLinkedVaultTagToFiles(linked, tag);
}

/** `from` and `to` must share a root (callers refuse cross-root moves). */
export function moveVaultPathTags(project: VaultProject, from: string, to: string): void {
  const src = resolveVaultPath(project, from);
  const dst = resolveVaultPath(project, to);
  if (!src || !dst) return;
  if (src.link) queries.moveLinkedVaultFileTags(tagKey(src.abs), tagKey(dst.abs));
  else queries.moveVaultFileTags(project.id, from, to);
}

export function deleteVaultPathTags(project: VaultProject, vaultPath: string): void {
  const r = resolveVaultPath(project, vaultPath);
  if (!r) return;
  if (r.link) queries.deleteLinkedVaultFileTags(tagKey(r.abs));
  else queries.deleteVaultFileTags(project.id, vaultPath);
}

// ── Validation of the projects.vault_links body value ──

function isInside(parent: string, child: string): boolean {
  const r = path.relative(parent, child);
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
}

/**
 * Validates a `vault_links` update and returns the JSON to store, with each
 * folder canonicalized (real path, real case, forward slashes) so two
 * projects linking the same folder share its tags. Links already stored are
 * kept as-is without touching the disk, so an unplugged drive doesn't block
 * saving unrelated settings.
 */
export function normalizeVaultLinks(
  raw: unknown,
  project: Pick<queries.Project, 'path' | 'vault_links'>,
): { value: string | null } | { error: string } {
  if (raw === null || raw === '') return { value: null };
  let list: unknown;
  try {
    list = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return { error: 'vault_links must be a JSON array of { alias, path }' };
  }
  if (!Array.isArray(list)) return { error: 'vault_links must be a JSON array of { alias, path }' };

  const stored = parseVaultLinks(project.vault_links);
  const out: VaultLink[] = [];
  for (const item of list) {
    const alias = typeof item?.alias === 'string' ? item.alias.trim() : '';
    const dir = typeof item?.path === 'string' ? item.path.trim() : '';
    if (!ALIAS_RE.test(alias)) return { error: `Invalid alias "${alias}" (1-40 letters, digits, _ . -)` };
    if (out.some((l) => l.alias.toLowerCase() === alias.toLowerCase())) return { error: `Duplicate alias "${alias}"` };
    if (stored.some((l) => l.alias === alias && l.path === dir)) {
      out.push({ alias, path: dir });
      continue;
    }
    if (!path.isAbsolute(dir)) return { error: `Folder must be an absolute path: ${dir}` };
    let real: string;
    try {
      real = fs.realpathSync.native(dir);
    } catch {
      return { error: `Folder not found: ${dir}` };
    }
    if (!fs.statSync(real).isDirectory()) return { error: `Not a folder: ${dir}` };
    if (isInside(real, project.path) || isInside(project.path, real)) {
      return { error: `Folder overlaps the project folder: ${dir}` };
    }
    if (fs.existsSync(path.join(project.path, LINK_PREFIX + alias))) {
      return { error: `The project already has a folder named ${LINK_PREFIX}${alias}` };
    }
    out.push({ alias, path: tagKey(real) });
  }
  return { value: out.length > 0 ? JSON.stringify(out) : null };
}
