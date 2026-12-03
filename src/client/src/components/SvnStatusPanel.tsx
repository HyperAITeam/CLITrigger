import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight, Cloud, Download, Folder, FolderTree, Hash, List, Loader2, Paintbrush, Settings2, X, type LucideIcon } from 'lucide-react';
import type { Project } from '../types';
import * as svnApi from '../api/svn';
import type { SvnFile, SvnJob, SvnJobKind, SvnStatusResult } from '../api/svn';
import { ApiError } from '../api/client';
import type { CommitFile, GitLogEntry, GitStatusFile } from '../api/projects';
import { getCliStatus } from '../api/cli-status';
import { useI18n } from '../i18n';
import Modal from './Modal';
import Button from './Button';
import CursorContextMenu, { ctxMenuItemClass, CtxMenuSeparator } from './CursorContextMenu';
import { AnchoredPopover } from './AnchoredPopover';
import { CommitDiffViewer, CommitFileList } from './DiffViewer';
import SvnExternalsEditor from './SvnExternalsEditor';

interface SvnStatusPanelProps {
  project: Project;
  refreshTrigger?: number;
}

type View = 'modifications' | 'log';

// Module-level cache of the last LOCAL status per project. Survives the
// key={project.id} remount so revisiting a project shows the previous result
// instantly while a fresh `svn status` runs in the background.
// ponytail: unbounded Map, projects are few; add eviction only if it matters.
const statusCache = new Map<string, SvnStatusResult>();

// Names of changelists created empty from the UI. Native SVN changelists only
// exist while files are assigned, so empty ones live client-side until the
// first file is moved in (same remount-survival trick as statusCache).
const pendingChangelistsCache = new Map<string, string[]>();

// Draft commit message per project; survives the tab-switch remount.
const commitMessageCache = new Map<string, string>();
// Ticked files survive it too: a kept message with a dropped selection made
// the next Commit (nothing ticked = everything) commit the whole working copy.
const selectedFilesCache = new Map<string, Set<string>>();

const charOf = (f: GitStatusFile) => f.working_dir.trim() || '?';

// What the panel shows of the job it follows (a placeholder until the first poll).
type JobView = Pick<SvnJob, 'kind' | 'revision' | 'count' | 'line' | 'cancellable'>;
const jobView = (j: SvnJob): JobView =>
  ({ kind: j.kind, revision: j.revision, count: j.count, line: j.line, cancellable: j.cancellable });

const JOB_LABEL_KEYS: Record<SvnJobKind, string> = {
  update: 'svn.update',
  commit: 'svn.commit',
  cleanup: 'svn.cleanup',
  add: 'svn.add',
  revert: 'svn.revert',
  delete: 'svn.delete',
  resolve: 'svn.resolve',
  changelist: 'svn.moveToChangelist',
  propset: 'svn.properties',
};

const charColor = (ch: string) =>
  ch === 'A' ? 'text-status-success'
    : ch === 'D' ? 'text-status-error'
    : ch === 'M' ? 'text-accent'
    : ch === 'C' ? 'text-status-error'
    : ch === '?' ? 'text-warm-400'
    : 'text-status-warning';

const SVN_COMMIT_MESSAGE_HEIGHT_KEY = 'clitrigger:svn:commit-message-h';
const SVN_COMMIT_MESSAGE_MIN_HEIGHT = 60;
const SVN_COMMIT_MESSAGE_MAX_HEIGHT = 280;
const SVN_COMMIT_FILE_LIST_MIN_HEIGHT = 160;
// User-defined commit message templates picked from the dropdown beside the
// Commit button. Global (not per project) — they're a personal habit, not a
// repo property.
const SVN_COMMIT_TEMPLATES_KEY = 'clitrigger:svn:commit-templates';
type CommitTemplate = { name: string; body: string };

export function readCommitTemplates(): CommitTemplate[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(SVN_COMMIT_TEMPLATES_KEY) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is CommitTemplate =>
      typeof x?.name === 'string' && typeof x?.body === 'string');
  } catch { return []; }
}
// dataTransfer type for dragging a changelist section header (reorder);
// file rows use 'text/plain' with a JSON path array.
const CL_DRAG_TYPE = 'application/x-svn-changelist';

function clampNumber(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

function readStoredNumber(key: string, fallback: number, min: number, max: number): number {
  if (typeof window === 'undefined') return fallback;
  const raw = window.localStorage.getItem(key);
  if (!raw) return fallback;
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) ? clampNumber(value, min, max) : fallback;
}

// The row context menu targets either a single file (with the usual
// selection-aware fallback) or a whole group — a directory subtree or a
// changelist section — applying the same actions to every file under it.
type SvnCtxTarget =
  | { kind: 'file'; file: SvnFile }
  | { kind: 'group'; label: string; files: SvnFile[]; dirPath: string | null; changelist?: string };

