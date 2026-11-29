process.env.DB_PATH = ':memory:';

import fs from 'fs';
import os from 'os';
import path from 'path';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDatabase, closeDatabase } from '../../db/connection.js';
import { authMiddleware } from '../../middleware/auth.js';
import { listMcpCatalog } from '../../mcp/index.js';
import { validateManifest } from '../manifest.js';
import { installFromFolder, uninstallExtension, updateExtension } from '../install.js';
import {
  emitSessionStart, extensionApiRouter, extensionsReady, getLoadedExtension, loadExtensions, resetExtensionRuntimeForTests,
  setSessionStartWaitForTests,
} from '../runtime.js';
import { resolveSettings, updateSettings, SettingsError } from '../settings.js';
import { getExtensionRow, listExtensionRows, setExtensionEnabled } from '../store.js';
import extensionsRouter from '../routes.js';
import type { SettingDecl } from '../types.js';

let home: string;

const manifest = (id: string, extra: Record<string, unknown> = {}) => ({
  id, version: '1.0.0', apiVersion: 1, displayName: id, server: 'server.mjs', ...extra,
});

/** Writes an extension folder; `server` is the body of server.mjs. */
function makeExtension(dir: string, m: Record<string, unknown>, server = 'export function activate() {}'): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'clitrigger-extension.json'), JSON.stringify(m));
  fs.writeFileSync(path.join(dir, 'server.mjs'), server);
  return dir;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'clitrigger-ext-'));
  process.env.CLITRIGGER_EXTENSIONS_HOME = home;
  const db = getDatabase();
  db.exec('DELETE FROM extensions; DELETE FROM extension_settings;');
  resetExtensionRuntimeForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  fs.rmSync(home, { recursive: true, force: true });
});

afterAll(() => closeDatabase());

describe('manifest validation', () => {
  it('accepts a valid manifest', () => {
    expect(validateManifest(manifest('ok')).errors).toEqual([]);
  });

  it('rejects bad ids, unsupported apiVersion and paths outside the folder', () => {
    const r = validateManifest({ ...manifest('Bad_ID'), apiVersion: 99, client: '../evil.js' });
    expect(r.manifest).toBeNull();
    expect(r.errors.join('\n')).toMatch(/id must match/);
    expect(r.errors.join('\n')).toMatch(/apiVersion 99/);
    expect(r.errors.join('\n')).toMatch(/client must be a relative path/);
  });

  it('validates setting declarations, including the default value', () => {
    const r = validateManifest(manifest('s', { contributes: { settings: [
      { key: 'mode', type: 'enum', enum: ['a', 'b'], default: 'c', title: 'Mode' },
      { key: 'n', type: 'number', default: 1, title: 'N', scope: 'project' },
    ] } }));
    expect(r.errors.join('\n')).toMatch(/default mode: must be one of a, b/);
    expect(r.errors.join('\n')).toMatch(/n: scope must be "app"/);
  });
});

