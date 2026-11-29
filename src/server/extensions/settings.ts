import { validateSettingValue } from './manifest.js';
import { getStoredSettings, setStoredSetting } from './store.js';
import type { SettingDecl, SettingValue } from './types.js';

type Listener = (key: string, projectId: string | null) => void;
const listeners = new Map<string, Listener[]>();

export function onSettingsChange(extensionId: string, fn: Listener): void {
  listeners.set(extensionId, [...(listeners.get(extensionId) ?? []), fn]);
}

/** Effective values: project → app → manifest default. Unknown stored keys are ignored. */
export function resolveSettings(schema: SettingDecl[], extensionId: string, projectId?: string | null): Record<string, SettingValue> {
  const app = getStoredSettings(extensionId, null);
  const project = projectId ? getStoredSettings(extensionId, projectId) : {};
  const out: Record<string, SettingValue> = {};
  for (const d of schema) {
    const fromProject = d.scope !== 'app' ? project[d.key] : undefined;
    // A stored value that no longer fits the declaration (manifest changed) falls back.
    const pick = [fromProject, app[d.key]].find((v) => v !== undefined && validateSettingValue(d, v) === null);
    out[d.key] = pick ?? d.default;
  }
  return out;
}

export class SettingsError extends Error {}

/**
 * Validates and stores a batch of values for one scope (projectId null = app-wide).
 * `null` clears a value. Throws SettingsError (nothing stored) on any invalid entry.
 */
export function updateSettings(schema: SettingDecl[], extensionId: string, projectId: string | null, values: Record<string, unknown>): void {
  const byKey = new Map(schema.map((d) => [d.key, d]));
  const errors: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    const decl = byKey.get(key);
    if (!decl) { errors.push(`unknown setting: ${key}`); continue; }
    if (projectId && decl.scope === 'app') { errors.push(`${key}: app-wide setting cannot be set per project`); continue; }
    if (value === null) continue;
    const err = validateSettingValue(decl, value);
    if (err) errors.push(err);
  }
  if (errors.length) throw new SettingsError(errors.join('; '));
  for (const [key, value] of Object.entries(values)) {
    setStoredSetting(extensionId, projectId, key, value as SettingValue | null);
  }
  for (const key of Object.keys(values)) {
    for (const fn of listeners.get(extensionId) ?? []) {
      try { fn(key, projectId); } catch { /* a listener's failure must not break the save */ }
    }
  }
}