export default function SvnStatusPanel({ project, refreshTrigger }: SvnStatusPanelProps) {
  const { t } = useI18n();

  // Always land on the local "Check for modifications" view. Server-contacting
  // views (log) are never the restored default — they must be opened explicitly.
  const [view, setView] = useState<View>('modifications');

  const [error, setError] = useState<string | null>(null);
  const [actionFlash, setActionFlash] = useState<string | null>(null);
  const [svnInstalled, setSvnInstalled] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    getCliStatus()
      .then((list) => {
        if (cancelled) return;
        const svn = list.find((s) => s.tool === 'svn');
        setSvnInstalled(svn ? svn.installed : null);
      })
      .catch(() => { /* leave as null — banner suppressed */ });
    return () => { cancelled = true; };
  }, []);

  // ── Working copy status (LOCAL: `svn status`) ────────────────────────────
  const [status, setStatus] = useState<SvnStatusResult | null>(
    () => statusCache.get(project.id) ?? null,
  );
  const [statusLoading, setStatusLoading] = useState(false);
  const [remoteChecking, setRemoteChecking] = useState(false);
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(() => selectedFilesCache.get(project.id) ?? new Set());
  useEffect(() => { selectedFilesCache.set(project.id, selectedFiles); }, [project.id, selectedFiles]);
  const [pendingChangelists, setPendingChangelists] = useState<string[]>(
    () => pendingChangelistsCache.get(project.id) ?? [],
  );
  useEffect(() => { pendingChangelistsCache.set(project.id, pendingChangelists); }, [project.id, pendingChangelists]);
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [workingDiff, setWorkingDiff] = useState<string>('');
  const [workingDiffLoading, setWorkingDiffLoading] = useState(false);
  const [commitMessage, setCommitMessage] = useState(() => commitMessageCache.get(project.id) ?? '');
  useEffect(() => { commitMessageCache.set(project.id, commitMessage); }, [project.id, commitMessage]);
  // The server-side command this panel is following (see api/svn.ts jobs).
  // Non-null while it runs — which is also why the sidebar commands go dim.
  const [job, setJob] = useState<JobView | null>(null);
  const jobRef = useRef(job);
  jobRef.current = job;

  const applyStatus = useCallback((s: SvnStatusResult) => {
    statusCache.set(project.id, s);
    setStatus(s);
    setSelectedFiles((prev) => {
      const valid = new Set(s.files.map((f) => f.path));
      const next = new Set<string>();
      prev.forEach((p) => valid.has(p) && next.add(p));
      return next;
    });
    setActiveFile((prev) => (prev && !s.files.some((f) => f.path === prev) ? null : prev));
  }, [project.id]);

  // Scans can overlap (command finished, refreshTrigger, dialog closed); only
  // the newest one may apply, or a slow older scan overwrites a fresher list.
  const statusSeq = useRef(0);
  // Any scan in flight, cached list or not — drives the Refresh button so a
  // click shows it is working and can't stack more `svn status` runs.
  const [scanning, setScanning] = useState(false);
  const scansInFlight = useRef(0);

  // LOCAL only — safe to run on mount / refreshTrigger. Never adds --show-updates.
  // With a cached result, skip the loading gate so the previous file list stays
  // visible and gets replaced silently once the fresh scan finishes.
  const refreshStatus = useCallback(async () => {
    const seq = ++statusSeq.current;
    const hasCache = statusCache.has(project.id);
    if (!hasCache) setStatusLoading(true);
    scansInFlight.current += 1;
    setScanning(true);
    setError(null);
    try {
      const s = await svnApi.getSvnStatus(project.id);
      if (seq === statusSeq.current) applyStatus(s);
    } catch (err) {
      if (seq === statusSeq.current) setError(err instanceof Error ? err.message : 'Failed to load SVN status');
    } finally {
      if (!hasCache) setStatusLoading(false);
      scansInFlight.current -= 1;
      if (scansInFlight.current === 0) setScanning(false);
    }
  }, [project.id, applyStatus]);

  // The mount scan is started by the job-attach effect below (it waits for a
  // running command first); later triggers rescan unless a command is running —
  // that one rescans when it finishes.
  const skipFirstTrigger = useRef(true);
  useEffect(() => {
    if (skipFirstTrigger.current) { skipFirstTrigger.current = false; return; }
    if (!jobRef.current) refreshStatus();
  }, [refreshStatus, refreshTrigger]);

  // SERVER: `svn status -u`. Only ever called from the explicit button.
  const checkRepository = useCallback(async () => {
    const seq = ++statusSeq.current;
    setRemoteChecking(true);
    setError(null);
    setActionFlash(null);
    try {
      const s = await svnApi.getSvnStatus(project.id, true);
      // A local scan started meanwhile owns the file list, but the incoming
      // count is still the answer to this check — show it either way.
      if (seq === statusSeq.current) applyStatus(s);
      setActionFlash(s.behind > 0 ? t('svn.behindCount').replace('{n}', String(s.behind)) : t('svn.upToDate'));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to contact server');
    } finally {
      setRemoteChecking(false);
    }
  }, [project.id, applyStatus, t]);

  // Refetched after every rescan too (resolve, update, revert, Refresh): the
  // file can change while it stays selected. Only a newly picked file shows
  // the spinner; a rescan swaps the diff in place.
  const diffFileRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeFile) { diffFileRef.current = null; setWorkingDiff(''); return; }
    let cancelled = false;
    if (diffFileRef.current !== activeFile) setWorkingDiffLoading(true);
    diffFileRef.current = activeFile;
    svnApi.getSvnDiff(project.id, activeFile)
      .then((r) => { if (!cancelled) setWorkingDiff(r.diff); })
      .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : 'Diff failed'); })
      .finally(() => { if (!cancelled) setWorkingDiffLoading(false); });
    return () => { cancelled = true; };
  }, [project.id, activeFile, status]);

  const toggleFile = (path: string) => {
    setSelectedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path); else next.add(path);
      return next;
    });
  };

  const selectMany = (paths: string[], select: boolean) => {
    setSelectedFiles((prev) => {
      const next = new Set(prev);
      paths.forEach((p) => { if (select) next.add(p); else next.delete(p); });
      return next;
    });
  };

  // ── Commands (server-side jobs) ───────────────────────────────────────────
  // Every command funnels through runCommand → followJob, so the banner and
  // the disabled state are set in one place. A command started here and one
  // picked up after a remount (tab switch mid-update) both end in finishJob,
  // so its result is applied exactly once either way.
  const signalRef = useRef<AbortSignal | null>(null);

  // Files `svn update` reported as conflicted ('C' in any status column) —
  // shown as a warning banner until every 'C' row is resolved.
  const [updateConflicts, setUpdateConflicts] = useState<string[] | null>(null);

  const jobLabel = (j: JobView) =>
    `${t(JOB_LABEL_KEYS[j.kind])}${j.kind === 'update' && j.revision ? ` r${j.revision}` : ''}`;

  const finishJob = (done: SvnJob) => {
    if (!done.ok) {
      setError(done.error === 'cancelled' ? t('svn.cancelled') : (done.error ?? 'Action failed'));
      return;
    }
    const result = (done.result ?? {}) as { revision?: string | null; conflicts?: string[] };
    if (done.kind === 'update') {
      if (result.conflicts?.length) setUpdateConflicts(result.conflicts);
      else setActionFlash(result.revision ? t('svn.updateSuccess').replace('{rev}', result.revision) : t('svn.update'));
    } else if (done.kind === 'commit') {
      commitMessageCache.delete(project.id);
      setCommitMessage('');
      if (result.revision) setActionFlash(t('svn.commitSuccess').replace('{rev}', result.revision));
    } else if (done.kind === 'cleanup') {
      setActionFlash(t('svn.cleanupSuccess'));
    }
  };

  // Follow job `jobId` to its end, apply it, rescan. Stops quietly when the
  // panel unmounts — the job keeps running on the server.
  const followJob = async (jobId: string) => {
    const signal = signalRef.current ?? undefined;
    let done: SvnJob | null = null;
    let lost: unknown = null;
    try {
      done = await svnApi.waitSvnJob(project.id, jobId, {
        signal,
        onProgress: (running) => setJob(jobView(running)),
      });
    } catch (err) {
      lost = err;
    }
    if (signal?.aborted) return;
    // Rescan first: refreshStatus clears the error line the result may set.
    await refreshStatus();
    if (done) finishJob(done);
    else if (lost) setError(lost instanceof Error ? lost.message : 'Action failed');
    jobRef.current = null;
    setJob(null);
  };

  // Pick up a command still running — or one that finished while no panel was
  // mounted — instead of looking idle and letting a second command collide
  // with its working-copy lock. Otherwise just scan.
  const attachJob = async () => {
    const signal = signalRef.current;
    let found: SvnJob | null = null;
    try { found = await svnApi.findSvnJobToAttach(project.id); } catch { /* fall back to a plain scan */ }
    if (signal?.aborted) return;
    if (found && !found.finishedAt) {
      jobRef.current = jobView(found);
      setJob(jobRef.current);
      await followJob(found.id);
      return;
    }
    await refreshStatus();
    if (found) finishJob(found);
  };

  useEffect(() => {
    const controller = new AbortController();
    signalRef.current = controller.signal;
    attachJob();
    return () => controller.abort();
    // Mount-only: the panel is keyed by project.id, so these closures stay valid.
  }, []);

  const runCommand = async (kind: SvnJobKind, body: Record<string, unknown> = {}) => {
    // Context menu, drag-and-drop and inline resolve stay clickable during a
    // command; say why nothing happens instead of dropping the click silently.
    if (jobRef.current) { setError(t('svn.busy')); return; }
    setError(null);
    setActionFlash(null);
    jobRef.current = {
      kind,
      revision: typeof body.revision === 'string' ? body.revision : undefined,
      count: 0,
      line: '',
      cancellable: kind === 'update',
    };
    setJob(jobRef.current);
    let jobId: string;
    try {
      jobId = await svnApi.startSvnJob(project.id, kind, body);
    } catch (err) {
      jobRef.current = null;
      setJob(null);
      if (err instanceof ApiError && err.status === 409) {
        // Another window or device runs a command on this copy: show and follow it.
        setError(t('svn.busy'));
        attachJob();
      } else {
        setError(err instanceof Error ? err.message : 'Action failed');
      }
      return;
    }
    await followJob(jobId);
  };

  const cancelJob = () => {
    svnApi.cancelSvnJob(project.id).catch((err) => setError(err instanceof Error ? err.message : 'Cancel failed'));
  };

  // ── File-level operations (LOCAL) — invoked from the row context menu ─────
  const doAdd = (files: string[]) => runCommand('add', { files });
  const doRevert = (files: string[]) => runCommand('revert', { files });
  const doDelete = (files: string[]) => runCommand('delete', { files });
  const doResolve = (files: string[], accept: 'working' | 'mine-full' | 'theirs-full' | 'base') =>
    runCommand('resolve', { files, accept });
  const doChangelist = (name: string | null, files: string[]) => runCommand('changelist', { name, files });

  // ── Global commands ───────────────────────────────────────────────────────
  // Which sidebar command is running, so its button can show the spinner.
  const sidebarCmd = job?.kind === 'update' ? (job.revision ? 'revision' : 'update') : job?.kind === 'cleanup' ? 'cleanup' : null;

  const handleUpdate = () => runCommand('update');

  const [showRevDialog, setShowRevDialog] = useState(false);
  const [revInput, setRevInput] = useState('');
  const handleUpdateToRevision = () => {
    const rev = revInput.trim();
    if (!rev) return;
    setShowRevDialog(false);
    setRevInput('');
    runCommand('update', { revision: rev });
  };

  const handleCleanup = () => runCommand('cleanup');

  // ── New changelist dialog. Non-null = files pending assignment; an empty
  // array (from clicking empty space) creates a client-side empty changelist.
  const [clDialogFiles, setClDialogFiles] = useState<string[] | null>(null);
  const [clNameInput, setClNameInput] = useState('');
  const handleNewChangelist = () => {
    const name = clNameInput.trim();
    if (!name || !clDialogFiles) return;
    const files = clDialogFiles;
    setClDialogFiles(null);
    setClNameInput('');
    if (files.length === 0) {
      setPendingChangelists((prev) => (prev.includes(name) ? prev : [...prev, name]));
    } else {
      doChangelist(name, files);
    }
  };

  // ── Rename changelist dialog. Rename = reassign every member file to the
  // new name (SVN has no rename); an empty pending list renames locally. ────
  const [renameTarget, setRenameTarget] = useState<{ name: string; files: string[] } | null>(null);
  const [renameInput, setRenameInput] = useState('');
  const handleRenameChangelist = () => {
    const newName = renameInput.trim();
    if (!newName || !renameTarget) return;
    const { name, files } = renameTarget;
    setRenameTarget(null);
    setRenameInput('');
    if (newName === name) return;
    setPendingChangelists((prev) => {
      const next = prev.filter((n) => n !== name && n !== newName);
      if (files.length === 0) next.push(newName);
      return next;
    });
    if (files.length > 0) doChangelist(newName, files);
  };

  const handleCommit = () => {
    if (!commitMessage.trim()) {
      setError(t('svn.commitMessagePlaceholder'));
      return;
    }
    const files = selectedFiles.size > 0 ? Array.from(selectedFiles) : undefined;
    runCommand('commit', { message: commitMessage.trim(), files });
  };

  // ── Log (SERVER: `svn log`) — fetched only on explicit user action ────────
  const [logEntries, setLogEntries] = useState<GitLogEntry[]>([]);
  const [logLoading, setLogLoading] = useState(false);
  const [logHasMore, setLogHasMore] = useState(false);
  const [selectedRev, setSelectedRev] = useState<string | null>(null);
  const [revFiles, setRevFiles] = useState<CommitFile[]>([]);
  const [revFilesLoading, setRevFilesLoading] = useState(false);
  const [revSelectedFile, setRevSelectedFile] = useState<string | null>(null);
  const [revDiff, setRevDiff] = useState('');
  const [revDiffLoading, setRevDiffLoading] = useState(false);

  // `before` = oldest revision already listed (load more); omitted = reload.
  // Only the newest request applies — a slow reload must not clobber a page.
  const logSeq = useRef(0);
  const loadLog = useCallback(async (before?: string) => {
    const seq = ++logSeq.current;
    setLogLoading(true);
    setError(null);
    try {
      const r = await svnApi.getSvnLog(project.id, before, 50);
      if (seq !== logSeq.current) return;
      setLogEntries((prev) => (before ? [...prev, ...r.commits] : r.commits));
      setLogHasMore(r.hasMore);
    } catch (err) {
      if (seq === logSeq.current) setError(err instanceof Error ? err.message : 'Log failed');
    } finally {
      if (seq === logSeq.current) setLogLoading(false);
    }
  }, [project.id]);

  // Clicking through revisions quickly: show the files of the last one clicked,
  // not of whichever request happened to return last.
  const selectedRevRef = useRef<string | null>(null);
  // Re-clicking the revision already shown would re-run `svn log -v` on the
  // server and close the open file diff.
  const loadedRevRef = useRef<string | null>(null);
  const selectRevision = useCallback(async (rev: string) => {
    if (rev === selectedRevRef.current && rev === loadedRevRef.current) return;
    selectedRevRef.current = rev;
    setSelectedRev(rev);
    setRevSelectedFile(null);
    setRevDiff('');
    setRevFiles([]);
    setRevFilesLoading(true);
    try {
      const r = await svnApi.getSvnCommitFiles(project.id, rev);
      if (selectedRevRef.current === rev) {
        setRevFiles(r.files);
        loadedRevRef.current = rev;
      }
    } catch (err) {
      if (selectedRevRef.current === rev) setError(err instanceof Error ? err.message : 'Failed to load revision files');
    } finally {
      if (selectedRevRef.current === rev) setRevFilesLoading(false);
    }
  }, [project.id]);

  useEffect(() => {
    if (!selectedRev || !revSelectedFile) { setRevDiff(''); return; }
    let cancelled = false;
    setRevDiffLoading(true);
    const status = revFiles.find((f) => f.path === revSelectedFile)?.status;
    svnApi.getSvnCommitDiff(project.id, selectedRev, revSelectedFile, status)
      .then((r) => { if (!cancelled) setRevDiff(r.diff); })
      .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : 'Diff failed'); })
      .finally(() => { if (!cancelled) setRevDiffLoading(false); });
    return () => { cancelled = true; };
  }, [project.id, selectedRev, revSelectedFile, revFiles]);

  // ── Log revision context menu + revision diff modal ──────────────────────
  const [logCtxMenu, setLogCtxMenu] = useState<{ x: number; y: number; rev: string } | null>(null);
  const [revDiffModal, setRevDiffModal] = useState<{ mode: 'commit' | 'working'; rev: string } | null>(null);

  const openLogCtxMenu = (e: React.MouseEvent, rev: string) => {
    e.preventDefault();
    e.stopPropagation();
    setLogCtxMenu({ x: e.clientX, y: e.clientY, rev });
  };

  // ── Row context menu ──────────────────────────────────────────────────────
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; target: SvnCtxTarget } | null>(null);

  // ── Properties dialog (LOCAL). null = closed; { file: null } = WC root. ───
  const [propsTarget, setPropsTarget] = useState<{ file: string | null } | null>(null);

  const openCtxMenu = (e: React.MouseEvent, file: GitStatusFile) => {
    e.preventDefault();
    e.stopPropagation();
    setCtxMenu({ x: e.clientX, y: e.clientY, target: { kind: 'file', file } });
  };

  // Right-click on a directory row or changelist header → same menu, applied to
  // every file in that group at once. dirPath is the folder path (for folder
  // properties) or null for a changelist section.
  const openGroupCtxMenu = (e: React.MouseEvent, label: string, files: SvnFile[], dirPath: string | null, changelist?: string) => {
    e.preventDefault();
    e.stopPropagation();
    if (files.length === 0 && !changelist) return;
    setCtxMenu({ x: e.clientX, y: e.clientY, target: { kind: 'group', label, files, dirPath, changelist } });
  };

  const changelistNames = useMemo(
    () => Array.from(new Set([
      ...(status?.files ?? []).map((f) => f.changelist).filter((n): n is string => !!n),
      ...pendingChangelists,
    ])).sort(),
    [status, pendingChangelists],
  );

  const repoLine = useMemo(() => {
    if (!status) return null;
    const parts: string[] = [];
    if (status.branch) parts.push(status.branch);
    if (status.revision) parts.push(`r${status.revision}`);
    return parts.join('  ·  ');
  }, [status]);

  const busy = job !== null || statusLoading || remoteChecking;

  // Auto-dismiss the update-conflict banner once no 'C' rows remain.
  useEffect(() => {
    if (!updateConflicts) return;
    if (status && !status.files.some((f) => f.working_dir === 'C')) setUpdateConflicts(null);
  }, [status, updateConflicts]);

  return (
    <div className="flex flex-col" style={{ height: 'calc(100vh - 260px)', minHeight: '400px' }}>
      {svnInstalled === false && (
        <div className="card mb-2 px-3 py-2 bg-status-warning/10 border border-status-warning/30 text-2xs text-status-warning">
          {t('svn.cliMissing')}
        </div>
      )}
      {job && (
        <div className="card mb-2 px-3 py-2 bg-accent/10 border border-accent/30 text-2xs text-accent flex items-center gap-2">
          <Loader2 size={12} className="shrink-0 animate-spin" />
          <span className="shrink-0 font-semibold">
            {t('svn.running').replace('{cmd}', jobLabel(job))}
            {job.count > 0 && ` (${t('svn.updateProgress').replace('{n}', String(job.count))})`}
          </span>
          <span className="flex-1 min-w-0 truncate font-mono" title={job.line}>
            {job.line}
          </span>
          {job.cancellable && (
            <button onClick={cancelJob} className="shrink-0 hover:underline">{t('svn.cancel')}</button>
          )}
        </div>
      )}
      {updateConflicts && updateConflicts.length > 0 && (
        <div className="card mb-2 px-3 py-2 bg-status-warning/10 border border-status-warning/30 text-2xs text-status-warning flex items-start gap-2">
          <div className="flex-1 min-w-0">
            <div className="font-semibold">{t('svn.updateConflicts').replace('{n}', String(updateConflicts.length))}</div>
            <div className="mt-0.5 truncate" title={updateConflicts.join(', ')}>
              {updateConflicts.slice(0, 5).join(', ')}{updateConflicts.length > 5 ? ` … (+${updateConflicts.length - 5})` : ''}
            </div>
          </div>
          <button onClick={() => setUpdateConflicts(null)} className="shrink-0 hover:opacity-70">&times;</button>
        </div>
      )}
      <div className="flex flex-1 min-h-0 gap-2">
        {/* Command list sidebar (TortoiseSVN-style) */}
        <div className="card-static w-52 shrink-0 flex flex-col overflow-y-auto">
          <div className="px-3 py-3 border-b border-warm-100">
            <div className="text-[11px] font-semibold text-warm-500 uppercase tracking-wider">SVN</div>
            {repoLine && (
              <div className="mt-1 text-2xs text-warm-400 truncate" title={status?.tracking ?? undefined}>
                {repoLine}
              </div>
            )}
          </div>

          <SidebarHeader label={t('svn.viewsHeader')} />
          <NavItem
            label={t('svn.checkForModifications')}
            active={view === 'modifications'}
            onClick={() => setView('modifications')}
          />
          <NavItem
            label={t('svn.showLog')}
            remote
            active={view === 'log'}
            onClick={() => setView('log')}
          />

          <SidebarHeader label={t('svn.actionsHeader')} />
          <div className="flex flex-col gap-2 px-3 pt-1 pb-3">
            <ActionButton
              icon={Download}
              primary
              remote
              label={t('svn.update')}
              runningLabel={t('svn.updating')}
              running={sidebarCmd === 'update'}
              disabled={busy}
              onClick={handleUpdate}
            />
            <ActionButton
              icon={Hash}
              remote
              label={t('svn.updateToRevision')}
              runningLabel={t('svn.updating')}
              running={sidebarCmd === 'revision'}
              disabled={busy}
              onClick={() => setShowRevDialog(true)}
            />
            <ActionButton
              icon={Paintbrush}
              label={t('svn.cleanup')}
              runningLabel={t('svn.cleaningUp')}
              running={sidebarCmd === 'cleanup'}
              disabled={busy}
              onClick={handleCleanup}
            />
            <ActionButton
              icon={Settings2}
              label={t('svn.properties')}
              onClick={() => setPropsTarget({ file: null })}
            />
          </div>

          <div className="flex-1" />
        </div>

        {/* Main */}
        <div className="card-static flex-1 overflow-hidden flex flex-col min-w-0 min-h-0">
          {view === 'modifications' ? (
            <ModificationsView
              projectId={project.id}
              statusFiles={status?.files ?? []}
              statusLoading={statusLoading}
              scanning={scanning}
              remoteChecking={remoteChecking}
              onRefresh={refreshStatus}
              onCheckRepository={checkRepository}
              selectedFiles={selectedFiles}
              onToggle={toggleFile}
              onSelectMany={selectMany}
              activeFile={activeFile}
              onActivate={setActiveFile}
              onContextMenu={openCtxMenu}
              onGroupContextMenu={openGroupCtxMenu}
              pendingChangelists={pendingChangelists}
              onNewEmptyChangelist={() => setClDialogFiles([])}
              onChangelist={doChangelist}
              onResolve={(p, accept) => doResolve([p], accept)}
              workingDiff={workingDiff}
              workingDiffLoading={workingDiffLoading}
              commitMessage={commitMessage}
              onCommitMessageChange={setCommitMessage}
              onCommit={handleCommit}
              committing={job?.kind === 'commit'}
              busy={busy}
              actionFlash={actionFlash}
              error={error}
            />
          ) : (
            <LogView
              loaded={logEntries.length > 0}
              entries={logEntries}
              loading={logLoading}
              hasMore={logHasMore}
              onLoad={() => loadLog()}
              onLoadMore={() => loadLog(logEntries[logEntries.length - 1]?.hash)}
              selectedRev={selectedRev}
              onSelectRev={selectRevision}
              onRevContextMenu={openLogCtxMenu}
              revFiles={revFiles}
              revFilesLoading={revFilesLoading}
              selectedFile={revSelectedFile}
              onSelectFile={setRevSelectedFile}
              revDiff={revDiff}
              revDiffLoading={revDiffLoading}
              error={error}
            />
          )}
        </div>
      </div>

      {/* Update to revision dialog */}
      <Modal open={showRevDialog} onClose={() => setShowRevDialog(false)} size="sm">
        <div className="bg-theme-card border border-theme-border rounded-2xl shadow-elevated w-80 max-w-[90vw]">
          <div className="px-4 py-3 border-b border-warm-100 flex items-center gap-2">
            <span className="text-sm font-semibold text-warm-700">{t('svn.updateToRevision')}</span>
            <RemoteBadge />
          </div>
          <div className="p-4 space-y-3">
            <input
              autoFocus
              value={revInput}
              onChange={(e) => setRevInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !busy) handleUpdateToRevision(); }}
              placeholder={t('svn.revisionPlaceholder')}
              className="w-full border border-warm-200 rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-accent"
            />
            <div className="flex gap-2">
              <Button
                size="md"
                className="flex-1"
                onClick={() => setShowRevDialog(false)}
              >
                {t('svn.cancel')}
              </Button>
              <Button
                variant="primary"
                size="md"
                className="flex-1"
                disabled={!revInput.trim() || busy}
                onClick={handleUpdateToRevision}
              >
                {t('svn.update')}
              </Button>
            </div>
          </div>
        </div>
      </Modal>

      {/* New changelist dialog */}
      <Modal open={clDialogFiles !== null} onClose={() => setClDialogFiles(null)} size="sm">
        <div className="bg-theme-card border border-theme-border rounded-2xl shadow-elevated w-80 max-w-[90vw]">
          <div className="px-4 py-3 border-b border-warm-100">
            <span className="text-sm font-semibold text-warm-700">{t('svn.newChangelist')}</span>
          </div>
          <div className="p-4 space-y-3">
            <input
              autoFocus
              value={clNameInput}
              onChange={(e) => setClNameInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !busy) handleNewChangelist(); }}
              placeholder={t('svn.changelistNamePlaceholder')}
              className="w-full border border-warm-200 rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-accent"
            />
            <div className="flex gap-2">
              <Button
                size="md"
                className="flex-1"
                onClick={() => setClDialogFiles(null)}
              >
                {t('svn.cancel')}
              </Button>
              <Button
                variant="primary"
                size="md"
                className="flex-1"
                disabled={!clNameInput.trim() || busy}
                onClick={handleNewChangelist}
              >
                {clDialogFiles?.length ? t('svn.moveToChangelist') : t('svn.createChangelist')}
              </Button>
            </div>
          </div>
        </div>
      </Modal>

      {/* Rename changelist dialog */}
      <Modal open={renameTarget !== null} onClose={() => setRenameTarget(null)} size="sm">
        <div className="bg-theme-card border border-theme-border rounded-2xl shadow-elevated w-80 max-w-[90vw]">
          <div className="px-4 py-3 border-b border-warm-100">
            <span className="text-sm font-semibold text-warm-700">{t('svn.renameChangelist')}</span>
          </div>
          <div className="p-4 space-y-3">
            <input
              autoFocus
              value={renameInput}
              onChange={(e) => setRenameInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !busy) handleRenameChangelist(); }}
              placeholder={t('svn.changelistNamePlaceholder')}
              className="w-full border border-warm-200 rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-accent"
            />
            <div className="flex gap-2">
              <Button
                size="md"
                className="flex-1"
                onClick={() => setRenameTarget(null)}
              >
                {t('svn.cancel')}
              </Button>
              <Button
                variant="primary"
                size="md"
                className="flex-1"
                disabled={!renameInput.trim() || busy}
                onClick={handleRenameChangelist}
              >
                {t('svn.saveProperty')}
              </Button>
            </div>
          </div>
        </div>
      </Modal>

      {/* File row context menu */}
      {ctxMenu && (
        <FileContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          target={ctxMenu.target}
          allFiles={status?.files ?? []}
          selected={selectedFiles}
          onClose={() => setCtxMenu(null)}
          onAdd={doAdd}
          onRevert={doRevert}
          onDelete={doDelete}
          onResolve={doResolve}
          changelists={changelistNames}
          onChangelist={doChangelist}
          onNewChangelist={(files) => setClDialogFiles(files)}
          onRenameChangelist={(name, files) => { setRenameTarget({ name, files }); setRenameInput(name); }}
          onDeleteChangelist={(name) => setPendingChangelists((prev) => prev.filter((n) => n !== name))}
          onViewDiff={(p) => { setActiveFile(p); setCtxMenu(null); }}
          onProperties={(p) => { setPropsTarget({ file: p }); setCtxMenu(null); }}
        />
      )}

      {/* ponytail: refresh on every close, not only after a save; `svn status` is local and cheap. */}
      {propsTarget && (
        <PropertiesDialog projectId={project.id} file={propsTarget.file} onClose={() => { setPropsTarget(null); refreshStatus(); }} />
      )}

      {/* Log revision context menu */}
      {logCtxMenu && (
        <CursorContextMenu x={logCtxMenu.x} y={logCtxMenu.y} onClose={() => setLogCtxMenu(null)}>
          <button
            className={ctxMenuItemClass}
            onClick={() => setRevDiffModal({ mode: 'commit', rev: logCtxMenu.rev })}
          >
            {t('svn.showRevisionChanges')}
          </button>
          <button
            className={ctxMenuItemClass}
            onClick={() => setRevDiffModal({ mode: 'working', rev: logCtxMenu.rev })}
          >
            {t('svn.compareRevisionWithWorking')}
          </button>
        </CursorContextMenu>
      )}

      {revDiffModal && (
        <RevisionDiffModal
          projectId={project.id}
          mode={revDiffModal.mode}
          revision={revDiffModal.rev}
          onClose={() => setRevDiffModal(null)}
        />
      )}
    </div>
  );
}