describe('loading', () => {
  it('registers dropped-in folders as disabled and does not load them', async () => {
    makeExtension(path.join(home, 'extensions', 'dropped'), manifest('dropped'));
    await loadExtensions();
    expect(getExtensionRow('dropped')).toMatchObject({ enabled: false, source: { type: 'manual' } });
    expect(getLoadedExtension('dropped')).toBeUndefined();
  });

  it('isolates failures: a throwing activate is recorded, others still load', async () => {
    makeExtension(path.join(home, 'extensions', 'boom'), manifest('boom'), 'export function activate() { throw new Error("kaboom"); }');
    makeExtension(path.join(home, 'extensions', 'fine'), manifest('fine'));
    makeExtension(path.join(home, 'extensions', 'oldapi'), { ...manifest('oldapi'), apiVersion: 0 });
    await loadExtensions(); // registers rows
    for (const id of ['boom', 'fine']) setExtensionEnabled(id, true);
    getDatabase().prepare("INSERT INTO extensions (id, enabled, version, source, installed_at, updated_at) VALUES ('oldapi', 1, '1', '{\"type\":\"manual\"}', 'x', 'x')").run();
    resetExtensionRuntimeForTests();
    await loadExtensions();

    expect(getLoadedExtension('fine')).toBeDefined();
    expect(getLoadedExtension('boom')).toBeUndefined();
    expect(getExtensionRow('boom')?.lastError).toMatch(/kaboom/);
    expect(getExtensionRow('oldapi')?.lastError).toMatch(/apiVersion 0/);
  });

  it('session start waits for start hooks, but no longer than the cap', async () => {
    (globalThis as Record<string, unknown>).__extDone = [];
    makeExtension(path.join(home, 'extensions', 'slow'), manifest('slow'),
      'export function activate(ctx) { ctx.sessions.onStart(() => new Promise((r) => setTimeout(() => { globalThis.__extDone.push("slow"); r(); }, 80))); }');
    makeExtension(path.join(home, 'extensions', 'hang'), manifest('hang'),
      'export function activate(ctx) { ctx.sessions.onStart(() => new Promise(() => {})); }');
    await loadExtensions();
    setExtensionEnabled('slow', true);
    resetExtensionRuntimeForTests();
    await loadExtensions();

    await emitSessionStart({ id: 's', projectId: 'p', workDir: '/x', resume: false });
    expect((globalThis as Record<string, unknown>).__extDone).toEqual(['slow']);

    setExtensionEnabled('hang', true);
    resetExtensionRuntimeForTests();
    await loadExtensions();
    setSessionStartWaitForTests(150);
    const t0 = Date.now();
    await emitSessionStart({ id: 's2', projectId: 'p', workDir: '/x', resume: false });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(140);
    expect(Date.now() - t0).toBeLessThan(1500);
    setSessionStartWaitForTests(3000);
  });

  it('registers settings listeners and hooks only when activate succeeds', async () => {
    const calls: string[] = [];
    (globalThis as Record<string, unknown>).__extCalls = calls;
    makeExtension(path.join(home, 'extensions', 'half'), manifest('half'),
      'export function activate(ctx) { ctx.sessions.onStart(() => globalThis.__extCalls.push("half")); throw new Error("late"); }');
    makeExtension(path.join(home, 'extensions', 'whole'), manifest('whole'),
      'export function activate(ctx) { ctx.sessions.onStart((s) => globalThis.__extCalls.push("whole:" + s.id)); }');
    await loadExtensions();
    setExtensionEnabled('half', true);
    setExtensionEnabled('whole', true);
    resetExtensionRuntimeForTests();
    await loadExtensions();

    emitSessionStart({ id: 's1', projectId: 'p', workDir: '/x', resume: false });
    await extensionsReady;
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toEqual(['whole:s1']);
  });
});

