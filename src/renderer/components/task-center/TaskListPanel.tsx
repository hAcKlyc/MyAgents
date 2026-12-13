import type { ListTarget } from '@/features/task-center/tabContract';
import { useTaskSessionLinks } from './useTaskSessionLinks';
import { compareTasks, filterTasks, matchesProject, type TaskFilter, type TaskSort } from './taskProjection';
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import { navigationDeferred, subscribeNavigationGuard } from '@/utils/closeLayer';
import { useOverlayOwnerActive } from '@/context/OverlayOwnerActiveContext';
import { AlertIcon, ChevronDownIcon, PlusIcon, SlidersIcon } from '@/components/icons';
import { useTranslation } from 'react-i18next';

import {
  taskCenterAvailable,
  taskDelete,
  taskGet,
  taskList,
  taskRerun,
  taskRun,
  taskUpdateStatus,
} from '@/api/taskCenter';
import { track } from '@/analytics';
import CustomSelect, { type SelectOption } from '@/components/CustomSelect';
import ConfirmDialog from '@/components/ConfirmDialog';
import { useToast } from '@/components/Toast';
import { useConfig } from '@/hooks/useConfig';
import { listenWithCleanup } from '@/utils/tauriListen';
import WorkspaceIcon from '@/components/launcher/WorkspaceIcon';
import { isProjectActiveForUser } from '@/config/types';
import { isManagedScheduledJob } from '@/../shared/managedScheduledJob';
import type { Task } from '@/../shared/types/task';
import type { PendingAppRoute } from '@/../shared/appRoute';
import { normalizeWorkspacePathIdentity, workspacePathsEqual } from '@/../shared/workspacePath';
import { LegacyCronOverlay } from './LegacyCronOverlay';
import { TaskDetailOverlay } from './TaskDetailOverlay';
import { TaskListRow } from './views/TaskListRow';
import { SearchPill } from './SearchPill';
import './TaskListPanel.css';
import { extractErrorMessage } from './errors';
import { shouldAddOrphanWorkspacePath } from './taskListPanelWorkspace';

import type { LegacyCronRow } from './views/types';

/** Union of what the right-column list renders — a real Task or a legacy cron. */
type TaskCardLike =
  | { kind: 'task'; task: Task }
  | { kind: 'legacy-cron'; legacy: LegacyCronRow };

interface Props {
  highlightTaskId?: string | null;
  onCreateTask: (workspace?: string) => void;
  onWorkspaceFilter?: (tabId: string, path?: string) => void;
  onLeaveSettings?: () => void;
  workspacePath?: string;
  workspaceId?: string;
  onWorkspace?: (path: string, id: string) => void;
  target?: ListTarget;
  onTargetConsumed?: (tabId: string, generation: number) => void;
  tabId?: string;
  /** Bumped by parent to trigger re-fetch (tab activation, post-dispatch). */
  refreshKey?: unknown;
  /** Intent forwarded from `App.tsx`'s `OPEN_TASK_CENTER` event handler.
   *  `autofocusSearch: true` + a changing `nonce` tells this panel to
   *  programmatically focus the search input so the user can start typing
   *  immediately. Firing the same intent twice in a row (user clicks the
   *  Launcher search icon twice) requires the `nonce` to change — it's
   *  the dependency `useEffect` watches. */
  pendingIntent?: {
    autofocusSearch?: boolean;
    nonce: number;
    consumed?: boolean;
  } | null;
  onSearchIntentConsumed?: (generation: number) => void;
  pendingRoute?: PendingAppRoute | null;
  onRouteConsumed?: (generation: number) => void;
}

const FINISHED_LIST_PAGE_SIZE = 10;
const filters: TaskFilter[] = ['current', 'done', 'archived'];

function RecoveryGroup({ count, scoped, children }: { count: number; scoped: boolean; children: React.ReactNode }) {
  const { t } = useTranslation('task');
  const [expanded, setExpanded] = useState(true);
  return (
    <section className={'task-sheet task-recovery' + (scoped ? '' : ' task-recovery-global')}>
      <button type="button" className="task-recovery-toggle flex w-full items-center gap-2 text-sm font-medium text-[var(--accent-warm)]"
        aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
        <AlertIcon className="size-4" />
        {t('tasks.needsAttention')} <span className="text-xs tabular-nums">{count}</span>
        <ChevronDownIcon className={'ml-auto size-3.5 text-[var(--ink-muted)] ' + (expanded ? '' : '-rotate-90')} />
      </button>
      {expanded && children}
    </section>
  );
}