// ── Sidebar primitives ──────────────────────────────────────────────────────

// Amber "REMOTE" pill marking actions that contact the SVN server.
function RemoteBadge({ title }: { title?: string }) {
  const { t } = useI18n();
  return (
    <span
      title={title}
      className="shrink-0 text-[9px] uppercase tracking-wide px-1 py-0.5 rounded-md bg-status-warning/10 text-status-warning"
    >
      {t('svn.remoteBadge')}
    </span>
  );
}

function SidebarHeader({ label }: { label: string }) {
  return (
    <div className="px-3 pt-3 pb-1 text-[10px] font-semibold text-warm-400 uppercase tracking-wider">
      {label}
    </div>
  );
}

// Quiet cloud glyph for sidebar items that contact the SVN server. The amber
// RemoteBadge pill stays for toolbars/dialogs; next to real buttons it was
// too loud and read as a second button.
function RemoteMark() {
  const { t } = useI18n();
  return (
    <span title={t('svn.remoteHint')} aria-label={t('svn.remoteBadge')} className="shrink-0 text-warm-400">
      <Cloud size={12} />
    </span>
  );
}

// "보기" entries: mutually exclusive views, so a nav row with a selected state.
function NavItem({ label, active, remote, onClick }: {
  label: string;
  active: boolean;
  remote?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className={`text-left px-3 py-2 text-xs flex items-center gap-2 transition-colors ${
        active ? 'bg-accent/10 text-accent font-semibold border-l-2 border-accent' : 'text-warm-600 hover:bg-warm-50'
      }`}
    >
      <span className="truncate flex-1">{label}</span>
      {remote && <RemoteMark />}
    </button>
  );
}

