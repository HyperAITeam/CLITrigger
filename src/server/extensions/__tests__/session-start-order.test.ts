process.env.DB_PATH = ':memory:';

import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';

// Records the relative order of "extension hook fired" vs "CLI process spawned".
const order: string[] = [];

vi.mock('../runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../runtime.js')>()),
  emitSessionStart: (info: { id: string }) => { order.push(`hook:${info.id}`); },
}));

vi.mock('../../services/claude-manager.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../services/claude-manager.js')>();
  const claudeManager = Object.create(real.claudeManager);
  claudeManager.startClaude = async () => { order.push('spawn'); throw new Error('stop here'); };
  return { ...real, claudeManager };
});

const { getDatabase } = await import('../../db/connection.js');
const queries = await import('../../db/queries.js');
const { sessionManager } = await import('../../services/session-manager.js');

describe('session start', () => {
  it('fires the extension start hook before the CLI process spawns', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clitrigger-start-'));
    getDatabase().prepare("INSERT INTO projects (id, name, path, is_git_repo) VALUES ('p1', 'demo', ?, 0)").run(dir);
    const session = queries.createSession('p1', 'order check', undefined, 'claude');
    await sessionManager.startSession(session.id).catch(() => {});
    expect(order).toEqual([`hook:${session.id}`, 'spawn']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
