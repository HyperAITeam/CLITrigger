import { useState, useCallback, useEffect, useRef } from 'react';
import Modal from './Modal';
import type { Project, Todo, Session } from '../types';
import * as projectsApi from '../api/projects';
import * as pluginsApi from '../api/plugins';
import { parseLoopConfig } from '../api/todos';
import LoopRulesFields, { draftFromConfig, configFromDraft, type LoopDraft } from './LoopRulesFields';
import { getCliStatus, refreshCliStatus, type CliToolStatus } from '../api/cli-status';
import { useI18n } from '../i18n';
import { CLI_TOOLS, type CliTool, getToolConfig } from '../cli-tools';
import { getClientPlugins } from '../plugins/registry';
import HarnessPanel from '../plugins/harness/HarnessPanel';
import ProjectExtensionsSettings, { useProjectConfigurableExtensions } from '../extensions/ProjectExtensionsSettings';
import ProjectProcessesPanel from './ProjectProcessesPanel';
import { Pencil, FolderOpen, Settings, BarChart3, RotateCcw, AlertTriangle, Terminal, GitBranch, X, ChevronUp, ChevronDown } from 'lucide-react';
import IconButton from './IconButton';
import { useToast } from '../hooks/useToast';
import { linkAliasFromFolder } from '../lib/vaultLinks';

const HEADER_COLLAPSED_KEY = 'clitrigger:project-header-collapsed';

interface ProjectHeaderProps {
  project: Project;
  todos: Todo[];
  sessions: Session[];
  onProjectUpdate: (project: Project) => void;
}

