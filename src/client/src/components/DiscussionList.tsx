import { useState, useCallback, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { Play, Pause, Trash2, MessageSquare, Plus } from 'lucide-react';
import type { Discussion, DiscussionAgent } from '../types';
import { useI18n } from '../i18n';
import * as discussionsApi from '../api/discussions';
import AgentManager from './AgentManager';
import DiscussionForm from './DiscussionForm';
import EmptyState from './EmptyState';
import CursorContextMenu, { ctxMenuItemClass, isNativeContextMenuTarget } from './CursorContextMenu';

interface DiscussionListProps {
  projectId: string;
  discussions: Discussion[];
  isGitRepo?: boolean;
  projectUseWorktree?: boolean;
  onAddDiscussion: (discussion: Discussion) => void;
  onStartDiscussion: (id: string) => Promise<void>;
  onStopDiscussion: (id: string) => Promise<void>;
  onDeleteDiscussion: (id: string) => Promise<void>;
}

const STATUS_COLORS: Record<string, string> = {
  pending: 'bg-warm-200 text-warm-600',
  running: 'bg-status-success/10 text-status-success',
  paused: 'bg-status-warning/10 text-status-warning',
  completed: 'bg-accent/10 text-accent',
  failed: 'bg-status-error/10 text-status-error',
  merged: 'bg-accent/10 text-accent',
};

export default function DiscussionList({
  projectId,
  discussions,
  isGitRepo,
  projectUseWorktree,
  onAddDiscussion,
  onStartDiscussion,
  onStopDiscussion,
  onDeleteDiscussion,
}: DiscussionListProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [agents, setAgents] = useState<DiscussionAgent[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [showAgentManager, setShowAgentManager] = useState(false);
  const [creating, setCreating] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    discussionsApi.getAgents(projectId).then(setAgents).catch(() => {});
  }, [projectId]);

  const handleCreate = useCallback(async (values: discussionsApi.DiscussionInput) => {
    setCreating(true);
    try {
      const discussion = await discussionsApi.createDiscussion(projectId, values);
      onAddDiscussion(discussion);
      setShowForm(false);
    } finally {
      setCreating(false);
    }
  }, [projectId, onAddDiscussion]);

  const getAgentNames = (agentIdsJson: string): DiscussionAgent[] => {
    try {
      const ids = JSON.parse(agentIdsJson) as string[];
      return ids.map((id) => agents.find((agent) => agent.id === id)).filter((agent): agent is DiscussionAgent => !!agent);
    } catch {
      return [];
    }
  };

  return (
    <div
      // min-h so the blank space under a short list still catches the
      // right-click → "new discussion" menu.
      className="space-y-4 min-h-[50vh]"
      onContextMenu={(e) => {
        if (isNativeContextMenuTarget(e)) return;
        e.preventDefault();
        setCtxMenu({ x: e.clientX, y: e.clientY });
      }}
    >
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-warm-700 tracking-wide uppercase">{t('discussions.title')}</h2>
        <div className="flex gap-2">
          <button
            onClick={() => setShowAgentManager(!showAgentManager)}
            className="btn-secondary text-xs py-2"
          >
            {t('agents.manage')}
          </button>
          <button
            onClick={() => setShowForm(!showForm)}
            className="btn-primary text-xs py-2"
            data-shortcut="new"
            title={`${t('discussions.add')} (N)`}
          >
            + {t('discussions.add')}
          </button>
        </div>
      </div>

      {showAgentManager && (
        <div className="card p-4">
          <AgentManager projectId={projectId} agents={agents} onAgentsChange={setAgents} />
        </div>
      )}

      {showForm && (
        <DiscussionForm
          agents={agents}
          projectId={projectId}
          mode="create"
          submitting={creating}
          isGitRepo={isGitRepo}
          projectUseWorktree={projectUseWorktree}
          onSubmit={handleCreate}
          onCancel={() => setShowForm(false)}
        />
      )}

      {discussions.length === 0 && !showForm ? (
        <div className="card">
          <EmptyState icon={MessageSquare} title={t('discussions.empty')} description={t('discussions.emptyHint')} />
        </div>
      ) : (
        <div className="space-y-3">
          {discussions.map((discussion, index) => {
            const discussionAgents = getAgentNames(discussion.agent_ids);
            const canStart = discussion.status === 'pending' || discussion.status === 'paused' || discussion.status === 'failed';
            const canStop = discussion.status === 'running';

            return (
              <div
                key={discussion.id}
                className="card p-4 hover:shadow-md transition-all cursor-pointer"
                onClick={() => navigate(`/projects/${projectId}/discussions/${discussion.id}`)}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-semibold text-warm-700 truncate">{discussion.title}</h3>
                      <span className={`px-1.5 py-0.5 rounded-md text-2xs font-semibold uppercase ${STATUS_COLORS[discussion.status] || ''}`}>
                        {t(`status.${discussion.status}`) || discussion.status}
                      </span>
                    </div>
                    <p className="text-xs text-warm-400 mt-1 line-clamp-1">{discussion.description}</p>
                    <div className="flex items-center gap-3 mt-2">
                      <span className="text-2xs text-warm-400">
                        {t('discussions.round')} {discussion.current_round}/{discussion.max_rounds}
                      </span>
                      <div className="flex -space-x-1">
                        {discussionAgents.slice(0, 5).map((agent) => (
                          <div
                            key={agent.id}
                            className="w-5 h-5 rounded-full border-2 border-white text-[8px] text-white font-bold flex items-center justify-center"
                            style={{ backgroundColor: agent.avatar_color || '#6366f1' }}
                            title={agent.name}
                          >
                            {agent.name.charAt(0)}
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                  <div className="flex gap-1" onClick={(e) => e.stopPropagation()}>
                    {canStart && (
                      <button
                        onClick={() => onStartDiscussion(discussion.id)}
                        className="p-1.5 text-theme-muted hover:text-accent hover:bg-theme-hover rounded-md transition-colors"
                        title={t('header.runAll')}
                      >
                        <Play size={16} />
                      </button>
                    )}
                    {canStop && (
                      <button
                        onClick={() => onStopDiscussion(discussion.id)}
                        className="p-1.5 text-theme-muted hover:text-accent hover:bg-theme-hover rounded-md transition-colors"
                        title={t('discussions.pause')}
                      >
                        <Pause size={16} />
                      </button>
                    )}
                    <button
                      onClick={() => onDeleteDiscussion(discussion.id)}
                      className="p-1.5 text-warm-400 hover:text-status-error rounded-md transition-colors"
                      title={t('todo.delete')}
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {ctxMenu && (
        <CursorContextMenu x={ctxMenu.x} y={ctxMenu.y} onClose={() => setCtxMenu(null)}>
          <button type="button" className={ctxMenuItemClass} onClick={() => { setShowForm(true); }}>
            <Plus size={14} />
            {t('discussions.add')}
          </button>
        </CursorContextMenu>
      )}
    </div>
  );
}
