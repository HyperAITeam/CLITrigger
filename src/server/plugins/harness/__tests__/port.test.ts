import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';
import {
  buildPortedBlock,
  importsAgents,
  mergePortedMemory,
  portHarness,
  syncMcpServers,
  PORT_BLOCK_START,
  PORT_BLOCK_END,
} from '../port.js';

let dir: string;

async function write(relative: string, content: string): Promise<void> {
  const file = path.join(dir, relative);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

async function read(relative: string): Promise<string> {
  return fs.readFile(path.join(dir, relative), 'utf8');
}

async function exists(relative: string): Promise<boolean> {
  return fs.stat(path.join(dir, relative)).then(() => true, () => false);
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-port-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('mergePortedMemory', () => {
  const block = buildPortedBlock('ported content');

  it('returns just the block for an empty target', () => {
    expect(mergePortedMemory('', block)).toBe(block + '\n');
  });

  it('appends to existing content without touching it', () => {
    const merged = mergePortedMemory('# My AGENTS.md\n\nKeep me.\n', block);
    expect(merged.startsWith('# My AGENTS.md')).toBe(true);
    expect(merged).toContain('Keep me.');
    expect(merged).toContain(PORT_BLOCK_START);
  });

  it('replaces an existing block on re-port, preserving surrounding content', () => {
    const first = mergePortedMemory('before\n', block);
    const merged = mergePortedMemory(first + '\nafter\n', buildPortedBlock('updated content'));
    expect(merged).toContain('before');
    expect(merged).toContain('after');
    expect(merged).toContain('updated content');
    expect(merged).not.toContain('ported content');
    expect(merged.split(PORT_BLOCK_START).length).toBe(2);
  });
});

describe('portHarness: Claude → Codex', () => {
  beforeEach(async () => {
    await write('CLAUDE.md', '# Rules\n\nUse tabs.\n');
    await write('.claude/skills/deploy/SKILL.md', '---\nname: deploy\ndescription: Deploy the app\n---\nRun scripts/run.sh');
    await write('.claude/skills/deploy/scripts/run.sh', 'echo deploy');
    await write('.claude/skills/old/SKILL.md.disabled', '---\nname: old\n---\nOld');
    await write('.claude/settings.json', JSON.stringify({
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'npm test' }] }],
        Notification: [{ hooks: [{ type: 'command', command: 'notify' }] }],
        SessionStart: [{ hooks: [{ type: 'command', command: '"$CLAUDE_PROJECT_DIR"/x.sh' }] }],
        // Mentions CLAUDE_ but uses no Claude variable: ported.
        PreToolUse: [{ hooks: [{ type: 'command', command: 'echo CLAUDE_MD updated' }] }],
      },
    }));
  });

  it('plans without writing on dry run', async () => {
    const plan = await portHarness(dir, 'claude', 'codex', true);
    expect(plan.changed).toBe(true);
    expect(plan.memory).toBe('ported');
    expect(plan.skills).toEqual([{ name: 'deploy', action: 'add' }]);
    expect(plan.hooks).toEqual([{ event: 'Stop', count: 1 }, { event: 'PreToolUse', count: 1 }]);
    expect(plan.skippedHooks).toEqual([
      { event: 'Notification', reason: 'noEquivalent' },
      { event: 'SessionStart', reason: 'claudeEnv' },
    ]);
    expect(await exists('AGENTS.md')).toBe(false);
    expect(await exists('.agents')).toBe(false);
  });

  it('copies skills natively and keeps them out of AGENTS.md; a second port changes nothing', async () => {
    await portHarness(dir, 'claude', 'codex', false);

    const agents = await read('AGENTS.md');
    expect(agents).toContain('Use tabs.');
    expect(agents).not.toContain('deploy');
    expect(await read('.agents/skills/deploy/SKILL.md')).toContain('Run scripts/run.sh');
    expect(await read('.agents/skills/deploy/scripts/run.sh')).toBe('echo deploy');
    expect(await exists('.agents/skills/old')).toBe(false);
    expect(JSON.parse(await read('.codex/hooks.json')).hooks).toEqual({
      Stop: [{ hooks: [{ type: 'command', command: 'npm test' }] }],
      PreToolUse: [{ hooks: [{ type: 'command', command: 'echo CLAUDE_MD updated' }] }],
    });

    const again = await portHarness(dir, 'claude', 'codex', true);
    expect(again.changed).toBe(false);
    expect(again.memory).toBe('same');
    expect(again.skills).toEqual([{ name: 'deploy', action: 'same' }]);

    // AGENTS.md is just Claude's own copy now: the Claude tab has nothing to import back.
    const back = await portHarness(dir, 'codex', 'claude', true);
    expect(back.changed).toBe(false);
    expect(back.memory).toBe('same');
  });

  it('copies nothing from CLAUDE.md when it already imports AGENTS.md', async () => {
    await write('CLAUDE.md', '@AGENTS.md\n\n## Claude only\n');
    await write('AGENTS.md', '# Shared\n');
    const plan = await portHarness(dir, 'claude', 'codex', false);
    expect(plan.memory).toBe('sharedSource');
    expect(await read('AGENTS.md')).toBe('# Shared\n');
  });

  it('leaves AGENTS.md alone when its block markers were edited by hand', async () => {
    const agents = `${PORT_BLOCK_START}\n\nold copy\n\n## Codex own\n\nKEEP ME\n`;
    await write('AGENTS.md', agents);
    const plan = await portHarness(dir, 'claude', 'codex', false);
    expect(plan.memory).toBe('brokenMarkers');
    expect(await read('AGENTS.md')).toBe(agents);
    expect((await portHarness(dir, 'codex', 'claude', true)).memory).toBe('brokenMarkers');
  });

  it('leaves hooks alone for Antigravity', async () => {
    const plan = await portHarness(dir, 'claude', 'antigravity', false);
    expect(plan.hooks).toEqual([]);
    expect(plan.skippedHooks.map((s) => s.reason)).toEqual(['unsupported', 'unsupported', 'unsupported', 'unsupported']);
    expect(await exists('.agents/hooks.json')).toBe(false);
  });
});

