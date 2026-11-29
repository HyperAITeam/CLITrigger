import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, RefreshCw, Trash2 } from 'lucide-react';
import { useI18n } from '../i18n';
import { useToast } from '../hooks/useToast';
import { useDialog } from '../hooks/useDialog';
import {
  displayName, installFromFolder, listExtensions, setExtensionEnabled, uninstallExtension, updateExtension,
  type ExtensionInfo,
} from './api';
import ExtensionSettingsForm from './ExtensionSettingsForm';

const electron = (window as unknown as { electronAPI?: { relaunchApp?: () => void } }).electronAPI;

function StatusBadge({ ext }: { ext: ExtensionInfo }) {
  const { t } = useI18n();
  const [label, cls] = ext.removed ? [t('extensions.removedPending'), 'bg-status-warning/15 text-status-warning']
    : ext.error ? [t('extensions.status.error'), 'bg-status-error/15 text-status-error']
    : ext.enabled ? [t('extensions.status.on'), 'bg-status-success/15 text-status-success']
    : [t('extensions.status.off'), 'bg-warm-200 text-warm-500'];
  return <span className={`text-2xs px-1.5 py-0.5 rounded whitespace-nowrap ${cls}`}>{label}</span>;
}

export default function ExtensionsSettingsPanel() {
  const { t, lang } = useI18n();
  const { success: toastSuccess, error: toastError } = useToast();
  const { confirm } = useDialog();
  const [extensions, setExtensions] = useState<ExtensionInfo[] | null>(null);
  const [folder, setFolder] = useState('');
  const [link, setLink] = useState(false);
  const [busy, setBusy] = useState(false);
  const [openSettings, setOpenSettings] = useState<string | null>(null);

  const reload = useCallback(() => {
    listExtensions().then(setExtensions).catch((err) => toastError(err instanceof Error ? err.message : String(err)));
  }, [toastError]);
  useEffect(reload, [reload]);

  const run = async (fn: () => Promise<unknown>, doneMsg?: string) => {
    setBusy(true);
    try {
      await fn();
      if (doneMsg) toastSuccess(doneMsg);
    } catch (err) {
      toastError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      reload();
    }
  };

  const install = () => {
    if (folder.trim()) void run(() => installFromFolder(folder.trim(), link), t('extensions.installedMsg'));
  };

  const toggle = async (ext: ExtensionInfo) => {
    if (!ext.enabled && !(await confirm({ message: t('extensions.enableConfirm'), confirmLabel: t('extensions.enable') }))) return;
    void run(() => setExtensionEnabled(ext.id, !ext.enabled));
  };

  const remove = async (ext: ExtensionInfo) => {
    if (!(await confirm({ message: t('extensions.removeConfirm'), danger: true, confirmLabel: t('extensions.remove') }))) return;
    const purge = await confirm({ message: t('extensions.purgeConfirm'), danger: true, confirmLabel: t('extensions.purgeYes'), cancelLabel: t('extensions.purgeNo') });
    void run(() => uninstallExtension(ext.id, purge));
  };

  const pendingRestart = extensions?.some((e) => e.pendingRestart) ?? false;
  const canInstall = !busy && !!folder.trim();

  return (
    <div className="p-8">
      <h2 className="text-lg font-semibold text-warm-800 mb-1">{t('extensions.title')}</h2>
      <p className="text-xs text-warm-400 mb-4">{t('extensions.description')}</p>

      {pendingRestart && (
        <div className="flex items-center justify-between gap-3 mb-4 px-3 py-2 rounded-lg bg-status-warning/10 border border-status-warning/25">
          <span className="text-xs text-warm-700">{t('extensions.restartBanner')}</span>
          {electron?.relaunchApp && (
            <button type="button" className="btn-primary text-xs" onClick={() => electron.relaunchApp!()}>{t('extensions.restartNow')}</button>
          )}
        </div>
      )}

      {/* Install */}
      <section className="mb-6 p-4 rounded-xl border border-warm-200">
        <div className="text-xs font-semibold text-warm-700 mb-1">{t('extensions.install')}</div>
        <p className="text-2xs text-warm-400 mb-3">{t('extensions.installHint')}</p>
        <div className="space-y-2">
          <div className="flex gap-2">
            <input className="input-field flex-1 min-w-0 font-mono text-xs" placeholder={t('extensions.folderPath')} value={folder}
              onChange={(e) => setFolder(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && canInstall) install(); }} />
            <button type="button" className="btn-primary text-xs shrink-0" disabled={!canInstall} onClick={install}>{t('extensions.install')}</button>
          </div>
          <label className="flex items-center gap-1.5 text-2xs text-warm-500 cursor-pointer">
            <input type="checkbox" checked={link} onChange={(e) => setLink(e.target.checked)} className="accent-accent" />
            {t('extensions.link')}
          </label>
        </div>
        <p className="flex items-start gap-1.5 text-2xs text-warm-400 mt-3">
          <AlertTriangle size={12} className="mt-px shrink-0 text-status-warning" />
          {t('extensions.warning')}
        </p>
      </section>

      {/* Installed */}
      {extensions && extensions.length === 0 && <p className="text-xs text-warm-400">{t('extensions.empty')}</p>}
      <ul className="space-y-2">
        {extensions?.map((ext) => {
          const hasSettings = !!ext.contributes?.settings?.length;
          const open = openSettings === ext.id;
          // Only copies can be "copied again"; a linked folder is loaded in place (rebuild + restart is enough).
          const canUpdate = !ext.removed && ext.source?.type === 'folder';
          return (
            <li key={ext.id} className="rounded-xl border border-warm-200">
              {/* Info on top, actions on their own row: the settings modal is narrow. */}
              <div className="px-4 py-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-sm font-medium text-warm-800">{displayName(ext, lang)}</span>
                    {ext.version && <span className="text-2xs text-warm-400">v{ext.version}</span>}
                    <StatusBadge ext={ext} />
                    {ext.pendingRestart && !ext.removed && <span className="text-2xs text-status-warning whitespace-nowrap">{t('extensions.status.restart')}</span>}
                  </div>
                  <div className="text-2xs text-warm-400 truncate">
                    {ext.id}{ext.source && ` · ${t(`extensions.sourceLabel.${ext.source.type}`)}`}
                    {ext.source && 'path' in ext.source && ` · ${ext.source.path}`}
                  </div>
                  {ext.description && <div className="text-xs text-warm-500 mt-0.5">{ext.description}</div>}
                  {ext.error && <div className="text-2xs text-status-error mt-1 break-all">{ext.error}</div>}
                </div>
                {!ext.removed && (
                  <div className="flex items-center gap-1 mt-2 -ml-2">
                    <button type="button" className="btn-ghost text-xs" disabled={busy} onClick={() => toggle(ext)}>
                      {ext.enabled ? t('extensions.disable') : t('extensions.enable')}
                    </button>
                    {hasSettings && (
                      <button type="button" className="btn-ghost text-xs flex items-center gap-0.5" onClick={() => setOpenSettings(open ? null : ext.id)}>
                        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}{t('extensions.settings')}
                      </button>
                    )}
                    {canUpdate && (
                      <button type="button" className="btn-ghost text-xs" disabled={busy} title={t('extensions.update')} aria-label={t('extensions.update')}
                        onClick={() => run(() => updateExtension(ext.id), t('extensions.updatedMsg'))}>
                        <RefreshCw size={13} />
                      </button>
                    )}
                    <button type="button" className="btn-ghost text-xs text-status-error" disabled={busy} title={t('extensions.remove')} aria-label={t('extensions.remove')}
                      onClick={() => remove(ext)}>
                      <Trash2 size={13} />
                    </button>
                  </div>
                )}
              </div>
              {open && (
                <div className="px-4 pb-4 pt-1 border-t border-warm-200">
                  <ExtensionSettingsForm extensionId={ext.id} />
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
