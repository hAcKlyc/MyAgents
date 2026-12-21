// TaskDetailOverlay — modal covering Task Center with full details of one Task.
// PRD §7.3. Uses the shared OverlayBackdrop + closeLayer Cmd+W integration.

import { useOverlayOwnerActive } from '@/context/OverlayOwnerActiveContext';
import { locateInList } from '@/features/task-center/navigation';
import type { SessionMetadata } from '@/api/sessionClient';
import { resolveEffectiveRuntime } from '@/../shared/types/runtime';
import { CUSTOM_EVENTS } from '@/../shared/constants';
import { dismissTopmost } from '@/utils/closeLayer';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIcon,
  ArchiveIcon,
  HelperIcon,
  SuccessIcon,
  EditIcon,
  PlayIcon,
  UndoIcon,
  ChevronDownIcon,
  RadioIcon,
  SlidersIcon,
  StopIcon,
  TrashIcon,
  CloseIcon,
} from '@/components/icons';
import { TaskNotificationSummary } from './TaskNotificationSummary';
import ConfirmDialog from "@/components/ConfirmDialog";
import OverlayBackdrop from "@/components/OverlayBackdrop";
import {
  type DropdownMenuItem,
  type DropdownMenuSection,
} from "@/components/ui/DropdownMenu";
import { TaskActionMenu } from "./views/TaskItemActions";
import { useCloseLayer } from "@/hooks/useCloseLayer";
import { useConfig } from "@/hooks/useConfig";
import { useToast } from "@/components/Toast";
import { listenWithCleanup } from "@/utils/tauriListen";
import { matchesProject } from "./taskProjection";
import {
  taskArchive,
  taskDelete,
  taskGet,
  taskGetRunStats,
  taskCheckNow,
  taskRerun,
  taskResetCheckpoint,
  taskRun,
  taskRunNow,
  taskTriggerTestTask,
  taskUpdateStatus,
} from "@/api/taskCenter";
import { patchAgentConfig } from "@/config/services/agentConfigService";
import type {
  Task,
  TaskRunStats,
  TaskTriggerTestResponse,
} from "@/../shared/types/task";
import { TASK_PANEL } from "./editors/PanelChrome";
import { TaskStatusBadge } from "./TaskStatusBadge";
import { TaskSessionsList } from "./TaskSessionsList";
import { SummaryCard } from "./SummaryCard";
import { TaskDocBlock } from "./TaskDocBlock";
import { TaskCommentTimeline } from "./TaskCommentTimeline";
import { TaskEditPanel } from "./TaskEditPanel";
import { extractErrorMessage } from "./errors";
import { TriggerErrorDetails } from "./TriggerErrorDetails";

/** Esc-to-close for the overlay's preview mode. The edit panel handles its
 *  own Esc (with dirty-guard) via PanelChrome.usePanelKeys, so this wires
 *  itself off when `editing` is true to avoid two handlers firing on the
 *  same keypress. */
