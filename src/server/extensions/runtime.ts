import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { Router } from 'express';
import * as queries from '../db/queries.js';
import { readManifest } from './manifest.js';
import { onSettingsChange, resolveSettings } from './settings.js';
import {
  extensionDataDir, extensionLocation, extensionsDir, listExtensionRows, setExtensionError, upsertExtensionRow,
} from './store.js';
import type {
  ExtensionContext, ExtensionManifest, McpToolDef, McpToolHandler, ProjectInfo, SessionInfo, SettingValue,
} from './types.js';

// Loaded extensions for this process. Loading happens once at startup; enable,
// disable, install and update take effect on the next restart (ESM modules
// can't be unloaded).

export interface LoadedExtension {
  id: string;
  version: string;
  manifest: ExtensionManifest;
  dir: string;
  router: Router;
  /** extensions.updated_at when loaded. A later install/update bumps it → restart needed (even with the same version). */
  filesUpdatedAt: string;
}

export interface ExtensionMcpTool {
  name: string;
  def: McpToolDef;
  handler: McpToolHandler;
}

const loaded = new Map<string, LoadedExtension>();
let startHooks: Array<{ id: string; fn: (s: SessionInfo) => void | Promise<void> }> = [];
let deleteHooks: Array<{ id: string; fn: (sessionId: string) => void | Promise<void> }> = [];
let mcpTools: ExtensionMcpTool[] = [];

let markReady!: () => void;
/** Resolves once startup loading has finished (successfully or not). */
export let extensionsReady: Promise<void> = new Promise((r) => { markReady = r; });

export const getLoadedExtension = (id: string) => loaded.get(id);
export const getLoadedExtensions = () => [...loaded.values()];
export const getExtensionMcpTools = () => mcpTools;

function toSessionInfo(id: string): SessionInfo | null {
  const s = queries.getSessionById(id);
  if (!s) return null;
  const project = queries.getProjectById(s.project_id);
  const workDir = s.worktree_path && fs.existsSync(s.worktree_path) ? s.worktree_path : project?.path ?? '';
  return { id: s.id, projectId: s.project_id, workDir: workDir.replace(/\\/g, '/'), resume: false };
}

function toProjectInfo(id: string): ProjectInfo | null {
  const p = queries.getProjectById(id);
  return p ? { id: p.id, name: p.name, path: p.path.replace(/\\/g, '/'), vcsType: p.vcs_type ?? null } : null;
}

const mcpName = (extId: string, name: string) => `${extId}_${name}`.replace(/-/g, '_');

/** Register folders dropped into the extensions dir by hand (new ones start disabled). */
export function syncInstalledFolders(): void {
  const dir = extensionsDir();
  if (!fs.existsSync(dir)) return;
  const known = new Set(listExtensionRows().map((r) => r.id));
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith('.') || known.has(name)) continue;
    const full = path.join(dir, name);
    if (!fs.statSync(full).isDirectory()) continue;
    const { manifest } = readManifest(full, name);
    if (manifest) upsertExtensionRow(manifest.id, manifest.version, { type: 'manual' });
  }
}

