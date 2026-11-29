import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { readManifest } from './manifest.js';
import { extensionDataDir, extensionsDir, getExtensionRow, deleteExtensionRow, upsertExtensionRow } from './store.js';
import { downloadAsset, fetchLatestRelease } from './github.js';
import { extractZip } from './zip.js';
import { MANIFEST_FILE, type ExtensionManifest, type ExtensionSource } from './types.js';

// Extensions come from a local folder (copied in, or linked so the development
// folder loads in place) or from the latest GitHub Release zip of a repo.
// There is deliberately no npm/registry install.

export class InstallError extends Error {}

export interface InstallResult {
  manifest: ExtensionManifest;
  /** Version that was installed before, when this replaced an existing install. */
  previousVersion: string | null;
}

function tmpDir(tag: string): string {
  return path.join(extensionsDir(), `.${tag}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
}

/**
 * Moves a validated staging folder into place as <extensionsDir>/<id>. The old
 * folder is set aside first and restored if the swap fails, so a broken install
 * never leaves the previous version unusable.
 */
function commitStaging(staging: string, source: ExtensionSource): InstallResult {
  const { manifest, errors } = readManifest(staging);
  if (!manifest) throw new InstallError(`invalid extension: ${errors.join('; ')}`);
  const existing = getExtensionRow(manifest.id);
  if (existing?.source.type === 'link') {
    throw new InstallError(`"${manifest.id}" is installed as a linked folder (${existing.source.path}); remove it first`);
  }
  const finalDir = path.join(extensionsDir(), manifest.id);
  const backup = fs.existsSync(finalDir) ? tmpDir(`old-${manifest.id}`) : null;
  if (backup) fs.renameSync(finalDir, backup);
  try {
    fs.renameSync(staging, finalDir);
  } catch (err) {
    if (backup) fs.renameSync(backup, finalDir);
    throw new InstallError(`could not move extension into place: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (backup) fs.rmSync(backup, { recursive: true, force: true });
  upsertExtensionRow(manifest.id, manifest.version, source);
  return { manifest, previousVersion: existing?.version ?? null };
}

/** Copy a local folder in, or (`link`) load it in place — for developing an extension. */
export function installFromFolder(folder: string, opts: { link?: boolean } = {}): InstallResult {
  // A relative path would resolve against the server's working directory, which
  // the user can't know (and differs between the desktop app and the CLI).
  if (!path.isAbsolute(folder)) throw new InstallError(`enter the full path of the folder (got a relative path: ${folder})`);
  const abs = path.resolve(folder);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new InstallError(`not a folder: ${abs}`);
  if (opts.link) {
    const { manifest, errors } = readManifest(abs);
    if (!manifest) throw new InstallError(`invalid extension: ${errors.join('; ')}`);
    const existing = getExtensionRow(manifest.id);
    const copied = path.join(extensionsDir(), manifest.id);
    if (existing && existing.source.type !== 'link' && fs.existsSync(copied)) fs.rmSync(copied, { recursive: true, force: true });
    upsertExtensionRow(manifest.id, manifest.version, { type: 'link', path: abs.replace(/\\/g, '/') });
    return { manifest, previousVersion: existing?.version ?? null };
  }
  fs.mkdirSync(extensionsDir(), { recursive: true });
  const staging = tmpDir('staging');
  try {
    fs.cpSync(abs, staging, { recursive: true, filter: (src) => path.basename(src) !== '.git' });
    return commitStaging(staging, { type: 'folder', path: abs.replace(/\\/g, '/') });
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** A zip may hold the extension at its root or inside one top-level folder. */
function packageRoot(dir: string): string {
  if (fs.existsSync(path.join(dir, MANIFEST_FILE))) return dir;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  if (entries.length === 1 && entries[0].isDirectory()) return path.join(dir, entries[0].name);
  return dir; // readManifest reports the missing manifest
}

/** Download the latest GitHub Release zip of `repo` and install it (replacing an existing copy). */
export async function installFromGithub(repo: string): Promise<InstallResult & { version: string }> {
  const fail = (err: unknown): never => { throw new InstallError(err instanceof Error ? err.message : String(err)); };
  const release = await fetchLatestRelease(repo).catch(fail);
  const zip = await downloadAsset(release.asset).catch(fail);
  fs.mkdirSync(extensionsDir(), { recursive: true });
  const staging = tmpDir('staging');
  try {
    try { extractZip(zip, staging); } catch (err) { fail(err); }
    return { ...commitStaging(packageRoot(staging), { type: 'github', repo, version: release.version }), version: release.version };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** Copy again from the recorded folder; a linked folder only needs its version re-read. */
export function updateExtension(id: string): InstallResult {
  const row = getExtensionRow(id);
  if (!row) throw new InstallError(`extension not installed: ${id}`);
  switch (row.source.type) {
    case 'folder': return installFromFolder(row.source.path);
    case 'link': {
      const { manifest, errors } = readManifest(row.source.path);
      if (!manifest) throw new InstallError(`invalid extension: ${errors.join('; ')}`);
      upsertExtensionRow(id, manifest.version, row.source);
      return { manifest, previousVersion: row.version };
    }
    default: throw new InstallError('this extension has no folder to copy from (use Update for GitHub installs, or add it again from its folder)');
  }
}

/** Removes files (never a linked folder's own files) and the DB row. `purge` also drops data and settings. */
export function uninstallExtension(id: string, opts: { purge?: boolean } = {}): void {
  const row = getExtensionRow(id);
  if (!row) throw new InstallError(`extension not installed: ${id}`);
  if (row.source.type !== 'link') fs.rmSync(path.join(extensionsDir(), id), { recursive: true, force: true });
  if (opts.purge) fs.rmSync(extensionDataDir(id), { recursive: true, force: true });
  deleteExtensionRow(id, !!opts.purge);
}
