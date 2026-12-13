// TaskStatusBadge — precise lifecycle state shown in Task Detail.
//
import type { TaskExecutionState, TaskStatus } from '@/../shared/types/task';
import { useTranslation } from 'react-i18next';

interface StatusStyle {
  bg: string;
  fg: string;
  /** Optional leading dot — used on "active" states to nudge scanning. */
  dot?: string;
}

const STATUS_STYLE: Record<TaskStatus, StatusStyle> = {
  todo: { bg: 'bg-[var(--line-strong)]', fg: 'text-[var(--ink-secondary)]' },
  running: {
    bg: 'bg-[var(--success-bg)]',
    fg: 'text-[var(--success)]',
    dot: 'bg-[var(--success)]',
  },
  verifying: {
    bg: 'bg-[var(--accent-warm-subtle)]',
    fg: 'text-[var(--accent-warm)]',
    dot: 'bg-[var(--accent-warm)]',
  },
  done: {
    bg: 'bg-[var(--success-bg)]',
    fg: 'text-[var(--success)]',
  },
  blocked: {
    bg: 'bg-[var(--warning-bg)]',
    fg: 'text-[var(--warning)]',
  },
  stopped: { bg: 'bg-[var(--line-strong)]', fg: 'text-[var(--ink-secondary)]' },
  archived: { bg: 'bg-[var(--line-strong)]', fg: 'text-[var(--ink-muted)]' },
  // Pseudo-state (soft-deleted) — only surfaces in audit views.
  deleted: { bg: 'bg-[var(--error-bg)]', fg: 'text-[var(--error)]' },
};

interface Props {
  status: TaskStatus;
  executionState?: TaskExecutionState;
  compact?: boolean;
}

const EXECUTION_STYLE: Record<TaskExecutionState, StatusStyle> = {
  checking: {
    bg: 'bg-[var(--accent-soft)]',
    fg: 'text-[var(--accent)]',
    dot: 'bg-[var(--accent)]',
  },
  running: {
    bg: 'bg-[var(--success-bg)]',
    fg: 'text-[var(--success)]',
    dot: 'bg-[var(--success)]',
  },
  stopping: {
    bg: 'bg-[var(--warning-bg)]',
    fg: 'text-[var(--warning)]',
    dot: 'bg-[var(--warning)]',
  },
  stop_failed: {
    bg: 'bg-[var(--error-bg)]',
    fg: 'text-[var(--error)]',
  },
};

export function TaskStatusBadge({ status, executionState, compact }: Props) {
  const { t } = useTranslation('task');
  const style = executionState ? EXECUTION_STYLE[executionState] : STATUS_STYLE[status];
  const label = executionState
    ? t(`badges.execution.${executionState}`)
    : status === 'running' || status === 'blocked' || status === 'stopped'
      ? t(`tasks.rowState.${status}`)
      : t(`badges.status.${status}`);
  const size = 'text-xs'; // compact 与常规已同档（Part 1 合并 10→11→12 的遗留三元塌缩）
  // Fixed height + leading-none so TaskStatusBadge and TaskCategoryBadge
  // render at identical pixel sizes side-by-side. TaskCategoryBadge
  // carries an h-3 icon which stretches its intrinsic line height; we
  // clamp both here so the row stays tidy.
  const height = compact ? 'h-[18px]' : 'h-5';
  const padding = compact ? 'px-1.5' : 'px-2';
  return (
    <span
      // `whitespace-nowrap` + `shrink-0` keep 2-character labels like
      // 「待启动」/「进行中」 on one line even when the parent row is a
      // tight flex layout (TaskDetailOverlay header with a long task
      // name). Without them CJK wraps as 待启\n动 when the row budget
      // is tight.
      className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[var(--radius-sm)] font-medium leading-none ${style.bg} ${style.fg} ${padding} ${height} ${size}`}
    >
      {style.dot && (
        <span
          className={`inline-block h-1.5 w-1.5 rounded-full ${style.dot}`}
          aria-hidden
        />
      )}
      {label}
    </span>
  );
}

export default TaskStatusBadge;