// "명령" entries: one-shot actions, so real buttons with no selected state.
// While running, the button stays undimmed and swaps its icon for a spinner;
// clicks are ignored instead of disabling so the spinner doesn't look greyed out.
function ActionButton({ icon: Icon, label, runningLabel, running, remote, primary, disabled, onClick }: {
  icon: LucideIcon;
  label: string;
  runningLabel?: string;
  running?: boolean;
  remote?: boolean;
  primary?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      variant={primary ? 'primary' : 'secondary'}
      size="sm"
      className={`w-full justify-start${running ? ' cursor-progress' : ''}`}
      disabled={disabled && !running}
      aria-busy={running || undefined}
      onClick={running ? undefined : onClick}
    >
      {running ? <Loader2 size={13} className="shrink-0 animate-spin" /> : <Icon size={13} className="shrink-0" />}
      <span className="truncate flex-1 text-left">{running && runningLabel ? runningLabel : label}</span>
      {remote && <RemoteMark />}
    </Button>
  );
}

// ── Directory tree grouping (LOCAL modifications) ────────────────────────────

interface DirTree {
  name: string;              // segment name; compacted chains join with '/'
  path: string;              // full path of this dir (post-compaction)
  dirs: DirTree[];
  files: SvnFile[];
  dirCount: number;          // all descendant dirs (filled once by countDir)
  fileCount: number;         // all descendant files
}

function buildDirTree(files: SvnFile[]): DirTree {
  const root: DirTree = { name: '', path: '', dirs: [], files: [], dirCount: 0, fileCount: 0 };
  const byPath = new Map<string, DirTree>();
  for (const f of files) {
    const parts = f.path.split('/');
    parts.pop(); // drop the file name; only dir segments remain
    let node = root;
    let acc = '';
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      let child = byPath.get(acc);
      if (!child) {
        child = { name: part, path: acc, dirs: [], files: [], dirCount: 0, fileCount: 0 };
        node.dirs.push(child);
        byPath.set(acc, child);
      }
      node = child;
    }
    node.files.push(f);
  }
  compactDirs(root);
  sortDir(root);
  countDir(root);
  return root;
}

// IntelliJ-style: collapse a chain of single-child dirs (no direct files) into
// one row named "parent/child/…".
function compactDirs(node: DirTree): void {
  node.dirs = node.dirs.map((d) => {
    let cur = d;
    while (cur.dirs.length === 1 && cur.files.length === 0) {
      const only = cur.dirs[0];
      cur = { ...only, name: `${cur.name}/${only.name}` };
    }
    return cur;
  });
  node.dirs.forEach(compactDirs);
}

function sortDir(node: DirTree): void {
  node.dirs.sort((a, b) => a.name.localeCompare(b.name));
  node.files.sort((a, b) => a.path.localeCompare(b.path));
  node.dirs.forEach(sortDir);
}

// Bottom-up, once per tree build — rows read the totals instead of re-walking
// their subtree on every render.
function countDir(node: DirTree): void {
  node.dirCount = node.dirs.length;
  node.fileCount = node.files.length;
  for (const d of node.dirs) {
    countDir(d);
    node.dirCount += d.dirCount;
    node.fileCount += d.fileCount;
  }
}

// All files under a directory subtree (this dir + every descendant) — the
// target set for a folder-level context-menu action.
function collectFiles(node: DirTree): SvnFile[] {
  const out = [...node.files];
  for (const d of node.dirs) out.push(...collectFiles(d));
  return out;
}

// Stable callbacks only. Rows are memoized, so per-row state (selected,
// active) travels as its own props and a click re-renders just that row.
interface FileRowShared {
  onActivate: (path: string) => void;
  onToggle: (path: string) => void;
  onContextMenu: (e: React.MouseEvent, file: GitStatusFile) => void;
  onDragStart: (e: React.DragEvent, file: GitStatusFile) => void;
  onResolve: (path: string, accept: 'working' | 'mine-full' | 'theirs-full') => void;
}

// Inline conflict resolver shown on conflicted ('C') rows — the common accept
// modes without opening the full context menu. Base/other modes stay there.
// "Templates ▾" beside the Commit button: click appends a template after the
// current message (Shift+click replaces it), or save the current message under
// a name (defaults to its first line).
function CommitTemplateMenu({ message, onPick }: {
  message: string;
  onPick: (body: string) => void;
}) {
  const { t } = useI18n();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [templates, setTemplates] = useState<CommitTemplate[]>(readCommitTemplates);
  const [name, setName] = useState('');
  const close = useCallback(() => setOpen(false), []);

  const save = (next: CommitTemplate[]) => {
    setTemplates(next);
    try { localStorage.setItem(SVN_COMMIT_TEMPLATES_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  };
  const addCurrent = () => {
    const body = message.trim();
    const alias = name.trim() || body.split('\n')[0].slice(0, 40);
    if (!body || !alias) return;
    // Same name overwrites — lets a template be updated by re-saving.
    save([...templates.filter((x) => x.name !== alias), { name: alias, body }]);
    setName('');
  };

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="btn btn-sm shrink-0"
        title={t('svn.templates')}
      >
        {t('svn.templates')} ▾
      </button>
      {open && (
        <AnchoredPopover
          anchorRef={anchorRef}
          width={260}
          placement="top"
          onClose={close}
          className="rounded-lg shadow-elevated z-tooltip py-1"
          style={{ backgroundColor: 'var(--color-bg-card)', border: '1px solid var(--color-border)' }}
        >
          <div className="px-3 py-1 text-2xs text-warm-400">
            {templates.length === 0 ? t('svn.noTemplates') : t('svn.templatePickHint')}
          </div>
          {templates.map((template) => (
            <div key={template.name} className="flex items-center group">
              <button
                type="button"
                className={`${ctxMenuItemClass} min-w-0`}
                title={template.body}
                onClick={(e) => {
                  const current = message.trimEnd();
                  onPick(e.shiftKey || !current ? template.body : `${current}\n${template.body}`);
                  close();
                }}
              >
                <span className="truncate">{template.name}</span>
              </button>
              <button
                type="button"
                className="p-1 mr-1 shrink-0 text-warm-400 hover:text-status-error opacity-0 group-hover:opacity-100 transition-opacity"
                title={t('svn.deleteTemplate')}
                aria-label={`${t('svn.deleteTemplate')}: ${template.name}`}
                onClick={() => save(templates.filter((x) => x !== template))}
              >
                <X size={12} />
              </button>
            </div>
          ))}
          <CtxMenuSeparator />
          <form className="flex items-center gap-1 px-2 py-1" onSubmit={(e) => { e.preventDefault(); addCurrent(); }}>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('svn.templateNamePlaceholder')}
              className="input-field flex-1 min-w-0 text-xs py-1"
            />
            <Button type="submit" size="sm" disabled={!message.trim()} title={t('svn.saveTemplateHint')}>
              {t('svn.saveTemplate')}
            </Button>
          </form>
        </AnchoredPopover>
      )}
    </>
  );
}

