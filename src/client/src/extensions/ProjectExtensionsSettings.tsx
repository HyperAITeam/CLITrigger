import { useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import { displayName, listExtensions, type ExtensionInfo } from './api';
import ExtensionSettingsForm from './ExtensionSettingsForm';

/** Installed, enabled extensions that have at least one per-project setting. */
export function useProjectConfigurableExtensions(): ExtensionInfo[] {
  const [list, setList] = useState<ExtensionInfo[]>([]);
  useEffect(() => {
    let alive = true;
    listExtensions()
      .then((all) => { if (alive) setList(all.filter((e) => e.enabled && !e.removed && e.contributes?.settings?.some((s) => s.scope !== 'app'))); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  return list;
}

/** Project settings → Extensions: per-project overrides; saves on change. */
export default function ProjectExtensionsSettings({ projectId, extensions }: { projectId: string; extensions: ExtensionInfo[] }) {
  const { t, lang } = useI18n();
  return (
    <div>
      <p className="text-2xs text-warm-400 mb-4">{t('extensions.projectHint')}</p>
      <div className="space-y-6">
        {extensions.map((ext) => (
          <section key={ext.id}>
            <h3 className="text-sm font-semibold text-warm-700 mb-3">{displayName(ext, lang)}</h3>
            <ExtensionSettingsForm extensionId={ext.id} projectId={projectId} />
          </section>
        ))}
      </div>
    </div>
  );
}