export default function ProjectHeader({ project, todos, sessions, onProjectUpdate }: ProjectHeaderProps) {
  const { t } = useI18n();
  const { error: toastError } = useToast();

  const [showSettings, setShowSettings] = useState(false);
  // Folded up to a one-line strip to give the tabs below more room. One
  // preference for every project, kept across reloads.
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(HEADER_COLLAPSED_KEY) === '1');
  const toggleCollapsed = (next: boolean) => {
    setCollapsed(next);
    localStorage.setItem(HEADER_COLLAPSED_KEY, next ? '1' : '0');
  };
  const [settingsSection, setSettingsSection] = useState<string>('execution');
  const [editingName, setEditingName] = useState(false);
  const [nameValue, setNameValue] = useState(project.name);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const [maxConcurrent, setMaxConcurrent] = useState(project.max_concurrent ?? 3);
  const [defaultMaxTurns, setDefaultMaxTurns] = useState(project.default_max_turns ?? 30);
  const [cliTool, setCliTool] = useState<CliTool>((project.cli_tool as CliTool) || 'claude');
  const [claudeOptions, setClaudeOptions] = useState(project.claude_options ?? '');
  const [sandboxMode, setSandboxMode] = useState<'strict' | 'permissive'>((project.sandbox_mode as 'strict' | 'permissive') || 'strict');
  const [sessionSandboxMode, setSessionSandboxMode] = useState<'strict' | 'permissive'>((project.session_sandbox_mode as 'strict' | 'permissive') || 'strict');
  const [debugLogging, setDebugLogging] = useState(!!project.debug_logging);
  const [showTokenUsage, setShowTokenUsage] = useState(!!project.show_token_usage);
  const [useWorktree, setUseWorktree] = useState(project.use_worktree !== 0);
  const [autoCommit, setAutoCommit] = useState(project.auto_commit !== 0);
  const [npmAutoInstall, setNpmAutoInstall] = useState(!!project.npm_auto_install);
  const [svnEnabled, setSvnEnabled] = useState(!!project.svn_enabled);
  // Primary tabs hidden for this project (JSON array in projects.hidden_tabs; [] = all visible).
  const [hiddenTabs, setHiddenTabs] = useState<string[]>(() => {
    try { return project.hidden_tabs ? JSON.parse(project.hidden_tabs) : []; } catch { return []; }
  });
  // Each gets its own settings section (like SVN). Terminals/Automation stay fixed.
  const toggleableTabs = ['web', 'files', 'planner', 'sessions', ...(project.is_git_repo ? ['git'] : [])];
  // Extensions with per-project settings get an "Extensions" section (saves on change, not via Save).
  const configurableExtensions = useProjectConfigurableExtensions();
  // True when the project folder is detected as an SVN working copy. Drives
  // the SVN settings tab — shown for any SVN working copy regardless of git
  // presence (a folder can be both), or when SVN is already enabled so the
  // user can always reach the off switch.
  const [svnDetected, setSvnDetected] = useState(false);
  // Which sandbox switch (todos or terminal sessions) the permissive-confirm dialog is for.
  const [showSandboxWarning, setShowSandboxWarning] = useState<'todo' | 'session' | null>(null);
  const [saving, setSaving] = useState(false);
  const [checkingGit, setCheckingGit] = useState(false);
  const [cliStatuses, setCliStatuses] = useState<CliToolStatus[]>([]);
  const [cliStatusLoaded, setCliStatusLoaded] = useState(false);

  // Plugin configs (replaces per-integration useState)
  const [pluginConfigs, setPluginConfigs] = useState<Record<string, Record<string, any>>>({});

  // CLI fallback chain state
  const [fallbackChain, setFallbackChain] = useState<string[]>(() => {
    try {
      return project.cli_fallback_chain ? JSON.parse(project.cli_fallback_chain) : [];
    } catch { return []; }
  });

  // Auto-delegation rule state (null = disabled)
  const [autoDelegate, setAutoDelegate] = useState<{ from: string; to: string } | null>(() => {
    try {
      return project.auto_delegate ? JSON.parse(project.auto_delegate) : null;
    } catch { return null; }
  });

  // Doc folders outside the project, shown in the Documents tab as `@alias` (projects.vault_links).
  const [vaultLinks, setVaultLinks] = useState<{ alias: string; path: string }[]>(() => {
    try {
      return project.vault_links ? JSON.parse(project.vault_links) : [];
    } catch { return []; }
  });
  const updateVaultLink = (index: number, patch: Partial<{ alias: string; path: string }>) =>
    setVaultLinks((prev) => prev.map((link, i) => (i === index ? { ...link, ...patch } : link)));
  const browseVaultLink = async (index: number) => {
    try {
      const { path } = await projectsApi.browseNativeFolder(vaultLinks[index].path || undefined);
      if (!path) return;
      // Default the alias to the folder name.
      const alias = vaultLinks[index].alias || linkAliasFromFolder(path);
      updateVaultLink(index, { path, alias });
    } catch { /* user cancelled */ }
  };
  // The Documents tab's right-click menu also adds links, so re-read them when
  // settings open — saving the list loaded at mount would drop those.
  useEffect(() => {
    if (!showSettings) return;
    projectsApi.getProject(project.id)
      .then((fresh) => setVaultLinks(fresh.vault_links ? JSON.parse(fresh.vault_links) : []))
      .catch(() => { /* keep the list loaded at mount */ });
  }, [showSettings, project.id]);

  // Default loop rule template: prefilled into new todos that turn the loop on
  const [loopDefaultsEnabled, setLoopDefaultsEnabled] = useState(!!parseLoopConfig(project.loop_defaults));
  const [loopDefaultsDraft, setLoopDefaultsDraft] = useState<LoopDraft>(() => draftFromConfig(parseLoopConfig(project.loop_defaults)));

  // Load plugin configs from server
  useEffect(() => {
    const plugins = getClientPlugins();
    Promise.all(
      plugins.map(async (p) => {
        try {
          const config = await pluginsApi.getPluginConfig(p.id, project.id);
          return [p.id, config] as const;
        } catch {
          return [p.id, {}] as const;
        }
      })
    ).then((results) => {
      const configs: Record<string, Record<string, any>> = {};
      for (const [id, config] of results) {
        configs[id] = config;
      }
      setPluginConfigs(configs);
    });
  }, [project.id]);

  // Fetch CLI tool installation status when settings panel opens.
  useEffect(() => {
    if (!showSettings) return;
    getCliStatus()
      .then((statuses) => setCliStatuses(statuses))
      .catch(() => {})
      .finally(() => setCliStatusLoaded(true));
  }, [showSettings]);

  // Detect whether the folder is an SVN working copy when settings open.
  useEffect(() => {
    if (!showSettings) return;
    projectsApi.detectSvn(project.id)
      .then((r) => setSvnDetected(r.isSvnRepository))
      .catch(() => { /* tab stays hidden unless already enabled */ });
  }, [showSettings, project.id]);

  const showSvnTab = svnDetected || !!project.svn_enabled;

  const currentCliStatus = cliStatuses.find((s) => s.tool === cliTool);

  const handleRefreshCliStatus = useCallback(() => {
    setCliStatusLoaded(false);
    refreshCliStatus()
      .then((statuses) => setCliStatuses(statuses))
      .catch(() => {})
      .finally(() => setCliStatusLoaded(true));
  }, []);

  const handleCheckGit = useCallback(async () => {
    setCheckingGit(true);
    try {
      const updated = await projectsApi.checkGitStatus(project.id);
      onProjectUpdate(updated);
    } catch { /* ignore */ }
    finally { setCheckingGit(false); }
  }, [project.id, onProjectUpdate]);

  const handleSaveSettings = async () => {
    setSaving(true);
    try {
      // Save core project settings
      const effectiveMaxConcurrent = (!useWorktree && project.is_git_repo) ? 1 : maxConcurrent;
      const updated = await projectsApi.updateProject(project.id, {
        max_concurrent: effectiveMaxConcurrent,
        default_max_turns: defaultMaxTurns,
        cli_tool: cliTool,
        sandbox_mode: sandboxMode,
        session_sandbox_mode: sessionSandboxMode,
        debug_logging: debugLogging ? 1 : 0,
        use_worktree: useWorktree ? 1 : 0,
        auto_commit: autoCommit ? 1 : 0,
        npm_auto_install: npmAutoInstall ? 1 : 0,
        svn_enabled: svnEnabled ? 1 : 0,
        hidden_tabs: hiddenTabs.length > 0 ? JSON.stringify(hiddenTabs) : null,
        show_token_usage: showTokenUsage ? 1 : 0,
        claude_options: claudeOptions || null,
        cli_fallback_chain: fallbackChain.length > 0 ? JSON.stringify(fallbackChain) : null,
        auto_delegate: autoDelegate ? JSON.stringify(autoDelegate) : null,
        loop_defaults: loopDefaultsEnabled ? JSON.stringify(configFromDraft(loopDefaultsDraft)) : null,
        vault_links: (() => {
          const filled = vaultLinks.filter((link) => link.alias.trim() || link.path.trim());
          return filled.length > 0 ? JSON.stringify(filled) : null;
        })(),
      });

      // Save plugin configs to plugin_configs table
      await Promise.all(
        Object.entries(pluginConfigs).map(([pluginId, config]) =>
          pluginsApi.updatePluginConfig(pluginId, project.id, config)
        )
      );

      onProjectUpdate(updated);
      setShowSettings(false);
    } catch (err) {
      // Mostly a rejected linked doc folder (missing folder, bad alias) — say why.
      if (err instanceof Error) toastError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleNameSave = async () => {
    const trimmed = nameValue.trim();
    if (!trimmed || trimmed === project.name) {
      setNameValue(project.name);
      setEditingName(false);
      return;
    }
    try {
      const updated = await projectsApi.updateProject(project.id, { name: trimmed });
      onProjectUpdate(updated);
    } catch {
      setNameValue(project.name);
    }
    setEditingName(false);
  };

  const totalTodos = todos.length;
  const completedTodos = todos.filter(t => t.status === 'completed' || t.status === 'merged').length;
  const runningTodos = todos.filter(t => t.status === 'running').length;
  const runningSessions = sessions.filter(s => s.status === 'running').length;
  const progressPct = totalTodos > 0 ? Math.round((completedTodos / totalTodos) * 100) : 0;

  if (collapsed) {
    return (
      <button
        type="button"
        onClick={() => toggleCollapsed(false)}
        title={t('header.expand')}
        aria-expanded={false}
        className="mb-3 w-full flex items-center justify-center gap-1.5 py-0.5 rounded-md text-2xs text-theme-text-tertiary hover:text-accent hover:bg-theme-hover transition-colors"
      >
        <ChevronDown size={12} className="flex-shrink-0" />
        <span className="truncate">{project.name}</span>
      </button>
    );
  }

  return (
    <div className="mb-4">
      {/* Compact project status bar */}
      <div className="card px-4 py-3 sm:px-5">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="min-w-[12rem] flex-1">
            {editingName ? (
              <input
                ref={nameInputRef}
                type="text"
                value={nameValue}
                onChange={(e) => setNameValue(e.target.value)}
                onBlur={handleNameSave}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleNameSave();
                  if (e.key === 'Escape') { setNameValue(project.name); setEditingName(false); }
                }}
                className="text-base sm:text-lg font-semibold text-warm-800 bg-transparent border-b-2 border-accent outline-none w-full max-w-md leading-tight"
                autoFocus
              />
            ) : (
              <h1
                className="text-base sm:text-lg font-semibold text-warm-800 truncate cursor-pointer hover:text-accent transition-colors group flex items-center gap-2 leading-tight"
                onClick={() => { setEditingName(true); setNameValue(project.name); }}
                title={t('header.editName')}
              >
                {project.name}
                <Pencil size={14} className="opacity-0 group-hover:opacity-50 transition-opacity flex-shrink-0" />
              </h1>
            )}
            <button
              type="button"
              className="mt-1 text-[11px] text-theme-text-tertiary font-mono truncate hover:text-accent transition-colors cursor-pointer flex items-center gap-1 max-w-full"
              title={t('header.openFolder')}
              onClick={() => projectsApi.openFolder(project.path)}
            >
              <FolderOpen size={12} className="flex-shrink-0" />
              <span className="truncate">{project.path}</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 order-3 basis-full text-2xs text-warm-400 lg:order-none lg:basis-auto">
            {project.is_git_repo ? (
              <span className="inline-flex items-center gap-1 font-mono">
                <GitBranch size={12} />
                {project.default_branch}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5">
                <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-status-warning" />
                {t('header.noGit')}
              </span>
            )}
            <span aria-hidden="true">·</span>
            <span className="font-mono">
              {getToolConfig((project.cli_tool as CliTool) || 'claude').label}
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {(project.sandbox_mode || 'strict') === 'strict' ? t('header.sandboxBadgeStrict') : t('header.sandboxBadgePermissive')}
            </span>
          </div>

          <div className="ml-auto flex items-center gap-2 sm:gap-3 flex-shrink-0">
            {runningSessions > 0 && (
              <span className="inline-flex items-center gap-1 text-xs text-status-running font-medium" title={t('tabs.sessions')}>
                <Terminal size={12} className="flex-shrink-0" />
                {runningSessions}
              </span>
            )}
            {runningTodos > 0 && (
              <span className="inline-flex items-center gap-1.5 text-xs text-status-running font-medium">
                <span className="w-1.5 h-1.5 rounded-full bg-status-running animate-pulse" />
                {runningTodos} {t('projects.active')}
              </span>
            )}
            <span className="text-xs font-medium text-theme-text-secondary whitespace-nowrap">
              {progressPct}% <span className="text-theme-text-tertiary">{completedTodos}/{totalTodos}</span>
            </span>
            <IconButton
              onClick={() => setShowSettings(!showSettings)}
              label={t('header.settings')}
              variant={showSettings ? 'active' : 'default'}
              pressed={showSettings}
              aria-expanded={showSettings}
            >
              <Settings size={16} />
            </IconButton>
            <IconButton onClick={() => toggleCollapsed(true)} label={t('header.collapse')} aria-expanded>
              <ChevronUp size={16} />
            </IconButton>
          </div>
        </div>
      </div>

      {/* Settings panel */}
      {showSettings && (
        <div className="mt-3 card p-6">
          {/* Settings section tabs */}
          <div className="flex gap-1 mb-5 p-0.5 rounded-lg" style={{ backgroundColor: 'var(--color-bg-tertiary)' }}>
            {[
              { key: 'harness', label: t('tabs.harness') },
              { key: 'execution', label: t('header.execConfig') },
              ...toggleableTabs.map((key) => ({ key, label: t(`tabs.${key}`) })),
              ...(showSvnTab ? [{ key: 'svn', label: t('tabs.svn') || 'SVN' }] : []),
              ...(configurableExtensions.length ? [{ key: 'extensions', label: t('extensions.title') }] : []),
            ].map((s) => (
              <button
                key={s.key}
                onClick={() => setSettingsSection(s.key)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-all ${
                  settingsSection === s.key
                    ? 'text-warm-800 shadow-soft'
                    : 'text-warm-500 hover:text-warm-700'
                }`}
                style={settingsSection === s.key ? { backgroundColor: 'var(--color-bg-card)' } : undefined}
              >
                {s.label}
              </button>
            ))}
          </div>

          {settingsSection === 'execution' && (
          <>
          <p className="text-2xs text-warm-400 mb-4">{t('header.execConfigHint')}</p>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-5">
            <div>
              <label className="block text-xs font-medium text-warm-500 mb-2">
                {t('header.maxWorkers')}
              </label>
              <input
                type="number"
                min={1}
                max={10}
                value={maxConcurrent}
                onChange={(e) => setMaxConcurrent(Math.min(10, Math.max(1, parseInt(e.target.value, 10) || 1)))}
                className="input-field"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-warm-500 mb-2">
                {t('settings.defaultMaxTurns')}
              </label>
              <input
                type="number"
                min={5}
                max={200}
                value={defaultMaxTurns}
                onChange={(e) => setDefaultMaxTurns(Math.min(200, Math.max(5, parseInt(e.target.value, 10) || 30)))}
                className="input-field"
              />
              <p className="text-2xs text-warm-400 mt-1">{t('settings.defaultMaxTurnsHint')}</p>
            </div>

            <div>
              <label className="block text-xs font-medium text-warm-500 mb-2">
                {t('header.cliTool')}
              </label>
              <select
                value={cliTool}
                onChange={(e) => setCliTool(e.target.value as CliTool)}
                className="input-field"
              >
                {CLI_TOOLS.map((tool) => (
                  <option key={tool.value} value={tool.value}>{tool.label}</option>
                ))}
              </select>
              {cliTool === 'claude' && (
                <a
                  href="https://claude.ai/settings/usage"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 mt-1.5 text-xs text-accent hover:text-accent-dark transition-colors"
                >
                  <BarChart3 size={12} />
                  {t('header.usageLimit')}
                </a>
              )}
              {/* CLI installation status indicator */}
              {cliStatusLoaded && currentCliStatus && (
                <div className="flex items-center gap-1.5 mt-1.5">
                  <span className={`inline-block w-2 h-2 rounded-full ${currentCliStatus.installed ? 'bg-status-success' : 'bg-status-error'}`} />
                  <span className="text-2xs text-warm-400">
                    {currentCliStatus.installed
                      ? (currentCliStatus.version || t('header.cliInstalled'))
                      : t('header.cliNotFound')}
                  </span>
                  <button
                    type="button"
                    onClick={handleRefreshCliStatus}
                    className="text-warm-400 hover:text-warm-600 transition-colors ml-1"
                    title={t('header.cliRefresh')}
                  >
                    <RotateCcw size={12} />
                  </button>
                </div>
              )}
              {/* CLI not installed warning banner */}
              {cliStatusLoaded && currentCliStatus && !currentCliStatus.installed && (
                <div className="mt-2 p-2.5 bg-status-warning/5 border border-status-warning/20 rounded-xl">
                  <div className="flex items-start gap-2">
                    <AlertTriangle size={16} className="text-status-warning flex-shrink-0 mt-0.5" />
                    <div>
                      <p className="text-xs font-medium text-status-warning">
                        {t('header.cliNotInstalled').replace('{tool}', CLI_TOOLS.find((c) => c.value === cliTool)?.label || cliTool)}
                      </p>
                      <code className="block mt-1 text-2xs text-warm-500 bg-warm-100 px-2 py-1 rounded-md select-all">
                        {t(`header.cliInstallHint.${cliTool}`)}
                      </code>
                    </div>
                  </div>
                </div>
              )}
            </div>

            <div>
              <label className="block text-xs font-medium text-warm-500 mb-2">
                {t('header.cliFlags')}
              </label>
              <input
                type="text"
                value={claudeOptions}
                onChange={(e) => setClaudeOptions(e.target.value)}
                placeholder="--verbose"
                className="input-field"
              />
            </div>
          </div>

          {/* CLI Fallback Chain */}
          <div className="mt-5 p-4 border border-warm-200 rounded-xl">
            <h4 className="text-xs font-semibold text-warm-600 mb-2">
              {t('header.fallbackChainTitle')}
            </h4>
            <p className="text-2xs text-warm-400 mb-3">{t('header.fallbackChainHint')}</p>
            <div className="flex flex-wrap gap-2">
              {CLI_TOOLS.map((tool) => {
                const idx = fallbackChain.indexOf(tool.value);
                const isSelected = idx !== -1;
                return (
                  <button
                    key={tool.value}
                    type="button"
                    onClick={() => {
                      setFallbackChain((prev) =>
                        isSelected
                          ? prev.filter((v) => v !== tool.value)
                          : [...prev, tool.value]
                      );
                    }}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                      isSelected
                        ? 'bg-accent/10 border-accent text-accent'
                        : 'bg-warm-50 border-warm-200 text-warm-500 hover:border-warm-300'
                    }`}
                  >
                    {isSelected && <span className="mr-1 font-bold">{idx + 1}.</span>}
                    {tool.label}
                  </button>
                );
              })}
            </div>
            {fallbackChain.length > 0 && (
              <p className="text-2xs text-warm-500 mt-2">
                {fallbackChain.map((v) => CLI_TOOLS.find((t) => t.value === v)?.label ?? v).join(' → ')}
              </p>
            )}
          </div>

          {/* Auto Reviewer (auto-delegation rule) */}
          <div className="mt-5 p-4 border border-warm-200 rounded-xl">
            <h4 className="text-xs font-semibold text-warm-600 mb-2">
              {t('header.autoReviewerTitle')}
            </h4>
            <p className="text-2xs text-warm-400 mb-3">{t('header.autoReviewerHint')}</p>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={!!autoDelegate}
                onChange={(e) => setAutoDelegate(e.target.checked ? { from: 'claude', to: 'codex' } : null)}
                className="rounded-md border-warm-300"
              />
              <span className="text-xs text-warm-600">{t('header.autoReviewerEnable')}</span>
            </label>
            {autoDelegate && (
              <div className="grid grid-cols-2 gap-3 mt-3">
                <div>
                  <label className="block text-2xs font-medium text-warm-500 mb-1">
                    {t('header.autoReviewerFrom')}
                  </label>
                  <select
                    value={autoDelegate.from}
                    onChange={(e) => setAutoDelegate({ ...autoDelegate, from: e.target.value })}
                    className="input-field"
                  >
                    {CLI_TOOLS.filter((tool) => tool.value !== 'raw-shell').map((tool) => (
                      <option key={tool.value} value={tool.value}>{tool.label}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-2xs font-medium text-warm-500 mb-1">
                    {t('header.autoReviewerTo')}
                  </label>
                  <select
                    value={autoDelegate.to}
                    onChange={(e) => setAutoDelegate({ ...autoDelegate, to: e.target.value })}
                    className="input-field"
                  >
                    {CLI_TOOLS.filter((tool) => tool.value !== 'raw-shell').map((tool) => (
                      <option key={tool.value} value={tool.value}>{tool.label}</option>
                    ))}
                  </select>
                </div>
              </div>
            )}
          </div>

          {/* Default loop rules (template for new loop todos) */}
          <div className="mt-5 p-4 border border-warm-200 rounded-xl">
            <h4 className="text-xs font-semibold text-warm-600 mb-2">
              {t('header.loopDefaultsTitle')}
            </h4>
            <p className="text-2xs text-warm-400 mb-3">{t('header.loopDefaultsHint')}</p>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={loopDefaultsEnabled}
                onChange={(e) => setLoopDefaultsEnabled(e.target.checked)}
                className="rounded-md border-warm-300"
              />
              <span className="text-xs text-warm-600">{t('header.loopDefaultsEnable')}</span>
            </label>
            {loopDefaultsEnabled && (
              <div className="mt-3">
                <LoopRulesFields draft={loopDefaultsDraft} onChange={setLoopDefaultsDraft} showStallGuard={!!project.is_git_repo} />
              </div>
            )}
          </div>

          {/* Sandbox Mode */}
          <div className="mt-6 p-4 border border-warm-200 rounded-xl">
            <h4 className="text-sm font-semibold text-warm-700 mb-2">
              {t('header.sandboxTitle')}
            </h4>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => setSandboxMode('strict')}
                className={`flex-1 px-4 py-3 rounded-lg border text-left transition-colors ${
                  sandboxMode === 'strict'
                    ? 'bg-status-success/10 border-status-success text-status-success'
                    : 'bg-warm-50 border-warm-200 text-warm-500 hover:border-warm-300'
                }`}
              >
                <div className="text-xs font-semibold">{t('header.sandboxStrict')}</div>
                <div className="text-2xs mt-1 opacity-80">{t('header.sandboxStrictDesc')}</div>
              </button>
              <button
                type="button"
                onClick={() => {
                  if (sandboxMode !== 'permissive') {
                    setShowSandboxWarning('todo');
                  }
                }}
                className={`flex-1 px-4 py-3 rounded-lg border text-left transition-colors ${
                  sandboxMode === 'permissive'
                    ? 'bg-status-warning/10 border-status-warning text-status-warning'
                    : 'bg-warm-50 border-warm-200 text-warm-500 hover:border-warm-300'
                }`}
              >
                <div className="text-xs font-semibold">{t('header.sandboxPermissive')}</div>
                <div className="text-2xs mt-1 opacity-80">{t('header.sandboxPermissiveDesc')}</div>
              </button>
            </div>
            {sandboxMode === 'permissive' && (
              <p className="text-2xs text-status-warning mt-2">{t('header.sandboxWarning')}</p>
            )}
          </div>

          {/* Worktree Isolation */}
          {project.is_git_repo ? (
            <div className="mt-6 p-4 border border-warm-200 rounded-xl">
              <h4 className="text-sm font-semibold text-warm-700 mb-2">{t('header.worktreeTitle')}</h4>
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => setUseWorktree(true)}
                  className={`flex-1 px-4 py-3 rounded-lg border text-left transition-colors ${
                    useWorktree
                      ? 'bg-status-success/10 border-status-success text-status-success'
                      : 'bg-warm-50 border-warm-200 text-warm-500 hover:border-warm-300'
                  }`}
                >
                  <div className="text-xs font-semibold">{t('header.worktreeEnabled')}</div>
                  <div className="text-2xs mt-1 opacity-80">{t('header.worktreeEnabledDesc')}</div>
                </button>
                <button
                  type="button"
                  onClick={() => setUseWorktree(false)}
                  className={`flex-1 px-4 py-3 rounded-lg border text-left transition-colors ${
                    !useWorktree
                      ? 'bg-status-warning/10 border-status-warning text-status-warning'
                      : 'bg-warm-50 border-warm-200 text-warm-500 hover:border-warm-300'
                  }`}
                >
                  <div className="text-xs font-semibold">{t('header.worktreeDisabled')}</div>
                  <div className="text-2xs mt-1 opacity-80">{t('header.worktreeDisabledDesc')}</div>
                </button>
              </div>
              {!useWorktree && (
                <p className="text-2xs text-status-warning mt-2">{t('header.worktreeWarning')}</p>
              )}
              <div className="mt-3 pt-3 border-t border-warm-200">
                <label className={`flex items-start gap-2 mb-2 ${useWorktree ? 'cursor-pointer' : 'opacity-50 cursor-not-allowed'}`}>
                  <input
                    type="checkbox"
                    checked={autoCommit}
                    disabled={!useWorktree}
                    onChange={(e) => setAutoCommit(e.target.checked)}
                    className="mt-0.5 rounded-md"
                  />
                  <div>
                    <div className="text-xs font-medium text-warm-700">{t('header.autoCommitLabel')}</div>
                    <div className="text-2xs text-warm-500 mt-0.5">{t('header.autoCommitHint')}</div>
                  </div>
                </label>
                <label className={`flex items-start gap-2 ${useWorktree ? 'cursor-pointer' : 'opacity-50 cursor-not-allowed'}`}>
                  <input
                    type="checkbox"
                    checked={npmAutoInstall}
                    disabled={!useWorktree}
                    onChange={(e) => setNpmAutoInstall(e.target.checked)}
                    className="mt-0.5 rounded-md"
                  />
                  <div>
                    <div className="text-xs font-medium text-warm-700">{t('header.npmAutoInstallLabel')}</div>
                    <div className="text-2xs text-warm-500 mt-0.5">{t('header.npmAutoInstallHint')}</div>
                  </div>
                </label>
              </div>
            </div>
          ) : null}

          {/* Token Usage Display */}
          <div className="mt-6 p-4 border border-warm-200 rounded-xl">
            <h4 className="text-sm font-semibold text-warm-700 mb-2">{t('header.showTokenUsageTitle')}</h4>
            <p className="text-2xs text-warm-500 mb-3">{t('header.showTokenUsageDesc')}</p>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={showTokenUsage}
                onChange={(e) => setShowTokenUsage(e.target.checked)}
                className="rounded-md"
              />
              <span className="text-xs text-warm-600">{t('header.showTokenUsageEnable')}</span>
            </label>
          </div>

          {/* Debug Logging */}
          <div className="mt-6 p-4 border border-warm-200 rounded-xl">
            <h4 className="text-sm font-semibold text-warm-700 mb-2">{t('header.debugLoggingTitle')}</h4>
            <p className="text-2xs text-warm-500 mb-3">{t('header.debugLoggingDesc')}</p>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={debugLogging}
                onChange={(e) => setDebugLogging(e.target.checked)}
                className="rounded-md"
              />
              <span className="text-xs text-warm-600">{t('header.debugLoggingEnable')}</span>
            </label>
          </div>

          </>
          )}

          {/* One settings tab per hideable primary tab (web/files/planner/sessions/git), same shape as SVN below. */}
          {toggleableTabs.includes(settingsSection) && (
          <div className="p-4 border border-warm-200 rounded-xl">
            <h4 className="text-sm font-semibold text-warm-700 mb-2">{t(`tabs.${settingsSection}`)}</h4>
            <p className="text-2xs text-warm-500 mb-3">{t('header.tabShowHint')}</p>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={!hiddenTabs.includes(settingsSection)}
                onChange={(e) => setHiddenTabs((prev) => (e.target.checked ? prev.filter((k) => k !== settingsSection) : [...prev, settingsSection]))}
                className="rounded-md"
              />
              <span className="text-xs text-warm-600">{t('header.tabShowEnable').replace('{tab}', t(`tabs.${settingsSection}`))}</span>
            </label>
          </div>
          )}

          {/* Documents tab only: doc folders outside the project, shown as `@alias`. */}
          {settingsSection === 'files' && (
            <div className="mt-3 p-4 border border-warm-200 rounded-xl">
              <h4 className="text-sm font-semibold text-warm-700 mb-2">{t('header.vaultLinksTitle')}</h4>
              <p className="text-2xs text-warm-500 mb-3">{t('header.vaultLinksHint')}</p>
              {vaultLinks.map((link, index) => (
                <div key={index} className="flex items-center gap-2 mb-2">
                  <span className="text-xs text-warm-500">@</span>
                  <input
                    type="text"
                    value={link.alias}
                    onChange={(e) => updateVaultLink(index, { alias: e.target.value })}
                    placeholder={t('header.vaultLinksAlias')}
                    className="input-field text-xs w-32 shrink-0"
                  />
                  <input
                    type="text"
                    value={link.path}
                    onChange={(e) => updateVaultLink(index, { path: e.target.value })}
                    placeholder={t('header.vaultLinksPath')}
                    className="input-field text-xs font-mono flex-1 min-w-0"
                  />
                  <IconButton label={t('header.vaultLinksBrowse')} size="sm" onClick={() => browseVaultLink(index)}>
                    <FolderOpen className="w-3.5 h-3.5" />
                  </IconButton>
                  <IconButton
                    label={t('header.vaultLinksRemove')}
                    size="sm"
                    variant="danger"
                    onClick={() => setVaultLinks((prev) => prev.filter((_, i) => i !== index))}
                  >
                    <X className="w-3.5 h-3.5" />
                  </IconButton>
                </div>
              ))}
              <button
                type="button"
                onClick={() => setVaultLinks((prev) => [...prev, { alias: '', path: '' }])}
                className="btn-ghost text-xs"
              >
                + {t('header.vaultLinksAdd')}
              </button>
            </div>
          )}

          {/* Terminal tab only: session sandbox switch + on-demand process view for running sessions. */}
          {settingsSection === 'sessions' && (
            <>
            <div className="mt-3 p-4 border border-warm-200 rounded-xl">
              <h4 className="text-sm font-semibold text-warm-700 mb-2">{t('header.sessionSandboxTitle')}</h4>
              <p className="text-2xs text-warm-500 mb-3">{t('header.sessionSandboxHint')}</p>
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => setSessionSandboxMode('strict')}
                  className={`flex-1 px-4 py-3 rounded-lg border text-left transition-colors ${
                    sessionSandboxMode === 'strict'
                      ? 'bg-status-success/10 border-status-success text-status-success'
                      : 'bg-warm-50 border-warm-200 text-warm-500 hover:border-warm-300'
                  }`}
                >
                  <div className="text-xs font-semibold">{t('header.sandboxStrict')}</div>
                  <div className="text-2xs mt-1 opacity-80">{t('header.sessionSandboxStrictDesc')}</div>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (sessionSandboxMode !== 'permissive') {
                      setShowSandboxWarning('session');
                    }
                  }}
                  className={`flex-1 px-4 py-3 rounded-lg border text-left transition-colors ${
                    sessionSandboxMode === 'permissive'
                      ? 'bg-status-warning/10 border-status-warning text-status-warning'
                      : 'bg-warm-50 border-warm-200 text-warm-500 hover:border-warm-300'
                  }`}
                >
                  <div className="text-xs font-semibold">{t('header.sandboxPermissive')}</div>
                  <div className="text-2xs mt-1 opacity-80">{t('header.sessionSandboxPermissiveDesc')}</div>
                </button>
              </div>
              {sessionSandboxMode === 'permissive' && (
                <p className="text-2xs text-status-warning mt-2">{t('header.sessionSandboxWarning')}</p>
              )}
            </div>
            <div className="mt-3">
              <ProjectProcessesPanel projectId={project.id} />
            </div>
            </>
          )}

          {/* Sandbox warning confirmation dialog (todo or terminal sandbox) */}
          {showSandboxWarning && (
            <Modal open onClose={() => setShowSandboxWarning(null)} size="sm">
              <div className="bg-theme-card rounded-2xl p-6 shadow-xl">
                <p className="text-sm text-warm-700 mb-4">{t(showSandboxWarning === 'session' ? 'header.sessionSandboxWarning' : 'header.sandboxWarning')}</p>
                <div className="flex justify-end gap-3">
                  <button
                    onClick={() => setShowSandboxWarning(null)}
                    className="btn-ghost text-sm"
                  >
                    {t('header.cancel')}
                  </button>
                  <button
                    onClick={() => {
                      (showSandboxWarning === 'session' ? setSessionSandboxMode : setSandboxMode)('permissive');
                      setShowSandboxWarning(null);
                    }}
                    className="btn-danger text-sm"
                  >
                    {t('header.sandboxPermissive')}
                  </button>
                </div>
              </div>
            </Modal>
          )}

          {settingsSection === 'svn' && (
          /* SVN (opt-in per project, default off). Tab is visible whenever
             the folder is an SVN working copy — git presence is irrelevant,
             a checkout can be both. */
          <div className="p-4 border border-warm-200 rounded-xl">
            <h4 className="text-sm font-semibold text-warm-700 mb-2">{t('header.svnTitle')}</h4>
            <p className="text-2xs text-warm-500 mb-3">{t('header.svnHint')}</p>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={svnEnabled}
                onChange={(e) => setSvnEnabled(e.target.checked)}
                className="rounded-md"
              />
              <span className="text-xs text-warm-600">{t('header.svnEnable')}</span>
            </label>
          </div>
          )}

          {settingsSection === 'harness' && (
            <HarnessPanel project={project} onImportAsTask={() => {}} />
          )}

          {settingsSection === 'extensions' && (
            <ProjectExtensionsSettings projectId={project.id} extensions={configurableExtensions} />
          )}

          {!project.is_git_repo && (
            <div className="mt-5 p-3 bg-status-warning/5 border border-status-warning/20 rounded-xl">
              <p className="text-xs text-warm-600 mb-2">{t('header.noGitHint')}</p>
              <button
                onClick={handleCheckGit}
                disabled={checkingGit}
                className="btn-ghost text-xs"
              >
                {checkingGit ? '...' : t('header.recheckGit')}
              </button>
            </div>
          )}

          <div className="flex justify-end gap-3 mt-6">
            <button
              onClick={() => setShowSettings(false)}
              className="btn-ghost text-sm"
            >
              {t('header.cancel')}
            </button>
            <button
              onClick={handleSaveSettings}
              disabled={saving}
              className="btn-primary text-sm"
            >
              {saving ? t('header.saving') : t('header.save')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