function ConflictResolveButton({ onResolve, onOpen }: {
  onResolve: (accept: 'working' | 'mine-full' | 'theirs-full') => void;
  // Activates the row so the diff pane previews the conflict before picking.
  onOpen?: () => void;
}) {
  const { t } = useI18n();
  const btnRef = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (!pos) return;
    const close = () => setPos(null);
    document.addEventListener('mousedown', close);
    document.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [pos]);

  const open = (e: React.MouseEvent) => {
    e.stopPropagation();
    onOpen?.();
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return;
    // Clamp to viewport (menu ≈ 180×140).
    const x = Math.min(r.left, window.innerWidth - 188);
    const y = Math.min(r.bottom + 2, window.innerHeight - 148);
    setPos({ x: Math.max(8, x), y: Math.max(8, y) });
  };

  const pick = (accept: 'working' | 'mine-full' | 'theirs-full') => (e: React.MouseEvent) => {
    e.stopPropagation();
    setPos(null);
    onResolve(accept);
  };

  return (
    <>
      <button
        ref={btnRef}
        draggable={false}
        onClick={open}
        className="shrink-0 text-2xs px-1.5 py-0.5 rounded-md bg-status-error/15 text-status-error hover:bg-status-error/25 font-medium"
      >
        {t('svn.resolve')} ▾
      </button>
      {pos && createPortal(
        <div
          className="fixed z-tooltip bg-theme-card border border-warm-200 dark:border-warm-700 rounded-lg shadow-elevated py-1 min-w-[180px]"
          style={{ left: pos.x, top: pos.y }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            className="w-full text-left px-3 py-1.5 text-xs text-warm-500 hover:bg-theme-hover transition-colors border-b border-warm-100 dark:border-warm-700"
            onClick={(e) => { e.stopPropagation(); onOpen?.(); setPos(null); }}
          >
            {t('svn.previewDiff')}
          </button>
          <button className="w-full text-left px-3 py-1.5 text-xs text-theme-text hover:bg-theme-hover transition-colors" onClick={pick('working')}>
            {t('svn.resolveWorking')}
          </button>
          <button className="w-full text-left px-3 py-1.5 text-xs text-theme-text hover:bg-theme-hover transition-colors" onClick={pick('theirs-full')}>
            {t('svn.resolveTheirs')}
          </button>
          <button className="w-full text-left px-3 py-1.5 text-xs text-theme-text hover:bg-theme-hover transition-colors" onClick={pick('mine-full')}>
            {t('svn.resolveMine')}
          </button>
        </div>,
        document.body,
      )}
    </>
  );
}

const FileRow = memo(function FileRow({ file, indent, showDir, selected, active, shared }: {
  file: GitStatusFile;
  indent: number;
  showDir?: boolean;
  selected: boolean;
  active: boolean;
  shared: FileRowShared;
}) {
  const { t } = useI18n();
  const ch = charOf(file);
  const isActive = active;
  return (
    <div
      draggable
      onDragStart={(e) => shared.onDragStart(e, file)}
      onClick={() => shared.onActivate(file.path)}
      onContextMenu={(e) => shared.onContextMenu(e, file)}
      style={{ paddingLeft: 12 + indent * 14 }}
      className={`group flex items-center gap-2 pr-3 py-1.5 cursor-pointer text-xs hover:bg-warm-50/50 ${
        isActive ? 'bg-accent/10 border-l-2 border-accent' : ''
      }`}
    >
      <input
        type="checkbox"
        checked={selected}
        onChange={(e) => { e.stopPropagation(); shared.onToggle(file.path); }}
        onClick={(e) => e.stopPropagation()}
        className="shrink-0"
      />
      <span className={`font-mono font-bold text-2xs w-3 shrink-0 ${charColor(ch)}`}>{ch}</span>
      <span className={`truncate flex-1 ${ch === 'C' ? 'text-status-error font-medium' : 'text-warm-600'}`} title={file.path}>
        {file.path.split('/').pop()}
        {showDir && file.path.includes('/') && (
          <span className="text-warm-400 ml-1 text-2xs">{file.path.substring(0, file.path.lastIndexOf('/'))}</span>
        )}
      </span>
      {ch === 'C' && (
        <ConflictResolveButton
          onResolve={(accept) => shared.onResolve(file.path, accept)}
          onOpen={() => shared.onActivate(file.path)}
        />
      )}
      <button
        onClick={(e) => shared.onContextMenu(e, file)}
        className="shrink-0 opacity-0 group-hover:opacity-100 text-warm-400 hover:text-warm-700 px-1 transition-opacity"
        title={t('svn.fileStatus')}
      >
        ⋯
      </button>
    </div>
  );
});

function DirNode({ node, depth, collapsed, onToggleCollapse, selectedFiles, activeFile, fileProps, onDirContextMenu }: {
  node: DirTree;
  depth: number;
  collapsed: Set<string>;
  onToggleCollapse: (path: string) => void;
  selectedFiles: Set<string>;
  activeFile: string | null;
  fileProps: FileRowShared;
  onDirContextMenu: (e: React.MouseEvent, node: DirTree) => void;
}) {
  const { t } = useI18n();
  const isCollapsed = collapsed.has(node.path);
  const countLabel = node.dirCount > 0
    ? t('svn.dirFileCount').replace('{d}', String(node.dirCount)).replace('{f}', String(node.fileCount))
    : t('svn.fileCount').replace('{f}', String(node.fileCount));
  return (
    <>
      <div
        onClick={() => onToggleCollapse(node.path)}
        onContextMenu={(e) => onDirContextMenu(e, node)}
        style={{ paddingLeft: 12 + depth * 14 }}
        className="flex items-center gap-1 pr-3 py-1.5 cursor-pointer text-xs hover:bg-warm-50/50 select-none"
      >
        {isCollapsed
          ? <ChevronRight className="w-3.5 h-3.5 shrink-0 text-warm-400" />
          : <ChevronDown className="w-3.5 h-3.5 shrink-0 text-warm-400" />}
        <Folder className="w-3.5 h-3.5 shrink-0 text-status-warning" />
        <span className="truncate text-warm-700 font-medium" title={node.path}>{node.name}</span>
        <span className="text-warm-400 text-2xs ml-1 shrink-0">{countLabel}</span>
      </div>
      {!isCollapsed && (
        <>
          {node.dirs.map((d) => (
            <DirNode key={d.path} node={d} depth={depth + 1} collapsed={collapsed} onToggleCollapse={onToggleCollapse} selectedFiles={selectedFiles} activeFile={activeFile} fileProps={fileProps} onDirContextMenu={onDirContextMenu} />
          ))}
          {node.files.map((f) => (
            <FileRow key={f.path} file={f} indent={depth + 1} selected={selectedFiles.has(f.path)} active={activeFile === f.path} shared={fileProps} />
          ))}
        </>
      )}
    </>
  );
}

// ── Changelist sections (IntelliJ-style) ─────────────────────────────────────

interface ClSection {
  key: string;               // stable key; '§'-prefixed in the collapsed set
  label: string;
  files: SvnFile[];
}

// Named changelists first (sorted), then the default bucket, then automatic
// status sections (unversioned '?', locally deleted '!'). `order` (section
// keys the user arranged by dragging headers) overrides that: known keys come
// first in that order, the rest keep the built-in order.
export function partitionSections(files: SvnFile[], pendingNames: string[], order: string[], t: (k: string) => string): ClSection[] {
  const named = new Map<string, SvnFile[]>();
  const def: SvnFile[] = [];
  const unversioned: SvnFile[] = [];
  const missing: SvnFile[] = [];
  for (const f of files) {
    const ch = charOf(f);
    if (f.changelist) {
      const arr = named.get(f.changelist);
      if (arr) arr.push(f); else named.set(f.changelist, [f]);
    } else if (ch === '?') unversioned.push(f);
    else if (ch === '!') missing.push(f);
    else def.push(f);
  }
  // Client-side empty changelists render as droppable empty sections; once a
  // real one with the same name exists, the real one wins.
  for (const name of pendingNames) if (!named.has(name)) named.set(name, []);
  const sections: ClSection[] = Array.from(named.keys()).sort()
    .map((name) => ({ key: `cl:${name}`, label: name, files: named.get(name)! }));
  if (def.length) sections.push({ key: 'default', label: t('svn.changelistDefault'), files: def });
  if (unversioned.length) sections.push({ key: 'unversioned', label: t('svn.changelistUnversioned'), files: unversioned });
  if (missing.length) sections.push({ key: 'missing', label: t('svn.changelistMissing'), files: missing });
  const rank = (s: ClSection) => order.indexOf(s.key);
  return sections.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra === -1 || rb === -1) return (ra === -1 ? 1 : 0) - (rb === -1 ? 1 : 0);
    return ra - rb;
  });
}

