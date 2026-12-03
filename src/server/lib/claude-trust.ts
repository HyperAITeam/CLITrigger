import { existsSync } from 'fs';
import { mkdir, readFile, rename, rm, rmdir, writeFile } from 'fs/promises';
import { homedir } from 'os';
import path from 'path';

// Claude Code asks "Do you trust the files in this folder?" the first time it
// runs in a folder, and recent versions preselect "No, exit", so the auto-typed
// first prompt of an interactive session can't get past it. Accept the folder
// in Claude's global config the way the dialog would, before spawning. Best
// effort: on any failure Claude just asks as before.

/** Claude keys projects by the NFC-normalized absolute path, with `/` separators on Windows. */
export function claudeTrustKey(dir: string): string {
  const normalized = path.resolve(dir).normalize('NFC');
  return process.platform === 'win32' ? normalized.replace(/\\/g, '/') : normalized;
}

function isUnder(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith('/') ? parent : `${parent}/`);
}

type Projects = Record<string, { hasTrustDialogAccepted?: unknown } | undefined>;

/**
 * `config` with `dir` trusted, or null when nothing should change. Claude walks
 * up the parents looking for a trusted folder, so a trusted ancestor already
 * covers `dir` (worktrees under a trusted project), and trusting the home
 * folder or anything above it would trust nearly everything — refused.
 */
export function withFolderTrust(config: Record<string, unknown>, dir: string, home = homedir()): Record<string, unknown> | null {
  const projects = config.projects;
  if (projects !== undefined && (typeof projects !== 'object' || projects === null || Array.isArray(projects))) return null;
  const entries = (projects ?? {}) as Projects;
  const key = claudeTrustKey(dir);
  const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  if (isUnder(fold(claudeTrustKey(home)), fold(key))) return null;
  for (let current = key; ; ) {
    if (entries[current]?.hasTrustDialogAccepted === true) return null;
    const parent = claudeTrustKey(path.dirname(current));
    if (parent === current) break;
    current = parent;
  }
  return { ...config, projects: { ...entries, [key]: { ...entries[key], hasTrustDialogAccepted: true } } };
}

function claudeGlobalConfigFile(): string {
  // Same lookup as Claude: legacy .config.json first, then .claude.json, both under CLAUDE_CONFIG_DIR if set.
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  const legacy = path.join(configDir ?? path.join(homedir(), '.claude'), '.config.json');
  return existsSync(legacy) ? legacy : path.join(configDir || homedir(), '.claude.json');
}

async function readConfig(file: string): Promise<Record<string, unknown> | null> {
  const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
}

/**
 * Running Claude sessions rewrite this file constantly; they take a
 * proper-lockfile lock, a `<file>.lock` directory, so writing under the same
 * lock can't lose their changes. Gives up rather than waiting long.
 */
async function withClaudeConfigLock(file: string, edit: () => Promise<void>): Promise<void> {
  const lock = `${file}.lock`;
  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(lock);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= 5) return;
      await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
    }
  }
  try {
    await edit();
  } finally {
    await rmdir(lock).catch(() => {});
  }
}

export async function ensureClaudeFolderTrust(dir: string): Promise<void> {
  const file = claudeGlobalConfigFile();
  // No config yet: Claude hasn't run on this machine and shows its onboarding anyway.
  if (!existsSync(file)) return;
  try {
    // Unlocked first: nearly always the folder is already trusted and nothing is written.
    const current = await readConfig(file);
    if (!current || !withFolderTrust(current, dir)) return;
    await withClaudeConfigLock(file, async () => {
      const latest = await readConfig(file);
      const next = latest && withFolderTrust(latest, dir);
      if (!next) return;
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      try {
        // 0o600 like Claude's own writes; the file holds account details.
        await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
        await rename(tmp, file);
      } catch (err) {
        await rm(tmp, { force: true });
        throw err;
      }
    });
  } catch {
    // Unreadable config, or Claude holds the file open on Windows: the dialog stays.
  }
}
