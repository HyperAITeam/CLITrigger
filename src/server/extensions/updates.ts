import { readManifest } from './manifest.js';
import { fetchLatestRelease, isNewer } from './github.js';
import { InstallError, installFromGithub } from './install.js';
import { extensionLocation, getExtensionRow, listExtensionRows, recordUpdateCheck, type ExtensionRow } from './store.js';

// GitHub Release updates: [Check for updates] / [Update] in Settings → Extensions,
// plus an opt-in per-extension auto-update that runs at startup and daily.
// Updates install files only; like every extension change they apply on restart.

/**
 * The repo an installed extension updates from: the one it was installed from,
 * else the one its manifest declares. Linked (in-place development) folders never update.
 */
export function updateRepoFor(row: ExtensionRow): string | null {
  if (row.source.type === 'github') return row.source.repo;
  if (row.source.type === 'link') return null;
  const { manifest } = readManifest(extensionLocation(row), row.id);
  return manifest?.update?.github ?? null;
}

export interface UpdateCheck { current: string | null; latest: string; available: boolean }

export async function checkForUpdate(id: string): Promise<UpdateCheck> {
  const row = getExtensionRow(id);
  if (!row) throw new InstallError(`extension not installed: ${id}`);
  const repo = updateRepoFor(row);
  if (!repo) throw new InstallError('this extension has no GitHub update source');
  try {
    const { version } = await fetchLatestRelease(repo);
    recordUpdateCheck(id, version, null);
    return { current: row.version, latest: version, available: !!row.version && isNewer(version, row.version) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    recordUpdateCheck(id, null, message);
    throw new InstallError(message);
  }
}

/** Install the latest release (no-op error when already current). Applies on restart. */
export async function applyUpdate(id: string): Promise<{ previousVersion: string | null; version: string }> {
  const row = getExtensionRow(id);
  if (!row) throw new InstallError(`extension not installed: ${id}`);
  const repo = updateRepoFor(row);
  if (!repo) throw new InstallError('this extension has no GitHub update source');
  const result = await installFromGithub(repo);
  if (result.manifest.id !== id) throw new InstallError(`release of ${repo} contains extension "${result.manifest.id}", not "${id}"`);
  recordUpdateCheck(id, result.version, null);
  return { previousVersion: result.previousVersion, version: result.version };
}

/** One pass over every updatable extension: record the latest version; install it where auto-update is on. */
export async function runUpdateCycle(log: (msg: string) => void = () => {}): Promise<void> {
  for (const row of listExtensionRows()) {
    if (!updateRepoFor(row)) continue;
    try {
      const check = await checkForUpdate(row.id);
      if (check.available && row.autoUpdate) {
        const r = await applyUpdate(row.id);
        log(`[ext:${row.id}] auto-updated ${r.previousVersion ?? '?'} → ${r.version} (applies on restart)`);
      }
    } catch (err) {
      log(`[ext:${row.id}] update check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Check shortly after startup, then daily. Timers don't keep the process alive. */
export function startUpdateChecks(): void {
  const run = () => { void runUpdateCycle((m) => console.log(m)); };
  setTimeout(run, 30_000).unref();
  setInterval(run, DAY_MS).unref();
}
