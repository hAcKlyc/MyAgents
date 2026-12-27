import { formatInterval } from '@/utils/scheduleSummary';
import WorkspaceIcon from '@/components/launcher/WorkspaceIcon';
import type { Project } from '@/config/types';
import type { Task, TaskExecutionMode } from '@/../shared/types/task';
import { useTranslation } from 'react-i18next';
import { relativeTime, humanizeCron, formatTaskTriggerTime } from '@/utils/taskCenterUtils';
import { TaskItemActions, deriveTaskRowStatus } from './TaskItemActions';
import { lastExecutionOutcome, needsRecovery } from '../taskProjection';
import { ActivityIcon, ClockIcon, MessageCircleIcon, StopCircleIcon, XCircleIcon } from '@/components/icons';
import { CUSTOM_EVENTS } from '@/../shared/constants';
import type { LegacyCronRow } from './types';
import { isSupportedLocale } from '@/../shared/i18n';

export interface TaskListRowProps {
  task?: Task;
  legacy?: LegacyCronRow;
  sessionPath?: string | null;
  scoped?: boolean;
  project?: Project;
  workspaceName?: string;
  onWorkspace?: () => void;
  busy?: boolean;
  onOpen: () => void;
  onEdit?: () => void;
  onRun?: () => void;
  onStop?: () => void;
  onRerun?: () => void;
  onDelete?: () => void;
}

export function TaskListRow(props: TaskListRowProps) {
  const { task, legacy, busy, onOpen, onEdit, onRun, onStop, onRerun, onDelete } = props;
  const { t, i18n } = useTranslation('task');
  const locale = isSupportedLocale(i18n.language) ? i18n.language : 'zh-CN';
  const isLegacy = !!legacy && !task;
  const status = deriveTaskRowStatus(task ?? null);
  const name = task?.name ?? legacy?.name ?? '—';
  const workspacePath = task?.workspacePath ?? legacy?.workspacePath;
  const workspace = props.workspaceName || (workspacePath ? shortenPath(workspacePath) : '—');
  const command = task?.trigger?.detector.type === 'command';
  const category: TaskExecutionMode = task?.executionMode ?? inferLegacyCategory(legacy);
  const state = task?.executionState === 'running' ? 'executing' : task?.executionState ?? task?.status ?? 'archived';
  const format = (ms: number) => new Date(ms).toLocaleString(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const plan = isLegacy ? t('tasks.plan.legacy')
    : task?.cronExpression ? humanizeCron(task.cronExpression, locale) || task.cronExpression
    : task?.intervalMinutes ? formatInterval(task.intervalMinutes, locale)
    : category === 'scheduled' && task?.dispatchAt ? format(task.dispatchAt) : t(`tasks.plan.${category}`);
  const last = task?.lastExecution;
  const outcome = last && lastExecutionOutcome(last);
  const recovery = task && needsRecovery(task);
  // Status messages and executionError are free text and may contain local paths or logs.
  const transition = task?.statusHistory.at(-1);
  const reason = !recovery ? null
    : state === 'stop_failed' ? t('tasks.retryStopHint')
    : transition?.to === 'blocked' && transition.source === 'crash' ? t('tasks.interruptedHint')
    : t('tasks.blockedHint');
  const next = !recovery && task && task.status !== 'done' && task.status !== 'archived' ? task.nextExecutionAt : null;
  const planLabel = (command ? t('tasks.plan.command') + ' · ' : '') + plan
    + (task?.dispatchOrigin === 'attached-session' ? ' · ' + t('tasks.plan.external') : '');
  const openWorkspace = (event: React.MouseEvent) => {
    event.stopPropagation();
    props.onWorkspace?.();
  };
  const canOpenWorkspace = props.project && props.onWorkspace;
  const avatar = <WorkspaceIcon icon={props.project?.icon} size={29} />;

  return (
    <div
      data-task-row
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpen();
        }
      }}
      className="task-list-row group cursor-pointer text-left text-sm transition-colors hover:bg-[var(--hover-bg)] focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--accent)]">
      <div className="flex min-w-0 items-center gap-3">
        {!props.scoped && (canOpenWorkspace
          ? <button type="button" className="task-list-avatar rounded-lg hover:bg-[var(--hover-bg)]" title={workspacePath} aria-label={workspace} onClick={openWorkspace}>{avatar}</button>
          : <span className="task-list-avatar">{avatar}</span>)}
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium text-[var(--ink)]" title={name}>{name}</div>
          <div className="mt-1 flex min-w-0 items-center gap-1 text-xs text-[var(--ink-muted)]">
            {!props.scoped && <>
              {canOpenWorkspace
                ? <button type="button" title={workspacePath} onClick={openWorkspace} className="max-w-[48%] shrink-0 truncate hover:text-[var(--accent)]">{workspace}</button>
                : <span className="max-w-[48%] shrink-0 truncate" title={workspacePath}>{workspace}</span>}
              <span>·</span>
            </>}
            <span className="truncate" title={planLabel}>{planLabel}</span>
          </div>
        </div>
      </div>
      <div className="task-list-timing flex min-w-0 flex-col gap-1 text-xs tabular-nums text-[var(--ink-muted)]">
        {reason ? <span className="line-clamp-2 text-sm text-[var(--ink-secondary)]" title={reason}>{reason}</span>
          : task?.automation?.pending ? <span>{t('tasks.pending')}</span>
          : task?.admission ? <span>{t(`tasks.${task.admission}`)}</span>
          : next != null && <span className="flex items-baseline gap-2" title={format(next)}>
            <span className="shrink-0">{t(command && task?.nextExecutionKind !== 'ai' ? 'tasks.checkAt' : 'tasks.next')}</span>
            <span className="text-sm text-[var(--ink-secondary)]">{formatTaskTriggerTime(next, locale)}</span>
          </span>}
        {last ? <span className="flex items-center gap-2" title={format(last.at)}>
          {t('tasks.lastRun')}
          <span className={'flex shrink-0 items-center gap-1 ' + (outcome === 'failed' ? 'text-[var(--error)]' : '')}>
            {outcome === 'failed' && <XCircleIcon className="size-3.5" />}
            {t(outcome === 'interrupted' ? 'tasks.interruptedRun' : outcome === 'succeeded' ? 'tasks.passed' : 'tasks.failedRun')}
          </span>
          <span className="truncate">{relativeTime(last.at, locale)}</span>
        </span> : <span>{t('tasks.noRun')}</span>}
      </div>
      <span className="task-list-state flex items-center gap-1.5 whitespace-nowrap text-xs" data-state={state}>
        {state === 'executing' || state === 'checking' ? <ActivityIcon className="size-3.5" />
          : state === 'running' ? <span className="mx-1 size-1.5 rounded-full bg-[var(--accent-cool)]" />
          : state === 'stopped' ? <StopCircleIcon className="size-3.5" />
          : state === 'todo' ? <ClockIcon className="size-3.5" /> : null}
        {state !== 'deleted' && t(`tasks.rowState.${state}`)}
      </span>
      <div className="flex w-14 shrink-0 items-center justify-end gap-1">
        {task?.sessionIds.length && props.sessionPath !== null ? <ViewSessionButton task={task} path={props.sessionPath} /> : null}
        <TaskItemActions
          variant={isLegacy ? 'legacy' : 'task'}
          status={status}
          executionState={task?.executionState}
          canRerun={task?.dispatchOrigin !== 'attached-session'}
          busy={busy}
          onRun={onRun}
          onStop={onStop}
          onRerun={onRerun}
          onOpenDetail={onOpen}
          onEdit={onEdit}
          onDelete={onDelete}
        />
      </div>
    </div>
  );
}

