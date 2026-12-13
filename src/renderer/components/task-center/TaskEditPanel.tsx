import { isNotificationTargetComplete } from '@/../shared/types/task';
// TaskEditPanel — edit mode for a Task. Rendered inside `TaskDetailOverlay`
// when the user clicks the 「编辑」 affordance. Shares its scheduling and
// end-condition editors AND its panel chrome (FormSection / PanelFooter /
// TaskFormColumns) with the dispatch dialog so creation and subsequent edits
// stay pixel-aligned (PRD §7.3 — "create → edit is one continuous lifecycle").
//
// Document model: task.md is the single editable task contract. Legacy
// verify/progress/alignment files remain available from the read-only detail
// surface, but new edits do not sustain a parallel document protocol.
//
// All field mutations flow into a local `draft` state; the save handler diffs
// against the initial Task and sends only the changed fields through
// `cmd_task_update`. Cancel discards the draft and rolls
// back to read-only view; if the draft is dirty, a ConfirmDialog gates the
// discard so accidental Esc / 取消 doesn't lose work.

import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  FolderOpenIcon,
} from '@/components/icons';

import {
  taskOpenDocsDir,
  taskReadDoc,
  taskUpdate,
} from '@/api/taskCenter';
import ConfirmDialog from '@/components/ConfirmDialog';
import NotificationConfigEditor from '@/components/task-center/NotificationConfigEditor';
import { supportsPrimarySession } from '@/config/services/agentConfigService';
import WorkspaceIcon from '@/components/launcher/WorkspaceIcon';
import { useToast } from '@/components/Toast';
import { isProjectActiveForUser } from '@/config/types';
import { useConfig } from '@/hooks/useConfig';
import { useTaskCenterData } from '@/hooks/useTaskCenterData';
import CustomSelect from '@/components/CustomSelect';
import { matchesProject } from './taskProjection';
import { workspacePathsEqual } from '@/../shared/workspacePath';
import type {
  EndConditions,
  NotificationConfig,
  Task,
  TaskExecutionMode,
  TaskRunMode,
  TaskTrigger,
  TaskUpdateInput,
} from '@/../shared/types/task';
import {
  EndConditionsEditor,
  type EndConditionMode,
} from './editors/EndConditionsEditor';
import { ExecutionModeEditor } from './editors/ExecutionModeEditor';
import { INPUT_CLS, toLocalDateTimeString } from './editors/controls';
import { TaskAdvancedConfigEditor } from './editors/TaskAdvancedConfigEditor';
import { TriggerEditor } from './editors/TriggerEditor';
import { projectTaskExecutionOverrides } from './taskProviderProjection';
import {
  FormSection,
  PanelFooter,
  SECTION_DIVIDER,
  PanelHeader,
  TaskFormColumns,
  usePanelKeys,
} from './editors/PanelChrome';
import type { RuntimeConfig, RuntimeType } from '@/../shared/types/runtime';
import { extractErrorMessage } from './errors';

export interface TaskEditPanelProps {
  task: Task;
  conflict?: boolean;
  closeRef?: React.Ref<() => void>;
  refreshTask?: () => Promise<Task | null>;
  onSaved: (next: Task) => void;
  onCancel: () => void;
}

interface Draft {
  name: string;
  workspaceId: string;
  workspacePath: string;
  taskMd: string;
  executionMode: TaskExecutionMode;
  runMode: TaskRunMode;
  preselectedSessionId: string;
  trigger: TaskTrigger;
  atDateTime: string;
  intervalMinutes: number;
  cronExpression: string;
  cronTimezone: string;
  endConditionMode: EndConditionMode;
  deadline: string;
  maxExecutions: string;
  aiCanExit: boolean;
  notification: NotificationConfig;
  // Advanced overrides — `undefined` means "follow Agent"; MCP `[]` means explicit no MCP.
  runtime: RuntimeType | undefined;
  /** PRD 0.2.9 — Per-task provider id; paired with `model`. */
  providerId: string | undefined;
  model: string | undefined;
  /** PRD 0.2.9 — External-runtime config (model/permissionMode for codex/CC). */
  runtimeConfig: RuntimeConfig | undefined;
  permissionMode: string | undefined;
  mcpEnabledServers: string[] | undefined;
}

