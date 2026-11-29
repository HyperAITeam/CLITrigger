import { Router, type Request, type Response } from 'express';
import { readManifest, isSafeRelative } from './manifest.js';
import { InstallError, installFromFolder, installFromGithub, uninstallExtension, updateExtension } from './install.js';
import { isNewer } from './github.js';
import { applyUpdate, checkForUpdate, updateRepoFor } from './updates.js';
import { getLoadedExtension, getLoadedExtensions } from './runtime.js';
import { SettingsError, resolveSettings, updateSettings } from './settings.js';
import { extensionLocation, getExtensionRow, getStoredSettings, listExtensionRows, setAutoUpdate, setExtensionEnabled } from './store.js';
import * as queries from '../db/queries.js';

// /api/extensions — install, manage and configure runtime extensions.
// Everything here sits behind the app's /api auth middleware.

const router = Router();

function describe(id: string) {
  const row = getExtensionRow(id);
  const live = getLoadedExtension(id);
  if (!row) {
    // Uninstalled while loaded: still active until restart.
    return live ? { id, displayName: live.manifest.displayName, removed: true, enabled: false, loaded: true, pendingRestart: true } : null;
  }
  const { manifest, errors } = readManifest(extensionLocation(row), row.source.type === 'link' ? undefined : row.id);
  const loaded = !!live;
  // Loaded and enabled: restart needed when the files were installed/updated after
  // loading (compares updated_at, so a same-version rebuild counts too).
  const pendingRestart = row.enabled
    ? (loaded ? live!.filesUpdatedAt !== row.updatedAt : !row.lastError)
    : loaded;
  return {
    id: row.id,
    displayName: manifest?.displayName ?? row.id,
    displayNameKo: manifest?.displayNameKo,
    description: manifest?.description,
    version: row.version,
    loadedVersion: live?.version ?? null,
    enabled: row.enabled,
    loaded,
    pendingRestart,
    error: row.lastError ?? (manifest ? null : errors.join('; ')),
    source: row.source,
    hasClient: !!manifest?.client,
    client: manifest?.client,
    contributes: manifest?.contributes ?? {},
    installedAt: row.installedAt,
    updatedAt: row.updatedAt,
    // GitHub Release updates (null repo = not updatable, e.g. a linked dev folder).
    updateRepo: updateRepoFor(row),
    latestVersion: row.latestVersion,
    updateAvailable: !!(row.version && row.latestVersion && isNewer(row.latestVersion, row.version)),
    autoUpdate: row.autoUpdate,
    checkedAt: row.checkedAt,
    checkError: row.checkError,
  };
}

function listAll() {
  const ids = new Set([...listExtensionRows().map((r) => r.id), ...getLoadedExtensions().map((e) => e.id)]);
  return [...ids].sort().map(describe).filter(Boolean);
}

function fail(res: Response, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  res.status(err instanceof InstallError || err instanceof SettingsError ? 400 : 500).json({ error: message });
}

router.get('/extensions', (_req, res) => {
  res.json({ extensions: listAll() });
});