// The changed-files list. Memoized: it re-renders only when the list, the
// selection, collapse or drag state change — not on commit-message typing or
// command progress polls in the surrounding view.
const FileListBody = memo(function FileListBody({
  sections, groupByDir, statusLoading, collapsed, onToggleCollapse, selectedFiles, activeFile,
  onSelectMany, dragOverKey, setDragOverKey, onDropSection, onGroupContextMenu, fileProps,
}: {
  sections: ClSection[];
  groupByDir: boolean;
  statusLoading: boolean;
  collapsed: Set<string>;
  onToggleCollapse: (key: string) => void;
  selectedFiles: Set<string>;
  activeFile: string | null;
  onSelectMany: (paths: string[], select: boolean) => void;
  dragOverKey: string | null;
  setDragOverKey: React.Dispatch<React.SetStateAction<string | null>>;
  onDropSection: (e: React.DragEvent, sec: ClSection) => void;
  onGroupContextMenu: (e: React.MouseEvent, label: string, files: SvnFile[], dirPath: string | null, changelist?: string) => void;
  fileProps: FileRowShared;
}) {
  const { t } = useI18n();
  // Trees are rebuilt only when the sections change, not on every selection click.
  const trees = useMemo(
    () => (groupByDir ? new Map(sections.map((sec) => [sec.key, buildDirTree(sec.files)])) : null),
    [sections, groupByDir],
  );
  return (
    <>
      {statusLoading ? (
        <div className="p-6 text-center text-xs text-warm-400">{t('git.loadingFiles')}</div>
      ) : sections.length === 0 ? (
        <div className="p-6 text-center text-xs text-warm-400">{t('svn.noChanges')}</div>
      ) : (
        sections.map((sec) => {
          const secKey = `§${sec.key}`;
          const isCollapsed = collapsed.has(secKey);
          const selCount = sec.files.reduce((n, f) => n + (selectedFiles.has(f.path) ? 1 : 0), 0);
          const allSelected = sec.files.length > 0 && selCount === sec.files.length;
          const tree = trees?.get(sec.key) ?? null;
          const droppable = sec.key !== 'unversioned' && sec.key !== 'missing';
          const isDropTarget = dragOverKey === sec.key;
          return (
            <div key={sec.key}>
              <div
                draggable
                onClick={() => onToggleCollapse(secKey)}
                onContextMenu={(e) => onGroupContextMenu(e, sec.label, sec.files, null, sec.key.startsWith('cl:') ? sec.label : undefined)}
                onDragStart={(e) => { e.dataTransfer.setData(CL_DRAG_TYPE, sec.key); e.dataTransfer.effectAllowed = 'move'; }}
                onDragOver={(e) => {
                  if (!droppable && !e.dataTransfer.types.includes(CL_DRAG_TYPE)) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (dragOverKey !== sec.key) setDragOverKey(sec.key);
                }}
                onDragLeave={() => setDragOverKey((k) => (k === sec.key ? null : k))}
                onDrop={(e) => onDropSection(e, sec)}
                className={`flex items-center gap-1.5 px-3 py-1.5 cursor-pointer text-xs select-none border-y border-warm-200/70 ${
                  isDropTarget ? 'bg-accent/20 ring-1 ring-inset ring-accent' : 'bg-warm-100 hover:bg-warm-200/60'
                }`}
              >
                {isCollapsed
                  ? <ChevronRight className="w-3.5 h-3.5 shrink-0 text-warm-400" />
                  : <ChevronDown className="w-3.5 h-3.5 shrink-0 text-warm-400" />}
                <input
                  type="checkbox"
                  checked={allSelected}
                  ref={(el) => { if (el) el.indeterminate = selCount > 0 && !allSelected; }}
                  onChange={(e) => { e.stopPropagation(); onSelectMany(sec.files.map((f) => f.path), !allSelected); }}
                  onClick={(e) => e.stopPropagation()}
                  className="shrink-0"
                />
                <span className="truncate text-warm-800 font-bold">{sec.label}</span>
                <span className="text-warm-400 text-2xs ml-1 shrink-0">{sec.files.length}</span>
              </div>
              {!isCollapsed && (tree ? (
                <>
                  {tree.dirs.map((d) => (
                    <DirNode key={d.path} node={d} depth={1} collapsed={collapsed} onToggleCollapse={onToggleCollapse} selectedFiles={selectedFiles} activeFile={activeFile} fileProps={fileProps} onDirContextMenu={(e, n) => onGroupContextMenu(e, n.path, collectFiles(n), n.path)} />
                  ))}
                  {tree.files.map((f) => (
                    <FileRow key={f.path} file={f} indent={1} selected={selectedFiles.has(f.path)} active={activeFile === f.path} shared={fileProps} />
                  ))}
                </>
              ) : (
                sec.files.map((f) => (
                  <FileRow key={f.path} file={f} indent={1} showDir selected={selectedFiles.has(f.path)} active={activeFile === f.path} shared={fileProps} />
                ))
              ))}
            </div>
          );
        })
      )}
    </>
  );
});

// ── Modifications view (LOCAL) ───────────────────────────────────────────────

function ModificationsView(props: {
  projectId: string;
  statusFiles: SvnFile[];
  statusLoading: boolean;
  scanning: boolean;
  remoteChecking: boolean;
  onRefresh: () => void;
  onCheckRepository: () => void;
  selectedFiles: Set<string>;
  onToggle: (path: string) => void;
  onSelectMany: (paths: string[], select: boolean) => void;
  activeFile: string | null;
  onActivate: (path: string) => void;
  onContextMenu: (e: React.MouseEvent, file: GitStatusFile) => void;
  onGroupContextMenu: (e: React.MouseEvent, label: string, files: SvnFile[], dirPath: string | null, changelist?: string) => void;
  pendingChangelists: string[];
  onNewEmptyChangelist: () => void;
  onChangelist: (name: string | null, files: string[]) => void;
  onResolve: (path: string, accept: 'working' | 'mine-full' | 'theirs-full') => void;
  workingDiff: string;
  workingDiffLoading: boolean;
  commitMessage: string;
  onCommitMessageChange: (msg: string) => void;
  onCommit: () => void;
  committing: boolean;
  busy: boolean;
  actionFlash: string | null;
  error: string | null;
}) {
  const { t } = useI18n();

  const [groupByDir, setGroupByDir] = useState<boolean>(() => {
    try { return localStorage.getItem('svn.groupByDir') !== 'false'; } catch { return true; }
  });
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);
  const leftPaneRef = useRef<HTMLDivElement>(null);
  const [commitMessageHeight, setCommitMessageHeight] = useState<number>(() =>
    readStoredNumber(
      SVN_COMMIT_MESSAGE_HEIGHT_KEY,
      72,
      SVN_COMMIT_MESSAGE_MIN_HEIGHT,
      SVN_COMMIT_MESSAGE_MAX_HEIGHT,
    ),
  );
  // User-arranged section order (keys), persisted per project.
  const orderKey = `svn.changelistOrder:${props.projectId}`;
  const [sectionOrder, setSectionOrder] = useState<string[]>(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(orderKey) ?? '[]');
      return Array.isArray(stored) ? stored : [];
    } catch { return []; }
  });
  const sections = useMemo(
    () => partitionSections(props.statusFiles, props.pendingChangelists, sectionOrder, t),
    [props.statusFiles, props.pendingChangelists, sectionOrder, t],
  );
  // Drop a dragged section header onto another: move it to that slot and
  // persist the full displayed key order.
  const reorderSections = (source: string, destination: string) => {
    const keys = sections.map((s) => s.key);
    keys.splice(keys.indexOf(source), 1);
    keys.splice(keys.indexOf(destination), 0, source);
    setSectionOrder(keys);
    try { localStorage.setItem(orderKey, JSON.stringify(keys)); } catch { /* ignore */ }
  };
  // Right-click on empty space below the sections → "New changelist…".
  const [emptyMenu, setEmptyMenu] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    try { localStorage.setItem(SVN_COMMIT_MESSAGE_HEIGHT_KEY, String(commitMessageHeight)); } catch { /* ignore */ }
  }, [commitMessageHeight]);

  const toggleGroup = () => setGroupByDir((v) => {
    const next = !v;
    try { localStorage.setItem('svn.groupByDir', String(next)); } catch { /* ignore */ }
    return next;
  });
  const toggleCollapse = useCallback((path: string) => setCollapsed((prev) => {
    const next = new Set(prev);
    if (next.has(path)) next.delete(path); else next.add(path);
    return next;
  }), []);
  // The file list (FileListBody, memoized) gets callbacks that never change
  // identity and read the latest props through this ref — so typing a commit
  // message or a progress poll re-renders this view but not every row.
  const latest = useRef(props);
  latest.current = props;
  const fileProps = useMemo<FileRowShared>(() => ({
    onActivate: (path) => latest.current.onActivate(path),
    onToggle: (path) => latest.current.onToggle(path),
    onContextMenu: (e, file) => latest.current.onContextMenu(e, file),
    onDragStart: (e, file) => {
      const { selectedFiles, statusFiles } = latest.current;
      const paths = selectedFiles.size > 0 && selectedFiles.has(file.path)
        ? statusFiles.filter((f) => selectedFiles.has(f.path)).map((f) => f.path)
        : [file.path];
      e.dataTransfer.setData('text/plain', JSON.stringify(paths));
      e.dataTransfer.effectAllowed = 'move';
    },
    onResolve: (path, accept) => latest.current.onResolve(path, accept),
  }), []);
  const onGroupContextMenu = useCallback<typeof props.onGroupContextMenu>(
    (...args) => latest.current.onGroupContextMenu(...args), []);
  const onSelectMany = useCallback((paths: string[], select: boolean) => latest.current.onSelectMany(paths, select), []);

  // Drop a dragged file set onto a changelist section header. Native `svn
  // changelist` only accepts versioned paths, so unversioned '?' rows are
  // filtered out; the default bucket (name=null) removes membership.
  const dropOnSection = (e: React.DragEvent, sec: ClSection) => {
    e.preventDefault();
    setDragOverKey(null);
    const draggedSection = e.dataTransfer.getData(CL_DRAG_TYPE);
    if (draggedSection) {
      if (draggedSection !== sec.key) reorderSections(draggedSection, sec.key);
      return;
    }
    if (sec.key === 'unversioned' || sec.key === 'missing') return;
    let paths: string[];
    try { paths = JSON.parse(e.dataTransfer.getData('text/plain')); } catch { return; }
    const target = sec.key.startsWith('cl:') ? sec.label : null;
    const byPath = new Map(props.statusFiles.map((f) => [f.path, f]));
    // Files already in the target changelist are skipped: dropping a row back
    // onto its own section would otherwise run a job and a full rescan.
    const files = paths.filter((p) => {
      const f = byPath.get(p);
      return f && charOf(f) !== '?' && (f.changelist ?? null) !== target;
    });
    if (files.length) props.onChangelist(target, files);
  };
  const dropRef = useRef(dropOnSection);
  dropRef.current = dropOnSection;
  const onDropSection = useCallback((e: React.DragEvent, sec: ClSection) => dropRef.current(e, sec), []);

  const handleKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      props.onCommit();
    }
  };

  const commitMessageMaxHeight = useCallback(() => {
    const paneHeight = leftPaneRef.current?.getBoundingClientRect().height;
    if (!paneHeight) return SVN_COMMIT_MESSAGE_MAX_HEIGHT;
    const available = paneHeight - SVN_COMMIT_FILE_LIST_MIN_HEIGHT;
    return clampNumber(available, SVN_COMMIT_MESSAGE_MIN_HEIGHT, SVN_COMMIT_MESSAGE_MAX_HEIGHT);
  }, []);

  const handleCommitMessageResizeStart = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const el = e.currentTarget;
    const startY = e.clientY;
    const startHeight = commitMessageHeight;
    let frameId: number | null = null;
    let pendingClientY: number | null = null;

    const applyHeight = (clientY: number) => {
      const nextHeight = startHeight + (startY - clientY);
      setCommitMessageHeight(clampNumber(
        nextHeight,
        SVN_COMMIT_MESSAGE_MIN_HEIGHT,
        commitMessageMaxHeight(),
      ));
    };

    const flush = () => {
      frameId = null;
      if (pendingClientY === null) return;
      const clientY = pendingClientY;
      pendingClientY = null;
      applyHeight(clientY);
    };

    const onMove = (ev: PointerEvent) => {
      pendingClientY = ev.clientY;
      if (frameId === null) frameId = requestAnimationFrame(flush);
    };

    const onEnd = (ev: PointerEvent) => {
      if (frameId !== null) cancelAnimationFrame(frameId);
      frameId = null;
      if (ev.type === 'pointerup' && pendingClientY !== null) flush();
      pendingClientY = null;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onEnd);
      el.removeEventListener('pointercancel', onEnd);
      try { el.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    };

    el.setPointerCapture(e.pointerId);
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onEnd);
    el.addEventListener('pointercancel', onEnd);
  };

  return (
    <>
      <div className="px-3 py-2 border-b border-warm-100 flex items-center gap-2 shrink-0 flex-wrap">
        <Button size="sm" onClick={props.onRefresh} disabled={props.busy || props.scanning}>
          {props.scanning ? t('svn.checking') : t('svn.refresh')}
        </Button>
        <Button size="sm" onClick={props.onCheckRepository} disabled={props.busy}>
          {props.remoteChecking ? t('svn.checking') : t('svn.checkRepository')}
          <RemoteBadge />
        </Button>
        {props.actionFlash && <span className="text-2xs text-status-success ml-1">{props.actionFlash}</span>}
        {props.error && <span className="text-2xs text-status-error ml-1">{props.error}</span>}
      </div>

      <div className="flex-1 grid grid-cols-2 min-h-0">
        {/* Left: file list + commit area */}
        <div ref={leftPaneRef} className="border-r border-warm-100 flex flex-col min-h-0">
          <div className="px-3 py-2 border-b border-warm-100 flex items-center justify-between shrink-0">
            <span className="text-[11px] font-semibold text-warm-500 uppercase tracking-wider">{t('svn.changed')}</span>
            <div className="flex items-center gap-2">
              <button
                onClick={toggleGroup}
                title={groupByDir ? t('svn.viewFlat') : t('svn.groupByDir')}
                className="text-warm-400 hover:text-warm-700 p-0.5 rounded-md hover:bg-warm-100"
              >
                {groupByDir ? <List className="w-3.5 h-3.5" /> : <FolderTree className="w-3.5 h-3.5" />}
              </button>
              <span className="text-2xs text-warm-400">{props.statusFiles.length}</span>
            </div>
          </div>
          <div
            className="flex-1 overflow-y-auto"
            onContextMenu={(e) => { e.preventDefault(); setEmptyMenu({ x: e.clientX, y: e.clientY }); }}
          >
            <FileListBody
              sections={sections}
              groupByDir={groupByDir}
              statusLoading={props.statusLoading}
              collapsed={collapsed}
              onToggleCollapse={toggleCollapse}
              selectedFiles={props.selectedFiles}
              activeFile={props.activeFile}
              onSelectMany={onSelectMany}
              dragOverKey={dragOverKey}
              setDragOverKey={setDragOverKey}
              onDropSection={onDropSection}
              onGroupContextMenu={onGroupContextMenu}
              fileProps={fileProps}
            />
          </div>
          {emptyMenu && (
            <CursorContextMenu x={emptyMenu.x} y={emptyMenu.y} onClose={() => setEmptyMenu(null)}>
              <button className={ctxMenuItemClass} onClick={props.onNewEmptyChangelist}>{t('svn.newChangelist')}</button>
            </CursorContextMenu>
          )}
          <div className="border-t border-warm-100 shrink-0 bg-theme-bg">
            <div
              role="separator"
              aria-orientation="horizontal"
              aria-label="Resize commit message"
              onPointerDown={handleCommitMessageResizeStart}
              className="h-2 -mt-px cursor-row-resize touch-none flex items-center justify-center group"
            >
              <div className="h-px w-10 bg-warm-300 group-hover:bg-accent transition-colors" />
            </div>
            <div className="p-2 pt-1">
              <textarea
                value={props.commitMessage}
                onChange={(e) => props.onCommitMessageChange(e.target.value)}
                onKeyDown={handleKey}
                placeholder={t('svn.commitMessagePlaceholder')}
                className="block w-full text-xs p-2 border border-warm-200 rounded-md resize-none focus:border-accent focus:ring-1 focus:ring-accent/30 outline-none"
                style={{ height: commitMessageHeight }}
                rows={3}
              />
              <div className="mt-2 flex gap-2">
                <CommitTemplateMenu message={props.commitMessage} onPick={props.onCommitMessageChange} />
                <Button
                  variant="primary"
                  size="sm"
                  onClick={props.onCommit}
                  disabled={props.busy || !props.commitMessage.trim()}
                  className="flex-1"
                >
                  {props.committing
                    ? t('svn.committing')
                    : props.selectedFiles.size > 0
                      ? t('svn.commitSelected').replace('{n}', String(props.selectedFiles.size))
                      : t('svn.commitAll')}
                </Button>
              </div>
            </div>
          </div>
        </div>
        {/* Right: working diff */}
        <div className="min-w-0">
          <CommitDiffViewer diff={props.workingDiff} loading={props.workingDiffLoading} selectedFile={props.activeFile} />
        </div>
      </div>
    </>
  );
}

