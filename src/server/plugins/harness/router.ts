import { Router, type Request, type Response } from 'express';
import { getProjectById } from '../../db/queries.js';
import type { PluginHelpers } from '../types.js';
import { adapters, CLI_IDS } from './adapters/index.js';
import { checkHarness } from './check.js';
import { HarnessPathError } from './io.js';
import { portHarness, syncMcpServers } from './port.js';
import type { CliId, HarnessSettings, McpServer } from './types.js';

function resolveProjectPath(projectId: string): string | null {
  const project = getProjectById(projectId);
  if (!project) return null;
  return project.path;
}

function isCliId(value: string): value is CliId {
  return value === 'claude' || value === 'antigravity' || value === 'codex';
}

function handleError(res: Response, err: unknown): void {
  if (err instanceof HarnessPathError) {
    res.status(400).json({ error: err.message });
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  res.status(500).json({ error: message });
}

function isMcpServer(value: unknown): value is McpServer {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.alias !== 'string' || !v.alias) return false;
  if (v.transport !== 'stdio' && v.transport !== 'http' && v.transport !== 'sse') return false;
  return true;
}

export function createRouter(_helpers: PluginHelpers): Router {
  const router = Router();

  router.get('/:projectId', async (req: Request<{ projectId: string }>, res: Response) => {
    const projectPath = resolveProjectPath(req.params.projectId);
    if (!projectPath) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    try {
      const entries = await Promise.all(
        CLI_IDS.map(async (cli) => [cli, await adapters[cli].read(projectPath)] as const),
      );
      res.json(Object.fromEntries(entries));
    } catch (err) {
      handleError(res, err);
    }
  });

  // Registered before /:projectId/:cli, which would otherwise take these names as a CLI.
  router.get('/:projectId/check', async (req: Request<{ projectId: string }>, res: Response) => {
    const projectPath = resolveProjectPath(req.params.projectId);
    if (!projectPath) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    try {
      res.json({ issues: await checkHarness(projectPath) });
    } catch (err) {
      handleError(res, err);
    }
  });

  // POST /:projectId/port — Body: { from, to, dryRun? }. One side must be claude.
  // Returns the plan (what changes); dryRun leaves the files alone.
  router.post('/:projectId/port', async (req: Request<{ projectId: string }>, res: Response) => {
    const projectPath = resolveProjectPath(req.params.projectId);
    if (!projectPath) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    const { from, to, dryRun } = (req.body ?? {}) as { from?: unknown; to?: unknown; dryRun?: unknown };
    if (typeof from !== 'string' || typeof to !== 'string' || !isCliId(from) || !isCliId(to) || from === to || (from !== 'claude' && to !== 'claude')) {
      res.status(400).json({ error: '"from" and "to" must be two different CLIs, one of them claude' });
      return;
    }
    try {
      res.json(await portHarness(projectPath, from, to, dryRun === true));
    } catch (err) {
      handleError(res, err);
    }
  });

  // POST /:projectId/mcp-sync — Body: { from, to?: CliId[], dryRun? }. Adds or
  // updates from's MCP servers in each target (default: every other CLI).
  router.post('/:projectId/mcp-sync', async (req: Request<{ projectId: string }>, res: Response) => {
    const projectPath = resolveProjectPath(req.params.projectId);
    if (!projectPath) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    const { from, to, dryRun } = (req.body ?? {}) as { from?: unknown; to?: unknown; dryRun?: unknown };
    if (typeof from !== 'string' || !isCliId(from)) {
      res.status(400).json({ error: '"from" must be a CLI id' });
      return;
    }
    const targets = to === undefined ? CLI_IDS.filter((cli) => cli !== from) : to;
    if (!Array.isArray(targets) || !targets.every((cli) => typeof cli === 'string' && isCliId(cli) && cli !== from)) {
      res.status(400).json({ error: '"to" must be a list of other CLI ids' });
      return;
    }
    try {
      res.json({ results: await syncMcpServers(projectPath, from, targets as CliId[], dryRun === true) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/:projectId/:cli', async (req: Request<{ projectId: string; cli: string }>, res: Response) => {
    const projectPath = resolveProjectPath(req.params.projectId);
    if (!projectPath) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!isCliId(req.params.cli)) {
      res.status(400).json({ error: 'Invalid cli identifier' });
      return;
    }
    try {
      const snapshot = await adapters[req.params.cli].read(projectPath);
      res.json(snapshot);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.put('/:projectId/:cli/settings', async (req: Request<{ projectId: string; cli: string }>, res: Response) => {
    const projectPath = resolveProjectPath(req.params.projectId);
    if (!projectPath) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!isCliId(req.params.cli)) {
      res.status(400).json({ error: 'Invalid cli identifier' });
      return;
    }
    const body = req.body as Partial<HarnessSettings> | undefined;
    if (!body || typeof body !== 'object') {
      res.status(400).json({ error: 'Body must be a JSON object' });
      return;
    }
    try {
      await adapters[req.params.cli].writeSettings(projectPath, body);
      const snapshot = await adapters[req.params.cli].read(projectPath);
      res.json(snapshot);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/:projectId/:cli/memory', async (req: Request<{ projectId: string; cli: string }>, res: Response) => {
    const projectPath = resolveProjectPath(req.params.projectId);
    if (!projectPath) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!isCliId(req.params.cli)) {
      res.status(400).json({ error: 'Invalid cli identifier' });
      return;
    }
    try {
      const snapshot = await adapters[req.params.cli].read(projectPath);
      res.json({
        path: snapshot.filePaths.memory,
        content: snapshot.memory,
        exists: !!snapshot.memory,
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.put('/:projectId/:cli/memory', async (req: Request<{ projectId: string; cli: string }>, res: Response) => {
    const projectPath = resolveProjectPath(req.params.projectId);
    if (!projectPath) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!isCliId(req.params.cli)) {
      res.status(400).json({ error: 'Invalid cli identifier' });
      return;
    }
    const body = req.body as { content?: unknown } | undefined;
    if (!body || typeof body.content !== 'string') {
      res.status(400).json({ error: 'Body must include string "content"' });
      return;
    }
    try {
      await adapters[req.params.cli].writeMemory(projectPath, body.content);
      res.json({ ok: true });
    } catch (err) {
      handleError(res, err);
    }
  });

  // PUT /:projectId/:cli/local-memory — CLAUDE.local.md (Claude only).
  router.put('/:projectId/:cli/local-memory', async (req: Request<{ projectId: string; cli: string }>, res: Response) => {
    const projectPath = resolveProjectPath(req.params.projectId);
    if (!projectPath) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!isCliId(req.params.cli)) {
      res.status(400).json({ error: 'Invalid cli identifier' });
      return;
    }
    const adapter = adapters[req.params.cli];
    if (!adapter.writeLocalMemory) {
      res.status(400).json({ error: `${req.params.cli} does not support a local memory file` });
      return;
    }
    const body = req.body as { content?: unknown } | undefined;
    if (!body || typeof body.content !== 'string') {
      res.status(400).json({ error: 'Body must include string "content"' });
      return;
    }
    try {
      await adapter.writeLocalMemory(projectPath, body.content);
      res.json({ ok: true });
    } catch (err) {
      handleError(res, err);
    }
  });

  // PUT /:projectId/:cli/hooks — replace the CLI's hooks block.
  // Body: { hooks: object } or { hooks: null } to remove.
  router.put('/:projectId/:cli/hooks', async (req: Request<{ projectId: string; cli: string }>, res: Response) => {
    const projectPath = resolveProjectPath(req.params.projectId);
    if (!projectPath) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!isCliId(req.params.cli)) {
      res.status(400).json({ error: 'Invalid cli identifier' });
      return;
    }
    const adapter = adapters[req.params.cli];
    if (!adapter.writeHooks) {
      res.status(400).json({ error: `${req.params.cli} does not support hooks` });
      return;
    }
    const body = req.body as { hooks?: unknown } | undefined;
    const hooks = body?.hooks;
    const isValid = hooks === null || (typeof hooks === 'object' && hooks !== null && !Array.isArray(hooks));
    if (!body || !isValid) {
      res.status(400).json({ error: 'Body must include "hooks" as an object or null' });
      return;
    }
    try {
      await adapter.writeHooks(projectPath, hooks as Record<string, unknown> | null);
      const snapshot = await adapter.read(projectPath);
      res.json(snapshot);
    } catch (err) {
      handleError(res, err);
    }
  });

  // POST /:projectId/:cli/hooks/toggle — turn one hook entry on/off (see
  // HarnessAdapter.toggleHook). Body: { event: string, index: number, enabled: boolean }.
  router.post('/:projectId/:cli/hooks/toggle', async (req: Request<{ projectId: string; cli: string }>, res: Response) => {
    const projectPath = resolveProjectPath(req.params.projectId);
    if (!projectPath) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!isCliId(req.params.cli)) {
      res.status(400).json({ error: 'Invalid cli identifier' });
      return;
    }
    const adapter = adapters[req.params.cli];
    if (!adapter.toggleHook) {
      res.status(400).json({ error: `${req.params.cli} does not support hooks` });
      return;
    }
    const body = req.body as { event?: unknown; index?: unknown; enabled?: unknown } | undefined;
    if (!body || typeof body.event !== 'string' || !Number.isInteger(body.index) || typeof body.enabled !== 'boolean') {
      res.status(400).json({ error: 'Body must include string "event", integer "index" and boolean "enabled"' });
      return;
    }
    try {
      await adapter.toggleHook(projectPath, body.event, body.index as number, body.enabled);
      const snapshot = await adapter.read(projectPath);
      res.json(snapshot);
    } catch (err) {
      handleError(res, err);
    }
  });

  // POST /:projectId/:cli/skills/:name/toggle — rename SKILL.md <-> SKILL.md.disabled.
  // Body: { enabled: boolean }.
  router.post('/:projectId/:cli/skills/:name/toggle', async (req: Request<{ projectId: string; cli: string; name: string }>, res: Response) => {
    const projectPath = resolveProjectPath(req.params.projectId);
    if (!projectPath) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!isCliId(req.params.cli)) {
      res.status(400).json({ error: 'Invalid cli identifier' });
      return;
    }
    const adapter = adapters[req.params.cli];
    if (!adapter.toggleSkill) {
      res.status(400).json({ error: `${req.params.cli} does not support skills` });
      return;
    }
    const body = req.body as { enabled?: unknown } | undefined;
    if (!body || typeof body.enabled !== 'boolean') {
      res.status(400).json({ error: 'Body must include boolean "enabled"' });
      return;
    }
    try {
      await adapter.toggleSkill(projectPath, req.params.name, body.enabled);
      const snapshot = await adapter.read(projectPath);
      res.json(snapshot);
    } catch (err) {
      handleError(res, err);
    }
  });

  // POST /:projectId/:cli/plugins/:id/toggle — turn an installed plugin on/off
  // (Claude: per-project override; Codex/Antigravity: user-wide). Body: { enabled: boolean }.
  router.post('/:projectId/:cli/plugins/:id/toggle', async (req: Request<{ projectId: string; cli: string; id: string }>, res: Response) => {
    const projectPath = resolveProjectPath(req.params.projectId);
    if (!projectPath) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!isCliId(req.params.cli)) {
      res.status(400).json({ error: 'Invalid cli identifier' });
      return;
    }
    const adapter = adapters[req.params.cli];
    if (!adapter.togglePlugin) {
      res.status(400).json({ error: `${req.params.cli} does not support plugins` });
      return;
    }
    const body = req.body as { enabled?: unknown } | undefined;
    if (!body || typeof body.enabled !== 'boolean') {
      res.status(400).json({ error: 'Body must include boolean "enabled"' });
      return;
    }
    try {
      // Only installed plugins — also keeps arbitrary/prototype keys out of the config files.
      const current = await adapter.read(projectPath);
      if (!current.plugins?.some((plugin) => plugin.id === req.params.id)) {
        res.status(404).json({ error: `Plugin "${req.params.id}" is not installed` });
        return;
      }
      await adapter.togglePlugin(projectPath, req.params.id, body.enabled);
      const snapshot = await adapter.read(projectPath);
      res.json(snapshot);
    } catch (err) {
      handleError(res, err);
    }
  });

  // PUT /:projectId/:cli/skills/:name — write <skills dir>/<name>/SKILL.md.
  router.put('/:projectId/:cli/skills/:name', async (req: Request<{ projectId: string; cli: string; name: string }>, res: Response) => {
    const projectPath = resolveProjectPath(req.params.projectId);
    if (!projectPath) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!isCliId(req.params.cli)) {
      res.status(400).json({ error: 'Invalid cli identifier' });
      return;
    }
    const adapter = adapters[req.params.cli];
    if (!adapter.writeSkill) {
      res.status(400).json({ error: `${req.params.cli} does not support skills` });
      return;
    }
    const body = req.body as { content?: unknown } | undefined;
    if (!body || typeof body.content !== 'string') {
      res.status(400).json({ error: 'Body must include string "content"' });
      return;
    }
    try {
      await adapter.writeSkill(projectPath, req.params.name, body.content);
      const snapshot = await adapter.read(projectPath);
      res.json(snapshot);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/:projectId/:cli/mcp', async (req: Request<{ projectId: string; cli: string }>, res: Response) => {
    const projectPath = resolveProjectPath(req.params.projectId);
    if (!projectPath) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!isCliId(req.params.cli)) {
      res.status(400).json({ error: 'Invalid cli identifier' });
      return;
    }
    try {
      const snapshot = await adapters[req.params.cli].read(projectPath);
      res.json(snapshot.mcp);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.put('/:projectId/:cli/mcp/:alias', async (req: Request<{ projectId: string; cli: string; alias: string }>, res: Response) => {
    const projectPath = resolveProjectPath(req.params.projectId);
    if (!projectPath) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!isCliId(req.params.cli)) {
      res.status(400).json({ error: 'Invalid cli identifier' });
      return;
    }
    const body = { ...(req.body ?? {}), alias: req.params.alias };
    if (!isMcpServer(body)) {
      res.status(400).json({ error: 'Body is not a valid McpServer' });
      return;
    }
    try {
      await adapters[req.params.cli].upsertMcp(projectPath, body);
      const snapshot = await adapters[req.params.cli].read(projectPath);
      res.json(snapshot.mcp);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.delete('/:projectId/:cli/mcp/:alias', async (req: Request<{ projectId: string; cli: string; alias: string }>, res: Response) => {
    const projectPath = resolveProjectPath(req.params.projectId);
    if (!projectPath) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!isCliId(req.params.cli)) {
      res.status(400).json({ error: 'Invalid cli identifier' });
      return;
    }
    try {
      await adapters[req.params.cli].removeMcp(projectPath, req.params.alias);
      const snapshot = await adapters[req.params.cli].read(projectPath);
      res.json(snapshot.mcp);
    } catch (err) {
      handleError(res, err);
    }
  });

  return router;
}
