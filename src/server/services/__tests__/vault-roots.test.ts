process.env.DB_PATH = ':memory:';

import { describe, it, expect, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const { getDatabase, closeDatabase } = await import('../../db/connection.js');
const queries = await import('../../db/queries.js');
const {
  resolveVaultPath, scanProjectVault, normalizeVaultLinks, getProjectVaultTags, setVaultPathTags, moveVaultPathTags,
  parseVaultLinks, ensureAppDocsDir,
} = await import('../vault-roots.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-roots-'));
// Agent memory folders are looked up under these; keep the real ones out.
const agentHome = path.join(tmp, 'home');
process.env.HOME = process.env.USERPROFILE = agentHome;
process.env.CLAUDE_CONFIG_DIR = path.join(agentHome, '.claude');
process.env.CODEX_HOME = path.join(agentHome, '.codex');
const projA = path.join(tmp, 'a');
const projB = path.join(tmp, 'b');
const shared = path.join(tmp, 'shared');
for (const dir of [projA, projB, shared]) fs.mkdirSync(dir);
fs.writeFileSync(path.join(projA, 'own.md'), 'see [[spec]]');
fs.writeFileSync(path.join(shared, 'spec.md'), 'shared spec');
fs.writeFileSync(path.join(shared, 'secret.md'), 'hidden');
fs.writeFileSync(path.join(shared, '.vaultignore'), '/secret.md\n');