describe('portHarness: Codex → Claude', () => {
  it('imports AGENTS.md into CLAUDE.md instead of copying it, and brings skills and hooks', async () => {
    await write('AGENTS.md', '# Shared rules\n');
    await write('CLAUDE.md', '## Claude only\n');
    await write('.agents/skills/lint/SKILL.md', '---\nname: lint\ndescription: Lint\n---\nRun lint');
    await write('.codex/hooks.json', JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'lint' }] }] } }));

    const plan = await portHarness(dir, 'codex', 'claude', false);
    expect(plan.memory).toBe('imported');
    expect(await read('CLAUDE.md')).toBe('@AGENTS.md\n\n## Claude only\n');
    expect(await read('AGENTS.md')).toBe('# Shared rules\n');
    expect(await read('.claude/skills/lint/SKILL.md')).toContain('Run lint');
    expect(JSON.parse(await read('.claude/settings.json')).hooks.Stop).toHaveLength(1);

    expect((await portHarness(dir, 'codex', 'claude', true)).changed).toBe(false);
  });

  it('moves CLAUDE.md into the old ported block so Claude does not read it twice', async () => {
    await write('AGENTS.md', `# Top\n\n${buildPortedBlock('stale copy')}\n\n# Bottom\n`);
    await write('CLAUDE.md', 'current claude rules\n');

    const plan = await portHarness(dir, 'codex', 'claude', false);
    expect(plan.memory).toBe('merged');
    const agents = await read('AGENTS.md');
    expect(agents).toContain('# Top');
    expect(agents).toContain('current claude rules');
    expect(agents).toContain('# Bottom');
    expect(agents).not.toContain('stale copy');
    expect(agents).not.toContain(PORT_BLOCK_END);
    expect(await read('CLAUDE.md')).toBe('@AGENTS.md\n');
  });

  it.each([
    ['empty', ''],
    ['importing AGENTS.md already', '@AGENTS.md\n\n## Claude only\n'],
  ])('keeps the block text when CLAUDE.md is %s', async (_case, claude) => {
    await write('AGENTS.md', `# Top\n\n${buildPortedBlock('the only copy')}\n`);
    await write('CLAUDE.md', claude);

    const plan = await portHarness(dir, 'codex', 'claude', false);
    expect(plan.memory).toBe('unwrapped');
    const agents = await read('AGENTS.md');
    expect(agents).toContain('# Top');
    expect(agents).toContain('the only copy');
    expect(agents).not.toContain(PORT_BLOCK_START);
    expect(agents).not.toContain('Auto-generated');
    expect(await read('CLAUDE.md')).toBe(claude || '@AGENTS.md\n');
  });
});

