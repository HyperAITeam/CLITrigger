import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n';
import { useDialog } from '../../hooks/useDialog';
import { useToast } from '../../hooks/useToast';
import * as harnessApi from '../../api/harness';
import { createTodo, startTodo } from '../../api/todos';
import Button from '../../components/Button';
import type { HarnessIssue } from './types';

interface HarnessCheckProps {
  projectId: string;
  // Changes whenever the panel reloads harness files; shown results are re-checked then.
  refreshKey: unknown;
}

// Static check across all CLIs, plus "refine with AI": a regular task that
// edits the harness files, so the result goes through the usual diff review.
export default function HarnessCheck({ projectId, refreshKey }: HarnessCheckProps) {
  const { t } = useI18n();
  const { confirm } = useDialog();
  const toast = useToast();
  const [issues, setIssues] = useState<HarnessIssue[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [refining, setRefining] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Sizes come as numbers so the unit can be translated.
  const detail = (issue: HarnessIssue) =>
    issue.size !== undefined && issue.limit !== undefined && issue.unit
      ? `${issue.size.toLocaleString()} / ${issue.limit.toLocaleString()} ${t(`harness.check.unit.${issue.unit}`)}`
      : issue.detail;

  // Function replacements: a path with "$&" or "$'" must not be read as a pattern.
  const describe = (issue: HarnessIssue) =>
    t(`harness.check.${issue.code}`)
      .replace('{detail}', () => detail(issue))
      .replace('{count}', () => String(issue.count ?? ''));

  const runCheck = async (): Promise<HarnessIssue[]> => {
    const found = (await harnessApi.check(projectId)).issues;
    setIssues(found);
    return found;
  };

  // Once results are on screen, keep them in step with saves, ports and syncs.
  useEffect(() => {
    if (issues !== null) runCheck().catch((err) => setError(err instanceof Error ? err.message : String(err)));
    // Re-check on reloads only, not when the results themselves change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);

  const handleCheck = async () => {
    setChecking(true);
    setError(null);
    try {
      await runCheck();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  };

  const handleRefine = async () => {
    if (!(await confirm({ message: t('harness.refine.confirm'), confirmLabel: t('harness.refine.button') }))) return;
    setRefining(true);
    setError(null);
    try {
      const found = await runCheck();
      const findings = found.map((issue) => `- ${issue.file}: ${describe(issue)}`).join('\n') || t('harness.refine.noFindings');
      const todo = await createTodo(projectId, {
        title: t('harness.refine.title'),
        description: t('harness.refine.prompt').replace('{findings}', () => findings),
      });
      try {
        await startTodo(todo.id);
      } catch (err) {
        // The task exists: say so instead of letting a retry create a second one.
        throw new Error(t('harness.refine.startFailed').replace('{error}', () => (err instanceof Error ? err.message : String(err))));
      }
      toast.success(t('harness.refine.started'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefining(false);
    }
  };

  return (
    <div className="space-y-3 p-4 border border-theme-border rounded-xl">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h4 className="text-sm font-semibold text-theme-text-secondary">{t('harness.check.title')}</h4>
          <p className="text-xs text-theme-muted">{t('harness.check.desc')}</p>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <Button variant="secondary" size="sm" onClick={handleCheck} disabled={checking}>
            {checking ? t('harness.check.running') : t('harness.check.button')}
          </Button>
          <Button variant="primary" size="sm" onClick={handleRefine} disabled={refining}>
            {refining ? t('harness.refine.running') : t('harness.refine.button')}
          </Button>
        </div>
      </div>

      {error && <div className="p-3 rounded-lg bg-status-error/5 text-xs text-status-error">{error}</div>}

      {issues && issues.length === 0 && <p aria-live="polite" className="text-xs text-theme-faint">{t('harness.check.clean')}</p>}

      {issues && issues.length > 0 && (
        <ul aria-live="polite" className="space-y-1">
          {issues.map((issue, index) => (
            <li key={index} className="text-xs text-theme-text-tertiary break-words">
              <code className="text-[11px] text-theme-muted break-all">{issue.file}</code> — {describe(issue)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