describe('HTTP routes', () => {
  let server: Server;
  let base: string;

  async function listen(withAuth = false): Promise<void> {
    const app = express();
    app.use(express.json());
    if (withAuth) app.use('/api', authMiddleware);
    app.use('/api', extensionsRouter);
    app.use('/api/ext', extensionApiRouter());
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('extension routes and files sit behind auth', async () => {
    await listen(true);
    expect((await fetch(`${base}/api/extensions`)).status).toBe(401);
    expect((await fetch(`${base}/api/ext/any/x`)).status).toBe(401);
  });

  it('serves loaded extension files but refuses traversal and unloaded extensions', async () => {
    const dir = makeExtension(path.join(home, 'extensions', 'web'), { ...manifest('web'), client: 'client.js' },
      'export function activate(ctx) { ctx.router.get("/ping", (_q, r) => r.json({ pong: true })); }');
    fs.writeFileSync(path.join(dir, 'client.js'), 'export default {}');
    fs.writeFileSync(path.join(home, 'secret.txt'), 'secret');
    await loadExtensions();
    setExtensionEnabled('web', true);
    resetExtensionRuntimeForTests();
    await loadExtensions();
    await listen();

    const ok = await fetch(`${base}/api/extensions/web/files/client.js`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toMatch(/javascript/);
    expect((await fetch(`${base}/api/extensions/web/files/..%2F..%2Fsecret.txt`)).status).toBe(404);
    expect((await fetch(`${base}/api/extensions/nope/files/client.js`)).status).toBe(404);
    expect(await (await fetch(`${base}/api/ext/web/ping`)).json()).toEqual({ pong: true });
  });

  it('lists extensions with pending-restart state after enabling', async () => {
    installFromFolder(makeExtension(path.join(home, 'src-ext'), manifest('later')));
    await listen();
    await fetch(`${base}/api/extensions/later/enable`, { method: 'POST' });
    const { extensions } = await (await fetch(`${base}/api/extensions`)).json() as { extensions: Array<{ id: string; enabled: boolean; loaded: boolean; pendingRestart: boolean }> };
    expect(extensions).toEqual([expect.objectContaining({ id: 'later', enabled: true, loaded: false, pendingRestart: true })]);
  });

  it('re-copying the same version while loaded asks for a restart; toggling on/off does not fake one', async () => {
    const src = makeExtension(path.join(home, 'src-same'), manifest('same'));
    installFromFolder(src);
    setExtensionEnabled('same', true);
    await loadExtensions();
    await listen();
    const state = async () => ((await (await fetch(`${base}/api/extensions`)).json()) as { extensions: Array<{ pendingRestart: boolean }> }).extensions[0].pendingRestart;
    expect(await state()).toBe(false);

    setExtensionEnabled('same', false);
    setExtensionEnabled('same', true);
    expect(await state()).toBe(false);

    await new Promise((r) => setTimeout(r, 5)); // distinct updated_at
    await fetch(`${base}/api/extensions/same/update`, { method: 'POST' }); // same version 1.0.0
    expect(await state()).toBe(true);
  });

  it('settings endpoints validate and resolve', async () => {
    installFromFolder(makeExtension(path.join(home, 'src-set'), manifest('cfg', { contributes: { settings: [
      { key: 'limit', type: 'number', default: 10, min: 1, title: 'Limit' },
    ] } })));
    getDatabase().prepare("INSERT OR IGNORE INTO projects (id, name, path) VALUES ('p1', 'demo', '/tmp/demo')").run();
    await listen();
    const put = (body: unknown, q = '') => fetch(`${base}/api/extensions/cfg/settings${q}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    expect((await put({ values: { limit: 0 } })).status).toBe(400);
    expect((await put({ values: { nope: 1 } })).status).toBe(400);
    expect((await put({ values: { limit: 5 } })).status).toBe(200);
    expect((await put({ values: { limit: 7 } }, '?projectId=p1')).status).toBe(200);
    const got = await (await fetch(`${base}/api/extensions/cfg/settings?projectId=p1`)).json();
    expect(got).toMatchObject({ app: { limit: 5 }, project: { limit: 7 }, effective: { limit: 7 } });
  });
});

describe('MCP', () => {
  it('exposes extension tools with the id prefix', async () => {
    makeExtension(path.join(home, 'extensions', 'my-tools'), manifest('my-tools'),
      'export function activate(ctx) { ctx.mcp.registerTool("ping", { description: "Ping", args: { msg: { type: "string" } } }, (a) => "pong " + a.msg); }');
    await loadExtensions();
    setExtensionEnabled('my-tools', true);
    resetExtensionRuntimeForTests();
    await loadExtensions();
    const catalog = await listMcpCatalog();
    expect(catalog.tools.map((t) => t.name)).toContain('my_tools_ping');
  });
});

describe('install', () => {
  it('copies a folder in; new installs start disabled', () => {
    const src = makeExtension(path.join(home, 'dev', 'copied'), manifest('copied'));
    const r = installFromFolder(src);
    expect(r.manifest.id).toBe('copied');
    expect(fs.existsSync(path.join(home, 'extensions', 'copied', 'server.mjs'))).toBe(true);
    expect(getExtensionRow('copied')).toMatchObject({ enabled: false, version: '1.0.0', source: { type: 'folder', path: src.replace(/\\/g, '/') } });
  });

  it('rejects folders without a valid manifest', () => {
    const bad = path.join(home, 'dev', 'bad');
    fs.mkdirSync(bad, { recursive: true });
    expect(() => installFromFolder(bad)).toThrow(/cannot read clitrigger-extension.json/);
    expect(() => installFromFolder(path.join(home, 'nope'))).toThrow(/not a folder/);
    // Relative paths would resolve against the server's cwd — refused with a clear message.
    expect(() => installFromFolder('packages/clitrigger/dist-extension/snapdiff')).toThrow(/full path/);
    expect(listExtensionRows()).toEqual([]);
  });

  it('a failed reinstall keeps the existing version; a good one updates in place and keeps enabled', () => {
    const src = makeExtension(path.join(home, 'dev', 'upd'), manifest('upd'));
    installFromFolder(src);
    setExtensionEnabled('upd', true);

    fs.writeFileSync(path.join(src, 'clitrigger-extension.json'), '{ broken json');
    expect(() => updateExtension('upd')).toThrow(/invalid extension/);
    expect(JSON.parse(fs.readFileSync(path.join(home, 'extensions', 'upd', 'clitrigger-extension.json'), 'utf8')).version).toBe('1.0.0');

    fs.writeFileSync(path.join(src, 'clitrigger-extension.json'), JSON.stringify({ ...manifest('upd'), version: '2.0.0' }));
    const r = updateExtension('upd');
    expect(r.previousVersion).toBe('1.0.0');
    expect(getExtensionRow('upd')).toMatchObject({ version: '2.0.0', enabled: true });
    // No leftover staging/backup folders.
    expect(fs.readdirSync(path.join(home, 'extensions'))).toEqual(['upd']);
  });

  it('linked folders load in place and uninstall never deletes them', () => {
    const dev = makeExtension(path.join(home, 'dev', 'linked'), manifest('linked'));
    installFromFolder(dev, { link: true });
    expect(getExtensionRow('linked')?.source).toEqual({ type: 'link', path: dev.replace(/\\/g, '/') });
    uninstallExtension('linked', { purge: true });
    expect(fs.existsSync(path.join(dev, 'server.mjs'))).toBe(true);
    expect(getExtensionRow('linked')).toBeNull();
  });
});

describe('settings', () => {
  const schema: SettingDecl[] = [
    { key: 'mode', type: 'enum', enum: ['auto', 'split'], default: 'auto', title: 'Mode' },
    { key: 'store', type: 'string', default: '', title: 'Store', scope: 'app' },
    { key: 'ignore', type: 'string[]', default: [], title: 'Ignore' },
  ];

  it('resolves project → app → default, and null clears a level', () => {
    expect(resolveSettings(schema, 'x', 'p1').mode).toBe('auto');
    updateSettings(schema, 'x', null, { mode: 'split' });
    expect(resolveSettings(schema, 'x', 'p1').mode).toBe('split');
    updateSettings(schema, 'x', 'p1', { mode: 'auto', ignore: ['*.log'] });
    expect(resolveSettings(schema, 'x', 'p1')).toMatchObject({ mode: 'auto', ignore: ['*.log'] });
    updateSettings(schema, 'x', 'p1', { mode: null });
    expect(resolveSettings(schema, 'x', 'p1').mode).toBe('split');
  });

  it('rejects app-only keys per project and invalid values, storing nothing', () => {
    expect(() => updateSettings(schema, 'x', 'p1', { store: '/tmp' })).toThrow(SettingsError);
    expect(() => updateSettings(schema, 'x', null, { mode: 'split', ignore: 'not-a-list' })).toThrow(SettingsError);
    expect(resolveSettings(schema, 'x', null).mode).toBe('auto');
  });

  it('notifies onChange listeners registered by a loaded extension', async () => {
    (globalThis as Record<string, unknown>).__extChanges = [];
    makeExtension(path.join(home, 'extensions', 'watcher'), manifest('watcher', { contributes: { settings: schema } }),
      'export function activate(ctx) { ctx.settings.onChange((k, p) => globalThis.__extChanges.push(k + "@" + p)); }');
    await loadExtensions();
    setExtensionEnabled('watcher', true);
    resetExtensionRuntimeForTests();
    await loadExtensions();
    updateSettings(schema, 'watcher', 'p9', { mode: 'split' });
    expect((globalThis as Record<string, unknown>).__extChanges).toEqual(['mode@p9']);
  });
});
