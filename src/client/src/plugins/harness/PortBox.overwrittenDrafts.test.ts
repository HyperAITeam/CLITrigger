import { describe, it, expect } from 'vitest';
import { overwrittenDrafts } from './PortBox';
import type { PortPlan } from './types';

const memoryPath = 'C:\\proj\\CLAUDE.md';

function plan(overrides: Partial<PortPlan>): PortPlan {
  return { from: 'codex', to: 'claude', changed: true, memory: 'same', files: [], skills: [], hooks: [], skippedHooks: [], ...overrides };
}

describe('overwrittenDrafts', () => {
  it('names each unsaved draft whose file the port rewrites', () => {
    const rewriting = plan({
      files: [{ path: memoryPath, content: '@AGENTS.md\n' }],
      skills: [{ name: 'deploy', action: 'update' }],
      hooks: [{ event: 'Stop', count: 1 }],
    });
    expect(overwrittenDrafts(rewriting, memoryPath, { memory: true, skill: 'deploy', hooks: true }))
      .toEqual(['CLAUDE.md', '/deploy', 'Hooks']);
  });

  it('stays quiet about drafts the port leaves alone', () => {
    const elsewhere = plan({
      files: [{ path: 'C:\\proj\\AGENTS.md', content: '' }],
      skills: [{ name: 'deploy', action: 'same' }, { name: 'lint', action: 'add' }],
    });
    expect(overwrittenDrafts(elsewhere, memoryPath, { memory: true, skill: 'deploy', hooks: true })).toEqual([]);
    expect(overwrittenDrafts(plan({ files: [{ path: memoryPath, content: '' }] }), memoryPath, { memory: false, skill: null, hooks: false }))
      .toEqual([]);
  });
});