afterAll(() => {
  closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function linkProject(id: string, root: string, alias: string) {
  getDatabase().prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)').run(id, id, root);
  const project = queries.getProjectById(id)!;
  const normalized = normalizeVaultLinks(JSON.stringify([{ alias, path: shared }]), project);
  if ('error' in normalized) throw new Error(normalized.error);
  return queries.updateProject(id, { vault_links: normalized.value })!;
}

describe('linked doc folders', () => {
  const a = linkProject('pa', projA, 'team');
  const b = linkProject('pb', projB, 'docs');

  it('resolves @alias paths into the linked folder and refuses escapes', () => {
    expect(resolveVaultPath(a, '@team/spec.md')!.abs).toBe(fs.realpathSync.native(path.join(shared, 'spec.md')));
    expect(resolveVaultPath(a, '@team')!.rel).toBe('');
    expect(resolveVaultPath(a, '@team/../a/own.md')).toBeNull();
    expect(resolveVaultPath(a, '@other/x.md')!.root).toBe(path.resolve(projA));
  });

  it('scans linked docs under @alias with the folder\'s own .vaultignore', async () => {
    expect((await scanProjectVault(a)).map((f) => f.relativePath).sort()).toEqual(['@team/spec.md', 'own.md']);
  });

  it('shares app tags between every project linking the folder', () => {
    setVaultPathTags(a, '@team/spec.md', ['api']);
    expect(getProjectVaultTags(b).files).toEqual({ '@docs/spec.md': ['api'] });
    moveVaultPathTags(b, '@docs/spec.md', '@docs/spec2.md');
    expect(getProjectVaultTags(a).files).toEqual({ '@team/spec2.md': ['api'] });
    expect(queries.getVaultTags('pa').files).toEqual({});
  });

  it('validates links: overlap, duplicate alias, missing folder; stored links skip the disk', () => {
    const err = (raw: unknown) => {
      const r = normalizeVaultLinks(JSON.stringify(raw), a);
      return 'error' in r ? r.error : null;
    };
    expect(err([{ alias: 'x', path: path.join(projA, 'sub') }])).toMatch(/not found/);
    expect(err([{ alias: 'x', path: tmp }])).toMatch(/overlaps/);
    expect(err([{ alias: 'x', path: shared }, { alias: 'X', path: shared }])).toMatch(/Duplicate/);
    expect(err([{ alias: 'a/b', path: shared }])).toMatch(/Invalid alias/);
    const stored = JSON.parse(a.vault_links!);
    expect(normalizeVaultLinks(JSON.stringify(stored), { ...a, path: path.join(tmp, 'missing') })).toEqual({ value: a.vault_links });
  });
});

describe('.clitrigger docs folder', () => {
  it('is created for an existing project folder only, and .vaultignore cannot hide it', async () => {
    const projD = path.join(tmp, 'd');
    fs.mkdirSync(projD);
    ensureAppDocsDir(projD);
    ensureAppDocsDir(path.join(tmp, 'missing'));
    expect(fs.existsSync(path.join(projD, '.clitrigger'))).toBe(true);
    expect(fs.existsSync(path.join(tmp, 'missing'))).toBe(false);

    fs.writeFileSync(path.join(projD, '.clitrigger', 'note.md'), 'kept');
    fs.writeFileSync(path.join(projD, 'other.md'), 'hidden');
    fs.writeFileSync(path.join(projD, '.vaultignore'), '.clitrigger/\nother.md\n');
    const d = { id: 'pd', path: projD, vault_links: null };
    expect((await scanProjectVault(d)).map((f) => f.relativePath).filter((p) => !p.startsWith('@'))).toEqual(['.clitrigger/note.md']);
  });
});

describe('agent memory folders', () => {
  it('links existing agent memory folders by default without storing them, tagged by agent and type', async () => {
    // A fresh project: agent folder lookups are cached per project path.
    const projC = path.join(tmp, 'c');
    fs.mkdirSync(projC);
    const c = linkProject('pc', projC, 'docs');
    const claudeMemory = path.join(agentHome, '.claude', 'projects', path.resolve(projC).replace(/[^a-zA-Z0-9]/g, '-'), 'memory');
    const codexMemory = path.join(agentHome, '.codex', 'memories');
    fs.mkdirSync(claudeMemory, { recursive: true });
    fs.mkdirSync(codexMemory, { recursive: true });
    fs.writeFileSync(path.join(claudeMemory, 'MEMORY.md'), '- note');
    fs.writeFileSync(path.join(claudeMemory, 'rule.md'), '---\nname: rule\nmetadata:\n  type: feedback\n---\n\nbody');
    fs.writeFileSync(path.join(codexMemory, 'memory_summary.md'), 'summary');

    const files = Object.fromEntries((await scanProjectVault(c)).map((f) => [f.relativePath, f.tags]));
    expect(files).toEqual({
      '@claude-memory/MEMORY.md': ['claude'],
      '@claude-memory/rule.md': ['claude', 'claude-feedback'],
      '@codex-memory/memory_summary.md': ['codex'],
      '@docs/spec.md': [],
    });
    expect(resolveVaultPath(c, '@claude-memory/MEMORY.md')!.abs).toBe(path.resolve(claudeMemory, 'MEMORY.md'));
    expect(parseVaultLinks(c.vault_links).map((l) => l.alias)).toEqual(['docs']);
    // Claude memory is per project; another project doesn't see this one's.
    const a = queries.getProjectById('pa')!;
    expect(resolveVaultPath(a, '@claude-memory/MEMORY.md')!.root).toBe(path.resolve(projA));
  });
});

describe('global instruction files', () => {
  it('links only the CLIs\' global instruction files from home, nothing else there', async () => {
    const projE = path.join(tmp, 'e');
    fs.mkdirSync(projE);
    fs.mkdirSync(path.join(agentHome, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(agentHome, '.claude', 'CLAUDE.md'), 'global rules');
    fs.writeFileSync(path.join(agentHome, '.claude', 'notes.md'), 'not linked');
    const e = { id: 'pe', path: projE, vault_links: null };

    const paths = (await scanProjectVault(e)).map((f) => f.relativePath).filter((p) => p.startsWith('@global-instructions/'));
    expect(paths).toEqual(['@global-instructions/.claude/CLAUDE.md']);
    expect(resolveVaultPath(e, '@global-instructions/.claude/CLAUDE.md')!.abs).toBe(path.resolve(agentHome, '.claude', 'CLAUDE.md'));
    expect(resolveVaultPath(e, '@global-instructions/.claude/notes.md')).toBeNull();
    expect(resolveVaultPath(e, '@global-instructions/.claude')).toBeNull();
  });
});
