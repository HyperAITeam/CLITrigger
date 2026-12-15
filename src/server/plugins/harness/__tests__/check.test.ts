import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';
import { checkHarness, hookScripts, mentionedPaths } from '../check.js';

describe('mentionedPaths', () => {
  it('keeps path-like inline code and @imports, skips placeholders, URLs and code blocks', () => {
    const markdown = [
      'See `src/a.ts`, `src/b.ts:12` and `docs/`.',
      'Not paths: `${workDir}/**`, `https://x.com/a.js`, `C:\\Osgood\\x.md`, `.worktrees/<branch>/`, `npm run build`, `utils/foo`.',
      '```bash',
      'cat `src/fenced.ts`',
      '```',
      '@AGENTS.md',
      '@~/.claude/global.md',
    ].join('\n');
    const { inline, imports } = mentionedPaths(markdown);
    expect(inline.sort()).toEqual(['docs/', 'src/a.ts', 'src/b.ts']);
    expect(imports).toEqual(['AGENTS.md']);
  });
});

describe('hookScripts', () => {
  it('resolves $CLAUDE_PROJECT_DIR and finds script files', () => {
    expect(hookScripts('"$CLAUDE_PROJECT_DIR"/.claude/hooks/a.sh')).toEqual(['./.claude/hooks/a.sh']);
    expect(hookScripts('node scripts/b.mjs --flag')).toEqual(['scripts/b.mjs']);
    expect(hookScripts('npm test')).toEqual([]);
    // Paths under home or another variable can't be resolved: not reported.
    expect(hookScripts('bash ~/.claude/hooks/notify.sh')).toEqual([]);
    expect(hookScripts('bash $HOME/.claude/hooks/x.sh')).toEqual([]);
    expect(hookScripts('bash "$(git rev-parse --show-toplevel)/scripts/x.sh"')).toEqual([]);
  });
});

describe('checkHarness', () => {
  let dir: string;
  let home: string;
  const savedClaudeDir = process.env.CLAUDE_CONFIG_DIR;
  const savedCodexHome = process.env.CODEX_HOME;

  async function write(root: string, relative: string, content: string): Promise<void> {
    const file = path.join(root, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-check-'));
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-home-'));
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CODEX_HOME;
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
    if (savedClaudeDir !== undefined) process.env.CLAUDE_CONFIG_DIR = savedClaudeDir;
    if (savedCodexHome !== undefined) process.env.CODEX_HOME = savedCodexHome;
  });

  it('reports each kind of problem once', async () => {
    const shared = 'Always run the full test suite before committing anything.';
    await write(dir, 'CLAUDE.md', `@AGENTS.md\n@docs/gone.md\n\nEdit \`src/real.ts\` and \`src/missing.ts\`, not \`userData/config.json\`.\n\n- ${shared}\n`);
    await write(dir, 'src/real.ts', '');
    await write(dir, 'AGENTS.md', `# Shared\n\n${shared}\n${'x'.repeat(33 * 1024)}\n`);
    await write(dir, '.claude/skills/bare/SKILL.md', 'No frontmatter');
    await write(dir, '.claude/settings.json', JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/gone.sh' }] }] },
    }));
    await write(home, '.claude/CLAUDE.md', `${shared}\n`);

    const issues = await checkHarness(dir, home);
    const summary = issues.map(({ code, file, detail }) => `${code} ${file.replace(/\\/g, '/')} ${detail.replace(/\\/g, '/')}`).sort();
    expect(summary).toEqual([
      'duplicateLines CLAUDE.md AGENTS.md',
      'duplicateLines CLAUDE.md ~/.claude/CLAUDE.md',
      'hookScriptMissing .claude/settings.json ./.claude/hooks/gone.sh',
      `memoryTooLarge AGENTS.md ${Buffer.byteLength(`# Shared\n\n${shared}\n${'x'.repeat(33 * 1024)}\n`)} / 32768 bytes`,
      'missingPath CLAUDE.md docs/gone.md',
      'missingPath CLAUDE.md src/missing.ts',
      'skillNoDescription .claude/skills/bare/SKILL.md bare',
    ]);
  });
});
