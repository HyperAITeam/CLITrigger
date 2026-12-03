import { describe, it, expect } from 'vitest';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { rmSync, writeFileSync } from 'fs';
import path from 'path';
import { claudeProjectSlug, claudeConversationPath, hasClaudeConversation, readLastClaudeReply } from '../claude-conversations.js';

describe('claudeProjectSlug', () => {
  it('replaces every non-alphanumeric character with a dash', () => {
    expect(claudeProjectSlug('F:\\OSgoodYZ\\CLITrigger')).toBe('F--OSgoodYZ-CLITrigger');
    expect(claudeProjectSlug('C:\\Users\\osgood')).toBe('C--Users-osgood');
    expect(claudeProjectSlug('/home/u/my.proj')).toBe('-home-u-my-proj');
  });
});

describe('claudeConversationPath', () => {
  it('points into ~/.claude/projects/<slug>/<id>.jsonl', () => {
    const id = randomUUID();
    const normalized = claudeConversationPath(tmpdir(), id).split('\\').join('/');
    expect(normalized).toMatch(new RegExp(`/\\.claude/projects/[A-Za-z0-9-]+/${id}\\.jsonl$`));
  });
});

describe('hasClaudeConversation', () => {
  it('is false for a session id that was never persisted', () => {
    expect(hasClaudeConversation(tmpdir(), randomUUID())).toBe(false);
  });
});

describe('readLastClaudeReply', () => {
  const assistant = (...content: object[]) => ({ type: 'assistant', message: { content } });

  it('returns the latest turn\'s text, skipping tool traffic, meta and sidechain lines', async () => {
    const file = path.join(tmpdir(), `${randomUUID()}.jsonl`);
    const lines = [
      { type: 'user', message: { content: 'first question' } },
      assistant({ type: 'text', text: 'old answer' }),
      { type: 'user', message: { content: [{ type: 'text', text: 'second question' }] } },
      assistant({ type: 'thinking', thinking: 'hmm' }),
      assistant({ type: 'text', text: 'Looking.' }, { type: 'tool_use', name: 'Read' }),
      { type: 'user', message: { content: [{ type: 'tool_result', content: 'file body' }] } },
      { type: 'user', isMeta: true, message: { content: [{ type: 'text', text: 'caveat' }] } },
      { ...assistant({ type: 'text', text: 'subagent chatter' }), isSidechain: true },
      { type: 'system' },
      assistant({ type: 'text', text: 'Done: fixed it.' }),
    ];
    writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n{"type":"assist`);
    try {
      expect(await readLastClaudeReply(file)).toBe('Looking.\n\nDone: fixed it.');
    } finally {
      rmSync(file);
    }
  });

  it('is null when the conversation file does not exist', async () => {
    expect(await readLastClaudeReply(path.join(tmpdir(), `${randomUUID()}.jsonl`))).toBeNull();
  });
});
