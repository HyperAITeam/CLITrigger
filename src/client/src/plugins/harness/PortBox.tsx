import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n';
import { useDialog } from '../../hooks/useDialog';
import * as harnessApi from '../../api/harness';
import Button from '../../components/Button';
import type { CliId, HarnessSnapshot, PortPlan } from './types';

interface PortBoxProps {
  projectId: string;
  cli: CliId;
  // The tab's current files: the plan is recomputed whenever they change, so
  // the box also tells when the source moved on since the last port.
  snapshot: HarnessSnapshot;
  // Editors in this tab holding unsaved edits (skill: the open skill's name).
  unsaved: { memory: boolean; skill: string | null; hooks: boolean };
  onPorted: () => Promise<void>;
  // null clears the tab's error banner.
  onError: (message: string | null) => void;
}

function describePlan(plan: PortPlan, t: (key: string) => string): string[] {
  const lines: string[] = [];
  if (plan.memory !== 'same') lines.push(t(`harness.port.memory.${plan.memory}`));
  const names = (action: 'add' | 'update', targetNewer = false) =>
    plan.skills.filter((skill) => skill.action === action && !!skill.targetNewer === targetNewer).map((skill) => skill.name);
  if (names('add').length > 0) lines.push(`${t('harness.port.skillsAdded')}: ${names('add').join(', ')}`);
  if (names('update').length > 0) lines.push(`${t('harness.port.skillsUpdated')}: ${names('update').join(', ')}`);
  if (names('update', true).length > 0) lines.push(`${t('harness.port.skillsOverwriteNewer')}: ${names('update', true).join(', ')}`);
  if (plan.hooks.length > 0) {
    lines.push(`${t('harness.port.hooksAdded')}: ${plan.hooks.map((hook) => `${hook.event} ${hook.count}`).join(', ')}`);
  }
  const skipped = [...new Set(plan.skippedHooks.map((hook) => `${hook.event} (${t(`harness.port.skip.${hook.reason}`)})`))];
  if (skipped.length > 0) lines.push(`${t('harness.port.hooksSkipped')}: ${skipped.join(', ')}`);
  return lines;
}

/** Unsaved drafts this port would replace: only those whose file it rewrites (the editors reload from disk after). */
export function overwrittenDrafts(plan: PortPlan, memoryPath: string, unsaved: PortBoxProps['unsaved']): string[] {
  const names: string[] = [];
  if (unsaved.memory && plan.files.some((file) => file.path === memoryPath)) {
    names.push(memoryPath.split(/[\\/]/).pop() || memoryPath);
  }
  if (unsaved.skill && plan.skills.some((skill) => skill.name === unsaved.skill && skill.action !== 'same')) {
    names.push(`/${unsaved.skill}`);
  }
  if (unsaved.hooks && plan.hooks.length > 0) names.push('Hooks');
  return names;
}

// Claude tabs import from the AGENTS.md side (Codex and Antigravity share it);
// the other tabs import from Claude.
export default function PortBox({ projectId, cli, snapshot, unsaved, onPorted, onError }: PortBoxProps) {
  const { t } = useI18n();
  const { confirm } = useDialog();
  const from: CliId = cli === 'claude' ? 'codex' : 'claude';
  const reverse = cli === 'claude';
  const [plan, setPlan] = useState<PortPlan | null>(null);
  const [porting, setPorting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    // Never show (or act on) the plan for the files as they were before.
    setPlan(null);
    harnessApi.port(projectId, from, cli, true).then(
      (next) => { if (!cancelled) setPlan(next); },
      (err) => { if (!cancelled) onError(err instanceof Error ? err.message : String(err)); },
    );
    return () => { cancelled = true; };
  }, [projectId, from, cli, snapshot, onError]);

  const lines = plan ? describePlan(plan, t) : [];

  const handlePort = async () => {
    if (!plan) return;
    const overwritten = overwrittenDrafts(plan, snapshot.filePaths.memory, unsaved);
    const warning = overwritten.length > 0
      ? [t('harness.port.unsaved').replace('{files}', () => overwritten.join(', ')), '']
      : [];
    const message = [
      ...warning,
      t(reverse ? 'harness.port.confirmReverse' : 'harness.port.confirm'),
      '',
      ...lines.map((line) => `• ${line}`),
    ].join('\n');
    const overwritesNewer = plan.skills.some((skill) => skill.targetNewer);
    if (!(await confirm({ message, confirmLabel: t('harness.port.apply'), danger: overwritten.length > 0 || overwritesNewer }))) return;
    setPorting(true);
    onError(null);
    try {
      await harnessApi.port(projectId, from, cli, false);
      await onPorted();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setPorting(false);
    }
  };

  return (
    <div className="p-3 border border-theme-border rounded-lg bg-theme-bg-secondary space-y-2">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 text-xs text-theme-muted">
          <p>{t(reverse ? 'harness.port.noteReverse' : 'harness.port.note')}</p>
          <p aria-live="polite" className={`mt-1 font-medium ${plan?.changed ? 'text-status-warning' : 'text-theme-faint'}`}>
            {!plan ? t('harness.port.checking') : plan.changed ? t('harness.port.pending') : t('harness.port.upToDate')}
          </p>
        </div>
        <Button
          variant="primary"
          size="sm"
          onClick={handlePort}
          disabled={porting || !plan?.changed}
          className="shrink-0"
        >
          {porting ? t('harness.port.running') : t(reverse ? 'harness.port.buttonReverse' : 'harness.port.button')}
        </Button>
      </div>
      {lines.length > 0 && (
        <ul className="pl-4 list-disc text-xs text-theme-text-tertiary space-y-0.5">
          {lines.map((line) => <li key={line}>{line}</li>)}
        </ul>
      )}
      {plan && plan.files.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-theme-muted hover:text-theme-text-secondary">{t('harness.port.previewFiles')}</summary>
          {plan.files.map((file) => (
            <div key={file.path} className="mt-2">
              <code className="text-[11px] text-theme-muted break-all">{file.path}</code>
              <pre className="mt-1 max-h-64 overflow-auto px-2 py-1 bg-theme-bg border border-theme-border rounded-md text-[11px] font-mono whitespace-pre-wrap break-words">
                {file.content}
              </pre>
            </div>
          ))}
        </details>
      )}
    </div>
  );
}
