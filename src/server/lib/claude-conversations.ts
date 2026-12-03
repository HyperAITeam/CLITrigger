import { existsSync } from 'fs';
import { readFile } from 'fs/promises';
import { homedir } from 'os';
import path from 'path';

// Claude Code keeps one conversation per ~/.claude/projects/<cwd slug>/<sessionId>.jsonl;
// the slug is the cwd with every non-alphanumeric character replaced by '-'
// (F:\OSgoodYZ\CLITrigger → F--OSgoodYZ-CLITrigger). The file is created on the
// first message, so a session that was stopped before any message has nothing
// to resume.
export function claudeProjectSlug(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

export function claudeConversationPath(cwd: string, sessionId: string): string {
  // ponytail: path.resolve normalizes slashes and trailing separators; a drive
  // letter whose case differs from Claude's process.cwd() is not handled.
  return path.join(homedir(), '.claude', 'projects', claudeProjectSlug(path.resolve(cwd)), `${sessionId}.jsonl`);
}

export function hasClaudeConversation(cwd: string, sessionId: string): boolean {
  return existsSync(claudeConversationPath(cwd, sessionId));
}

interface TranscriptEntry {
  type?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  message?: { content?: unknown };
}

type Block = { type?: string; text?: string };

/**
 * Text the assistant wrote since the last message a person (or agent) typed —
 * the latest turn's reply, without tool calls, tool output or thinking.
 * Null when the conversation file doesn't exist yet.
 */
export async function readLastClaudeReply(file: string): Promise<string | null> {
  let content: string;
  try {
    // ponytail: reads the whole transcript; tail-read in chunks if very long sessions make this slow
    content = await readFile(file, 'utf8');
  } catch {
    return null;
  }
  const lines = content.split('\n');
  const texts: string[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue;
    let entry: TranscriptEntry;
    try {
      entry = JSON.parse(lines[i]);
    } catch {
      continue; // a line Claude is still writing
    }
    if (entry.isSidechain) continue;
    const blocks = entry.message?.content;
    if (entry.type === 'assistant' && Array.isArray(blocks)) {
      texts.unshift(...(blocks as Block[]).filter((b) => b.type === 'text' && b.text).map((b) => b.text as string));
    } else if (entry.type === 'user' && !entry.isMeta
      // Tool results also arrive as user lines; only typed text ends the turn.
      && (typeof blocks === 'string' || (Array.isArray(blocks) && (blocks as Block[]).some((b) => b.type === 'text')))) {
      break;
    }
  }
  return texts.join('\n\n');
}