// { path, link? } — copy a local extension folder in, or link it (development).
// { github: "owner/repo" } — install the latest GitHub Release zip.
router.post('/extensions/install', async (req: Request, res: Response) => {
  try {
    const { path: folder, link, github } = req.body ?? {};
    let result;
    if (typeof github === 'string' && github.trim()) result = await installFromGithub(github.trim());
    else if (typeof folder === 'string' && folder.trim()) result = installFromFolder(folder.trim(), { link: !!link });
    else { res.status(400).json({ error: 'expected { path } or { github: "owner/repo" }' }); return; }
    res.json({ installed: result.manifest.id, previousVersion: result.previousVersion, extension: describe(result.manifest.id) });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/extensions/:id/check-update', async (req: Request<{ id: string }>, res: Response) => {
  try {
    const check = await checkForUpdate(req.params.id);
    res.json({ ...check, extension: describe(req.params.id) });
  } catch (err) {
    fail(res, err);
  }
});

// Install the latest GitHub Release (applies on restart).
router.post('/extensions/:id/github-update', async (req: Request<{ id: string }>, res: Response) => {
  try {
    const r = await applyUpdate(req.params.id);
    res.json({ ...r, extension: describe(req.params.id) });
  } catch (err) {
    fail(res, err);
  }
});

router.put('/extensions/:id/auto-update', (req: Request<{ id: string }>, res: Response) => {
  if (typeof req.body?.enabled !== 'boolean') { res.status(400).json({ error: 'expected { enabled: boolean }' }); return; }
  if (!setAutoUpdate(req.params.id, req.body.enabled)) { res.status(404).json({ error: 'Extension not installed' }); return; }
  res.json({ extension: describe(req.params.id) });
});

router.post('/extensions/:id/update', (req: Request<{ id: string }>, res: Response) => {
  try {
    const result = updateExtension(req.params.id);
    res.json({ previousVersion: result.previousVersion, extension: describe(req.params.id) });
  } catch (err) {
    fail(res, err);
  }
});

for (const [action, enabled] of [['enable', true], ['disable', false]] as const) {
  router.post(`/extensions/:id/${action}`, (req: Request<{ id: string }>, res: Response) => {
    if (!setExtensionEnabled(req.params.id, enabled)) { res.status(404).json({ error: 'Extension not installed' }); return; }
    res.json({ extension: describe(req.params.id) });
  });
}

// ?purge=1 also deletes the extension's data folder and settings.
router.delete('/extensions/:id', (req: Request<{ id: string }>, res: Response) => {
  try {
    uninstallExtension(req.params.id, { purge: req.query.purge === '1' });
    res.json({ extensions: listAll() });
  } catch (err) {
    fail(res, err);
  }
});

// ── Settings ──

function schemaFor(id: string) {
  const row = getExtensionRow(id);
  if (!row) return null;
  const { manifest } = readManifest(extensionLocation(row), row.source.type === 'link' ? undefined : row.id);
  return manifest?.contributes?.settings ?? [];
}

function projectParam(req: Request): string | null {
  return typeof req.query.projectId === 'string' && req.query.projectId ? req.query.projectId : null;
}

router.get('/extensions/:id/settings', (req: Request<{ id: string }>, res: Response) => {
  const schema = schemaFor(req.params.id);
  if (!schema) { res.status(404).json({ error: 'Extension not installed' }); return; }
  const projectId = projectParam(req);
  res.json({
    schema,
    app: getStoredSettings(req.params.id, null),
    project: projectId ? getStoredSettings(req.params.id, projectId) : null,
    effective: resolveSettings(schema, req.params.id, projectId),
  });
});

// Body: { values: { key: value | null } }. ?projectId= targets the project override.
router.put('/extensions/:id/settings', (req: Request<{ id: string }>, res: Response) => {
  try {
    const schema = schemaFor(req.params.id);
    if (!schema) { res.status(404).json({ error: 'Extension not installed' }); return; }
    const projectId = projectParam(req);
    if (projectId && !queries.getProjectById(projectId)) { res.status(404).json({ error: 'Project not found' }); return; }
    const values = req.body?.values;
    if (!values || typeof values !== 'object' || Array.isArray(values)) { res.status(400).json({ error: 'expected { values: {...} }' }); return; }
    updateSettings(schema, req.params.id, projectId, values);
    res.json({
      app: getStoredSettings(req.params.id, null),
      project: projectId ? getStoredSettings(req.params.id, projectId) : null,
      effective: resolveSettings(schema, req.params.id, projectId),
    });
  } catch (err) {
    fail(res, err);
  }
});

// ── Client files of loaded extensions (the browser imports client entries from here) ──

router.get(/^\/extensions\/([a-z0-9-]+)\/files\/(.+)$/, (req: Request, res: Response) => {
  const id = (req.params as Record<string, string>)[0];
  const rel = decodeURIComponent((req.params as Record<string, string>)[1]);
  const ext = getLoadedExtension(id);
  if (!ext || !isSafeRelative(rel)) { res.status(404).end(); return; }
  res.sendFile(rel, { root: ext.dir, dotfiles: 'deny', headers: { 'Cache-Control': 'no-cache' } }, (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});

export default router;
