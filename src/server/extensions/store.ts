import path from 'path';
import { getDatabase, getDatabasePath } from '../db/connection.js';
import type { ExtensionSource, SettingValue } from './types.js';

// Extensions live next to the DB (userData in the desktop app, ~/.clitrigger for
// the npm CLI, repo root in dev). CLITRIGGER_EXTENSIONS_HOME overrides the base.
export function extensionsHome(): string {
  return process.env.CLITRIGGER_EXTENSIONS_HOME || path.dirname(path.resolve(getDatabasePath()));
}
export const extensionsDir = () => path.join(extensionsHome(), 'extensions');
export const extensionDataDir = (id: string) => path.join(extensionsHome(), 'extension-data', id);

export interface ExtensionRow {
  id: string;
  enabled: boolean;
  version: string | null;
  source: ExtensionSource;
  lastError: string | null;
  installedAt: string;
  updatedAt: string;
  /** Install new GitHub releases automatically (applied on restart). */
  autoUpdate: boolean;
  /** Latest release version seen by the last check, and when / why it failed. */
  latestVersion: string | null;
  checkedAt: string | null;
  checkError: string | null;
}

interface RawRow {
  id: string; enabled: number; version: string | null; source: string; last_error: string | null; installed_at: string; updated_at: string;
  auto_update: number | null; latest_version: string | null; checked_at: string | null; check_error: string | null;
}

function toRow(r: RawRow): ExtensionRow {
  let source: ExtensionSource;
  try { source = JSON.parse(r.source); } catch { source = { type: 'manual' }; }
  return {
    id: r.id, enabled: !!r.enabled, version: r.version, source, lastError: r.last_error, installedAt: r.installed_at, updatedAt: r.updated_at,
    autoUpdate: !!r.auto_update, latestVersion: r.latest_version, checkedAt: r.checked_at, checkError: r.check_error,
  };
}

export function setAutoUpdate(id: string, on: boolean): boolean {
  return getDatabase().prepare('UPDATE extensions SET auto_update = ? WHERE id = ?').run(on ? 1 : 0, id).changes > 0;
}

/** Record the result of an update check (latestVersion null + error when the check failed). */
export function recordUpdateCheck(id: string, latestVersion: string | null, error: string | null): void {
  getDatabase().prepare('UPDATE extensions SET latest_version = COALESCE(?, latest_version), checked_at = ?, check_error = ? WHERE id = ?')
    .run(latestVersion, new Date().toISOString(), error, id);
}

/** Folder an installed extension loads from: the linked path, or <extensionsDir>/<id>. */
export function extensionLocation(row: Pick<ExtensionRow, 'id' | 'source'>): string {
  return row.source.type === 'link' ? row.source.path : path.join(extensionsDir(), row.id);
}

export function listExtensionRows(): ExtensionRow[] {
  return (getDatabase().prepare('SELECT * FROM extensions ORDER BY id').all() as RawRow[]).map(toRow);
}

export function getExtensionRow(id: string): ExtensionRow | null {
  const r = getDatabase().prepare('SELECT * FROM extensions WHERE id = ?').get(id) as RawRow | undefined;
  return r ? toRow(r) : null;
}

/** Insert or update install metadata. A new row starts disabled; an existing row keeps its enabled flag. */
export function upsertExtensionRow(id: string, version: string, source: ExtensionSource): void {
  const now = new Date().toISOString();
  getDatabase().prepare(`
    INSERT INTO extensions (id, enabled, version, source, last_error, installed_at, updated_at)
    VALUES (?, 0, ?, ?, NULL, ?, ?)
    ON CONFLICT(id) DO UPDATE SET version = excluded.version, source = excluded.source, last_error = NULL, updated_at = excluded.updated_at
  `).run(id, version, JSON.stringify(source), now, now);
}

/** Doesn't touch updated_at: that marks when the files were (re)installed, which drives "restart needed". */
export function setExtensionEnabled(id: string, enabled: boolean): boolean {
  return getDatabase().prepare('UPDATE extensions SET enabled = ? WHERE id = ?')
    .run(enabled ? 1 : 0, id).changes > 0;
}

export function setExtensionError(id: string, error: string | null): void {
  getDatabase().prepare('UPDATE extensions SET last_error = ? WHERE id = ?').run(error, id);
}

export function deleteExtensionRow(id: string, purgeSettings: boolean): void {
  const db = getDatabase();
  db.prepare('DELETE FROM extensions WHERE id = ?').run(id);
  if (purgeSettings) db.prepare('DELETE FROM extension_settings WHERE extension_id = ?').run(id);
}

// ── Settings ──

/** Stored values for one scope. projectId null = app-wide. */
export function getStoredSettings(extensionId: string, projectId: string | null): Record<string, SettingValue> {
  const rows = getDatabase().prepare('SELECT key, value FROM extension_settings WHERE extension_id = ? AND project_id = ?')
    .all(extensionId, projectId ?? '') as Array<{ key: string; value: string }>;
  const out: Record<string, SettingValue> = {};
  for (const r of rows) {
    try { out[r.key] = JSON.parse(r.value); } catch { /* skip corrupt value */ }
  }
  return out;
}

/** `value === null` removes the stored value so the next level up applies. */
export function setStoredSetting(extensionId: string, projectId: string | null, key: string, value: SettingValue | null): void {
  const db = getDatabase();
  if (value === null) {
    db.prepare('DELETE FROM extension_settings WHERE extension_id = ? AND project_id = ? AND key = ?').run(extensionId, projectId ?? '', key);
    return;
  }
  db.prepare(`
    INSERT INTO extension_settings (extension_id, project_id, key, value, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(extension_id, project_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(extensionId, projectId ?? '', key, JSON.stringify(value), new Date().toISOString());
}
