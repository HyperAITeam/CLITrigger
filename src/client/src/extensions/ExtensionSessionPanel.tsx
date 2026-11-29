import { useCallback, useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import { useTheme } from '../hooks/useTheme';
import type { WsEvent } from '../hooks/useWebSocket';
import { getExtensionSettings, type SettingValue } from './api';
import ExtensionBoundary from './ExtensionBoundary';
import type { LoadedClientExtension } from './loader';

interface Props {
  extension: LoadedClientExtension;
  sessionId: string;
  projectId: string;
  onClose: () => void;
  sendMessage: (event: object) => void;
  onEvent: (cb: (event: WsEvent) => void) => () => void;
}

/** Hosts an extension's session panel: resolves its settings, isolates its crashes. */
export default function ExtensionSessionPanel({ extension, sessionId, projectId, onClose, sendMessage, onEvent }: Props) {
  const { t, lang } = useI18n();
  const { theme } = useTheme();
  const id = extension.info.id;
  const [settings, setSettings] = useState<Record<string, SettingValue> | null>(null);

  useEffect(() => {
    let alive = true;
    getExtensionSettings(id, projectId)
      .then((r) => { if (alive) setSettings(r.effective); })
      .catch(() => { if (alive) setSettings({}); });
    return () => { alive = false; };
  }, [id, projectId]);

  const fetchJson = useCallback(async <T,>(path: string, init?: RequestInit): Promise<T> => {
    const res = await fetch(`/api/ext/${id}/${path.replace(/^\/+/, '')}`, { credentials: 'include', ...init });
    if (!res.ok) {
      const message = await res.json().then((j) => j.error as string).catch(() => `HTTP ${res.status}`);
      throw new Error(message);
    }
    return res.json() as Promise<T>;
  }, [id]);

  const Panel = extension.exports.sessionPanel!;
  if (!settings) return <div className="h-full flex items-center justify-center text-xs text-warm-400">…</div>;

  return (
    <ExtensionBoundary
      extensionId={id}
      fallback={(error) => (
        <div className="h-full flex flex-col items-center justify-center gap-2 px-4 text-center">
          <span className="text-xs text-status-error">{t('extensions.panelCrashed')}</span>
          <span className="text-2xs text-warm-400 break-all">{error.message}</span>
          <button className="btn-ghost text-xs" onClick={onClose}>{t('common.close') || 'Close'}</button>
        </div>
      )}
    >
      <Panel
        sessionId={sessionId}
        projectId={projectId}
        onClose={onClose}
        settings={settings}
        lang={lang === 'ko' ? 'ko' : 'en'}
        theme={theme}
        fetchJson={fetchJson}
        sendWs={sendMessage}
        onWsEvent={onEvent}
      />
    </ExtensionBoundary>
  );
}
