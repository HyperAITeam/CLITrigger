import { useState, useEffect, useMemo, useRef } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Plus, Search, FolderOpen, X, Terminal, ListTodo } from 'lucide-react';
import type { Project, Session, Todo } from '../types';
import * as projectsApi from '../api/projects';
import { Skeleton } from './Skeleton';
import ProjectForm from './ProjectForm';
import EmptyState from './EmptyState';

import { useI18n } from '../i18n';
import { resolveProjectColor } from '../lib/projectColor';
import type { WsEvent } from '../hooks/useWebSocket';
import { useToast } from '../hooks/useToast';
import { useDialog } from '../hooks/useDialog';
import { getErrorMessage } from '../lib/errors';
import IconButton from './IconButton';

interface ProjectListProps {
  onEvent: (cb: (event: WsEvent) => void) => () => void;
}

interface ProjectStatus {
  running: number;
  completed: number;
  total: number;
}

export default function ProjectList({ onEvent }: ProjectListProps) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [statusMap, setStatusMap] = useState<Record<string, ProjectStatus>>({});
  const [activeWork, setActiveWork] = useState<projectsApi.ActiveWork>({ sessions: [], todos: [] });
  const [showForm, setShowForm] = useState(false);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const refetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const navigate = useNavigate();
  const { t } = useI18n();
  const { error: toastError } = useToast();
  const { confirm } = useDialog();

  const loadProjects = () => {
    projectsApi.getProjects()
      .then((data) => {
        setProjects(data);
        data.forEach((p) => {
          projectsApi.getProjectStatus(p.id)
            .then((status) => {
              setStatusMap((prev) => ({ ...prev, [p.id]: status }));
            })
            .catch(() => { /* ignore */ });
        });
      })
      .catch((err) => toastError(getErrorMessage(err, t('errors.projectsLoad'))))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    loadProjects();
    projectsApi.getActiveWork()
      .then(setActiveWork)
      .catch(() => { /* ignore */ });
  }, []);

  useEffect(() => {
    const unsubscribe = onEvent((event) => {
      if (event.type === 'projects:changed') loadProjects();
      if (event.type === 'project:status-changed' && event.projectId) {
        setStatusMap((prev) => ({
          ...prev,
          [event.projectId!]: {
            running: event.running ?? 0,
            completed: event.completed ?? 0,
            total: event.total ?? 0,
          },
        }));
      }
      if (
        event.type === 'session:status-changed' ||
        event.type === 'todo:status-changed' ||
        event.type === 'project:status-changed'
      ) {
        // Debounced refetch — batch project starts fire many events at once.
        if (refetchTimerRef.current) clearTimeout(refetchTimerRef.current);
        refetchTimerRef.current = setTimeout(() => {
          projectsApi.getActiveWork()
            .then(setActiveWork)
            .catch(() => { /* ignore */ });
        }, 300);
      }
    });
    return () => {
      unsubscribe();
      if (refetchTimerRef.current) clearTimeout(refetchTimerRef.current);
    };
  }, [onEvent]);

  const activeWorkByProject = useMemo(() => {
    const map: Record<string, { sessions: Session[]; todos: Todo[] }> = {};
    for (const session of activeWork.sessions) {
      (map[session.project_id] ??= { sessions: [], todos: [] }).sessions.push(session);
    }
    for (const todo of activeWork.todos) {
      (map[todo.project_id] ??= { sessions: [], todos: [] }).todos.push(todo);
    }
    return map;
  }, [activeWork]);

  const handleAddProject = async (name: string, path: string) => {
    try {
      const newProject = await projectsApi.createProject({ name, path });
      // The projects:changed broadcast may have reloaded the list first.
      setProjects((prev) => (prev.some((p) => p.id === newProject.id) ? prev : [...prev, newProject]));
      setShowForm(false);
      window.dispatchEvent(new Event('projects:changed'));
    } catch (err) {
      toastError(getErrorMessage(err, t('errors.projectCreate')));
    }
  };

  const handleDeleteProject = async (id: string, e: React.MouseEvent, skipConfirm = false) => {
    e.preventDefault();
    e.stopPropagation();
    if (!skipConfirm && !(await confirm({ message: t('projects.deleteConfirm'), danger: true }))) return;
    try {
      await projectsApi.deleteProject(id);
      setProjects((prev) => prev.filter((p) => p.id !== id));
      window.dispatchEvent(new Event('projects:changed'));
    } catch (err) {
      toastError(getErrorMessage(err, t('errors.projectDelete')));
    }
  };

  const filtered = search
    ? projects.filter((p) =>
        p.name.toLowerCase().includes(search.toLowerCase()) ||
        p.path.toLowerCase().includes(search.toLowerCase())
      )
    : projects;

  return (
    <div className="px-6 py-6 sm:px-8 sm:py-8 min-h-full">
      <div>

      {/* Header */}
      <div className="flex items-center justify-between gap-4 mb-8">
        <div>
          <h1 className="text-3xl font-bold tracking-tight text-primary">
            {t('projects.title')}
          </h1>
          <p className="text-sm mt-1 text-secondary">
            {filtered.length} {t('projects.tasks')}
          </p>
        </div>
        <button
          onClick={() => setShowForm(true)}
          className="btn-primary"
          data-shortcut="new"
          title={`${t('projects.new')} (N)`}
        >
          <Plus size={20} />
          <span className="hidden sm:inline font-bold">{t('projects.new')}</span>
        </button>
      </div>

      {/* Search */}
      <div className="mb-8 relative group">
        <Search className="absolute left-4 top-1/2 -translate-y-1/2 text-muted group-focus-within:text-accent transition-colors" size={20} />
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t('projects.search')}
          className="input-field pl-12 py-3 text-base shadow-soft"
        />
      </div>

      {/* Content */}
      {loading ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {[...Array(6)].map((_, i) => (
            <div key={i} className="card p-5 space-y-3">
              <Skeleton className="h-5 w-2/3" />
              <Skeleton className="h-3 w-full" />
              <div className="flex gap-2">
                <Skeleton className="h-5 w-12 rounded-full" />
              </div>
              <div className="flex gap-2 pt-2">
                <Skeleton className="h-6 w-16" />
                <Skeleton className="h-6 w-16" />
              </div>
              <Skeleton className="h-1 w-full mt-2" />
            </div>
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={FolderOpen}
          title={t('projects.empty')}
          description={t('projects.emptyHint')}
          size="lg"
        />
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {filtered.map((project, index) => {
            const counts = statusMap[project.id] || { total: 0, completed: 0, running: 0 };
            const pathMissing = project.path_exists === false;
            const tagColor = resolveProjectColor(project);
            const work = activeWorkByProject[project.id];
            const CardWrapper = pathMissing ? 'div' : Link;
            const cardProps = pathMissing
              ? {
                  onClick: async (e: React.MouseEvent) => {
                    if (await confirm({ message: t('projects.pathMissingConfirm'), danger: true })) {
                      handleDeleteProject(project.id, e, true);
                    }
                  },
                  className: 'card card-tagged group block p-5 opacity-50 relative cursor-pointer',
                }
              : {
                  to: `/projects/${project.id}`,
                  className: 'card card-tagged group block p-5 relative',
                };
            return (
              <CardWrapper
                key={project.id}
                {...cardProps as any}
                style={{ '--tag-color': tagColor } as React.CSSProperties}
              >
                {/* Delete button */}
                <IconButton
                  onClick={(e) => handleDeleteProject(project.id, e)}
                  label={t('projects.delete')}
                  size="sm"
                  variant="danger"
                  className="absolute top-3 right-3 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                >
                  <X size={14} />
                </IconButton>

                {/* Top row: avatar + name */}
                <div className="flex items-center gap-3">
                  <div className="w-9 h-9 rounded-lg flex items-center justify-center text-sm font-bold flex-shrink-0 bg-theme-bg-tertiary text-theme-text-secondary">
                    {project.name.charAt(0).toUpperCase()}
                  </div>
                  <div className="min-w-0">
                    <h3 className="text-sm font-semibold truncate text-theme-text">
                      {project.name}
                    </h3>
                    <p className="text-2xs font-mono truncate text-theme-muted">
                      {project.path.split(/[/\\]/).slice(-2).join('/')}
                    </p>
                  </div>
                </div>

                {/* Progress + stats row */}
                <div className="mt-4 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2 text-xs">
                    {counts.running > 0 && (
                      <span className="inline-flex items-center gap-1 text-status-running font-medium">
                        <span className="h-1.5 w-1.5 rounded-full bg-status-running" />
                        {counts.running}
                      </span>
                    )}
                    <span className="text-theme-muted">
                      {counts.completed}/{counts.total}
                    </span>
                  </div>
                  {counts.total > 0 && (
                    <span className="text-2xs font-medium text-theme-muted">
                      {Math.round((counts.completed / counts.total) * 100)}%
                    </span>
                  )}
                </div>

                {/* Progress bar */}
                {counts.total > 0 && (
                  <div className="mt-1.5 h-1 rounded-full overflow-hidden bg-theme-bg-tertiary">
                    <div
                      className="h-full rounded-full transition-all duration-500 bg-accent"
                      style={{ width: `${(counts.completed / counts.total) * 100}%` }}
                    />
                  </div>
                )}

                {/* Running work items (terminal sessions + todo executions) */}
                {work && (
                  <div className="mt-3 pt-3 border-t border-theme-border space-y-1.5">
                    {work.sessions.map((session) => (
                      <button
                        key={session.id}
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          navigate(`/projects/${project.id}?tab=sessions`);
                        }}
                        className="flex w-full items-center gap-2 text-xs text-theme-text-secondary hover:text-theme-text transition-colors"
                        title={session.title}
                      >
                        <span className="h-1.5 w-1.5 rounded-full flex-shrink-0" style={{ background: tagColor }} />
                        <Terminal size={12} className="flex-shrink-0 text-theme-muted" />
                        <span className="truncate">{session.title}</span>
                      </button>
                    ))}
                    {work.todos.map((todo) => (
                      <button
                        key={todo.id}
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          navigate(`/projects/${project.id}`);
                        }}
                        className="flex w-full items-center gap-2 text-xs text-theme-text-secondary hover:text-theme-text transition-colors"
                        title={todo.title}
                      >
                        <span className="h-1.5 w-1.5 rounded-full flex-shrink-0" style={{ background: tagColor }} />
                        <ListTodo size={12} className="flex-shrink-0 text-theme-muted" />
                        <span className="truncate">{todo.title}</span>
                      </button>
                    ))}
                  </div>
                )}
              </CardWrapper>
            );
          })}
        </div>
      )}

      {showForm && (
        <ProjectForm
          onSubmit={(name, path) => handleAddProject(name, path)}
          onCancel={() => setShowForm(false)}
        />
      )}

      </div>{/* end content layer */}
    </div>
  );
}
