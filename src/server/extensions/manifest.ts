import fs from 'fs';
import path from 'path';
import { EXTENSION_API_VERSION, MANIFEST_FILE, type ExtensionManifest, type SettingDecl, type SettingValue } from './types.js';
import { REPO_RE as GITHUB_REPO_RE } from './github.js';

export const EXTENSION_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SETTING_KEY_RE = /^[a-zA-Z0-9_.-]{1,64}$/;
const SETTING_TYPES = new Set(['string', 'number', 'boolean', 'enum', 'string[]']);

/** A relative path that stays inside the extension folder. */
export function isSafeRelative(p: string): boolean {
  if (!p || path.isAbsolute(p) || /^[a-zA-Z]:/.test(p)) return false;
  return !p.replace(/\\/g, '/').split('/').some((seg) => seg === '..');
}

/** Checks a value against a declaration. Returns an error message or null. */
export function validateSettingValue(decl: SettingDecl, value: unknown): string | null {
  switch (decl.type) {
    case 'string':
      return typeof value === 'string' ? null : `${decl.key}: expected a string`;
    case 'boolean':
      return typeof value === 'boolean' ? null : `${decl.key}: expected a boolean`;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return `${decl.key}: expected a number`;
      if (decl.min !== undefined && value < decl.min) return `${decl.key}: must be ≥ ${decl.min}`;
      if (decl.max !== undefined && value > decl.max) return `${decl.key}: must be ≤ ${decl.max}`;
      return null;
    case 'enum':
      return typeof value === 'string' && decl.enum?.includes(value) ? null : `${decl.key}: must be one of ${decl.enum?.join(', ')}`;
    case 'string[]':
      return Array.isArray(value) && value.every((v) => typeof v === 'string') ? null : `${decl.key}: expected a list of strings`;
  }
}

function validateSettings(list: unknown): string[] {
  if (list === undefined) return [];
  if (!Array.isArray(list)) return ['contributes.settings must be an array'];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const d = raw as SettingDecl;
    if (!d || typeof d.key !== 'string' || !SETTING_KEY_RE.test(d.key)) { errors.push(`invalid setting key: ${String(d?.key)}`); continue; }
    if (seen.has(d.key)) errors.push(`duplicate setting key: ${d.key}`);
    seen.add(d.key);
    if (!SETTING_TYPES.has(d.type)) { errors.push(`${d.key}: unknown type ${String(d.type)}`); continue; }
    if (typeof d.title !== 'string' || !d.title) errors.push(`${d.key}: title is required`);
    if (d.type === 'enum' && (!Array.isArray(d.enum) || d.enum.length === 0 || !d.enum.every((v) => typeof v === 'string'))) {
      errors.push(`${d.key}: enum needs a non-empty list of strings`);
      continue;
    }
    if (d.scope !== undefined && d.scope !== 'app') errors.push(`${d.key}: scope must be "app" or omitted`);
    const defaultError = validateSettingValue(d, d.default as SettingValue);
    if (defaultError) errors.push(`default ${defaultError}`);
  }
  return errors;
}

/** Validates a parsed manifest object. `folderName` must match the id when given. */
export function validateManifest(raw: unknown, folderName?: string): { manifest: ExtensionManifest; errors: [] } | { manifest: null; errors: string[] } {
  const m = raw as ExtensionManifest;
  const errors: string[] = [];
  if (!m || typeof m !== 'object') return { manifest: null, errors: ['manifest is not an object'] };
  if (typeof m.id !== 'string' || !EXTENSION_ID_RE.test(m.id)) errors.push('id must match ^[a-z0-9][a-z0-9-]*$');
  if (folderName !== undefined && m.id !== folderName) errors.push(`id "${m.id}" does not match folder "${folderName}"`);
  if (typeof m.version !== 'string' || !m.version) errors.push('version is required');
  if (m.apiVersion !== EXTENSION_API_VERSION) errors.push(`apiVersion ${String(m.apiVersion)} is not supported (this app: ${EXTENSION_API_VERSION})`);
  if (typeof m.displayName !== 'string' || !m.displayName) errors.push('displayName is required');
  for (const key of ['server', 'client'] as const) {
    if (m[key] !== undefined && (typeof m[key] !== 'string' || !isSafeRelative(m[key] as string))) {
      errors.push(`${key} must be a relative path inside the extension folder`);
    }
  }
  errors.push(...validateSettings(m.contributes?.settings));
  if (m.update !== undefined && (typeof m.update?.github !== 'string' || !GITHUB_REPO_RE.test(m.update.github))) {
    errors.push('update.github must be "owner/repo"');
  }
  return errors.length ? { manifest: null, errors } : { manifest: m, errors: [] };
}

export function readManifest(dir: string, folderName?: string): ReturnType<typeof validateManifest> {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST_FILE), 'utf8'));
  } catch (err) {
    return { manifest: null, errors: [`cannot read ${MANIFEST_FILE}: ${err instanceof Error ? err.message : String(err)}`] };
  }
  return validateManifest(raw, folderName);
}
