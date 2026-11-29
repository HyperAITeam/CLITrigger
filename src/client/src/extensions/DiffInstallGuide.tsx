import { useState } from 'react';
import { Check, Copy, X } from 'lucide-react';
import { useI18n } from '../i18n';

/** SnapDiff repository: build it and add this folder from Settings → Extensions. */
export const DIFF_EXTENSION_REPO = 'https://github.com/OSgoodYZ/SnapDiff';
export const DIFF_EXTENSION_FOLDER = 'packages/clitrigger/dist-extension/snapdiff';

/** Shown in the session Diff panel slot when no Diff extension is installed. */
export default function DiffInstallGuide({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(DIFF_EXTENSION_REPO);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* clipboard unavailable: the name is on screen to select by hand */ }
  };

  return (
    <div className="h-full flex flex-col bg-warm-50">
      <div className="flex items-center justify-between px-3 py-2 border-b border-warm-100 shrink-0">
        <span className="text-xs font-semibold text-warm-600">{t('session.diff.title') || 'Diff'}</span>
        <button onClick={onClose} title={t('common.close') || 'Close'} className="p-1 rounded-md hover:bg-warm-100 text-warm-500">
          <X size={14} />
        </button>
      </div>
      <div className="flex-1 flex flex-col items-center justify-center gap-3 px-6 text-center">
        <p className="text-xs text-warm-600">{t('session.diff.installTitle')}</p>
        <p className="text-2xs text-warm-400">{t('session.diff.installSteps')}</p>
        <button onClick={copy} className="flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-warm-100 hover:bg-warm-200 font-mono text-xs text-warm-700">
          {DIFF_EXTENSION_REPO}
          {copied ? <Check size={12} /> : <Copy size={12} />}
        </button>
        <code className="text-2xs text-warm-500 break-all">{DIFF_EXTENSION_FOLDER}</code>
      </div>
    </div>
  );
}