function inferLegacyCategory(legacy?: LegacyCronRow): TaskExecutionMode {
  if (!legacy) return 'once';
  const sched = (legacy.raw as { schedule?: { kind?: string } }).schedule;
  const kind = sched?.kind;
  if (kind === 'loop') return 'loop';
  if (kind === 'at') return 'scheduled';
  return 'recurring';
}

function shortenPath(p: string): string {
  const parts = p.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

export function ViewSessionButton({ task, path }: { task?: Task; path?: string }) {
  const { t } = useTranslation('task');
  if (!task || task.sessionIds.length === 0) return null;
  const sessionId = task.sessionIds[task.sessionIds.length - 1];
  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!path && !task.workspacePath) return;
    window.dispatchEvent(
      new CustomEvent(CUSTOM_EVENTS.OPEN_SESSION_IN_NEW_TAB, {
        detail: { sessionId, workspacePath: path ?? task.workspacePath, historyEntrySource: 'task_run_history' },
      }),
    );
  };
  return (
    <div className="group/view-session relative opacity-0 transition-opacity group-hover:opacity-100 group-focus:opacity-100 focus-within:opacity-100">
      <button
        type="button"
        onClick={handleClick}
        aria-label={t('tasks.viewSessionTooltip')}
        className="flex items-center gap-1 rounded-[var(--radius-md)] p-1 text-xs text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--accent-cool)]"
      >
        <MessageCircleIcon className="h-3.5 w-3.5" strokeWidth={1.5} />

      </button>
      <span className="pointer-events-none absolute -bottom-7 right-0 z-30 whitespace-nowrap rounded-md bg-[var(--button-dark-bg)] p-1 text-xs text-[var(--button-dark-text)] opacity-0 shadow-lg transition-opacity group-hover/view-session:opacity-100">
        {t('tasks.viewSessionTooltip')}
      </span>
    </div>
  );
}
