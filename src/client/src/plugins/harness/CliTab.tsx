import { useState } from 'react';
import { Plus } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useDialog } from '../../hooks/useDialog';
import { useToast } from '../../hooks/useToast';
import * as harnessApi from '../../api/harness';
import PortBox from './PortBox';
import SettingsForm from './SettingsForm';
import MemoryEditor from './MemoryEditor';
import HooksPanel from './HooksPanel';
import SkillsPanel from './SkillsPanel';
import PluginsPanel from './PluginsPanel';
import McpServerList from './McpServerList';
import type { CliId, HarnessSettings, HarnessSnapshot, McpServer } from './types';

interface CliTabProps {
  projectId: string;
  cli: CliId;
  snapshot: HarnessSnapshot;
  onChange: (next: HarnessSnapshot) => void;
  // Port and MCP sync write other CLIs' files too.
  onReload: () => Promise<void>;
}

export default function CliTab({ projectId, cli, snapshot, onChange, onReload }: CliTabProps) {
  const { t } = useI18n();
  const { confirm } = useDialog();
  const toast = useToast();
  const [savingSettings, setSavingSettings] = useState(false);
  const [savingMemory, setSavingMemory] = useState(false);
  const [savingLocalMemory, setSavingLocalMemory] = useState(false);
  const [savingHooks, setSavingHooks] = useState(false);
  const [savingSkill, setSavingSkill] = useState(false);
  const [savingPlugin, setSavingPlugin] = useState(false);
  const [savingMcp, setSavingMcp] = useState(false);
  // Show the CLAUDE.local.md editor even before the file exists (saving
  // creates it). Reset implicitly on remount per project/cli.
  const [creatingLocal, setCreatingLocal] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Unsaved editor drafts a port would overwrite (CLAUDE.local.md is never ported).
  const [unsavedMemory, setUnsavedMemory] = useState(false);
  const [unsavedSkill, setUnsavedSkill] = useState<string | null>(null);
  const [unsavedHooks, setUnsavedHooks] = useState(false);

  const handleSaveSettings = async (patch: HarnessSettings) => {
    setSavingSettings(true);
    setError(null);
    try {
      const next = await harnessApi.updateSettings(projectId, cli, patch);
      onChange(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingSettings(false);
    }
  };

  const handleSaveMemory = async (content: string) => {
    setSavingMemory(true);
    setError(null);
    try {
      await harnessApi.updateMemory(projectId, cli, content);
      // Codex and Antigravity share AGENTS.md: both tabs must see the save.
      await onReload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingMemory(false);
    }
  };

  const handleSaveLocalMemory = async (content: string) => {
    setSavingLocalMemory(true);
    setError(null);
    try {
      await harnessApi.updateLocalMemory(projectId, cli, content);
      const refreshed = await harnessApi.getSnapshot(projectId, cli);
      onChange(refreshed);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingLocalMemory(false);
    }
  };

  const handleSaveHooks = async (hooks: Record<string, unknown> | null) => {
    setSavingHooks(true);
    setError(null);
    try {
      const next = await harnessApi.updateHooks(projectId, cli, hooks);
      onChange(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingHooks(false);
    }
  };

  const handleToggleHook = async (event: string, index: number, enabled: boolean) => {
    setSavingHooks(true);
    setError(null);
    try {
      const next = await harnessApi.toggleHook(projectId, cli, event, index, enabled);
      onChange(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingHooks(false);
    }
  };

  const handleToggleSkill = async (name: string, enabled: boolean) => {
    setSavingSkill(true);
    setError(null);
    try {
      // Codex and Antigravity share .agents/skills.
      await harnessApi.toggleSkill(projectId, cli, name, enabled);
      await onReload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingSkill(false);
    }
  };

  const handleTogglePlugin = async (id: string, enabled: boolean) => {
    setSavingPlugin(true);
    setError(null);
    try {
      const next = await harnessApi.togglePlugin(projectId, cli, id, enabled);
      onChange(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPlugin(false);
    }
  };

  const handleSaveSkill = async (name: string, content: string) => {
    setSavingSkill(true);
    setError(null);
    try {
      await harnessApi.updateSkill(projectId, cli, name, content);
      await onReload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingSkill(false);
    }
  };

  const handleSyncMcp = async () => {
    setSavingMcp(true);
    setError(null);
    try {
      const { results } = await harnessApi.syncMcp(projectId, cli, true);
      const changes = results.filter((result) => result.added.length > 0 || result.updated.length > 0);
      const skipped = [...new Set(results.flatMap((result) => result.skipped))];
      const skippedNote = skipped.length > 0 ? t('harness.mcp.syncSkipped').replace('{aliases}', () => skipped.join(', ')) : '';
      if (changes.length === 0) {
        toast.info([t('harness.mcp.syncNone'), skippedNote].filter(Boolean).join(' '));
        return;
      }
      const lines = changes.map((result) => {
        const parts = [
          result.added.length > 0 ? `${t('harness.mcp.syncAdd')} ${result.added.join(', ')}` : '',
          result.updated.length > 0 ? `${t('harness.mcp.syncUpdate')} ${result.updated.join(', ')}` : '',
        ].filter(Boolean);
        return `• ${t(`harness.cli.${result.cli}`)}: ${parts.join(' / ')}`;
      });
      // Rewriting config.toml drops its comments; say so before touching Codex.
      const tomlNote = changes.some((result) => result.cli === 'codex') ? ['', t('harness.warning.tomlComments')] : [];
      const message = [t('harness.mcp.syncConfirm'), '', ...lines, ...(skippedNote ? ['', skippedNote] : []), ...tomlNote].join('\n');
      if (!(await confirm({ message, confirmLabel: t('harness.mcp.sync') }))) return;
      await harnessApi.syncMcp(projectId, cli, false);
      await onReload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingMcp(false);
    }
  };

  const handleUpsertMcp = async (server: McpServer) => {
    setSavingMcp(true);
    setError(null);
    try {
      const mcp = await harnessApi.upsertMcp(projectId, cli, server);
      onChange({ ...snapshot, mcp });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      setSavingMcp(false);
    }
  };

  const handleRemoveMcp = async (alias: string) => {
    setSavingMcp(true);
    setError(null);
    try {
      const mcp = await harnessApi.removeMcp(projectId, cli, alias);
      onChange({ ...snapshot, mcp });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingMcp(false);
    }
  };

  return (
    <div className="space-y-4">
      {error && (
        <div className="p-3 rounded-lg bg-status-error/5 text-xs text-status-error">
          {error}
        </div>
      )}

      {snapshot.warnings.includes('codex.trustLevelMissing') && (
        <div className="p-3 border border-status-warning/30 rounded-lg bg-status-warning/5 text-xs text-theme-text-tertiary">
          <p className="font-semibold mb-1">{t('harness.warning.codexTrustLevel.title')}</p>
          <p className="mb-2">{t('harness.warning.codexTrustLevel.body')}</p>
          <pre className="px-2 py-1 bg-theme-bg-secondary border border-theme-border rounded-md text-[11px] font-mono whitespace-pre-wrap break-all">
{`[projects."${snapshot.filePaths.settings.replace(/[\\/]\.codex[\\/]config\.toml$/, '').replace(/\\/g, '\\\\')}"]\ntrust_level = "trusted"`}
          </pre>
        </div>
      )}

      {cli === 'codex' && (
        <div className="p-3 border border-theme-border rounded-lg bg-theme-bg-secondary text-xs text-theme-muted">
          {t('harness.warning.tomlComments')}
        </div>
      )}

      <PortBox
        projectId={projectId}
        cli={cli}
        snapshot={snapshot}
        unsaved={{ memory: unsavedMemory, skill: unsavedSkill, hooks: unsavedHooks }}
        onPorted={onReload}
        onError={setError}
      />

      <SettingsForm cli={cli} settings={snapshot.settings} saving={savingSettings} onSave={handleSaveSettings} />
      <MemoryEditor
        filePath={snapshot.filePaths.memory}
        content={snapshot.memory}
        saving={savingMemory}
        onSave={handleSaveMemory}
        onDirtyChange={setUnsavedMemory}
      />

      {/* CLAUDE.local.md — shown when it exists; otherwise a create affordance */}
      {cli === 'claude' && snapshot.filePaths.localMemory && (
        snapshot.localMemoryExists || creatingLocal ? (
          <MemoryEditor
            filePath={snapshot.filePaths.localMemory}
            content={snapshot.localMemory ?? ''}
            saving={savingLocalMemory}
            onSave={handleSaveLocalMemory}
          />
        ) : (
          <button
            type="button"
            onClick={() => setCreatingLocal(true)}
            className="w-full flex items-center justify-center gap-1.5 px-3 py-2.5 text-xs text-theme-faint hover:text-theme-text-tertiary border border-dashed border-theme-border hover:border-theme-border-strong rounded-xl transition-colors"
          >
            <Plus size={14} />
            {t('harness.localMemory.create') || 'Create CLAUDE.local.md'}
          </button>
        )
      )}

      <HooksPanel
        hooks={snapshot.hooks}
        disabledHooks={snapshot.disabledHooks}
        filePath={snapshot.filePaths.hooks ?? snapshot.filePaths.settings}
        saving={savingHooks}
        onSave={handleSaveHooks}
        onToggle={handleToggleHook}
        named={cli === 'antigravity'}
        onDirtyChange={setUnsavedHooks}
      />
      <SkillsPanel
        skills={snapshot.skills}
        directory={cli === 'claude' ? '.claude/skills/' : '.agents/skills/'}
        saving={savingSkill}
        onSave={handleSaveSkill}
        onToggle={handleToggleSkill}
        onDirtyChange={setUnsavedSkill}
      />
      <PluginsPanel
        plugins={snapshot.plugins}
        source={cli === 'claude' ? 'enabledPlugins' : cli === 'codex' ? '~/.codex/config.toml' : '~/.gemini/config/config.json'}
        note={cli === 'claude' ? t('harness.plugins.note') : t('harness.plugins.noteGlobal')}
        saving={savingPlugin}
        onToggle={handleTogglePlugin}
      />

      <McpServerList
        servers={snapshot.mcp}
        saving={savingMcp}
        onUpsert={handleUpsertMcp}
        onRemove={handleRemoveMcp}
        onSync={handleSyncMcp}
      />
    </div>
  );
}
