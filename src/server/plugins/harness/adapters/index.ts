import { claudeHarnessAdapter } from './claude.js';
import { antigravityHarnessAdapter } from './antigravity.js';
import { codexHarnessAdapter } from './codex.js';
import type { CliId, HarnessAdapter } from '../types.js';

export const adapters: Record<CliId, HarnessAdapter> = {
  claude: claudeHarnessAdapter,
  antigravity: antigravityHarnessAdapter,
  codex: codexHarnessAdapter,
};

export const CLI_IDS: CliId[] = ['claude', 'antigravity', 'codex'];