function taskToDraft(task: Task, taskMd: string): Draft {
  // End-condition mode is derived: if any constraint is present, the user
  // intended "conditional"; otherwise "forever".
  const ec = task.endConditions;
  const hasConstraints = !!(ec?.deadline || ec?.maxExecutions);
  const endConditionMode: EndConditionMode = hasConstraints ? 'conditional' : 'forever';
  // `dispatchAt` is now the authoritative "when to fire" timestamp for
  // scheduled mode. Fall back to the legacy `endConditions.deadline` for
  // rows created before the split.
  const atSource = task.dispatchAt ?? (task.executionMode === 'scheduled' ? ec?.deadline : undefined);
  const atDateTime = atSource ? toLocalDateTimeString(new Date(atSource)) : '';
  return {
    name: task.name,
    workspaceId: task.workspaceId,
    workspacePath: task.workspacePath ?? '',
    taskMd,
    executionMode: task.executionMode,
    runMode: task.executionMode === 'recurring'
      ? task.runMode ?? 'new-session'
      : task.executionMode === 'loop'
        ? 'single-session'
        : 'new-session',
    preselectedSessionId:
      task.executionMode === 'recurring' || task.executionMode === 'loop'
        ? task.preselectedSessionId ?? ''
        : '',
    trigger: task.executionMode === 'recurring'
      ? task.trigger ?? { source: { type: 'time' }, detector: { type: 'always' } }
      : { source: { type: 'time' }, detector: { type: 'always' } },
    atDateTime,
    intervalMinutes: task.intervalMinutes ?? 30,
    cronExpression: task.cronExpression ?? '',
    cronTimezone: task.cronTimezone || (task.executionMode === 'recurring' ? Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai' : ''),
    endConditionMode,
    deadline: ec?.deadline ? toLocalDateTimeString(new Date(ec.deadline)) : '',
    maxExecutions: ec?.maxExecutions ? String(ec.maxExecutions) : '',
    aiCanExit: ec?.aiCanExit ?? true,
    notification: task.notification ?? { desktop: true },
    runtime: task.runtime,
    // PRD 0.2.9 — Per-task provider id (paired with `model`).
    providerId: task.providerId && task.providerId.length > 0 ? task.providerId : undefined,
    // Empty string from disk = "no override"; surface as undefined so the
    // advanced editor's "跟随 Agent" sentinel is respected.
    model: task.model && task.model.length > 0 ? task.model : undefined,
    // PRD 0.2.9 — Runtime config (external-runtime model/permission overrides).
    runtimeConfig: task.runtimeConfig as RuntimeConfig | undefined,
    permissionMode:
      task.permissionMode && task.permissionMode.length > 0
        ? task.permissionMode
        : undefined,
    mcpEnabledServers: task.mcpEnabledServers,
  };
}

export function TaskEditPanel({
  task,
  conflict,
  closeRef,
  refreshTask,
  onSaved,
  onCancel,
}: TaskEditPanelProps) {
  const { t } = useTranslation('task');
  const { sessions } = useTaskCenterData({ isActive: true });
  const [draft, setDraft] = useState<Draft>(() => taskToDraft(task, ''));
  // Only the document joins this baseline asynchronously. Early field edits stay dirty.
  const initialDraftRef = useRef(draft);
  const [waiting, setWaiting] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const submitting = useRef(false);
  const [saving, setSaving] = useState(false);
  const [triggerValid, setTriggerValid] = useState(true);
  // Tri-state: null (loading) | true (loaded) | false (failed) — separate
  // from just "loaded" so a read failure doesn't silently let the user
  // overwrite their existing task.md with an empty string (C2 review).
  const [taskMdReadState, setTaskMdReadState] =
    useState<'loading' | 'ok' | 'failed'>('loading');
  // Discard-confirmation dialog when the draft is dirty.
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false);
  const toast = useToast();
  const { config, projects, providers } = useConfig();

  // Read the canonical task.md once; the backend lazily merges any legacy
  // verify.md into this body before returning it.
  useEffect(() => {
    let cancelled = false;
    void taskReadDoc(task.id, 'task')
      .then((content) => {
        if (cancelled) return;
        setTaskMdReadState('ok');
        initialDraftRef.current = { ...initialDraftRef.current, taskMd: content };
        setDraft((current) => ({ ...current, taskMd: content }));
      })
      .catch(() => {
        if (cancelled) return;
        setTaskMdReadState('failed');
      });
    return () => {
      cancelled = true;
    };
  }, [task.id]);

  const handleOpenDocsDir = useCallback(async () => {
    try {
      await taskOpenDocsDir(task.id);
    } catch (e) {
      toast.error(extractErrorMessage(e));
    }
  }, [task.id, toast]);

  const isScheduled = draft.executionMode === 'scheduled';
  const isRecurring = draft.executionMode === 'recurring';
  const isLoop = draft.executionMode === 'loop';
  const showEndConditions = isRecurring || isLoop;
  const visibleProjects = useMemo(
    () => projects.filter(isProjectActiveForUser),
    [projects],
  );
  const workspace = useMemo(
    () => visibleProjects.find(project => matchesProject(
      { workspaceId: draft.workspaceId, workspacePath: draft.workspacePath }, project,
    )) ?? null,
    [draft.workspaceId, draft.workspacePath, visibleProjects],
  );
  const projectOptions = useMemo(
    () => visibleProjects.map((project) => ({
      value: project.path,
      label:
        project.displayName || project.name || project.path.split('/').pop() || project.path,
      icon: <WorkspaceIcon icon={project.icon} size={16} />,
    })),
    [visibleProjects],
  );
  const sessionOptions = useMemo(
    () => sessions
      .filter(session => workspace && workspacePathsEqual(session.agentDir, draft.workspacePath)
        && (session.projectId === undefined || session.projectId === workspace.id))
      .map((session, index) => ({
        value: session.id,
        label: index === 0
          ? t('trigger.sessionRecent', { title: session.title || session.id })
          : session.title || session.id,
      })),
    [sessions, t, workspace, draft.workspacePath],
  );
  const preservesLegacyMissingBinding =
    task.runMode === 'single-session' &&
    !task.preselectedSessionId &&
    draft.runMode === 'single-session' &&
    !draft.preselectedSessionId &&
    task.workspacePath !== undefined &&
    workspacePathsEqual(task.workspacePath, draft.workspacePath);

  // Keep runMode aligned with PRD §9.2 defaults when user flips mode.
  const setExecutionMode = useCallback((next: TaskExecutionMode) => {
    setDraft((d) => {
      const nextRunMode: TaskRunMode =
        next === 'loop' ? 'single-session'
          : next === 'recurring' ? 'new-session'
            : 'new-session';
      return {
        ...d,
        executionMode: next,
        runMode: nextRunMode,
        preselectedSessionId: '',
        trigger: next === 'recurring'
          ? d.trigger
          : { source: { type: 'time' }, detector: { type: 'always' } },
      };
    });
  }, []);

  const errors = useMemo(() => {
    if (conflict) return [t('edit.conflict')];
    const errs: string[] = [];
    if (!isNotificationTargetComplete(draft.notification)) errs.push(t('notifications.completeTarget'));
    if (!draft.name.trim()) errs.push(t('edit.validation.nameRequired'));
    if (taskMdReadState === 'failed')
      errs.push(t('edit.validation.taskReadFailed'));
    if (taskMdReadState === 'ok' && !draft.taskMd.trim())
      errs.push(t('edit.validation.taskRequired'));
    if (!workspace) errs.push(t('dispatch.validation.workspaceRequired'));
    if (isRecurring && !triggerValid) errs.push(t('trigger.validation.invalid'));
    if (
      isRecurring &&
      draft.runMode === 'single-session' &&
      !sessionOptions.some((option) => option.value === draft.preselectedSessionId) &&
      !preservesLegacyMissingBinding
    ) {
      errs.push(t('trigger.validation.sessionRequired'));
    }
    if (isScheduled) {
      const ts = Date.parse(draft.atDateTime);
      const changed = task.executionMode !== 'scheduled' || draft.atDateTime !== initialDraftRef.current.atDateTime;
      if (Number.isNaN(ts) || (changed && ts <= Date.now())) errs.push(t('edit.validation.futureTimeRequired'));
    }
    if (isRecurring) {
      const advancedOn = draft.cronExpression.trim().length > 0;
      if (advancedOn) {
        // Rust nom-cron is strict; do a shallow shape check here to catch
        // the obvious "forgot a field" mistake before the backend would.
        if (draft.cronExpression.trim().split(/\s+/).length !== 5) {
          errs.push(t('edit.validation.cronPartsRequired'));
        }
      } else if (draft.intervalMinutes < 5) {
        errs.push(t('edit.validation.intervalTooShort'));
      }
    }
    if (
      showEndConditions &&
      draft.endConditionMode === 'conditional' &&
      !draft.deadline &&
      !draft.maxExecutions &&
      !draft.aiCanExit
    ) {
      errs.push(t('edit.validation.endConditionRequired'));
    }
    return errs;
  }, [conflict, draft, task.executionMode, isScheduled, isRecurring, preservesLegacyMissingBinding, sessionOptions, showEndConditions, taskMdReadState, triggerValid, t, workspace]);

  const buildEndConditions = useCallback((): EndConditions | undefined => {
    if (!showEndConditions) return undefined;
    if (draft.endConditionMode === 'forever') return { aiCanExit: draft.aiCanExit };
    const out: EndConditions = { aiCanExit: draft.aiCanExit };
    if (draft.deadline) {
      const ts = Date.parse(draft.deadline);
      if (!Number.isNaN(ts)) out.deadline = ts;
    }
    if (draft.maxExecutions) {
      const n = parseInt(draft.maxExecutions, 10);
      if (!Number.isNaN(n) && n > 0) out.maxExecutions = n;
    }
    return out;
  }, [draft, showEndConditions]);

  // Dirty check: stringified compare against the post-load snapshot. Cheap
  // (the draft is small), and it sidesteps having to reason about which
  // fields are user-touched.
  const isDirty = useMemo(() => {
    if (!initialDraftRef.current) return false;
    return JSON.stringify(draft) !== JSON.stringify(initialDraftRef.current);
  }, [draft]);

  const notificationChanged = JSON.stringify(draft.notification) !== JSON.stringify(initialDraftRef.current.notification);

  const requestCancel = useCallback(() => {
    if (saving) return;
    if (waiting) {
      setWaiting(false);
      return;
    }
    if (isDirty) {
      setShowDiscardConfirm(true);
      return;
    }
    onCancel();
  }, [saving, waiting, isDirty, onCancel]);
  useImperativeHandle(closeRef, () => requestCancel, [requestCancel]);

  const confirmDiscard = useCallback(() => {
    setShowDiscardConfirm(false);
    onCancel();
  }, [onCancel]);

  const handleSave = useCallback(async () => {
    if (!isDirty || errors.length || saving || submitting.current || taskMdReadState !== 'ok') return;
    setSaveError(null);
    // A queued date can expire while the current execution finishes.
    if (isScheduled && (task.executionMode !== 'scheduled' || draft.atDateTime !== initialDraftRef.current.atDateTime)
      && Date.parse(draft.atDateTime) <= Date.now()) {
      setWaiting(false);
      setSaveError(t('edit.validation.futureTimeRequired'));
      return;
    }
    // A scheduler refresh must never dismiss the draft or turn another
    // editor's changes into a local patch.
    if (JSON.stringify(taskToDraft(task, initialDraftRef.current.taskMd)) !== JSON.stringify(initialDraftRef.current)) {
      setWaiting(false);
      setSaveError(t('edit.conflict'));
      return;
    }
    if (task.executionState) {
      setWaiting(task.executionState !== 'stop_failed');
      if (task.executionState === 'stop_failed') setSaveError(t('edit.unresolved'));
      return;
    }

    // Build a partial update. `Option<T>` on the Rust side means "don't
    // touch this field" for any key we omit — so we send only what the
    // user actually changed. Rust's `update()` takes care of clearing
    // mode-incompatible fields when `executionMode` flips (PRD §9.4
    // hygiene), so we just forward the draft.
    const payload: TaskUpdateInput = { id: task.id };
    const projectedExecution = projectTaskExecutionOverrides({
      providers,
      runtime: draft.runtime,
      providerId: draft.providerId,
      model: draft.model,
      runtimeConfig: draft.runtimeConfig,
    });
    if (draft.name.trim() !== task.name) payload.name = draft.name.trim();
    // Renaming a bound task must not move the preselected session to a
    // project's new main directory. Explicit reassignment still updates both.
    const targetPath = isRecurring && draft.runMode === 'single-session'
      ? draft.workspacePath : workspace?.path;
    if (workspace && targetPath && (workspace.id !== task.workspaceId ||
        !task.workspacePath || !workspacePathsEqual(targetPath, task.workspacePath))) {
      payload.workspaceId = workspace.id;
      payload.workspacePath = targetPath;
    }

    if (draft.taskMd !== initialDraftRef.current.taskMd) {
      // Only persist when we actually loaded the current body — a failed
      // read must not let the user overwrite with whatever's in the
      // textarea (could be the empty default).
      payload.prompt = draft.taskMd;
      payload.expectedPrompt = initialDraftRef.current.taskMd;
    }

    const initial = initialDraftRef.current;
    const modeChanged = draft.executionMode !== task.executionMode;
    // executionMode is the structural discriminator for runMode, Session and
    // Trigger fields. Always send it from this full editor so a stale partial
    // draft cannot merge recurring-only fields into a Task another window has
    // already changed to Once/Scheduled.
    payload.executionMode = draft.executionMode;

    const nextRunMode: TaskRunMode = isRecurring
      ? draft.runMode
      : isLoop
        ? 'single-session'
        : 'new-session';
    if (nextRunMode !== (task.runMode ?? 'new-session')) payload.runMode = nextRunMode;
    const nextPreselected =
      (isRecurring || isLoop) && nextRunMode === 'single-session'
        ? draft.preselectedSessionId
        : '';
    if (nextPreselected !== (task.preselectedSessionId ?? '')) {
      payload.preselectedSessionId = nextPreselected;
    }

    if (showEndConditions && (
      modeChanged ||
      draft.endConditionMode !== initial.endConditionMode ||
      draft.deadline !== initial.deadline ||
      draft.maxExecutions !== initial.maxExecutions ||
      draft.aiCanExit !== initial.aiCanExit
    )) payload.endConditions = buildEndConditions();

    if (!isRecurring) {
      if (task.trigger) payload.clearTrigger = true;
    } else {
      const initialTrigger = task.trigger ?? { source: { type: 'time' }, detector: { type: 'always' } };
      if (JSON.stringify(initialTrigger) !== JSON.stringify(draft.trigger)) {
        if (draft.trigger.detector.type === 'always') payload.clearTrigger = true;
        else payload.trigger = draft.trigger;
      }
    }

    // Scheduling detail — only forward the field relevant to the target
    // mode so the Rust layer's mode-hygiene cleanup can do its job.
    if (isScheduled) {
      const ts = Date.parse(draft.atDateTime);
      if (!Number.isNaN(ts) && (modeChanged || draft.atDateTime !== initial.atDateTime)) {
        payload.dispatchAt = ts;
      }
    } else if (isRecurring) {
      const advanced = draft.cronExpression.trim();
      if (advanced) {
        if (advanced !== (task.cronExpression ?? '')) payload.cronExpression = advanced;
        if (!task.cronExpression || draft.cronTimezone !== initial.cronTimezone)
          payload.cronTimezone = draft.cronTimezone;
      } else {
        // Simple mode — clear any cron expression the task had before.
        if (task.cronExpression) payload.cronExpression = '';
        if (task.cronExpression && task.cronTimezone) payload.cronTimezone = '';
        if (modeChanged || task.cronExpression || draft.intervalMinutes !== initial.intervalMinutes) {
          payload.intervalMinutes = draft.intervalMinutes;
        }
      }
    }

    // Execution overrides — diff against the persisted Task. Sending an
    // empty string clears (Rust `update()` treats `Some("")` as
    // `permission_mode = None`); sending undefined leaves the field untouched.
    //
    // PRD 0.2.9 — providerId + model are paired. If user clears them both
    // ("跟随 Agent" sentinel), use the explicit `clearProviderOverride`
    // flag so atomicity is server-enforced (Rust validator catches half-state).
    const initialProviderId = task.providerId ?? '';
    const initialModel = task.model ?? '';
    const draftProviderId = projectedExecution.providerId ?? '';
    const draftModel = projectedExecution.model ?? '';
    const providerOrModelChanged =
      initialProviderId !== draftProviderId || initialModel !== draftModel;
    if (providerOrModelChanged) {
      const goingToFollow = !draftProviderId && !draftModel;
      if (goingToFollow) {
        payload.clearProviderOverride = true;
      } else {
        if (initialModel !== draftModel) payload.model = draftModel;
        if (initialProviderId !== draftProviderId) payload.providerId = draftProviderId;
      }
    }
    const draftPermissionMode = draft.permissionMode ?? '';
    if (draftPermissionMode !== (task.permissionMode ?? '')) {
      payload.permissionMode = draftPermissionMode;
    }
    // PRD 0.2.9 / #131 — runtime + runtimeConfig diff. "Follow Agent" maps
    // to `draft.runtime === undefined`, which JSON-omits the field — Rust
    // `update()` then leaves the existing override untouched. Use the
    // explicit `clearRuntimeOverride` flag for the clear case (mirrors
    // `clearProviderOverride`) so the round-trip is unambiguous on both
    // sides.
    const initialRuntime = task.runtime ?? '';
    const draftRuntime = projectedExecution.runtime ?? '';
    const initialRuntimeConfig = JSON.stringify(task.runtimeConfig ?? null);
    const nextRuntimeConfig = JSON.stringify(projectedExecution.runtimeConfig ?? null);
    const runtimeChanged = initialRuntime !== draftRuntime;
    const runtimeConfigChanged = initialRuntimeConfig !== nextRuntimeConfig;
    if (runtimeChanged || runtimeConfigChanged) {
      const goingToFollowRuntime = !draftRuntime && !projectedExecution.runtimeConfig;
      if (goingToFollowRuntime) {
        payload.clearRuntimeOverride = true;
      } else {
        if (runtimeChanged) payload.runtime = projectedExecution.runtime;
        if (runtimeConfigChanged) {
          // RuntimeConfig vs RuntimeConfigSnapshot — structurally compatible,
          // see DispatchTaskDialog for the cast rationale.
          payload.runtimeConfig = projectedExecution.runtimeConfig as Record<string, unknown> | undefined;
        }
      }
    }
    // MCP override is tri-state: undefined = follow Agent, [] = explicit no
    // MCP, [ids] = explicit override. Clearing to follow uses a dedicated flag
    // because [] is now a real persisted state.
    const initialMcp = task.mcpEnabledServers === undefined
      ? '__follow__'
      : JSON.stringify(task.mcpEnabledServers);
    const draftMcp = draft.mcpEnabledServers === undefined
      ? '__follow__'
      : JSON.stringify(draft.mcpEnabledServers);
    if (initialMcp !== draftMcp) {
      if (draft.mcpEnabledServers === undefined) {
        payload.clearMcpOverride = true;
      } else {
        payload.mcpEnabledServers = draft.mcpEnabledServers;
      }
    }

    if (notificationChanged) {
      payload.notification = { ...draft.notification, primarySession: supportsPrimarySession(config, workspace)
        ? draft.notification.primarySession : undefined };
    }

    submitting.current = true;
    setWaiting(false);
    setSaving(true);
    try {
      const updated = await taskUpdate(payload);
      onSaved(updated);
    } catch (e) {
      const message = extractErrorMessage(e);
      // The scheduler may have claimed the turn between render and commit.
      if (message.includes('task_editor_execution_busy') && refreshTask) {
        try {
          const fresh = await refreshTask();
          if (fresh) setWaiting(true);
          else setSaveError(t('edit.unresolved'));
        } catch (error) {
          setSaveError(extractErrorMessage(error));
        }
      } else if (message.includes('task_editor_conflict')) {
        setSaveError(t('edit.conflict'));
      } else {
        setSaveError(message.includes('task_editor_pending_activation') ? t('edit.activationPending') : message);
      }
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  }, [
    draft,
    errors,
    isDirty,
    notificationChanged,
    refreshTask,
    saving,
    task,
    providers,
    workspace,
    config,
    buildEndConditions,
    showEndConditions,
    isScheduled,
    isRecurring,
    isLoop,
    taskMdReadState,
    onSaved,
    t,
  ]);

  // Finish an explicitly requested save when the live execution releases
  // its reservation. The panel already subscribes to scheduler events.
  useEffect(() => {
    if (!waiting || showDiscardConfirm) return;
    if (errors.length) {
      setWaiting(false);
      return;
    }
    if (!task.executionState || task.executionState === 'stop_failed') {
      void handleSave();
      return;
    }
    // Reconcile a missed release event while the user is waiting.
    if (!refreshTask) return;
    const timer = window.setInterval(() => {
      void refreshTask().catch(() => {
        setWaiting(false);
        setSaveError(t('edit.unresolved'));
      });
    }, 5000);
    return () => window.clearInterval(timer);
  }, [waiting, errors, task.executionState, handleSave, refreshTask, showDiscardConfirm, t]);

  // Esc → cancel (with dirty guard); Cmd/Ctrl+Enter → save. The discard
  // confirm dialog is itself an overlay layer (z-300 via ConfirmDialog),
  // so its own Esc handling is independent and won't double-close.
  usePanelKeys({
    zIndex: 207, // Inside detail (205), below the global creation portal (210).
    onClose: showDiscardConfirm ? undefined : requestCancel,
    onSubmit: () => void handleSave(),
    disabled: !isDirty || errors.length > 0 || saving || waiting || showDiscardConfirm,
  });

  return (
    <>
      {showDiscardConfirm && (
        <ConfirmDialog
          title={t('edit.discardTitle')}
          message={t('edit.discardMessage')}
          confirmText={t('edit.discardConfirm')}
          cancelText={t('edit.discardCancel')}
          confirmVariant="danger"
          onConfirm={confirmDiscard}
          onCancel={() => setShowDiscardConfirm(false)}
        />
      )}

      <div className="flex min-h-0 flex-1 flex-col">
        <PanelHeader
          title={t('edit.title')}
          onClose={requestCancel}
        />
        <div inert={waiting || saving} className="flex min-h-0 flex-1 flex-col">
          <TaskFormColumns
            settings={
              <>
                <FormSection title={t('dispatch.workspace')}>
                  <CustomSelect
                    value={workspace?.path ?? ''}
                    options={projectOptions}
                    onChange={(workspacePath) => {
                      const selected = visibleProjects.find((project) =>
                        workspacePathsEqual(project.path, workspacePath),
                      );
                      if (!selected) return;
                      setDraft((current) => ({
                        ...current,
                        workspaceId: selected.id,
                        workspacePath: selected.path,
                        preselectedSessionId: '',
                      }));
                    }}
                    placeholder={t('dispatch.workspacePlaceholder')}
                    size="md"
                  />
                </FormSection>
                <div className={SECTION_DIVIDER} />
                <FormSection title={t('dispatch.sectionNotifications')}>
                  <NotificationConfigEditor
                    value={draft.notification}
                    showDeliveryHint={notificationChanged}
                    onChange={(v) => setDraft((d) => ({ ...d, notification: v }))}
                    workspacePath={draft.workspacePath}
                    workspaceId={workspace?.id ?? draft.workspaceId}
                  />
                </FormSection>
                <div className={SECTION_DIVIDER} />
                <TaskAdvancedConfigEditor
                  workspacePath={draft.workspacePath}
                  runtime={draft.runtime}
                  setRuntime={(v) => setDraft((d) => ({ ...d, runtime: v }))}
                  providerId={draft.providerId}
                  setProviderId={(v) => setDraft((d) => ({ ...d, providerId: v }))}
                  model={draft.model}
                  setModel={(v) => setDraft((d) => ({ ...d, model: v }))}
                  runtimeConfig={draft.runtimeConfig}
                  setRuntimeConfig={(v) => setDraft((d) => ({ ...d, runtimeConfig: v }))}
                  permissionMode={draft.permissionMode}
                  setPermissionMode={(v) => setDraft((d) => ({ ...d, permissionMode: v }))}
                  mcpEnabledServers={draft.mcpEnabledServers}
                  setMcpEnabledServers={(v) => setDraft((d) => ({ ...d, mcpEnabledServers: v }))}
                />
              </>
            }
          >
            <Field label={t('edit.name')} required>
              <input
                type="text"
                aria-label={t('edit.name')}
                value={draft.name}
                maxLength={120}
                onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                className={INPUT_CLS}
              />
            </Field>
            <FormSection
              title={t('detail.taskDocTitle')}
              action={<OpenFolderButton onClick={() => void handleOpenDocsDir()} />}
            >
              {taskMdReadState === 'failed' ? (
                <div className="rounded-[var(--radius-md)] border border-[var(--error)]/30 bg-[var(--error-bg)] px-3 py-2.5 text-xs text-[var(--error)]">
                  {t('edit.taskReadFailed')}
                </div>
              ) : (
                <>
                  <textarea
                    aria-label={t('detail.taskDocTitle')}
                    value={draft.taskMd}
                    onChange={(e) => setDraft((d) => ({ ...d, taskMd: e.target.value }))}
                    rows={10}
                    disabled={taskMdReadState !== 'ok'}
                    placeholder={taskMdReadState === 'ok' ? t('edit.taskPlaceholder') : t('common.loading')}
                    className={`${INPUT_CLS} h-[clamp(162px,23vh,208px)] min-h-32 resize-y text-sm leading-6`}
                  />
                </>
              )}
            </FormSection>

            <div className={SECTION_DIVIDER} />

            {/* 执行模式 */}
            <FormSection title={t('dispatch.sectionExecution')}>
              <ExecutionModeEditor
                executionMode={draft.executionMode}
                setExecutionMode={setExecutionMode}
                runMode={draft.runMode}
                setRunMode={(v) => setDraft((d) => ({ ...d, runMode: v }))}
                atDateTime={draft.atDateTime}
                setAtDateTime={(v) => setDraft((d) => ({ ...d, atDateTime: v }))}
                intervalMinutes={draft.intervalMinutes}
                setIntervalMinutes={(v) => setDraft((d) => ({ ...d, intervalMinutes: v }))}
                cronExpression={draft.cronExpression}
                setCronExpression={(v) => setDraft((d) => ({ ...d, cronExpression: v }))}
                cronTimezone={draft.cronTimezone}
                setCronTimezone={(v) => setDraft((d) => ({ ...d, cronTimezone: v }))}
                showSessionStrategy={isRecurring}
              />
              {isRecurring && draft.runMode === 'single-session' && !isLoop && (
                <div className="mt-5">
                  <label className="mb-2 block text-sm font-medium text-[var(--ink-secondary)]">
                    {t('trigger.targetSession')}
                  </label>
                  <CustomSelect
                    value={draft.preselectedSessionId}
                    options={sessionOptions}
                    onChange={(value) =>
                      setDraft((current) => ({
                        ...current,
                        preselectedSessionId: value,
                      }))
                    }
                    placeholder={t('trigger.targetSessionPlaceholder')}
                    size="md"
                  />
                  <p className="mt-1.5 text-xs text-[var(--ink-muted)]">{t('trigger.targetSessionHint')}</p>
                </div>
              )}
            </FormSection>

            {isRecurring && (
              <>
                <div className={SECTION_DIVIDER} />
                <FormSection title={t('trigger.sectionTitle')}>
                  <TriggerEditor
                    value={draft.trigger}
                    workspacePath={draft.workspacePath}
                    ownerTaskId={task.id}
                    checkpointState={task.triggerState}
                    onChange={(trigger) => setDraft((current) => ({ ...current, trigger }))}
                    onValidityChange={setTriggerValid}
                  />
                  {task.trigger?.detector.type === 'command' && draft.trigger.detector.type === 'always' && (
                    <p className="mt-3 text-xs leading-relaxed text-[var(--ink-muted)]">
                      {t('trigger.switchAlwaysWarning')}
                    </p>
                  )}
                </FormSection>
              </>
            )}

            {showEndConditions && (
              <>
                <div className={SECTION_DIVIDER} />
                <FormSection title={t('dispatch.sectionEndConditions')}>
                  <EndConditionsEditor
                    mode={draft.endConditionMode}
                    setMode={(v) => setDraft((d) => ({ ...d, endConditionMode: v }))}
                    deadline={draft.deadline}
                    setDeadline={(v) => setDraft((d) => ({ ...d, deadline: v }))}
                    maxExecutions={draft.maxExecutions}
                    setMaxExecutions={(v) => setDraft((d) => ({ ...d, maxExecutions: v }))}
                    aiCanExit={draft.aiCanExit}
                    setAiCanExit={(v) => setDraft((d) => ({ ...d, aiCanExit: v }))}
                  />
                </FormSection>
              </>
            )}
          </TaskFormColumns>
        </div>

        <PanelFooter
          error={saveError ?? errors[0] ?? null}
          hint={waiting ? t('edit.waiting') : undefined}
          cancelLabel={waiting ? t('edit.withdraw') : undefined}
          onCancel={requestCancel}
          onSubmit={() => void handleSave()}
          busy={saving}
          disabled={!isDirty || errors.length > 0 || waiting || taskMdReadState !== 'ok'}
          submitLabel={waiting ? t('edit.pending') : saving ? t('edit.saving') : t('common.save')}
        />
      </div>
    </>
  );
}

function Field({
  label,
  hint,
  required,
  children,
}: {
  label: string;
  hint?: string;
  required?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div>
      <label className="mb-1.5 block text-sm font-medium text-[var(--ink-secondary)]">
        {label}
        {hint && <span className="ml-2 text-xs text-[var(--ink-muted)]/70">{hint}</span>}
        {required && <span className="ml-1 text-[var(--accent-warm)]">*</span>}
      </label>
      {children}
    </div>
  );
}

function OpenFolderButton({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation('task');
  return (
    <button
      type="button"
      onClick={onClick}
      title={t('edit.openDocsDirTitle')}
      className="inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-md)] px-2 py-0.5 text-xs text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
    >
      <FolderOpenIcon className="h-3 w-3" />
      {t('edit.openDocsDir')}
    </button>
  );
}