describe('syncMcpServers', () => {
  it('adds missing servers to the other CLIs and is idempotent', async () => {
    await write('.mcp.json', JSON.stringify({ mcpServers: { docs: { type: 'stdio', command: 'npx', args: ['docs-mcp'] } } }));

    const preview = await syncMcpServers(dir, 'claude', ['codex', 'antigravity'], true);
    expect(preview).toEqual([
      { cli: 'codex', added: ['docs'], updated: [], skipped: [] },
      { cli: 'antigravity', added: ['docs'], updated: [], skipped: [] },
    ]);
    expect(await exists('.agents/mcp_config.json')).toBe(false);

    await syncMcpServers(dir, 'claude', ['codex', 'antigravity'], false);
    expect(JSON.parse(await read('.agents/mcp_config.json')).mcpServers.docs).toEqual({ command: 'npx', args: ['docs-mcp'] });
    expect(await read('.codex/config.toml')).toContain('docs-mcp');

    const again = await syncMcpServers(dir, 'claude', ['codex', 'antigravity'], true);
    expect(again.every((result) => result.added.length === 0 && result.updated.length === 0)).toBe(true);
  });

  it('treats an empty env as no env, and keeps the target entry\'s own keys and off switch', async () => {
    await write('.mcp.json', JSON.stringify({ mcpServers: { docs: { type: 'stdio', command: 'npx', args: ['docs-mcp', '--v2'], env: {} } } }));
    await write('.codex/config.toml', '[mcp_servers.docs]\ncommand = "npx"\nargs = ["docs-mcp"]\nstartup_timeout_sec = 60\nenabled = false\n');

    const [codex] = await syncMcpServers(dir, 'claude', ['codex'], false);
    expect(codex.updated).toEqual(['docs']);
    const config = await read('.codex/config.toml');
    expect(config).toContain('--v2');
    expect(config).toContain('startup_timeout_sec = 60');
    expect(config).toContain('enabled = false');

    const [again] = await syncMcpServers(dir, 'claude', ['codex'], true);
    expect(again.updated).toEqual([]);
  });

  it('does not copy ${VAR} references to CLIs that would take them literally', async () => {
    await write('.mcp.json', JSON.stringify({ mcpServers: { api: { type: 'http', url: 'https://x/mcp', headers: { Authorization: 'Bearer ${API_TOKEN}' } } } }));
    const results = await syncMcpServers(dir, 'claude', ['codex', 'antigravity'], false);
    expect(results.map((result) => result.skipped)).toEqual([['api'], ['api']]);
    expect(await exists('.codex/config.toml')).toBe(false);
    expect(await exists('.agents/mcp_config.json')).toBe(false);
  });
});

describe('importsAgents', () => {
  it('finds the import anywhere in prose, not in code', () => {
    expect(importsAgents('@AGENTS.md\n')).toBe(true);
    expect(importsAgents('Shared rules: see @AGENTS.md for details.')).toBe(true);
    expect(importsAgents('Read @./AGENTS.md')).toBe(true);
    expect(importsAgents('Write `@AGENTS.md` in CLAUDE.md to share rules.')).toBe(false);
    expect(importsAgents('```\n@AGENTS.md\n```')).toBe(false);
    expect(importsAgents('mail me@AGENTS.md')).toBe(false);
  });
});

describe('portHarness: skill folders', () => {
  beforeEach(async () => {
    await write('.claude/skills/deploy/SKILL.md', '---\nname: deploy\ndescription: Deploy\n---\nRun it');
    await write('.claude/skills/deploy/scripts/run.sh', 'v1');
    await write('.claude/skills/deploy/scripts/old.sh', 'old');
    await portHarness(dir, 'claude', 'codex', false);
  });

  it('notices a change in a file other than SKILL.md and mirrors removals', async () => {
    await write('.claude/skills/deploy/scripts/run.sh', 'v2');
    await fs.rm(path.join(dir, '.claude/skills/deploy/scripts/old.sh'));

    const plan = await portHarness(dir, 'claude', 'codex', false);
    expect(plan.skills).toEqual([{ name: 'deploy', action: 'update' }]);
    expect(await read('.agents/skills/deploy/scripts/run.sh')).toBe('v2');
    expect(await exists('.agents/skills/deploy/scripts/old.sh')).toBe(false);
    expect((await portHarness(dir, 'claude', 'codex', true)).skills).toEqual([{ name: 'deploy', action: 'same' }]);
  });

  it('flags an update that overwrites a more recent edit in the target', async () => {
    const targetSkill = path.join(dir, '.agents/skills/deploy/SKILL.md');
    await fs.writeFile(targetSkill, '---\nname: deploy\ndescription: Deploy\n---\nEdited on the Codex side');
    const later = new Date(Date.now() + 60_000);
    await fs.utimes(targetSkill, later, later);

    const plan = await portHarness(dir, 'claude', 'codex', true);
    expect(plan.skills).toEqual([{ name: 'deploy', action: 'update', targetNewer: true }]);
  });
});