async function activateOne(id: string, dir: string, manifest: ExtensionManifest, filesUpdatedAt: string): Promise<void> {
  const router = Router();
  const myStart: typeof startHooks = [];
  const myDelete: typeof deleteHooks = [];
  const myTools: ExtensionMcpTool[] = [];
  const myListeners: Array<(key: string, projectId: string | null) => void> = [];
  const schema = manifest.contributes?.settings ?? [];
  const dataDir = extensionDataDir(id);
  fs.mkdirSync(dataDir, { recursive: true });

  const ctx: ExtensionContext = {
    id,
    dataDir,
    log: (level, message) => console[level === 'info' ? 'log' : level](`[ext:${id}] ${message}`),
    router,
    sessions: {
      get: toSessionInfo,
      onStart: (fn) => { myStart.push({ id, fn }); },
      onDeleted: (fn) => { myDelete.push({ id, fn }); },
    },
    projects: { get: toProjectInfo },
    settings: {
      get: <T extends SettingValue>(key: string, projectId?: string) => resolveSettings(schema, id, projectId)[key] as T | undefined,
      onChange: (fn) => { myListeners.push(fn); },
    },
    mcp: {
      registerTool: (name, def, handler) => { myTools.push({ name: mcpName(id, name), def, handler }); },
    },
  };

  if (manifest.server) {
    const entry = path.join(dir, manifest.server);
    const mod = await import(pathToFileURL(entry).href);
    const activate = mod.activate ?? mod.default?.activate;
    if (typeof activate !== 'function') throw new Error(`${manifest.server} does not export activate()`);
    await activate(ctx);
  }

  // Commit registrations only after a successful activate, so a half-activated
  // extension leaves no hooks or tools behind.
  startHooks.push(...myStart);
  deleteHooks.push(...myDelete);
  mcpTools.push(...myTools);
  for (const fn of myListeners) onSettingsChange(id, fn);
  loaded.set(id, { id, version: manifest.version, manifest, dir, router, filesUpdatedAt });
}

/** Load every enabled extension. Failures are recorded per extension; the app keeps running. */
export async function loadExtensions(): Promise<void> {
  try {
    syncInstalledFolders();
    for (const row of listExtensionRows()) {
      if (!row.enabled) continue;
      const dir = extensionLocation(row);
      const { manifest, errors } = readManifest(dir, row.source.type === 'link' ? undefined : row.id);
      if (!manifest || manifest.id !== row.id) {
        setExtensionError(row.id, manifest ? `manifest id "${manifest.id}" does not match "${row.id}"` : errors.join('; '));
        continue;
      }
      try {
        await activateOne(row.id, dir, manifest, row.updatedAt);
        setExtensionError(row.id, null);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setExtensionError(row.id, message);
        console.error(`[ext:${row.id}] failed to load: ${message}`);
      }
    }
  } finally {
    markReady();
  }
}

/** Router for /api/ext — dispatches to each loaded extension's own router. */
export function extensionApiRouter(): Router {
  const r = Router();
  r.use('/:id', (req, res, next) => {
    const ext = loaded.get(req.params.id);
    if (!ext) { res.status(404).json({ error: 'Extension not loaded' }); return; }
    ext.router(req, res, next);
  });
  return r;
}

function runHook<T>(hooks: Array<{ id: string; fn: (arg: T) => void | Promise<void> }>, arg: T, what: string): Promise<void> {
  return Promise.all(hooks.map((h) =>
    Promise.resolve()
      .then(() => h.fn(arg))
      .catch((err) => console.error(`[ext:${h.id}] ${what} hook failed: ${err instanceof Error ? err.message : String(err)}`)),
  )).then(() => {});
}

let sessionStartWaitMs = 3000;
/** Test-only. */
export function setSessionStartWaitForTests(ms: number): void { sessionStartWaitMs = ms; }

/**
 * Called by session-manager right before the CLI process spawns, which waits on
 * the returned promise. It resolves when every start hook has settled, or after
 * `sessionStartWaitMs`, whichever is first: a baseline snapshot must be finished
 * before the CLI can write (otherwise its first edits are baked into the
 * baseline), but a slow hook must not hold a session hostage.
 */
export function emitSessionStart(info: SessionInfo): Promise<void> {
  const all = extensionsReady.then(() => runHook(startHooks, info, 'session start'));
  let timer: NodeJS.Timeout | undefined;
  const cap = new Promise<void>((resolve) => { timer = setTimeout(resolve, sessionStartWaitMs); });
  return Promise.race([all, cap]).finally(() => clearTimeout(timer));
}

export function emitSessionDeleted(sessionId: string): void {
  void extensionsReady.then(() => runHook(deleteHooks, sessionId, 'session delete'));
}

/** Test-only: forget everything loaded in this process. */
export function resetExtensionRuntimeForTests(): void {
  loaded.clear();
  startHooks = [];
  deleteHooks = [];
  mcpTools = [];
  extensionsReady = new Promise((r) => { markReady = r; });
}