// ── Log view (SERVER) ─────────────────────────────────────────────────────────

function LogView(props: {
  loaded: boolean;
  entries: GitLogEntry[];
  loading: boolean;
  hasMore: boolean;
  onLoad: () => void;
  onLoadMore: () => void;
  selectedRev: string | null;
  onSelectRev: (rev: string) => void;
  onRevContextMenu: (e: React.MouseEvent, rev: string) => void;
  revFiles: CommitFile[];
  revFilesLoading: boolean;
  selectedFile: string | null;
  onSelectFile: (path: string) => void;
  revDiff: string;
  revDiffLoading: boolean;
  error: string | null;
}) {
  const { t } = useI18n();

  // Nothing is fetched until the user explicitly presses "Load log".
  if (!props.loaded) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-xs text-warm-400 max-w-xs">{t('svn.logEmptyHint')}</p>
        <Button
          variant="primary"
          size="md"
          onClick={props.onLoad}
          disabled={props.loading}
        >
          {props.loading ? t('svn.checking') : t('svn.loadLog')}
          <span className="text-[9px] uppercase tracking-wide px-1 rounded-md bg-white/20">{t('svn.remoteBadge')}</span>
        </Button>
        {props.error && <span className="text-2xs text-status-error">{props.error}</span>}
      </div>
    );
  }

  return (
    <>
      <div className="px-3 py-2 border-b border-warm-100 flex items-center gap-2 shrink-0">
        <Button size="sm" onClick={props.onLoad} disabled={props.loading}>
          {props.loading ? t('svn.checking') : t('svn.refresh')}
        </Button>
        {props.error && <span className="text-2xs text-status-error ml-1">{props.error}</span>}
      </div>
      <div className="flex-1 grid grid-cols-[1fr_1fr] min-h-0">
        {/* Log list */}
        <div className="border-r border-warm-100 flex flex-col min-h-0">
          <div className="px-3 py-2 border-b border-warm-100 shrink-0">
            <span className="text-[11px] font-semibold text-warm-500 uppercase tracking-wider">{t('svn.history')}</span>
          </div>
          <div className="flex-1 overflow-y-auto">
            {props.entries.map((e) => (
              <div
                key={e.hash}
                onClick={() => props.onSelectRev(e.hash)}
                onContextMenu={(ev) => props.onRevContextMenu(ev, e.hash)}
                className={`px-3 py-2 cursor-pointer text-xs border-b border-warm-50 hover:bg-warm-50/50 ${
                  props.selectedRev === e.hash ? 'bg-accent/10 border-l-2 border-accent' : ''
                }`}
              >
                <div className="flex items-center gap-2">
                  <span className="font-mono text-2xs text-warm-400 shrink-0">r{e.hash}</span>
                  <span className="truncate flex-1 text-warm-700" title={e.message}>{e.message.split('\n')[0]}</span>
                </div>
                <div className="mt-0.5 text-2xs text-warm-400 truncate">
                  {e.author}
                  {e.date && <span> · {new Date(e.date).toLocaleString()}</span>}
                </div>
              </div>
            ))}
            {props.hasMore && !props.loading && (
              <button onClick={props.onLoadMore} className="w-full py-2 text-2xs text-warm-500 hover:bg-warm-50">
                + {t('svn.loadMore')}
              </button>
            )}
          </div>
        </div>
        {/* Detail (file list + diff) */}
        <div className="grid grid-rows-[1fr_2fr] min-h-0">
          <div className="border-b border-warm-100 min-h-0">
            <CommitFileList
              files={props.revFiles}
              loading={props.revFilesLoading}
              selectedFile={props.selectedFile}
              onFileClick={props.onSelectFile}
              commitHash={props.selectedRev ?? undefined}
            />
          </div>
          <div className="min-h-0">
            <CommitDiffViewer diff={props.revDiff} loading={props.revDiffLoading} selectedFile={props.selectedFile} />
          </div>
        </div>
      </div>
    </>
  );
}

// ── File row context menu ─────────────────────────────────────────────────────

