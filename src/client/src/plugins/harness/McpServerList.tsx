import { useState } from 'react';
import { useI18n } from '../../i18n';
import { useDialog } from '../../hooks/useDialog';
import Button from '../../components/Button';
import McpServerForm from './McpServerForm';
import type { McpServer } from './types';

interface McpServerListProps {
  servers: McpServer[];
  saving: boolean;
  onUpsert: (server: McpServer) => Promise<void>;
  onRemove: (alias: string) => Promise<void>;
  // Copy these servers into the other CLIs' configs.
  onSync: () => void;
}

function maskValue(value: string): string {
  if (value.length <= 4) return '****';
  return `${value.slice(0, 2)}${'*'.repeat(Math.min(value.length - 4, 8))}${value.slice(-2)}`;
}

function summarize(server: McpServer): string {
  if (server.transport === 'stdio') {
    const args = server.args ? ' ' + server.args.join(' ') : '';
    return `${server.command ?? ''}${args}`.trim() || '—';
  }
  return server.url ?? '—';
}

export default function McpServerList({ servers, saving, onUpsert, onRemove, onSync }: McpServerListProps) {
  const { t } = useI18n();
  const { confirm } = useDialog();
  const [editing, setEditing] = useState<McpServer | null>(null);
  const [open, setOpen] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);

  const handleAdd = () => {
    setEditing(null);
    setOpen(true);
  };

  const handleEdit = (server: McpServer) => {
    setEditing(server);
    setOpen(true);
  };

  const handleSave = async (server: McpServer) => {
    await onUpsert(server);
    setOpen(false);
    setEditing(null);
  };

  const handleRemove = async (alias: string) => {
    if (!(await confirm({ message: t('harness.mcp.confirmRemove').replace('{alias}', alias), danger: true }))) return;
    setRemoving(alias);
    try {
      await onRemove(alias);
    } finally {
      setRemoving(null);
    }
  };

  return (
    <div className="space-y-3 p-4 border border-theme-border rounded-xl">
      <div className="flex items-center justify-between">
        <h4 className="text-sm font-semibold text-theme-text-secondary">{t('harness.section.mcp')}</h4>
        <div className="flex items-center gap-1">
          {servers.length > 0 && (
            <Button variant="secondary" size="sm" onClick={onSync} disabled={saving}>
              {t('harness.mcp.sync')}
            </Button>
          )}
          <Button variant="primary" size="sm" onClick={handleAdd}>
            + {t('harness.mcp.add')}
          </Button>
        </div>
      </div>

      {servers.length === 0 ? (
        <p className="text-xs text-theme-faint">{t('harness.mcp.empty')}</p>
      ) : (
        <ul className="space-y-2">
          {servers.map((server) => {
            const hasSecrets = !!(server.env && Object.keys(server.env).length > 0)
              || !!(server.headers && Object.keys(server.headers).length > 0);
            return (
              <li
                key={server.alias}
                className="p-3 border border-theme-border rounded-lg bg-theme-bg-secondary flex items-start justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2 mb-1">
                    <code className="text-xs font-semibold text-theme-text-secondary">{server.alias}</code>
                    <span className="text-[10px] uppercase px-1.5 py-0.5 rounded-md bg-theme-bg-tertiary text-theme-muted">
                      {server.transport}
                    </span>
                    {hasSecrets && (
                      <span className="text-[10px] uppercase px-1.5 py-0.5 rounded-md bg-theme-bg-tertiary text-theme-muted">
                        env
                      </span>
                    )}
                  </div>
                  <code className="text-xs font-mono text-theme-muted break-all">
                    {summarize(server)}
                  </code>
                  {server.env && Object.keys(server.env).length > 0 && (
                    <div className="mt-1 text-[10px] font-mono text-theme-faint space-y-0.5">
                      {Object.entries(server.env).map(([k, v]) => (
                        <div key={k}>{k}={maskValue(v)}</div>
                      ))}
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <Button variant="secondary" size="sm" onClick={() => handleEdit(server)}>
                    {t('harness.edit')}
                  </Button>
                  <Button
                    variant="danger"
                    size="sm"
                    onClick={() => handleRemove(server.alias)}
                    disabled={removing === server.alias}
                  >
                    {removing === server.alias ? '…' : t('harness.delete')}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <McpServerForm
        open={open}
        initial={editing}
        existingAliases={servers.map((s) => s.alias)}
        saving={saving}
        onCancel={() => { setOpen(false); setEditing(null); }}
        onSave={handleSave}
      />
    </div>
  );
}
