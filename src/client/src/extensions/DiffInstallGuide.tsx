import { useState } from 'react';
import { Check, Copy, X } from 'lucide-react';
import { useI18n } from '../i18n';

/** SnapDiff: get + build it, then add its extension folder from Settings → Extensions. */
export const DIFF_EXTENSION_REPO = 'https://github.com/OSgoodYZ/SnapDiff';
export const DIFF_EXTENSION_SETUP = `git clone ${DIFF_EXTENSION_REPO}.git && cd SnapDiff && npm install && npm run build`;
/** Relative to the cloned SnapDiff folder — the user enters the full path. */
export const DIFF_EXTENSION_FOLDER = 'packages/clitrigger/dist-extension/snapdiff';

/** Shown in the session Diff panel slot when no Diff extension is installed. */
export default function DiffInstallGuide({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(DIFF_EXTENSION_SETUP);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* clipboard unavailable: the command is on screen to select by hand */ }
  };

  return (
    <div className="h-full flex flex-col bg-warm-50">
      <div className="flex items-center justify-between px-3 py-2 border-b border-warm-100 shrink-0">
        <span className="text-xs font-semibold text-warm-600">{t('session.diff.title') || 'Diff'}</span>
        <button onClick={onClose} title={t('common.close') || 'Close'} className="p-1 rounded-md hover:bg-warm-100 text-warm-500">
          <X size={14} />
        </button>
      </div>
      <div className="flex-1 overflow-auto px-5 py-6">
        <p className="text-xs text-warm-600 mb-3">{t('session.diff.installTitle')}</p>
        <ol className="list-decimal pl-4 space-y-2.5 text-2xs text-warm-500">
          <li>
            {t('session.diff.installStep1')}
            <button onClick={copy} title={t('session.diff.installCopy')}
              className="mt-1 flex w-full items-start gap-1.5 px-2 py-1 rounded-md bg-warm-100 hover:bg-warm-200 font-mono text-2xs text-warm-700 text-left [overflow-wrap:anywhere]">
              <span className="flex-1">{DIFF_EXTENSION_SETUP}</span>
              {copied ? <Check size={12} className="shrink-0 mt-0.5" /> : <Copy size={12} className="shrink-0 mt-0.5" />}
            </button>
          </li>
          <li>
            {t('session.diff.installStep2')}
            <code className="mt-1 block px-2 py-1 rounded-md bg-warm-100 font-mono text-2xs text-warm-700 [overflow-wrap:anywhere]">
              …\SnapDiff\{DIFF_EXTENSION_FOLDER.replace(/\//g, '\\')}
            </code>
          </li>
          <li>{t('session.diff.installStep3')}</li>
          <li>{t('session.diff.installStep4')}</li>
        </ol>
      </div>
    </div>
  );
}
