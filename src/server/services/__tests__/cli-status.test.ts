import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const { execFileMock } = vi.hoisted(() => ({ execFileMock: vi.fn() }));
vi.mock('child_process', () => ({ execFile: (...args: unknown[]) => execFileMock(...args) }));

import { getToolStatus, clearCache, isOnPath } from '../cli-status.js';

type Callback = (error: Error | null, stdout: string) => void;

// execFile only runs `<command> --version`; the PATH fallback is in-process.
function respond(handler: (command: string) => Error | null) {
  execFileMock.mockImplementation((command: string, _args: string[], _opts: unknown, callback: Callback) => {
    callback(handler(command), '');
  });
}

// Points PATH at a fresh folder holding an executable shim for each name.
function usePathWith(names: string[]): void {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-status-'));
  for (const name of names) {
    fs.writeFileSync(path.join(directory, process.platform === 'win32' ? `${name}.cmd` : name), '', { mode: 0o755 });
  }
  process.env.PATH = directory;
}

const originalPath = process.env.PATH;
afterEach(() => { process.env.PATH = originalPath; });

describe('getToolStatus', () => {
  beforeEach(() => {
    clearCache();
    execFileMock.mockReset();
  });

  it('reports installed when --version fails (timeout/non-zero) but the command is on PATH', async () => {
    usePathWith(['claude']);
    respond((command) => (command === 'claude' ? Object.assign(new Error('timed out'), { killed: true }) : null));
    expect(await getToolStatus('claude')).toEqual({ tool: 'claude', installed: true, version: null });
  });

  it('reports not installed when the command is missing from PATH', async () => {
    usePathWith([]);
    respond(() => new Error('not found'));
    expect(await getToolStatus('claude')).toEqual({ tool: 'claude', installed: false, version: null });
  });
});

describe('isOnPath', () => {
  it('finds a PATH shim without launching a process', async () => {
    execFileMock.mockReset();
    usePathWith(['codex']);
    expect(await isOnPath('codex')).toBe(true);
    expect(await isOnPath('claude')).toBe(false);
    expect(execFileMock).not.toHaveBeenCalled();
  });
});