function FileContextMenu(props: {
  x: number;
  y: number;
  target: SvnCtxTarget;
  allFiles: SvnFile[];
  selected: Set<string>;
  onClose: () => void;
  onAdd: (files: string[]) => void;
  onRevert: (files: string[]) => void;
  onDelete: (files: string[]) => void;
  onResolve: (files: string[], accept: 'working' | 'mine-full' | 'theirs-full' | 'base') => void;
  changelists: string[];
  onChangelist: (name: string | null, files: string[]) => void;
  onNewChangelist: (files: string[]) => void;
  onRenameChangelist: (name: string, files: string[]) => void;
  onDeleteChangelist: (name: string) => void;
  onViewDiff: (path: string) => void;
  onProperties: (path: string) => void;
}) {
  const { t } = useI18n();
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x: props.x, y: props.y });

  // Group target (folder / changelist) = every file under it. File target =
  // the selected set if this row is part of it, otherwise just this row.
  const targets = useMemo(() => {
    if (props.target.kind === 'group') return props.target.files;
    const f = props.target.file;
    if (props.selected.size > 0 && props.selected.has(f.path)) {
      return props.allFiles.filter((x) => props.selected.has(x.path));
    }
    return [f];
  }, [props.target, props.selected, props.allFiles]);

  // Single-file-only actions (view diff, properties). For a group these are
  // hidden, except properties on a folder (dirPath) which svn proplist supports.
  const singleFile = props.target.kind === 'file' ? props.target.file : null;
  const groupLabel = props.target.kind === 'group' ? props.target.label : null;
  const dirPath = props.target.kind === 'group' ? props.target.dirPath : null;
  const clName = props.target.kind === 'group' ? props.target.changelist : undefined;
  const propsPath = singleFile ? (charOf(singleFile) !== '?' ? singleFile.path : null) : dirPath;

  const addable = targets.filter((f) => charOf(f) === '?').map((f) => f.path);
  const revertable = targets.filter((f) => charOf(f) !== '?').map((f) => f.path);
  const deletable = targets.filter((f) => !['?', 'D'].includes(charOf(f))).map((f) => f.path);
  const resolvable = targets.filter((f) => charOf(f) === 'C').map((f) => f.path);
  // Native changelists only take versioned paths — unversioned '?' is excluded.
  const clable = targets.filter((f) => charOf(f) !== '?').map((f) => f.path);
  const inChangelist = targets.filter((f) => f.changelist).map((f) => f.path);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) props.onClose();
    };
    const onScroll = () => props.onClose();
    document.addEventListener('mousedown', onDown);
    document.addEventListener('scroll', onScroll, true);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('scroll', onScroll, true); };
  }, [props]);

  // Clamp into viewport.
  useEffect(() => {
    if (!menuRef.current) return;
    const r = menuRef.current.getBoundingClientRect();
    let { x, y } = { x: props.x, y: props.y };
    if (x + r.width > window.innerWidth) x = window.innerWidth - r.width - 8;
    if (y + r.height > window.innerHeight) y = window.innerHeight - r.height - 8;
    setPos({ x, y });
  }, [props.x, props.y]);

  const count = targets.length;
  const suffix = count > 1 ? ` (${count})` : '';

  const Item = ({ label, onClick, danger }: { label: string; onClick: () => void; danger?: boolean }) => (
    <button
      className={`w-full text-left px-3 py-1.5 text-xs hover:bg-theme-hover transition-colors ${danger ? 'text-status-error' : 'text-theme-text'}`}
      onClick={() => { onClick(); props.onClose(); }}
    >
      {label}
    </button>
  );

  return createPortal(
    <div
      ref={menuRef}
      className="fixed z-tooltip bg-theme-card border border-warm-200 dark:border-warm-700 rounded-lg shadow-elevated py-1 min-w-[200px]"
      style={{ left: pos.x, top: pos.y }}
    >
      {groupLabel !== null && (
        <div className="px-3 py-1.5 border-b border-warm-100 dark:border-warm-700 truncate" title={groupLabel}>
          <span className="text-xs font-semibold text-warm-700">{groupLabel}</span>
          <span className="text-2xs text-warm-400 ml-1">· {targets.length}</span>
        </div>
      )}
      {clName !== undefined && (
        <>
          <Item label={t('svn.renameChangelist')} onClick={() => props.onRenameChangelist(clName, targets.map((f) => f.path))} />
          {targets.length === 0 && (
            <Item label={t('svn.deleteChangelist')} danger onClick={() => props.onDeleteChangelist(clName)} />
          )}
        </>
      )}
      {singleFile && <Item label={t('svn.viewDiff')} onClick={() => props.onViewDiff(singleFile.path)} />}
      {propsPath !== null && (
        <Item label={t('svn.properties')} onClick={() => props.onProperties(propsPath)} />
      )}
      {addable.length > 0 && <Item label={`${t('svn.add')}${suffix}`} onClick={() => props.onAdd(addable)} />}
      {revertable.length > 0 && <Item label={`${t('svn.revert')}${suffix}`} onClick={() => props.onRevert(revertable)} />}
      {deletable.length > 0 && <Item label={`${t('svn.delete')}${suffix}`} danger onClick={() => props.onDelete(deletable)} />}
      {resolvable.length > 0 && (
        <>
          <div className="border-t border-warm-100 dark:border-warm-700 my-1" />
          <div className="px-3 py-1 text-[10px] font-semibold text-warm-400 uppercase tracking-wider">{t('svn.resolve')}</div>
          <Item label={t('svn.resolveWorking')} onClick={() => props.onResolve(resolvable, 'working')} />
          <Item label={t('svn.resolveMine')} onClick={() => props.onResolve(resolvable, 'mine-full')} />
          <Item label={t('svn.resolveTheirs')} onClick={() => props.onResolve(resolvable, 'theirs-full')} />
          <Item label={t('svn.resolveBase')} onClick={() => props.onResolve(resolvable, 'base')} />
        </>
      )}
      {clable.length > 0 && (
        <>
          <div className="border-t border-warm-100 dark:border-warm-700 my-1" />
          <div className="px-3 py-1 text-[10px] font-semibold text-warm-400 uppercase tracking-wider">{t('svn.moveToChangelist')}</div>
          {inChangelist.length > 0 && (
            <Item label={`${t('svn.changelistDefault')}${suffix}`} onClick={() => props.onChangelist(null, inChangelist)} />
          )}
          {props.changelists.filter((name) => name !== clName).map((name) => (
            <Item key={name} label={`${name}${suffix}`} onClick={() => props.onChangelist(name, clable)} />
          ))}
          <Item label={t('svn.newChangelist')} onClick={() => props.onNewChangelist(clable)} />
        </>
      )}
    </div>,
    document.body
  );
}

// ── Revision diff modal (SERVER) ──────────────────────────────────────────────
// mode 'commit'  = the revision's own changes (svn diff -r rev-1:rev)
// mode 'working' = that revision vs the current working copy (svn diff -r rev)

function RevisionDiffModal({ projectId, mode, revision, onClose }: {
  projectId: string;
  mode: 'commit' | 'working';
  revision: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [diff, setDiff] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    const req = mode === 'commit'
      ? svnApi.getSvnCommitDiff(projectId, revision)
      : svnApi.getSvnDiff(projectId, undefined, revision);
    req
      .then((r) => { if (!cancelled) setDiff(r.diff); })
      .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : 'Diff failed'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [projectId, mode, revision]);

  const title = t(mode === 'commit' ? 'svn.revisionChangesTitle' : 'svn.compareWithWorkingTitle')
    .replace('{rev}', revision);

  return (
    <Modal open onClose={onClose} size="4xl">
      <div className="bg-theme-card border border-theme-border rounded-2xl shadow-elevated w-full h-[80vh] flex flex-col overflow-hidden">
        <div className="px-4 py-3 border-b border-warm-100 flex items-center gap-2 shrink-0">
          <span className="text-sm font-semibold text-warm-700 truncate" title={title}>{title}</span>
          <RemoteBadge />
          <div className="flex-1" />
          <button onClick={onClose} className="text-warm-400 hover:text-warm-600 shrink-0"><X size={14} /></button>
        </div>
        <div className="flex-1 min-h-0">
          {error ? (
            <p className="p-4 text-status-error text-xs whitespace-pre-wrap break-all">{error}</p>
          ) : (
            <CommitDiffViewer fileHeaders diff={diff} loading={loading} selectedFile={title} />
          )}
        </div>
      </div>
    </Modal>
  );
}

// ── Properties dialog (LOCAL: `svn proplist -v`) ──────────────────────────────

function PropertiesDialog({ projectId, file, onClose }: {
  projectId: string;
  file: string | null;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [props, setProps] = useState<svnApi.SvnProperty[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null); // property name being edited
  const [draft, setDraft] = useState('');
  const [rawMode, setRawMode] = useState(false); // svn:externals: plain textarea instead of the table editor
  const [saving, setSaving] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setProps(null);
    setError(null);
    svnApi.getSvnProperties(projectId, file ?? undefined)
      .then((r) => { if (!cancelled) setProps(r.properties); })
      .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load properties'); });
    return () => { cancelled = true; };
  }, [projectId, file, reloadKey]);

  const save = async (name: string, value = draft) => {
    setSaving(true);
    setError(null);
    try {
      await svnApi.svnPropset(projectId, name, value, file ?? undefined);
      setEditing(null);
      setReloadKey((k) => k + 1);
    } catch (err) {
      setError(err instanceof ApiError && err.status === 409 ? t('svn.busy') : err instanceof Error ? err.message : 'Failed to save property');
    } finally {
      setSaving(false);
    }
  };

  const target = file ?? t('svn.workingCopyRoot');

  return (
    <Modal open onClose={onClose} size="2xl">
      <div className="bg-theme-card border border-theme-border rounded-2xl shadow-elevated w-full max-h-[80vh] flex flex-col overflow-hidden">
        <div className="px-4 py-3 border-b border-warm-100 flex items-center justify-between shrink-0">
          <span className="text-sm font-semibold text-warm-700 truncate" title={target}>
            {t('svn.propertiesOf').replace('{target}', target)}
          </span>
          <button onClick={onClose} className="text-warm-400 hover:text-warm-600 shrink-0 ml-2"><X size={14} /></button>
        </div>
        <div className="p-4 overflow-y-auto">
          {error && (
            <p className="text-status-error text-xs mb-2 whitespace-pre-wrap break-all">{error}</p>
          )}
          {props === null ? (
            !error && <p className="text-warm-400 text-xs">{t('git.loadingFiles')}</p>
          ) : props.length === 0 ? (
            <p className="text-warm-400 text-xs">{t('svn.noProperties')}</p>
          ) : (
            <div className="space-y-3">
              {props.map((p) => (
                <div key={p.name}>
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-xs font-mono font-semibold text-accent break-all">{p.name}</div>
                    {editing !== p.name && (
                      <button
                        onClick={() => { setEditing(p.name); setDraft(p.value); setRawMode(false); }}
                        className="text-2xs text-warm-400 hover:text-accent shrink-0"
                      >
                        {t('svn.editProperty')}
                      </button>
                    )}
                  </div>
                  {editing === p.name && p.name === 'svn:externals' && !rawMode ? (
                    <SvnExternalsEditor
                      projectId={projectId}
                      value={draft}
                      saving={saving}
                      onCancel={() => setEditing(null)}
                      onSave={(value) => { setDraft(value); save(p.name, value); }}
                      onEditAsText={(value) => { setDraft(value); setRawMode(true); }}
                    />
                  ) : editing === p.name ? (
                    <>
                      <textarea
                        value={draft}
                        onChange={(e) => setDraft(e.target.value)}
                        rows={Math.min(12, Math.max(3, draft.split('\n').length + 1))}
                        spellCheck={false}
                        className="mt-1 w-full text-2xs font-mono text-warm-700 bg-warm-50 dark:bg-warm-800/40 rounded-md p-2 border border-accent/40 focus:outline-none focus:border-accent resize-y"
                      />
                      <div className="mt-1 flex justify-end gap-2">
                        {p.name === 'svn:externals' && (
                          <button
                            onClick={() => setRawMode(false)}
                            className="text-2xs text-warm-400 hover:text-accent mr-auto"
                          >
                            {t('svn.ext.editTable')}
                          </button>
                        )}
                        <Button
                          size="sm"
                          onClick={() => setEditing(null)}
                          disabled={saving}
                        >
                          {t('svn.cancel')}
                        </Button>
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={() => save(p.name)}
                          disabled={saving}
                        >
                          {t('svn.saveProperty')}
                        </Button>
                      </div>
                    </>
                  ) : (
                    <pre className="mt-1 text-2xs font-mono text-warm-600 bg-warm-50 dark:bg-warm-800/40 rounded-md p-2 whitespace-pre-wrap break-all">
                      {p.value || '—'}
                    </pre>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="px-4 py-3 border-t border-warm-100 shrink-0 text-right">
          <Button size="sm" onClick={onClose}>
            {t('svn.close')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