function useOverlayEsc(active: boolean) {
  useEffect(() => {
    if (!active) return;
    const handler = (e: KeyboardEvent) => {
      if (isImeComposingEvent(e)) return;
      if (e.key === "Escape" && !e.defaultPrevented && dismissTopmost()) { e.preventDefault(); e.stopImmediatePropagation(); }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [active]);
}

// Above workspace settings (200), below edit shortcuts (207) and create (210).
const OVERLAY_Z = 205;

interface Props {
  task: Task;
  inWorkspace?: (task: Task) => boolean;
  /** When true, the overlay opens directly in edit mode — used by the
   *  row "编辑" menu item. */
  startEditing?: boolean;
  /** Deep links can open the panel around one exact comment. */
  targetCommentId?: string | null;
  targetGeneration?: number | null;
  onTargetCommentReady?: (found: boolean) => void;
  onLeaveSettings?: () => void;
  onClose: () => void;
  onChanged?: (next: Task | null) => void;
}

export function TaskDetailOverlay({
  task: initial,
  inWorkspace,
  startEditing = false,
  targetCommentId = null,
  targetGeneration,
  onTargetCommentReady,
  onClose, onLeaveSettings,
  onChanged,
}: Props) {
  const { t } = useTranslation("task");
  const [task, setTask] = useState<Task>(initial);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [editing, setEditing] = useState(startEditing);
  const [showMobileProperties, setShowMobileProperties] = useState(false);
  const [availableSessions, setAvailableSessions] = useState(() => new Set<string>());
  const [latest, setLatest] = useState<SessionMetadata | null>(null);
  const closeEditor = useRef<(() => void) | null>(null);
  const [wide, setWide] = useState(() => window.innerWidth >= 980);
  useEffect(() => {
    const resize = () => {
      setWide(window.innerWidth >= 980);
      if (window.innerWidth >= 980) setShowMobileProperties(false);
    };
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  const [runStats, setRunStats] = useState<TaskRunStats | null>(null);
  const [showSyncConfirm, setShowSyncConfirm] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [showResetCheckpointConfirm, setShowResetCheckpointConfirm] =
    useState(false);
  const [showRunNowConfirm, setShowRunNowConfirm] = useState(false);
  const runNowSubmitting = useRef(false);
  const [triggerAction, setTriggerAction] = useState<
    "test" | "check" | "reset" | null
  >(null);
  const [triggerTestResult, setTriggerTestResult] =
    useState<TaskTriggerTestResponse | null>(null);
  // Bumped on every external task change so child blocks (TaskDocBlock) can
  // reload their document contents without us having to lift the content up.
  const [reloadToken, setReloadToken] = useState(0);

  const toast = useToast();
  const { config, projects } = useConfig();
  const workspace = useMemo(
    () => projects.find(project => matchesProject(task, project)) ?? null,
    [projects, task],
  );
  const agentId = workspace?.agentId ?? null;
  const agentLabel = useMemo(() => {
    if (!agentId) return workspace?.displayName ?? workspace?.name ?? null;
    return (
      config.agents?.find((agent) => agent.id === agentId)?.name ??
      workspace?.displayName ??
      workspace?.name ??
      null
    );
  }, [agentId, config.agents, workspace?.displayName, workspace?.name]);

  // Guard every async setState call so a late-returning sync / refetch
  // can't hit an already-unmounted overlay. The toast / onChanged callback
  // paths are fine (they're called by the parent or the toast portal),
  // but local setBusy / setSyncing / setTask need protection.
  const isMountedRef = useRef(true);
  const taskFetchGenerationRef = useRef(0);
  const triggerActionGenerationRef = useRef(0);
  const deleteGenerationRef = useRef(0);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // A local edit or external update may move this task to another Agent.
  const closePanel = useRef(onClose);
  closePanel.current = onClose;
  const [editConflict, setEditConflict] = useState(false);
  const applySnapshot = useCallback((next: Task, savedLocally = false) => {
    if (!isMountedRef.current) return false;
    if (next.deleted || next.status === 'deleted' || (inWorkspace && !inWorkspace(next))) {
      if (editing && !savedLocally) setEditConflict(true);
      else closePanel.current();
      return false;
    }
    setEditConflict(false);
    setTask(next);
    return true;
  }, [inWorkspace, editing]);

  const fetchLatestTask = useCallback(async () => {
    const generation = ++taskFetchGenerationRef.current;
    const fresh = await taskGet(task.id);
    if (
      !fresh ||
      !isMountedRef.current ||
      generation !== taskFetchGenerationRef.current
    ) {
      return null;
    }
    return applySnapshot(fresh) ? fresh : null;
  }, [task.id, applySnapshot]);

  useCloseLayer(() => {
    if (!wide && showMobileProperties) setShowMobileProperties(false);
    else onClose();
    return true;
  }, OVERLAY_Z);

  // Esc closes the overlay in preview mode. In edit mode, TaskEditPanel
  // owns Esc so it can run its dirty-guard before unwinding to preview;
  // we deactivate the overlay-level Esc to keep them from competing.
  const ownerActive = useOverlayOwnerActive();
  useOverlayEsc(ownerActive && !editing);

  // Load run stats alongside the fresh task — re-fired on reloadToken so
  // external transitions (scheduler tick) re-aggregate executionCount.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const stats = await taskGetRunStats(task.id);
        if (!cancelled) setRunStats(stats);
      } catch {
        /* silent — stats are best-effort */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [task.id, reloadToken]);

  // Sync per-task execution overrides back to the owning Agent's default
  // config. Mirrors CronTaskDetailPanel.handleSyncToAgent, but scoped to
  // `task.model` / `task.permissionMode` rather than a session snapshot
  // (Task Center does not carry a session-level snapshot).
  //
  // Button is hidden when there's nothing meaningful to sync: auto is the
  // Agent default, so `permissionMode === 'auto'` with no model override
  // produces a no-op patch that only confuses the user.
  const hasMeaningfulOverride =
    !!task.model || (!!task.permissionMode && task.permissionMode !== "auto");
  const agent = config.agents?.find(item => item.id === agentId);
  const runtime = agent && resolveEffectiveRuntime(agent.runtime, agent.runtimePreference,
    agent.runtimeConfig?.source, agent.providerId, undefined, config.defaultIntegratedRuntime);
  // This action only patches the model and permission fields. Never switch
  // providers or write an external Runtime's model into the integrated slot.
  const canSyncToAgent = !!agent && hasMeaningfulOverride &&
    (!task.providerId || task.providerId === agent.providerId) &&
    (!task.runtime || task.runtime === runtime) &&
    (!task.model || runtime === 'builtin' || runtime === 'dsh');
  const isDangerousSync = task.permissionMode === "fullAgency";

  const doSyncToAgent = useCallback(async () => {
    if (!agentId || !canSyncToAgent) return;
    setSyncing(true);
    try {
      const patch: { model?: string; permissionMode?: string } = {};
      if (task.model) patch.model = task.model;
      if (task.permissionMode) patch.permissionMode = task.permissionMode;
      const updated = await patchAgentConfig(agentId, patch);
      if (!updated) throw new Error(t('edit.conflict'));
      if (!isMountedRef.current) return;
      toast.success(t("detail.syncSuccess"));
      setShowSyncConfirm(false);
    } catch (e) {
      if (!isMountedRef.current) return;
      toast.error(t("detail.syncFailed", { message: extractErrorMessage(e) }));
    } finally {
      if (isMountedRef.current) setSyncing(false);
    }
  }, [agentId, canSyncToAgent, task.model, task.permissionMode, toast, t]);

  // Refetch on mount so we show the latest statusHistory (in case UI was out of sync).
  useEffect(() => {
    void (async () => {
      try {
        await fetchLatestTask();
      } catch {
        /* silent — use `initial` */
      }
    })();
  }, [fetchLatestTask]);

  // Live-update on external transitions (CLI / scheduler / other window).
  // Listen to both `task:status-changed` (state transitions) and
  // `task:session-appended` (new runs linked to this task) — the latter is
  // critical for the "任务执行" section to show runs that fire while the
  // overlay is open.
  useEffect(() => {
    const ac = new AbortController();
    const reloadIfMatches = async (taskId: string | undefined) => {
      if (ac.signal.aborted || !isMountedRef.current) return;
      if (taskId !== task.id) return;
      try {
        const fresh = await fetchLatestTask();
        if (ac.signal.aborted || !isMountedRef.current) return;
        if (fresh) {
          setReloadToken((n) => n + 1);
        }
      } catch {
        /* silent */
      }
    };
    for (const evt of [
      "task:status-changed",
      "task:updated",
      "task:session-appended",
      "task:session-rebound",
      "task:trigger-checked",
      "task:trigger-error",
      "task:execution-complete",
      "cron:execution-state-changed",
    ]) {
      void listenWithCleanup<{ taskId?: string }>(
        evt,
        (e) => {
          void reloadIfMatches(e.payload?.taskId);
        },
        ac.signal,
      );
    }
    return () => ac.abort();
  }, [fetchLatestTask, task.id]);

  const runStatus = useCallback(
    async (next: Task["status"]) => {
      setBusy(true);
      setErr(null);
      try {
        const updated = await taskUpdateStatus({ id: task.id, status: next });
        if (applySnapshot(updated)) onChanged?.(updated);
      } catch (e) {
        if (!isMountedRef.current) return;
        setErr(extractErrorMessage(e));
      } finally {
        if (isMountedRef.current) setBusy(false);
      }
    },
    [task.id, onChanged, applySnapshot],
  );

  const canRunNow = task.executor === "agent" && !busy && !triggerAction && !task.executionState
    && !task.triggerState?.pendingActivation
    && ["running", "stopped"].includes(task.status)
    && task.dispatchOrigin !== "attached-session";
  const dispatchRunNow = async () => {
    if (!canRunNow || runNowSubmitting.current) return;
    runNowSubmitting.current = true;
    setBusy(true);
    setErr(null);
    try {
      await taskRunNow(task.id);
      if (!isMountedRef.current) return;
      setShowRunNowConfirm(false);
      const fresh = await fetchLatestTask();
      if (fresh) onChanged?.(fresh);
    } catch (error) {
      if (isMountedRef.current) {
        setShowRunNowConfirm(false);
        setErr(extractErrorMessage(error));
      }
    } finally {
      runNowSubmitting.current = false;
      if (isMountedRef.current) setBusy(false);
    }
  };

  const dispatchRun = useCallback(async () => {
    setBusy(true);
    setErr(null);
    try {
      await taskRun(task.id);
      // The Rust endpoint transitions us to `running` via update_status; our
      // SSE listener upstairs handles the refresh, but also refetch here so
      // the overlay updates instantly.
      const fresh = await fetchLatestTask();
      if (fresh) {
        onChanged?.(fresh);
      }
    } catch (e) {
      setErr(extractErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }, [task.id, onChanged, fetchLatestTask]);

  const dispatchRerun = useCallback(async () => {
    setBusy(true);
    setErr(null);
    try {
      await taskRerun(task.id);
      const fresh = await fetchLatestTask();
      if (fresh) {
        onChanged?.(fresh);
      }
    } catch (e) {
      setErr(extractErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }, [task.id, onChanged, fetchLatestTask]);

  const doArchive = useCallback(async () => {
    setBusy(true);
    setErr(null);
    try {
      const updated = await taskArchive(task.id);
      if (applySnapshot(updated)) onChanged?.(updated);
    } catch (e) {
      setErr(extractErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }, [task.id, onChanged, applySnapshot]);

  const runTriggerAction = useCallback(
    async (action: "test" | "check" | "reset") => {
      if (busy || task.executionState || triggerAction) return;
      const generation = ++triggerActionGenerationRef.current;
      setTriggerAction(action);
      setErr(null);
      if (action !== "test") setTriggerTestResult(null);
      try {
        if (action === "test") {
          const result = await taskTriggerTestTask(task.id);
          if (
            isMountedRef.current &&
            generation === triggerActionGenerationRef.current
          ) {
            setTriggerTestResult(result);
          }
        } else if (action === "check") {
          const result = await taskCheckNow(task.id);
          if (
            !isMountedRef.current ||
            generation !== triggerActionGenerationRef.current
          )
            return;
          if (result.outcome === "error") {
            setErr(result.state.lastError?.message ?? t("common.unknownError"));
          }
        } else {
          await taskResetCheckpoint(task.id);
          if (
            !isMountedRef.current ||
            generation !== triggerActionGenerationRef.current
          )
            return;
          setShowResetCheckpointConfirm(false);
        }
        if (action !== "test") {
          if (
            !isMountedRef.current ||
            generation !== triggerActionGenerationRef.current
          )
            return;
          const fresh = await fetchLatestTask();
          if (
            fresh &&
            isMountedRef.current &&
            generation === triggerActionGenerationRef.current
          ) {
            onChanged?.(fresh);
            setReloadToken((value) => value + 1);
          }
        }
      } catch (error) {
        if (
          isMountedRef.current &&
          generation === triggerActionGenerationRef.current
        ) {
          setErr(extractErrorMessage(error));
        }
      } finally {
        if (
          isMountedRef.current &&
          generation === triggerActionGenerationRef.current
        ) {
          setTriggerAction(null);
        }
      }
    },
    [busy, fetchLatestTask, onChanged, task.id, task.executionState, t, triggerAction],
  );

  // OverflowMenu's 删除 entry opens a <ConfirmDialog> (matching the
  // sync-to-agent flow); `doDelete` is the confirmed path. Replaces the
  // prior `window.confirm` which rendered as an OS-native modal that
  // bypassed the overlay's Cmd+W closeLayer stack and ignored the
  // app's design tokens.
  const doDelete = useCallback(async () => {
    const generation = ++deleteGenerationRef.current;
    setBusy(true);
    setErr(null);
    try {
      await taskDelete(task.id);
      if (!isMountedRef.current || generation !== deleteGenerationRef.current)
        return;
      setShowDeleteConfirm(false);
      onChanged?.(null);
      onClose();
    } catch (e) {
      if (!isMountedRef.current || generation !== deleteGenerationRef.current)
        return;
      setErr(extractErrorMessage(e));
      setBusy(false);
    }
  }, [task.id, onChanged, onClose]);

  const enterEdit = useCallback(() => {
    setErr(null);
    setShowMobileProperties(false);
    setEditing(true);
  }, []);

  const onEditSaved = useCallback(
    (next: Task) => {
      if (!applySnapshot(next, true)) return;
      onChanged?.(next);
      setEditing(false);
      void fetchLatestTask().catch(error => setErr(extractErrorMessage(error)));
      // Docs don't move here, but bump so dependent blocks re-render cleanly.
      setReloadToken((n) => n + 1);
    },
    [onChanged, fetchLatestTask, applySnapshot],
  );

  const onEditCancel = useCallback(() => {
    if (editConflict) closePanel.current();
    else setEditing(false);
  }, [editConflict]);

  return (
    <>
      {showSyncConfirm && (
        <ConfirmDialog
          title={
            isDangerousSync
              ? t("detail.syncDangerTitle")
              : t("detail.syncTitle")
          }
          message={
            isDangerousSync
              ? t("detail.syncDangerMessage")
              : t("detail.syncMessage")
          }
          confirmText={
            isDangerousSync
              ? t("detail.syncDangerConfirm")
              : t("detail.syncConfirm")
          }
          cancelText={t("common.cancel")}
          confirmVariant={isDangerousSync ? "danger" : undefined}
          loading={syncing}
          onConfirm={() => void doSyncToAgent()}
          onCancel={() => setShowSyncConfirm(false)}
        />
      )}
      {showRunNowConfirm && (
        <ConfirmDialog
          title={t("detail.runNowConfirmTitle")}
          message={t("detail.runNowConfirmMessage", { name: task.name })}
          confirmText={t("detail.executeNow")}
          cancelText={t("common.cancel")}
          loading={busy}
          onConfirm={() => void dispatchRunNow()}
          onCancel={() => setShowRunNowConfirm(false)}
        />
      )}
      {showDeleteConfirm && (
        <ConfirmDialog
          title={t("detail.deleteTitle")}
          message={t("detail.deleteMessage", { name: task.name })}
          confirmText={t("common.delete")}
          cancelText={t("common.cancel")}
          confirmVariant="danger"
          loading={busy}
          onConfirm={() => void doDelete()}
          onCancel={() => setShowDeleteConfirm(false)}
        />
      )}
      {showResetCheckpointConfirm && (
        <ConfirmDialog
          title={t("trigger.resetTitle")}
          message={t("trigger.resetMessage")}
          confirmText={t("trigger.resetConfirm")}
          cancelText={t("common.cancel")}
          loading={triggerAction === "reset"}
          onConfirm={() => void runTriggerAction("reset")}
          onCancel={() => setShowResetCheckpointConfirm(false)}
        />
      )}
      <OverlayBackdrop onClose={editing ? () => closeEditor.current?.() : onClose} className="z-[205]" portal>
        <div
          role="dialog"
          aria-modal="true"
          onClick={(e) => e.stopPropagation()}
          className={TASK_PANEL}
          aria-label={t(editing ? "edit.title" : "detail.drawerLabel")}
        >
          {/* Keep the timeline, composer and both scroll offsets mounted. */}
          <div
            inert={editing}
            className={editing ? "invisible absolute inset-0 flex flex-col" : "flex min-h-0 flex-1 flex-col"}
          >
            <header className="flex min-h-[66px] shrink-0 items-center gap-2 max-sm:flex-wrap border-b border-[var(--line-subtle)] px-7 py-3 max-sm:px-4">
              <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden max-sm:basis-full">
                <h2
                  className="min-w-0 truncate text-lg font-semibold leading-7 text-[var(--ink)]"
                  title={task.name}
                >
                  {task.name}
                </h2>
                <TaskStatusBadge status={task.status} executionState={task.executionState} />
              </div>
              {task.automation?.pending ? (
                <span className="text-xs text-[var(--ink-muted)]">
                  {t('tasks.pending')} {task.automation.pending.targetAt ? new Date(task.automation.pending.targetAt).toLocaleString() : ''}
                </span>
              ) : task.automation?.lastDecision ? (
                <span className="text-xs text-[var(--ink-muted)]" title={task.automation.progress}>
                  {t(task.automation.lastDecision === 'rescheduled' ? 'tasks.rescheduled' : task.automation.lastDecision === 'exited' ? 'tasks.exited' : 'tasks.notApplied')}
                </span>
              ) : null}
              {!wide && (
                <button
                  type="button"
                  onClick={() => setShowMobileProperties((value) => !value)}
                  aria-expanded={showMobileProperties}
                  className="flex shrink-0 items-center gap-1 rounded-lg max-sm:mr-auto p-1.5 text-sm text-[var(--ink-muted)] hover:bg-[var(--paper-inset)]"
                  title={t("detail.properties")}
                  aria-label={t("detail.properties")}
                >
                  <SlidersIcon className="h-4 w-4" />
                </button>
              )}
              {task.status === "todo" && (
                <ActionBtn
                  variant="primary"
                  icon={<PlayIcon className="h-3.5 w-3.5" />}
                  label={t("tasks.enablePlan")}
                  disabled={busy}
                  onClick={dispatchRun}
                />
              )}
              {(task.status === "running" ||
                task.status === "verifying" ||
                task.executionState === "running" ||
                task.executionState === "checking" ||
                task.executionState === "stop_failed") &&
                task.executionState !== "stopping" && (
                  <ActionBtn
                    icon={<StopIcon className="h-3.5 w-3.5" />}
                    label={task.executionState === "stop_failed" ? t("detail.retryStop") : t("detail.stop")}
                    variant="danger"
                    disabled={busy}
                    onClick={() => runStatus("stopped")}
                  />
                )}
              {(task.status === "blocked" ||
                task.status === "stopped" ||
                task.status === "done" ||
                task.status === "archived") &&
                task.dispatchOrigin !== "attached-session" &&
                !task.executionState && (
                  <ActionBtn
                    variant="primary"
                    icon={<UndoIcon className="h-3.5 w-3.5" />}
                    label={t("detail.rerun")}
                    disabled={busy}
                    onClick={dispatchRerun}
                  />
                )}
              <OverflowMenu
                status={task.status}
                busy={busy || !!triggerAction}
                syncing={syncing}
                canSyncToAgent={canSyncToAgent}
                canRunNow={canRunNow}
                onRunNow={() => setShowRunNowConfirm(true)}
                onEdit={enterEdit}
                onMarkDone={() => runStatus("done")}
                onArchive={doArchive}
                onSyncToAgent={() => setShowSyncConfirm(true)}
                onDelete={task.executionState ? undefined : () => setShowDeleteConfirm(true)}
              />
              <button
                type="button"
                onClick={onClose}
                className="shrink-0 rounded-[var(--radius-md)] p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
                title={t("detail.closeTitle")}
                aria-label={t("detail.closeTitle")}
              >
                <CloseIcon className="h-4 w-4" />
              </button>
            </header>

            {err && (
              <div className="shrink-0 border-b border-[var(--error)]/30 bg-[var(--error-bg)] px-7 py-2 text-xs text-[var(--error)]">
                {err}
              </div>
            )}

            <div className="relative flex min-h-0 flex-1">
              <main inert={!wide && showMobileProperties} className="flex min-w-0 flex-1 overflow-hidden">
                <TaskCommentTimeline
                  availableSessions={availableSessions}
                  task={task}
                  targetCommentId={targetCommentId}
                  targetGeneration={targetGeneration}
                  onTargetReady={(found) => {
                    if (found) setShowMobileProperties(false);
                    onTargetCommentReady?.(found);
                  }}
                  agentLabel={agentLabel}
                >
                  {task.externalSource?.type === "space-issue" && (
                    <div className="mb-2">
                      <span className="inline-flex rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs text-[var(--ink-muted)]">
                        Space Issue · {task.externalSource.issueId}
                      </span>
                    </div>
                  )}
                  {task.sourceRecordId && (
                    <button
                      className="mb-3 text-xs text-[var(--accent)] hover:underline"
                      onClick={() => {
                        if (locateInList("records", task.sourceRecordId!)) {
                          onClose();
                          onLeaveSettings?.();
                        } else setErr(t("records.closedTabs"));
                      }}
                    >
                      {t("records.sourceNote")}
                    </button>
                  )}
                  {task.description && (
                    <p className="mb-4 max-w-[80ch] text-sm leading-6 text-[var(--ink-muted)]">
                      {task.description}
                    </p>
                  )}
                  <TaskDocBlock
                    task={task}
                    doc="task"
                    emptyHint={t("detail.taskDocEmpty")}
                    collapsible={false}
                    reloadKey={reloadToken}
                    onError={setErr}
                  />
                </TaskCommentTimeline>
              </main>

              {!wide && showMobileProperties && (
                <div
                  className="absolute inset-0 z-10 bg-black/10"
                  onMouseDown={() => setShowMobileProperties(false)}
                />
              )}
              <aside
                hidden={!wide && !showMobileProperties}
                className={
                  "shrink-0 overflow-y-auto border-l border-[var(--line-subtle)] px-5 py-5 " +
                  (wide
                    ? "w-[320px] bg-[var(--paper)]"
                    : "absolute inset-y-0 right-0 z-20 w-[min(380px,88vw)] bg-[var(--paper-elevated)] shadow-xl")
                }
              >
                {!wide && (
                  <div className="mb-5 flex items-center justify-between">
                    <h3 className="text-sm font-semibold">{t("detail.properties")}</h3>
                    <button
                      type="button"
                      onClick={() => setShowMobileProperties(false)}
                      aria-label={t("common.close")}
                    >
                      <CloseIcon className="size-4" />
                    </button>
                  </div>
                )}
                <SummaryCard
                  task={task}
                  stats={runStats}
                  onOpenLatest={
                    latest && latest.id === task.lastExecution?.sessionId
                      ? () => {
                          window.dispatchEvent(
                            new CustomEvent(CUSTOM_EVENTS.OPEN_SESSION_IN_NEW_TAB, {
                              detail: {
                                sessionId: latest.id,
                                workspacePath: latest.agentDir,
                                historyEntrySource: "task_run_history",
                              },
                            }),
                          );
                        }
                      : undefined
                  }
                  trigger={
                    task.trigger?.detector.type === "command" && (
                      <TriggerRuntimeSection
                        task={task}
                        action={triggerAction}
                        testResult={triggerTestResult}
                        onTest={() => void runTriggerAction("test")}
                        onCheck={() => void runTriggerAction("check")}
                        busy={busy}
                        onRun={canRunNow ? () => setShowRunNowConfirm(true) : undefined}
                        onReset={() => setShowResetCheckpointConfirm(true)}
                      />
                    )
                  }
                />
                <hr className="my-4 border-[var(--line-subtle)]" />
                <TaskNotificationSummary
                  task={task}
                  onChanged={() => {
                    void fetchLatestTask().catch((error) => setErr(String(error)));
                  }}
                />
                <hr className="my-4 border-[var(--line-subtle)]" />
                <TaskSessionsList
                  task={task}
                  onAvailableSessions={setAvailableSessions}
                  onLatestResolved={setLatest}
                />
              </aside>
            </div>
          </div>
          {editing && (
            <TaskEditPanel
              task={task}
              conflict={editConflict}
              closeRef={closeEditor}
              refreshTask={fetchLatestTask}
              onSaved={onEditSaved}
              onCancel={onEditCancel}
            />
          )}
        </div>
      </OverlayBackdrop>
    </>
  );
}

/** OverflowMenu — "⋯" button with all secondary actions (编辑、标记完成,
 *  归档, 同步到 Agent, 删除). Wraps the shared `DropdownMenu` primitive
 *  with task-specific section layout: secondary actions first, delete
 *  separated in its own danger group. */
function OverflowMenu({
  status,
  busy,
  syncing,
  canSyncToAgent,
  canRunNow,
  onRunNow,
  onEdit,
  onMarkDone,
  onArchive,
  onSyncToAgent,
  onDelete,
}: {
  status: Task["status"];
  busy: boolean;
  syncing: boolean;
  canSyncToAgent: boolean;
  canRunNow: boolean;
  onRunNow: () => void;
  onEdit: () => void;
  onMarkDone: () => void;
  onArchive: () => void;
  onSyncToAgent: () => void;
  onDelete?: () => void;
}) {
  const { t } = useTranslation("task");
  const canMarkDone = status === "verifying";
  const canArchive = status === "done";

  const secondary: DropdownMenuItem[] = [
    {
      icon: <PlayIcon className="h-3.5 w-3.5" />,
      label: t("detail.executeNow"),
      onClick: onRunNow,
      disabled: !canRunNow,
    },
    {
      icon: <EditIcon className="h-3.5 w-3.5" />,
      label: t("detail.edit"),
      onClick: onEdit,
    },
  ];
  if (canMarkDone) {
    secondary.push({
      icon: <SuccessIcon className="h-3.5 w-3.5" />,
      label: t("detail.markDone"),
      onClick: onMarkDone,
    });
  }
  if (canArchive) {
    secondary.push({
      icon: <ArchiveIcon className="h-3.5 w-3.5" />,
      label: t("detail.archive"),
      onClick: onArchive,
    });
  }
  if (canSyncToAgent) {
    secondary.push({
      icon: <HelperIcon className="h-3.5 w-3.5" />,
      label: syncing ? t("detail.syncing") : t("detail.syncToAgent"),
      title: t("detail.syncToAgentTitle"),
      onClick: onSyncToAgent,
      disabled: syncing,
    });
  }

  const destructive: DropdownMenuItem[] = onDelete
    ? [
        {
          icon: <TrashIcon className="h-3.5 w-3.5" />,
          label: t("common.delete"),
          onClick: onDelete,
          danger: true,
        },
      ]
    : [];
  const sections: DropdownMenuSection[] = [
    { items: secondary },
    { items: destructive },
  ];

  return (
    <TaskActionMenu
      sections={sections}
      size="md"
      disabled={busy}
      minWidth={160}
      zIndex={OVERLAY_Z + 1}
    />
  );
}

export function TriggerRuntimeSection({
  task,
  action,
  testResult,
  onTest,
  onCheck,
  onRun,
  busy,
  onReset,
}: {
  task: Task;
  action: "test" | "check" | "reset" | null;
  testResult: TaskTriggerTestResponse | null;
  onTest: () => void;
  onCheck: () => void;
  busy?: boolean;
  onRun?: () => void;
  onReset: () => void;
}) {
  const { t, i18n } = useTranslation("task");
  const [now, setNow] = useState(() => Date.now());
  const detector = task.trigger?.detector;
  const backoffUntil = task.triggerState?.backoffUntil;
  useEffect(() => {
    if (!backoffUntil || backoffUntil <= now) return;
    const delay = Math.min(backoffUntil - now + 1, 60_000);
    const timer = window.setTimeout(() => setNow(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [backoffUntil, now]);
  if (!detector || detector.type !== "command") return null;
  const state = task.triggerState;
  const health =
    task.executionState === "checking"
      ? "checking"
      : state?.pendingActivation
        ? "pending"
        : task.executionState === "running"
          ? "running"
          : state?.backoffUntil && state.backoffUntil > now
            ? "backoff"
            : state?.lastError
              ? "error"
              : task.status === "stopped"
                ? "paused"
                : "waiting";
  const formatTime = (value: number | undefined) =>
    value
      ? new Intl.DateTimeFormat(i18n.language, {
          dateStyle: "medium",
          timeStyle: "short",
        }).format(value)
      : t("trigger.never");
  const checkpoint = JSON.stringify(state?.checkpoint ?? null, null, 2);
  const anyBusy = !!busy || action !== null || !!task.executionState;

  return (
    <details
      className="group/detector mt-4 border-t border-[var(--line-subtle)] pt-4"
      data-testid="trigger-runtime-section"
      open={!!(state?.lastError || state?.pendingActivation || testResult || health === "backoff")}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-semibold [&::-webkit-details-marker]:hidden">
        {t("trigger.runtimeTitle")}
        <span className="ml-auto text-xs font-normal text-[var(--ink-muted)]">
          {t(`trigger.health.${health}`)}
        </span>
        <ChevronDownIcon className="size-3.5 text-[var(--ink-muted)] group-open/detector:rotate-180" />
      </summary>
      <div className="mt-3">
        <div className="flex flex-wrap items-center gap-1">
          <ActionBtn
            icon={
              <ActivityIcon
                className={
                  action === "test"
                    ? "h-3.5 w-3.5 animate-pulse"
                    : "h-3.5 w-3.5"
                }
              />
            }
            label={action === "test" ? t("trigger.testing") : t("trigger.test")}
            disabled={anyBusy}
            onClick={onTest}
          />
          <ActionBtn
            icon={
              <RadioIcon
                className={
                  action === "check"
                    ? "h-3.5 w-3.5 animate-pulse"
                    : "h-3.5 w-3.5"
                }
              />
            }
            label={t("trigger.checkNow")}
            disabled={
              anyBusy ||
              !!state?.pendingActivation ||
              !["running", "stopped", "blocked"].includes(task.status)
            }
            onClick={onCheck}
          />
          <ActionBtn
            icon={<PlayIcon className="h-3.5 w-3.5" />}
            label={t("trigger.runNow")}
            disabled={anyBusy || !onRun || !!state?.pendingActivation || !["running", "stopped"].includes(task.status)}
            onClick={() => onRun?.()}
          />
          <ActionBtn
            icon={<UndoIcon className="h-3.5 w-3.5" />}
            label={t("trigger.reset")}
            disabled={anyBusy || !!state?.pendingActivation}
            onClick={onReset}
          />
        </div>
      </div>

      <p className="mt-3 rounded-md bg-[var(--paper-inset)] px-3 py-2 text-xs leading-relaxed text-[var(--ink-muted)]">
        {t("trigger.testWarning")}
      </p>

      {testResult && (
        <div
          className={`mt-3 rounded-md border px-3 py-2 text-xs ${
            testResult.ok
              ? "border-[var(--line-subtle)] text-[var(--ink-secondary)]"
              : "border-[var(--error)]/30 bg-[var(--error-bg)] text-[var(--error)]"
          }`}
        >
          {testResult.ok ? (
            <>
              <p className="font-medium">
                {t(`trigger.decision.${testResult.result.decision}`)} ·{" "}
                {testResult.result.reason.message}
              </p>
              {testResult.result.handoff?.summary && (
                <p className="mt-1">{testResult.result.handoff.summary}</p>
              )}
            </>
          ) : (
            <TriggerErrorDetails error={testResult.failure.error} />
          )}
        </div>
      )}

      <dl className="mt-4 grid grid-cols-2 gap-x-3 gap-y-3 text-xs">
        <TriggerMetric
          label={t("trigger.lastChecked")}
          value={formatTime(state?.lastCheckedAt)}
        />
        <TriggerMetric
          label={t("trigger.lastOutcome")}
          value={
            state?.lastOutcome
              ? t(`trigger.outcome.${state.lastOutcome}`)
              : t("trigger.never")
          }
        />
        <TriggerMetric
          label={t("trigger.checkCount")}
          value={String(state?.checkCount ?? 0)}
          mono
        />
        <TriggerMetric
          label={t("trigger.executionCount")}
          value={String(task.executionCount ?? 0)}
          mono
        />
        <TriggerMetric
          label={t("trigger.lastActivated")}
          value={formatTime(state?.lastActivatedAt)}
        />
        <TriggerMetric
          label={t("trigger.failures")}
          value={String(state?.consecutiveFailures ?? 0)}
          mono
        />
        <TriggerMetric
          label={t("trigger.checkpointRevision")}
          value={String(state?.checkpointRevision ?? 0)}
          mono
        />
        <TriggerMetric
          label={t("trigger.checkpointUpdated")}
          value={formatTime(state?.checkpointUpdatedAt)}
        />
      </dl>

      {state?.lastReason && (
        <p className="mt-4 text-xs text-[var(--ink-secondary)]">
          <span className="font-mono text-[var(--ink-muted)]">
            {state.lastReason.code}
          </span>
          {" · "}
          {state.lastReason.message}
        </p>
      )}
      {state?.lastError && (
        <div className="mt-3 rounded-md border border-[var(--error)]/30 bg-[var(--error-bg)] px-3 py-2 text-xs text-[var(--error)]">
          <TriggerErrorDetails error={state.lastError} />
        </div>
      )}
      {state?.pendingActivation && (
        <div className="mt-3 border-l-2 border-[var(--accent)] pl-3 text-xs text-[var(--ink-secondary)]">
          <p className="font-medium">{t("trigger.pendingTitle")}</p>
          <p className="mt-1 font-mono break-all">
            {state.pendingActivation.event.id} ·{" "}
            {state.pendingActivation.event.kind}
          </p>
          <p className="mt-1 text-[var(--ink-muted)]">
            {formatTime(state.pendingActivation.detectedAt)} ·{" "}
            {state.pendingActivation.deliveryState}
            {state.pendingActivation.queueId
              ? ` · ${state.pendingActivation.queueId}`
              : ""}
          </p>
        </div>
      )}

      <details className="mt-4 text-xs">
        <summary className="cursor-pointer font-medium text-[var(--ink-muted)]">
          {t("trigger.configuration")}
        </summary>
        <dl className="mt-3 grid gap-2 text-[var(--ink-secondary)]">
          <TriggerMetric
            label={t("trigger.executable")}
            value={detector.command.executable}
            mono
          />
          <TriggerMetric
            label={t("trigger.args")}
            value={JSON.stringify(detector.command.args)}
            mono
          />
          <TriggerMetric
            label={t("trigger.cwd")}
            value={detector.command.cwd ?? task.workspacePath ?? ""}
            mono
          />
          <TriggerMetric
            label={t("trigger.timeout")}
            value={`${detector.timeoutMs ?? 30_000} ms`}
            mono
          />
        </dl>
        <p className="mt-3 font-medium text-[var(--ink-muted)]">
          {t("trigger.checkpointPreview")}
        </p>
        <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded-md bg-[var(--paper-inset)] p-3 font-mono text-[var(--ink-secondary)]">
          {checkpoint}
        </pre>
      </details>
    </details>
  );
}

function TriggerMetric({
  label,
  value,
  mono,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-[var(--ink-muted)]">{label}</dt>
      <dd
        className={`mt-0.5 break-words text-[var(--ink-secondary)] ${mono ? "font-mono" : ""}`}
      >
        {value}
      </dd>
    </div>
  );
}

interface ActionBtnProps {
  icon: React.ReactNode;
  label: string;
  onClick?: () => void;
  disabled?: boolean;
  title?: string;
  variant?: "default" | "danger" | "primary";
}

function ActionBtn({
  icon,
  label,
  onClick,
  disabled,
  title,
  variant,
}: ActionBtnProps) {
  // Disabled state uses `ink-subtle` (a lighter fade) + explicit hover
  // overrides so CSS `:hover` doesn't still tint the button orange/red —
  // prior `disabled:opacity-50` alone kept the ink-muted tone close enough
  // to the active state that users read it as clickable (PRD §9.4 "锁定
  // 态视觉" feedback; without the override the hover background still
  // flashed on mouse-over).
  const base =
    "flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:text-[var(--ink-subtle)] disabled:hover:bg-transparent";
  const variantCls =
    variant === "primary"
      ? "bg-[var(--button-primary-bg)] text-[var(--button-primary-text)] hover:bg-[var(--button-primary-bg-hover)]"
      : variant === "danger"
      ? "border border-[var(--line)] text-[var(--ink-secondary)] hover:bg-[var(--error-bg)] hover:text-[var(--error)] disabled:hover:text-[var(--ink-subtle)]"
      : "text-[var(--ink-muted)] hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] disabled:hover:text-[var(--ink-subtle)]";
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`${base} ${variantCls}`}
    >
      {icon}
      {label}
    </button>
  );
}

export default TaskDetailOverlay;
