import { formatInterval } from '@/utils/scheduleSummary';
import WorkspaceIcon from '@/components/launcher/WorkspaceIcon';
import type { Project } from '@/config/types';
import type { Task, TaskExecutionMode } from '@/../shared/types/task';
import { useTranslation } from 'react-i18next';
import { relativeTime, humanizeCron } from '@/utils/taskCenterUtils';
import { TaskItemActions, deriveTaskRowStatus } from './TaskItemActions';
import { MessageCircleIcon } from '@/components/icons';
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
  highlighted?: boolean;
  busy?: boolean;
  onOpen: () => void;
  onEdit?: () => void;
  onRun?: () => void;
  onStop?: () => void;
  onRerun?: () => void;
  onDelete?: () => void;
}

export function TaskListRow(props: TaskListRowProps) {
  const { task, legacy, highlighted, busy, onOpen, onEdit, onRun, onStop, onRerun, onDelete } = props;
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
  const workspaceLabel = !props.scoped && <button type="button" disabled={!props.project}
    title={workspacePath} onClick={event => { event.stopPropagation(); props.onWorkspace?.(); }}
    className="flex min-w-0 items-center gap-1.5 truncate text-[var(--ink-muted)] enabled:hover:text-[var(--accent)]">
    {props.project && <WorkspaceIcon icon={props.project.icon} size={14} />}
    <span className="truncate">{workspace}</span>
  </button>;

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
      className={'group flex min-h-[58px] w-full cursor-pointer items-center gap-3 border-b border-[var(--line-subtle)] px-2 py-2 text-left text-sm transition-colors hover:bg-[var(--hover-bg)] focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--accent)] ' + (highlighted ? 'bg-[var(--accent-warm-subtle)]' : '')}>
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium text-[var(--ink)]" title={name}>{name}</div>
        <div className="mt-0.5 flex min-w-0 items-center gap-2 text-xs text-[var(--ink-muted)]">
          <span className="truncate" title={plan}>{command && t('tasks.plan.command') + ' · '}{plan}{task?.dispatchOrigin === 'attached-session' && ' · ' + t('tasks.plan.external')}</span>
          {!props.scoped && <span className="max-w-[45%] truncate @[830px]/task-panel:hidden">{workspaceLabel}</span>}
        </div>
      </div>
      {!props.scoped && <div className="hidden w-36 overflow-hidden @[830px]/task-panel:flex">{workspaceLabel}</div>}
      <span className="hidden w-28 truncate text-[var(--ink-secondary)] @[510px]/task-panel:block">
        {task?.nextExecutionAt ? (command ? t('tasks.checkAt') + ' ' : '') + format(task.nextExecutionAt) : '—'}
      </span>
      <span className="hidden w-36 items-center gap-1.5 truncate @[670px]/task-panel:flex">
        {last ? <><span className={last.success ? 'text-[var(--success)]' : 'text-[var(--error)]'}>{t(last.success ? 'tasks.passed' : 'tasks.failedRun')}</span>
          <span className="truncate text-xs text-[var(--ink-muted)]" title={format(last.at)}>{relativeTime(last.at, locale)}</span></> : <span className="text-xs text-[var(--ink-muted)]">{t('tasks.noRun')}</span>}
      </span>
      <div className="flex w-32 shrink-0 items-center justify-end gap-1">
        {task?.sessionIds.length && props.sessionPath !== null ? <ViewSessionButton task={task} path={props.sessionPath} /> : null}
        <span className={'min-w-0 truncate text-xs ' + (state === 'blocked' || state === 'stop_failed' ? 'text-[var(--error)]' : 'text-[var(--ink-secondary)]')}>
          {state !== 'deleted' && t(`tasks.rowState.${state}`)}
        </span>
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

/** Best guess at the "kind" of a legacy cron from its schedule shape —
 *  same logic as TaskCardItem; kept local so the two files stay
 *  independent of each other's internals. */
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
      <span className="pointer-events-none absolute -bottom-7 left-1/2 z-30 -translate-x-1/2 whitespace-nowrap rounded-md bg-[var(--button-dark-bg)] p-1 text-xs text-[var(--button-dark-text)] opacity-0 shadow-lg transition-opacity group-hover/view-session:opacity-100">
        {t('tasks.viewSessionTooltip')}
      </span>
    </div>
  );
}
