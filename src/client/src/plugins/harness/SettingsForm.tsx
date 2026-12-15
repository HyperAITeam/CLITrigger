import { useState, useEffect } from 'react';
import { useI18n } from '../../i18n';
import Button from '../../components/Button';
import type { CliId, HarnessSettings } from './types';

interface SettingsFormProps {
  cli: CliId;
  settings: HarnessSettings;
  saving: boolean;
  onSave: (patch: HarnessSettings) => Promise<void>;
}

const APPROVAL_OPTIONS: Record<CliId, string[]> = {
  claude: ['ask', 'accept', 'auto', 'bypassPermissions'],
  // PROVISIONAL: Antigravity approval-mode values unconfirmed (verify via `agy inspect`).
  antigravity: ['default', 'auto', 'all'],
  codex: ['untrusted', 'on-request', 'on-failure', 'never'],
};

const SANDBOX_OPTIONS: Record<CliId, string[]> = {
  claude: [],
  // PROVISIONAL: Antigravity sandbox values unconfirmed (verify via `agy inspect`).
  antigravity: ['true', 'false', 'docker', 'podman'],
  codex: ['read-only', 'workspace-write', 'danger-full-access'],
};

export default function SettingsForm({ cli, settings, saving, onSave }: SettingsFormProps) {
  const { t } = useI18n();
  const [model, setModel] = useState(settings.model ?? '');
  const [approvalMode, setApprovalMode] = useState(settings.approvalMode ?? '');
  const [sandbox, setSandbox] = useState(settings.sandbox ?? '');

  useEffect(() => {
    setModel(settings.model ?? '');
    setApprovalMode(settings.approvalMode ?? '');
    setSandbox(settings.sandbox ?? '');
  }, [settings.model, settings.approvalMode, settings.sandbox]);

  const dirty =
    (settings.model ?? '') !== model ||
    (settings.approvalMode ?? '') !== approvalMode ||
    (settings.sandbox ?? '') !== sandbox;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dirty || saving) return;
    const patch: HarnessSettings = {};
    if ((settings.model ?? '') !== model) patch.model = model || undefined;
    if ((settings.approvalMode ?? '') !== approvalMode) patch.approvalMode = approvalMode || undefined;
    if ((settings.sandbox ?? '') !== sandbox) patch.sandbox = sandbox || undefined;
    await onSave(patch);
  };

  const sandboxOpts = SANDBOX_OPTIONS[cli];

  return (
    <form onSubmit={handleSubmit} className="space-y-3 p-4 border border-theme-border rounded-xl">
      <h4 className="text-sm font-semibold text-theme-text-secondary">{t('harness.section.settings')}</h4>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <div>
          <label className="text-xs text-theme-muted block mb-1">{t('harness.field.model')}</label>
          <input
            type="text"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder={t(`harness.field.modelPlaceholder.${cli}`)}
            className="w-full px-3 py-1.5 text-xs border border-theme-border rounded-lg bg-theme-bg-secondary text-theme-text-secondary focus:ring-1 focus:ring-accent focus:border-accent"
          />
        </div>

        <div>
          <label className="text-xs text-theme-muted block mb-1">{t('harness.field.approvalMode')}</label>
          <select
            value={approvalMode}
            onChange={(e) => setApprovalMode(e.target.value)}
            className="w-full px-3 py-1.5 text-xs border border-theme-border rounded-lg bg-theme-bg-secondary text-theme-text-secondary focus:ring-1 focus:ring-accent focus:border-accent"
          >
            <option value="">{t('harness.field.unset')}</option>
            {APPROVAL_OPTIONS[cli].map((opt) => (
              <option key={opt} value={opt}>{opt}</option>
            ))}
          </select>
        </div>

        {sandboxOpts.length > 0 && (
          <div>
            <label className="text-xs text-theme-muted block mb-1">{t('harness.field.sandbox')}</label>
            <select
              value={sandbox}
              onChange={(e) => setSandbox(e.target.value)}
              className="w-full px-3 py-1.5 text-xs border border-theme-border rounded-lg bg-theme-bg-secondary text-theme-text-secondary focus:ring-1 focus:ring-accent focus:border-accent"
            >
              <option value="">{t('harness.field.unset')}</option>
              {sandboxOpts.map((opt) => (
                <option key={opt} value={opt}>{opt}</option>
              ))}
            </select>
          </div>
        )}
      </div>

      <div className="flex items-center gap-3">
        <Button type="submit" variant="primary" size="sm" disabled={!dirty || saving}>
          {saving ? t('harness.saving') : t('harness.save')}
        </Button>
        {!dirty && <span className="text-xs text-theme-faint">{t('harness.noChanges')}</span>}
      </div>
    </form>
  );
}