export function TaskListPanel({
  highlightTaskId, workspacePath, workspaceId, onWorkspaceFilter, onLeaveSettings, onWorkspace, target, tabId, onTargetConsumed,
  refreshKey,
  pendingIntent,
  onSearchIntentConsumed,
  pendingRoute,
  onRouteConsumed,
  onCreateTask,
}: Props) {
  const toast = useToast();
  const ownerActive = useOverlayOwnerActive();
  const covered = useSyncExternalStore(subscribeNavigationGuard, navigationDeferred);
  // A settings panel can open its own newly created task. Only external
  // navigation to the underlying global list must wait for that panel.
  const blocked = !workspacePath && covered;
  const deferredNotice = useRef<string | null>(null);
  const { t } = useTranslation('task');
  const toastRef = useRef(toast);
  useEffect(() => {
    toastRef.current = toast;
  }, [toast]);
  const { projects } = useConfig();
  // Serialize reload() calls. A trailing pending flag catches state changes
  // that arrive while the current read is in flight.
  const reloadInflightRef = useRef(false);
  const reloadPendingRef = useRef(false);

  const [tasks, setTasks] = useState<Task[]>([]);
  const [legacy, setLegacy] = useState<LegacyCronRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');

  // Workspace filter — empty string = "全部" (no filter). Stored by
  // workspace path (same key the Task row uses), resolved to a
  // display name via `projects` in the option list below.
  const [workspaceFilter, setWorkspaceFilter] = useState<string>('');
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [selectedTask, setSelectedTask] = useState<Task | null>(null);
  // When set, `TaskDetailOverlay` opens already in edit mode — used by the
  // card/row "编辑" menu item so the user lands straight on the editor
  // instead of the read-only detail view.
  const [selectedTaskStartEditing, setSelectedTaskStartEditing] = useState(false);
  const [targetCommentId, setTargetCommentId] = useState<string | null>(null);
  const [targetRouteGeneration, setTargetRouteGeneration] = useState<number | null>(null);
  const [routeLoadError, setRouteLoadError] = useState<string | null>(null);
  const [routeRetryNonce, setRouteRetryNonce] = useState(0);
  const [selectedLegacy, setSelectedLegacy] = useState<LegacyCronRow | null>(null);
  const [filter, setFilter] = useState<TaskFilter>('current');
  const [sort, setSort] = useState<TaskSort>('priority');
  const [loadFailed, setLoadFailed] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const focusReturn = useRef<HTMLElement | null>(null);
  const scope = workspacePath ?? workspaceFilter;
  const inWorkspace = useCallback((task: Task) => !workspacePath || (workspaceId
    ? matchesProject(task, { id: workspaceId, path: workspacePath })
    : workspacePathsEqual(task.workspacePath, workspacePath)), [workspaceId, workspacePath]);
  const [finishedVisibleCount, setFinishedVisibleCount] = useState(FINISHED_LIST_PAGE_SIZE);
  // Per-id busy flag so only the affected card/row greys out during an action,
  // instead of locking the whole panel.
  const [pendingIds, setPendingIds] = useState<Set<string>>(() => new Set());
  const [deleteTarget, setDeleteTarget] = useState<Task | null>(null);

  // Keep scroll position on background updates. Category clicks reset even on re-selection.
  useLayoutEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [query, scope, sort]);

  // Refresh relative dates at local midnight without refetching tasks or polling each row.
  const [calendarTick, refreshCalendar] = useReducer((tick: number) => tick + 1, 0);
  useEffect(() => {
    if (!ownerActive || blocked || filter !== 'current') return;
    const midnight = new Date().setHours(24, 0, 0, 0);
    const timer = setTimeout(refreshCalendar, midnight - Date.now());
    return () => clearTimeout(timer);
  }, [ownerActive, blocked, filter, calendarTick]);

  useEffect(() => {
    const params = pendingRoute?.route.name === 'task.comment' ? pendingRoute.route.params : null;
    const taskId = target?.id ?? params?.taskId;
    if (!taskId || !ownerActive) return;
    if (blocked || (!workspacePath && navigationDeferred())) {
      const intent = target ? `task:${target.generation}` : `comment:${pendingRoute?.generation}`;
      if (deferredNotice.current !== intent) {
        deferredNotice.current = intent;
        toastRef.current.info(t('comments.navigationDeferred'));
      }
      return;
    }
    deferredNotice.current = null;
    let cancelled = false;
    const consume = () => {
      if (target) onTargetConsumed?.(tabId ?? '', target.generation);
      else if (pendingRoute) onRouteConsumed?.(pendingRoute.generation);
    };
    setRouteLoadError(null);
    setSelectedTask(current => current?.id === taskId ? current : null);
    setTargetCommentId(null);
    setTargetRouteGeneration(null);
    void taskGet(taskId)
      .then(fresh => {
        if (cancelled || (!workspacePath && navigationDeferred())) return;
        if (!fresh || fresh.deleted || fresh.status === 'deleted' || isManagedScheduledJob(fresh) ||
            !inWorkspace(fresh)) {
          setSelectedTask(null);
          toastRef.current.error(t('comments.taskNotFound'));
          consume();
          return;
        }
        setRouteLoadError(null);
        setSelectedTask(fresh);
        setSelectedTaskStartEditing(false);
        if (target) consume();
        else if (params && pendingRoute) {
          setTargetCommentId(params.commentId);
          setTargetRouteGeneration(pendingRoute.generation);
        }
      })
      .catch(error => {
        if (cancelled) return;
        const message = extractErrorMessage(error);
        setRouteLoadError(message);
        toastRef.current.error(message);
      });
    return () => {
      cancelled = true;
    };
  }, [ownerActive, blocked, workspacePath, onRouteConsumed, pendingRoute, routeRetryNonce, t, target, tabId, onTargetConsumed, inWorkspace]);

  const reload = useCallback(async () => {
    if (reloadInflightRef.current) {
      reloadPendingRef.current = true;
      return;
    }
    reloadInflightRef.current = true;
    reloadPendingRef.current = false;
    try {
      const [nativeList, legacyList] = await Promise.all([
        taskList({}),
        fetchLegacyCronTasks(t('tasks.unnamedLegacyTask')),
      ]);
      if (reloadPendingRef.current) return;
      setLoadFailed(false);
      setTasks(nativeList.filter((task) => !isManagedScheduledJob(task)));
      setLegacy(legacyList);
    } catch (err) {
      console.error('[TaskListPanel] load failed', err);
      setLoadFailed(true);
    } finally {
      setLoading(false);
      reloadInflightRef.current = false;
      if (reloadPendingRef.current) {
        // A status change landed during this run — kick another pass so
        // we don't lose the state that arrived mid-flight.
        reloadPendingRef.current = false;
        void reloadRef.current?.();
      }
    }
  }, [t]);
  // Self-reference so the trailing re-kick above can call the latest
  // closure without adding `reload` to its own dep array.
  const reloadRef = useRef<typeof reload>(reload);
  useEffect(() => {
    reloadRef.current = reload;
  }, [reload]);

  useEffect(() => {
    void reload();
  }, [reload, refreshKey]);

  // Focus the search input when the parent forwards a `{ autofocusSearch:
  // true }` intent. Triggered by the Launcher "我的任务" tab's search
  // icon — it opens this tab and wants the user to start typing without
  // an extra click. `nonce` is the change signal so firing the same
  // intent twice (user clicks search icon again while the tab is open)
  // still re-runs the effect. `requestAnimationFrame` waits for the
  // layout pass that mounts the SearchPill input; focusing on the same
  // tick silently drops when the element isn't yet attached.
  const intentNonce = pendingIntent?.nonce ?? 0;
  const intentAutofocus = pendingIntent?.autofocusSearch ?? false;
  const intentConsumed = pendingIntent?.consumed ?? false;
  useEffect(() => {
    if (!ownerActive || blocked || !intentAutofocus || intentNonce === 0 || intentConsumed) return;
    const raf = requestAnimationFrame(() => {
      if (!searchInputRef.current) return;
      searchInputRef.current.focus();
      onSearchIntentConsumed?.(intentNonce);
    });
    return () => cancelAnimationFrame(raf);
  }, [ownerActive, blocked, intentAutofocus, intentConsumed, intentNonce, onSearchIntentConsumed]);


  // Lifecycle projections are transient, so every Task mutation event refetches
  // the authoritative Task + execution snapshot.
  // and refetch so every open TaskCenter tab stays in sync with the source of
  // truth. Guarded on Tauri because `listen` is a Tauri-only import.
  useEffect(() => {
    if (!taskCenterAvailable()) return;
    const ac = new AbortController();
    for (const event of ['task:updated', 'task:status-changed', 'task:execution-complete', 'task:session-appended', 'task:trigger-checked', 'task:trigger-error', 'cron:execution-state-changed']) {
      void listenWithCleanup(event, () => {
        void reload();
      }, ac.signal);
    }
    void listenWithCleanup<{ taskId?: string }>('task:session-rebound', (event) => {
      void reload();
      if (event.payload?.taskId) {
        toastRef.current.success(t('tasks.sessionRecreated'));
      }
    }, ac.signal);
    return () => ac.abort();
  }, [reload, t]);

  // ── Per-task action handlers. Shared by card and list views via callbacks.
  // Each one toggles `pendingIds[id]` around the RPC so only that one card
  // disables its buttons while the request is in flight.
  const runAction = useCallback(
    async (taskId: string, label: string, fn: () => Promise<unknown>) => {
      setPendingIds((prev) => {
        const next = new Set(prev);
        next.add(taskId);
        return next;
      });
      try {
        await fn();
        // SSE will trigger a reload and refresh the list in-place.
      } catch (e) {
        toastRef.current.error(t('tasks.actionFailed', { action: label, message: String(e) }));
      } finally {
        setPendingIds((prev) => {
          const next = new Set(prev);
          next.delete(taskId);
          return next;
        });
      }
    },
    [t],
  );

  const handleRun = useCallback(
    (task: Task) =>
      runAction(task.id, t('tasks.actions.run'), async () => {
        const result = await taskRun(task.id);
        track('task_run', {
          source: 'desktop',
          run_count: result.attemptOrdinal,
        });
      }),
    [runAction, t],
  );
  const handleStop = useCallback(
    (task: Task) =>
      runAction(task.id, t('tasks.actions.stop'), async () => {
        track('task_stop', { source: 'desktop' });
        await taskUpdateStatus({ id: task.id, status: 'stopped', message: '用户手动中止' });
      }),
    [runAction, t],
  );
  const handleRerun = useCallback(
    (task: Task) =>
      runAction(task.id, t('tasks.actions.rerun'), async () => {
        const result = await taskRerun(task.id);
        track('task_run', {
          source: 'desktop',
          run_count: result.attemptOrdinal,
        });
      }),
    [runAction, t],
  );
  const handleDelete = useCallback(
    (task: Task) => {
      setDeleteTarget(task);
    },
    [],
  );
  const confirmDelete = useCallback(
    () => {
      const task = deleteTarget;
      if (!task || pendingIds.has(task.id)) return;
      void runAction(task.id, t('tasks.actions.delete'), async () => {
        track('task_delete', { source: 'desktop', status: task.status });
        await taskDelete(task.id);
        // Remove immediately without waiting for the shared list refresh.
        setTasks((prev) => prev.filter((x) => x.id !== task.id));
        setDeleteTarget(null);
      });
    },
    [deleteTarget, pendingIds, runAction, t],
  );

  const workspaceByPath = useMemo(() => new Map(projects.filter(p => isProjectActiveForUser(p))
    .map(p => [normalizeWorkspacePathIdentity(p.path), p])), [projects]);
  const workspaceById = useMemo(() => new Map(projects.filter(isProjectActiveForUser)
    .map(project => [project.id, project])), [projects]);
  const getProject = useCallback((task: Task) => {
    const candidate = workspaceById.get(task.workspaceId)
      ?? (task.workspacePath && workspaceByPath.get(normalizeWorkspacePathIdentity(task.workspacePath)));
    return candidate && matchesProject(task, candidate) ? candidate : undefined;
  }, [workspaceByPath, workspaceById]);
  // Use a distinct key for a deleted workspace even when a new one reuses its directory.
  const filterKey = useCallback((task: Task) => {
    const project = getProject(task);
    if (project) return project.path;
    if (!task.workspacePath) return 'missing:' + task.workspaceId;
    return workspaceByPath.has(normalizeWorkspacePathIdentity(task.workspacePath))
      ? 'missing:' + task.workspaceId : normalizeWorkspacePathIdentity(task.workspacePath);
  }, [getProject, workspaceByPath]);
  const selectedWorkspace = scope && workspaceByPath.get(normalizeWorkspacePathIdentity(scope)) || undefined;
  useEffect(() => {
    if (tabId) onWorkspaceFilter?.(tabId, selectedWorkspace?.path);
  }, [onWorkspaceFilter, tabId, selectedWorkspace?.path]);
  const workspaceName = useCallback((task: Task) => {
    const project = getProject(task);
    return project?.displayName || project?.name || task.workspacePath?.split(/[\\/]/).pop() || task.workspaceId || '—';
  }, [getProject]);

  const buckets = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const match = (text?: string) => !!text?.toLowerCase().includes(needle);
    const native = tasks.filter(task => (workspacePath ? inWorkspace(task) : !scope || filterKey(task) === scope) &&
      (!needle || match(task.name) || match(task.description) || task.tags.some(match) || match(workspaceName(task))));
    native.sort((a, b) => compareTasks(a, b, sort, workspaceName));
    const grouped = filterTasks(native);
    const archived = legacy.filter(row => (!scope || workspacePathsEqual(row.workspacePath, scope)) &&
      (!needle || match(row.name) || match(row.workspacePath)));
    const rows = (items: Task[]): TaskCardLike[] => items.map(task => ({ kind: 'task', task }));
    const history = rows(grouped.archived).concat(archived.map(row => ({ kind: 'legacy-cron', legacy: row })));
    if (sort === 'priority') {
      const date = (row: TaskCardLike) => row.kind === 'task' ? row.task.updatedAt : row.legacy.updatedAt;
      history.sort((a, b) => date(b) - date(a));
    }
    return { current: rows(grouped.current), attentionCount: grouped.attention.length, done: rows(grouped.done), archived: history };
  }, [tasks, legacy, query, scope, sort, workspaceName, inWorkspace, workspacePath, filterKey]);

  const clearSearch = useCallback(() => {
    setQuery('');
    setFinishedVisibleCount(FINISHED_LIST_PAGE_SIZE);
    searchInputRef.current?.blur();
  }, []);

  // Options for the workspace filter — only show the workspaces that
  // actually appear in the user's task list, so the dropdown doesn't
  // list every project the app knows about (most of which may have
  // zero tasks). `'' → 全部` is the always-present first entry.
  const workspaceOptions: SelectOption[] = useMemo(() => {
    // Key membership by canonical identity, not raw string. A Task/CronTask
    // workspacePath is stored POSIX-style while a Project.path keeps the native
    // Windows form (backslashes) — comparing them with `Set.has(p.path)` made
    // every project drop out of the filter on Windows, leaving only "(已失效)"
    // orphan rows (#320).
    const taskPathIds = new Set<string>();
    for (const task of tasks) {
      const project = getProject(task);
      if (project) taskPathIds.add(normalizeWorkspacePathIdentity(project.path));
    }
    for (const l of legacy) if (l.workspacePath) taskPathIds.add(normalizeWorkspacePathIdentity(l.workspacePath));
    const opts: SelectOption[] = [{ value: '', label: t('tasks.allWorkspaces') }];
    const coveredIds = new Set<string>();
    const knownProjectIds = new Set(projects.map((p) => normalizeWorkspacePathIdentity(p.path)));
    for (const p of projects) {
      if (!isProjectActiveForUser(p)) continue;
      const id = normalizeWorkspacePathIdentity(p.path);
      if (!taskPathIds.has(id)) continue;
      coveredIds.add(id);
      opts.push({
        value: p.path,
        label: p.displayName || p.name || p.path.split('/').pop() || p.path,
        icon: <WorkspaceIcon icon={p.icon} size={14} />,
      });
    }
    // Include any workspace present in tasks but NOT in `projects` (e.g. the
    // workspace was renamed / removed since the task was created) so users can
    // still filter to orphan tasks rather than being locked out. Dedupe by
    // identity and keep the original path form for the label/value.
    const seenOrphan = new Set<string>();
    const addOrphan = (path: string) => {
      const id = normalizeWorkspacePathIdentity(path);
      if (!shouldAddOrphanWorkspacePath(path, coveredIds, knownProjectIds, seenOrphan)) return;
      seenOrphan.add(id);
      opts.push({
        value: id,
        label: t('tasks.missingWorkspaceLabel', { name: path.split('/').pop() ?? path }),
      });
    };
    for (const task of tasks) {
      if (getProject(task)) continue;
      const key = filterKey(task);
      if (task.workspacePath && !key.startsWith('missing:')) addOrphan(task.workspacePath);
      else if (!seenOrphan.has(key)) {
        seenOrphan.add(key);
        opts.push({ value: key, label: t('tasks.missingWorkspaceLabel', { name: workspaceName(task) }) });
      }
    }
    for (const l of legacy) if (l.workspacePath) addOrphan(l.workspacePath);
    return opts;
  }, [tasks, legacy, projects, t, filterKey, getProject, workspaceName]);

  // Guard against "zombie" filter state: if the user selected a
  // workspace, then every task in that workspace gets deleted, the
  // option vanishes from `workspaceOptions` but `workspaceFilter` would
  // still be set → the bucket memo filters everything out and the
  // panel goes blank with no visible control to clear it (the dropdown
  // itself hides when `workspaceOptions.length <= 2`). Reset the filter
  // back to "全部" whenever its current value is no longer selectable.
  useEffect(() => {
    if (
      workspaceFilter &&
      !workspaceOptions.some((o) => o.value === workspaceFilter)
    ) {
      setWorkspaceFilter('');
      setFinishedVisibleCount(FINISHED_LIST_PAGE_SIZE);
    }
  }, [workspaceFilter, workspaceOptions]);

  const rows = buckets[filter];
  const page = (filter === 'done' || filter === 'archived') && !query.trim() ? rows.slice(0, finishedVisibleCount) : rows;
  // compareTasks puts recoverable tasks first only in the default order.
  const recoveryCount = filter === 'current' && sort === 'priority' ? buckets.attentionCount : 0;
  // Resolve the shortcuts in a single metadata query for the displayed page.
  const sessionIds = [...new Set(page.flatMap(row => row.kind === 'task' ? row.task.sessionIds.slice(-1) : []))].sort();
  const { sessions } = useTaskSessionLinks(sessionIds, refreshKey);
  const sessionPaths = useMemo(() => new Map(sessions.map(s => [s.id, s.agentDir])), [sessions]);
  const create = <button type="button" onClick={() => onCreateTask(selectedWorkspace?.path)}
    className="flex h-8 shrink-0 items-center gap-1 rounded-full bg-[var(--ink)] px-3 text-sm font-medium text-[var(--paper)] hover:opacity-85">
    <PlusIcon className="size-4" />{t('tasks.newTask')}
  </button>;

  const openTaskDetail = (t: Task) => {
    setSelectedTaskStartEditing(false);
    setSelectedTask(t);
  };
  const openTaskForEdit = (t: Task) => {
    setSelectedTaskStartEditing(true);
    setSelectedTask(t);
  };

  const renderRow = (c: TaskCardLike) => {
    if (c.kind === 'task') {
      const t = c.task;
      return (
        <TaskListRow
          key={`t-${t.id}`}
          task={t}
          sessionPath={sessionPaths.get(t.sessionIds.at(-1) ?? '') ?? null}
          scoped={!!workspacePath}
          project={getProject(t)}
          workspaceName={workspaceName(t)}
          onWorkspace={() => { const project = getProject(t); if (project) onWorkspace?.(project.path, project.id); }}
          highlighted={highlightTaskId === t.id}
          busy={pendingIds.has(t.id)}
          onOpen={() => openTaskDetail(t)}
          onEdit={t.executionState || t.status === 'running' || t.status === 'verifying' ? undefined : () => openTaskForEdit(t)}
          onRun={() => handleRun(t)}
          onStop={() => handleStop(t)}
          onRerun={() => handleRerun(t)}
          onDelete={() => handleDelete(t)}
        />
      );
    }
    return (
      <TaskListRow
        key={`l-${c.legacy.id}`}
        legacy={c.legacy} scoped={!!workspacePath}
        onOpen={() => setSelectedLegacy(c.legacy)}
      />
    );
  };

  return (
    <div className="@container/task-panel flex h-full min-w-0 flex-col">
      {!workspacePath && <div className="mb-5 flex items-center gap-3">
        <h1 className="mr-auto shrink-0 text-xl font-semibold text-[var(--ink)]">{t('center.title')}</h1>
        <SearchPill className="task-search" collapsedPx={190} inputRef={searchInputRef} value={query} onChange={value => { setQuery(value); setFinishedVisibleCount(10); }}
          onClear={clearSearch} collapseWhenNarrow placeholder={t('tasks.searchPlaceholder')} />
        {create}
      </div>}
      <div className="mb-5 flex flex-wrap items-center gap-2">
        <div className="mr-auto flex flex-wrap items-center gap-1">
          {filters.map(key => <button key={key} aria-pressed={filter === key} onClick={() => {
            setFilter(key); setFinishedVisibleCount(FINISHED_LIST_PAGE_SIZE);
            if (listRef.current) listRef.current.scrollTop = 0;
          }} className={'flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-sm ' + (filter === key ? 'bg-[var(--paper-inset)] font-medium text-[var(--ink)]' : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]')}>
            {t(`tasks.filters.${key}`)}<span className="text-xs tabular-nums text-[var(--ink-muted)]">{buckets[key].length}</span>
          </button>)}
        </div>
        {workspacePath ? create : <>
          <CustomSelect compact className="task-list-select max-w-44" value={workspaceFilter} options={workspaceOptions}
            onChange={value => { setWorkspaceFilter(value); setFinishedVisibleCount(10); }}
            popoverMinWidth={180} />
          <CustomSelect compact className="task-list-select" triggerIcon={<SlidersIcon className="size-3.5" />} popoverMinWidth={148} value={sort} onChange={value => setSort(value as TaskSort)}
            options={(['priority','next','workspace'] as const).map(value => ({ value, label: t(`tasks.orderBy.${value}`) }))} />
        </>}
      </div>
      <div ref={listRef} tabIndex={-1} className="min-h-0 flex-1 overflow-y-auto pb-5" onClickCapture={event => {
        if (event.target instanceof Element) focusReturn.current = event.target.closest<HTMLElement>('[data-task-row]');
      }}>
        {loadFailed && <button role="alert" className="p-3 text-sm text-[var(--error)]" onClick={() => void reload()}>{t('tasks.loadFailure')} · {t('comments.retryLoad')}</button>}
        {routeLoadError && (pendingRoute || target) && (
          <div
            className="mb-3 flex items-center gap-3 rounded-lg border border-[var(--error)]/30 bg-[var(--error-bg)] px-3 py-2 text-xs text-[var(--error)]"
            role="alert"
          >
            <span className="min-w-0 flex-1">{routeLoadError}</span>
            <button
              type="button"
              className="shrink-0 font-medium underline underline-offset-2"
              onClick={() => setRouteRetryNonce(value => value + 1)}
            >
              {t('comments.retryLoad')}
            </button>
          </div>
        )}
        {loading ? <div className="py-10 text-center text-sm text-[var(--ink-muted)]">{t('common.loading')}</div>
          : !rows.length && !loadFailed ? <div className="py-10 text-center text-sm text-[var(--ink-muted)]">{t(tasks.length || legacy.length ? 'tasks.emptyFilter' : 'tasks.empty')}</div>
          : <>
            {recoveryCount > 0 && (
              <RecoveryGroup key={JSON.stringify([scope, query])} count={recoveryCount} scoped={!!workspacePath}>
                {page.slice(0, recoveryCount).map(renderRow)}
              </RecoveryGroup>
            )}
            {page.length > recoveryCount && (
              <div className="task-sheet">{page.slice(recoveryCount).map(renderRow)}</div>
            )}
            {rows.length > page.length && <button className="w-full p-3 text-xs text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]" onClick={() => setFinishedVisibleCount(n => n + 10)}>{t('tasks.loadMore')}</button>}
          </>}
      </div>
      {deleteTarget && (
        <ConfirmDialog
          title={t('detail.deleteTitle')}
          message={t('detail.deleteMessage', { name: deleteTarget.name })}
          confirmText={t('common.delete')}
          cancelText={t('common.cancel')}
          confirmVariant="danger"
          loading={pendingIds.has(deleteTarget.id)}
          onConfirm={confirmDelete}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
      {selectedTask && (
        <TaskDetailOverlay
          onLeaveSettings={onLeaveSettings}
          key={selectedTask.id}
          task={selectedTask}
          inWorkspace={inWorkspace}
          startEditing={selectedTaskStartEditing}
          onClose={() => {
            setSelectedTask(null);
            requestAnimationFrame(() => (focusReturn.current?.isConnected ? focusReturn.current : listRef.current)?.focus({ preventScroll: true }));
            setSelectedTaskStartEditing(false);
            setTargetCommentId(null);
            if (targetRouteGeneration !== null && pendingRoute?.generation === targetRouteGeneration) onRouteConsumed?.(targetRouteGeneration);
            setTargetRouteGeneration(null);
          }}
          targetCommentId={pendingRoute && (blocked || !ownerActive) ? null : targetCommentId}
          targetGeneration={targetRouteGeneration}
          onTargetCommentReady={found => {
            if (!found) {
              setTargetCommentId(null);
              setTargetRouteGeneration(null);
              toastRef.current.info(t('comments.commentNotFound'));
            }
            if (targetRouteGeneration !== null) onRouteConsumed?.(targetRouteGeneration);
          }}
          onChanged={(next) => {
            void reload();
            if (next === null) {
              setTasks((prev) =>
                prev.filter((x) => x.id !== selectedTask.id),
              );
              setSelectedTask(null);
              setSelectedTaskStartEditing(false);
            } else {
              setTasks((prev) =>
                prev.map((x) => (x.id === next.id ? next : x)),
              );
              setSelectedTask(next);
            }
          }}
        />
      )}

      {selectedLegacy && (
        <LegacyCronOverlay
          legacy={selectedLegacy.raw}
          onClose={() => setSelectedLegacy(null)}
        />
      )}

    </div>
  );
}

/**
 * The backend returns only historical rows without Task authority. Returns
 * `[]` when the Tauri environment is unavailable or the read fails.
 */
async function fetchLegacyCronTasks(unnamedLegacyTaskLabel: string): Promise<LegacyCronRow[]> {
  if (!taskCenterAvailable()) return [];
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const all = (await invoke<Record<string, unknown>[]>(
      'cmd_get_unmigrated_legacy_cron_tasks',
    )) as Array<Record<string, unknown>>;
    return all.map<LegacyCronRow>((t) => {
        const status = (t.status as string | undefined) === 'running' ? 'running' : 'stopped';
        const updatedAt =
          typeof t.updatedAt === 'string'
            ? Date.parse(t.updatedAt)
            : typeof t.createdAt === 'string'
              ? Date.parse(t.createdAt)
              : 0;
        return {
          id: String(t.id ?? ''),
          name: String(t.name ?? t.prompt ?? unnamedLegacyTaskLabel).slice(0, 80),
          status,
          raw: t,
          workspacePath: String(t.workspacePath ?? ''),
          updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
        };
    });
  } catch (err) {
    console.warn('[TaskListPanel] fetchLegacyCronTasks failed', err);
    return [];
  }
}

export default TaskListPanel;
