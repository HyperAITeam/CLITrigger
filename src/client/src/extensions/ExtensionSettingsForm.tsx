import { useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import { useToast } from '../hooks/useToast';
import { getExtensionSettings, putExtensionSettings, type SettingDecl, type SettingValue, type SettingsResponse } from './api';

interface Props {
  extensionId: string;
  /** Set: edit this project's overrides. Omitted: edit app-wide values. */
  projectId?: string;
}

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Draft text for a value; lists edit as one item per line. */
const toDraft = (decl: SettingDecl, v: SettingValue) => (decl.type === 'string[]' ? (v as string[]).join('\n') : String(v));

function fromDraft(decl: SettingDecl, draft: string): SettingValue {
  if (decl.type === 'number') return Number(draft);
  if (decl.type === 'string[]') return draft.split('\n').map((s) => s.trim()).filter(Boolean);
  return draft;
}

function Field({ decl, value, disabled, onCommit }: {
  decl: SettingDecl;
  value: SettingValue;
  disabled: boolean;
  onCommit: (v: SettingValue) => void;
}) {
  const [draft, setDraft] = useState(() => toDraft(decl, value));
  useEffect(() => setDraft(toDraft(decl, value)), [decl, value]);
  const commitDraft = () => {
    const next = fromDraft(decl, draft);
    if (!sameValue(next, value)) onCommit(next);
  };
  const id = `ext-setting-${decl.key}`;

  switch (decl.type) {
    case 'boolean':
      return (
        <input id={id} type="checkbox" checked={value as boolean} disabled={disabled}
          onChange={(e) => onCommit(e.target.checked)} className="accent-accent" />
      );
    case 'enum':
      return (
        <select id={id} value={value as string} disabled={disabled} onChange={(e) => onCommit(e.target.value)} className="input-field">
          {decl.enum!.map((opt) => <option key={opt} value={opt}>{opt}</option>)}
        </select>
      );
    case 'string[]':
      return (
        <textarea id={id} value={draft} disabled={disabled} rows={Math.min(8, Math.max(3, draft.split('\n').length))}
          onChange={(e) => setDraft(e.target.value)} onBlur={commitDraft} className="input-field font-mono text-xs" />
      );
    default:
      return (
        <input id={id} type={decl.type === 'number' ? 'number' : 'text'} value={draft} disabled={disabled}
          min={decl.min} max={decl.max}
          onChange={(e) => setDraft(e.target.value)} onBlur={commitDraft}
          onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
          className="input-field" />
      );
  }
}

export default function ExtensionSettingsForm({ extensionId, projectId }: Props) {
  const { t, lang } = useI18n();
  const { error: toastError } = useToast();
  const [data, setData] = useState<SettingsResponse | null>(null);

  useEffect(() => {
    let alive = true;
    getExtensionSettings(extensionId, projectId)
      .then((r) => { if (alive) setData(r); })
      .catch((err) => toastError(err instanceof Error ? err.message : String(err)));
    return () => { alive = false; };
  }, [extensionId, projectId, toastError]);

  if (!data) return null;

  const save = async (key: string, value: SettingValue | null) => {
    try {
      const r = await putExtensionSettings(extensionId, { [key]: value }, projectId);
      setData((d) => (d ? { ...d, ...r } : d));
    } catch (err) {
      toastError(err instanceof Error ? err.message : String(err));
    }
  };

  const decls = projectId ? data.schema.filter((d) => d.scope !== 'app') : data.schema;
  if (decls.length === 0) return <p className="text-xs text-warm-400">{t('extensions.noSettings')}</p>;

  return (
    <div className="space-y-4">
      {decls.map((decl) => {
        const title = (lang === 'ko' && decl.titleKo) || decl.title;
        const description = (lang === 'ko' && decl.descriptionKo) || decl.description;
        const appValue = data.app[decl.key];
        const projectValue = data.project?.[decl.key];
        const following = projectId ? projectValue === undefined : false;
        const value = data.effective[decl.key] ?? decl.default;
        return (
          <div key={decl.key}>
            <div className="flex items-center justify-between gap-3 mb-1.5">
              <label htmlFor={`ext-setting-${decl.key}`} className="text-xs font-medium text-warm-600">{title}</label>
              {projectId ? (
                <label className="flex items-center gap-1.5 text-2xs text-warm-500 cursor-pointer">
                  <input type="checkbox" checked={following} className="accent-accent"
                    onChange={(e) => save(decl.key, e.target.checked ? null : value)} />
                  {t('extensions.followApp')}
                </label>
              ) : appValue !== undefined && !sameValue(appValue, decl.default) && (
                <button type="button" className="text-2xs text-warm-400 hover:text-warm-700" onClick={() => save(decl.key, null)}>
                  {t('extensions.resetDefault')}
                </button>
              )}
            </div>
            <div className={following ? 'opacity-60' : undefined}>
              <Field decl={decl} value={value} disabled={following} onCommit={(v) => save(decl.key, v)} />
            </div>
            {description && <p className="text-2xs text-warm-400 mt-1">{description}</p>}
          </div>
        );
      })}
    </div>
  );
}
