// SummaryCard — the preview-overlay "task at a glance" block.
//
// Replaces the previous two sections (`<Meta>` + `<RunStatsSection>`)
// with a flat summary group whose information architecture matches the edit
// panel: schedule + workspace/agent + run stats + tags + end
// conditions, in priority order, with low-value fields hidden behind
// a "展开更多详情" fold.
//
// Why here (not inline in TaskDetailOverlay): the layout is long
// enough to warrant its own file, and the schedule readout needs its
// own local state (async cronstrue load) that's cleanest kept local.

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ChevronDownIcon,
  ChevronRightIcon,
} from '@/components/icons';

import { useAgentStatuses } from '@/hooks/useAgentStatuses';
import { useConfig } from '@/hooks/useConfig';
import {
  summarizeSchedule,
  type ScheduleSummary,
} from '@/utils/scheduleSummary';
import { formatTaskTriggerTime, relativeTime } from '@/utils/taskCenterUtils';
import { lastExecutionOutcome, needsRecovery, matchesProject } from './taskProjection';
import type { Task, TaskRunStats } from '@/../shared/types/task';
import { isSupportedLocale } from '@/../shared/i18n';

interface Props {
  task: Task;
  stats: TaskRunStats | null;
  trigger?: ReactNode;
  onOpenLatest?: () => void;
}

export function SummaryCard({ task, stats, trigger, onOpenLatest }: Props) {
  const { t, i18n } = useTranslation('task');
  const locale = isSupportedLocale(i18n.language) ? i18n.language : 'zh-CN';
  const { projects, config } = useConfig();
  const { statuses } = useAgentStatuses();
  const workspace = useMemo(
    () => projects.find(project => matchesProject(task, project)) ?? null,
    [projects, task],
  );
  // Agent names are keyed by the Rust `agent.id` UUID on workspaces;
  // resolve to a human-readable name so the preview doesn't show a raw
  // `2c381cc2-…` string. Keep IDs in the expanded diagnostics only.
  const agentLabel = useMemo(() => {
    const id = workspace?.agentId;
    if (!id) return null;
    return config?.agents?.find(agent => agent.id === id)?.name || statuses[id]?.agentName || null;
  }, [workspace?.agentId, statuses, config?.agents]);

  const [schedule, setSchedule] = useState<ScheduleSummary | null>(null);
  // Prefer the Rust-computed next fire (from `stats.nextExecutionAt`) so
  // the overlay and the scheduler agree on what "下次触发" means — avoids
  // cron-parser / tz drift between the two layers.
  const nextExecutionAt = task.nextExecutionAt === undefined ? stats?.nextExecutionAt : task.nextExecutionAt;
  useEffect(() => {
    let cancelled = false;
    void summarizeSchedule(task, nextExecutionAt, locale).then((s) => {
      if (!cancelled) setSchedule(s);
    });
    return () => {
      cancelled = true;
    };
  }, [task, nextExecutionAt, locale]);


  const showEndConditions =
    (task.executionMode === 'recurring' || task.executionMode === 'scheduled' || task.executionMode === 'loop') &&
    !!(
      task.endConditions?.deadline ||
      task.endConditions?.maxExecutions ||
      task.endConditions?.aiCanExit === false
    );

  const last = task.lastExecution;
  const outcome = last && lastExecutionOutcome(last);
  const transition = task.statusHistory.at(-1);
  const recovery = needsRecovery(task);
  const existing = task.runMode === 'single-session' && !!(task.preselectedSessionId || task.sessionIds.length);
  const endConditionCell: ReactNode | null = showEndConditions
    ? (() => {
        const bits: string[] = [];
        if (task.endConditions?.deadline) {
          bits.push(
            t('summary.deadline', {
              time: new Date(task.endConditions.deadline).toLocaleString(locale),
            }),
          );
        }
        if (task.endConditions?.maxExecutions) {
          bits.push(t('summary.maxExecutions', { count: task.endConditions.maxExecutions }));
        }
        if (task.endConditions?.aiCanExit === false) {
          bits.push(t('summary.aiCannotExit'));
        }
        return bits.join(' · ');
      })()
    : null;

  const [detailsOpen, setDetailsOpen] = useState(false);
  const toggleDetails = useCallback(() => setDetailsOpen((v) => !v), []);
  return (
    <div className="min-w-0">
      <h3 className="mb-3 text-sm font-semibold">{t('summary.overview')}</h3>
      {recovery && (
        <div className="mb-3 break-words rounded-xl border border-[var(--accent-warm)]/15 bg-[var(--accent-warm-subtle)] px-3 py-2.5 text-sm text-[var(--accent-warm)]">
          {task.executionState === 'stop_failed' ? t('tasks.retryStopHint')
            : transition?.to === 'blocked' && transition.source === 'crash' ? t('tasks.interruptedHint') : t('summary.review')}
        </div>
      )}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
        <MetaRow
          k={t('dispatch.sectionExecution')}
          v={
            <>
              {schedule?.title ?? t('summary.computing')}
              {schedule?.timezone && schedule.timezone !== Intl.DateTimeFormat().resolvedOptions().timeZone && (
                <div className="text-xs text-[var(--ink-muted)]">{schedule.timezone}</div>
              )}
            </>
          }
        />
        {task.status === 'running' && nextExecutionAt != null && (
          <MetaRow
            k={t(task.trigger?.detector.type === 'command' && task.nextExecutionKind !== 'ai' ? 'summary.nextCheck' : 'tasks.orderBy.next')}
            v={
              <time title={schedule?.next ?? new Date(nextExecutionAt).toLocaleString(locale)}>
                {formatTaskTriggerTime(nextExecutionAt, locale)}
              </time>
            }
          />
        )}
        <MetaRow
          k={t('summary.executionCount')}
          v={t('summary.executionCountValue', { count: task.executionCount ?? stats?.executionCount ?? 0 })}
        />
        {endConditionCell && <MetaRow k={t('summary.endConditions')} v={endConditionCell} />}
        <MetaRow
          k={t('summary.lastRun')}
          v={
            last ? (
              <div>
                <div className="flex flex-wrap gap-x-2">
                  <span className={outcome === 'interrupted' ? 'text-[var(--ink-muted)]'
                    : outcome === 'succeeded' ? 'text-[var(--success)]' : 'text-[var(--error)]'}>
                    {t(outcome === 'interrupted' ? 'tasks.interruptedRun' : outcome === 'succeeded' ? 'summary.succeeded' : 'summary.failed')}
                  </span>
                  <time title={new Date(last.at).toLocaleString(locale)}>{relativeTime(last.at, locale)}</time>
                  {(outcome !== 'interrupted' || last.durationMs > 0) && (
                    <span className="text-[var(--ink-muted)]">{(last.durationMs / 1000).toFixed(1)}s</span>
                  )}
                </div>
                {last.error && (
                  <details className="mt-1 text-xs text-[var(--ink-muted)]">
                    <summary className="cursor-pointer">{t(outcome === 'interrupted' ? 'summary.interruptionDetails' : 'summary.errorDetails')}</summary>
                    <p className={'mt-1 break-words ' + (outcome === 'interrupted' ? '' : 'text-[var(--error)]')}>{last.error}</p>
                  </details>
                )}
                {onOpenLatest && (
                  <button onClick={onOpenLatest} className="mt-1 text-xs text-[var(--accent)] hover:underline">
                    {t('summary.recentLink')}
                  </button>
                )}
              </div>
            ) : (
              t('tasks.noRun')
            )
          }
        />
      </dl>
      {task.executionError && <p className="mt-2 break-words text-xs text-[var(--error)]">{task.executionError}</p>}
      {trigger}
      <h3 className="mb-3 mt-4 border-t border-[var(--line-subtle)] pt-4 text-sm font-semibold">{t('summary.configuration')}</h3>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
        <MetaRow k={t('summary.workspace')} v={workspace?.displayName || workspace?.name || t('summary.unknownWorkspace')} />
        {agentLabel && agentLabel !== (workspace?.displayName || workspace?.name) && <MetaRow k="Agent" v={agentLabel} />}
        {task.runMode && <MetaRow k={t('summary.runMode')} v={t(task.runMode === 'single-session' ? 'summary.runModeSingle' : 'summary.runModeNew')} />}
        <MetaRow k={t('summary.modelLabel')} v={existing ? t('summary.existing') : task.model || t('summary.followAgent')} />
        {task.tags.length > 0 && (
          <MetaRow
            k={t('summary.tags')}
            v={
              <span className="flex flex-wrap gap-1">
                {task.tags.map((t) => (
                  <span
                    key={t}
                    className="rounded-[var(--radius-sm)] bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs text-[var(--ink-muted)]"
                  >
                    #{t}
                  </span>
                ))}
              </span>
            }
          />
        )}
      </dl>

      {/* "展开更多详情" toggle — low-frequency fields behind a fold.
          Font size + spacing mirror the table above (12px, gap-y-1.5)
          so the fold reads as a natural continuation of the same row
          rhythm, not a visually demoted appendix. */}
      <button
        type="button"
        onClick={toggleDetails}
        className="mt-2.5 flex items-center gap-1 text-xs text-[var(--ink-muted)]/70 transition-colors hover:text-[var(--ink-muted)]"
      >
        {detailsOpen ? (
          <ChevronDownIcon className="h-3 w-3" />
        ) : (
          <ChevronRightIcon className="h-3 w-3" />
        )}
        {detailsOpen ? t('summary.collapseDetails') : t('summary.expandDetails')}
      </button>

      {detailsOpen && (
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-5 gap-y-1.5 border-t border-[var(--line-subtle)] pt-2 text-xs">
          <MetaRow k={t('summary.createdAt')} v={new Date(task.createdAt).toLocaleString(locale)} />
          <MetaRow k={t('summary.updatedAt')} v={new Date(task.updatedAt).toLocaleString(locale)} />
          {task.workspacePath && <MetaRow k={t('summary.workspacePath')} v={task.workspacePath} mono />}
          {task.cronTimezone && <MetaRow k="TZ" v={task.cronTimezone} />}
          <MetaRow k="ID" v={task.id} mono />
          {task.runMode === 'single-session' && task.preselectedSessionId && (
            <MetaRow k={t('trigger.targetSession')} v={task.preselectedSessionId} mono />
          )}
          {task.permissionMode === undefined && <MetaRow k={t('summary.permissionOverride')} v={t('summary.maximum')} />}
          {task.mcpEnabledServers === undefined && <MetaRow k={t('summary.mcpOverride')} v={t(existing ? 'summary.existing' : 'summary.inheritedTools')} />}
          {task.providerId !== undefined && (
            <MetaRow
              k={t('summary.providerOverride')}
              v={task.providerId || t('summary.explicitEmpty')}
              mono
            />
          )}
          {task.model !== undefined && existing && (
            <MetaRow
              k={t('summary.modelOverride')}
              v={task.model || t('summary.explicitEmpty')}
              mono
            />
          )}
          {task.permissionMode !== undefined && (
            <MetaRow k={t('summary.permissionOverride')} v={task.permissionMode} mono />
          )}
          {task.runtime !== undefined && (
            <MetaRow k={t('summary.runtimeOverride')} v={task.runtime} mono />
          )}
          {task.runtimeConfig !== undefined && (
            <MetaRow
              k={t('summary.runtimeConfigOverride')}
              v={JSON.stringify(task.runtimeConfig)}
              mono
            />
          )}
          {task.mcpEnabledServers !== undefined && (
            <MetaRow
              k={t('summary.mcpOverride')}
              v={task.mcpEnabledServers.length > 0
                ? task.mcpEnabledServers.join(', ')
                : t('summary.noMcpServers')}
              mono
            />
          )}
          {stats?.schedulerStatus && (
            <MetaRow k={t('summary.scheduler')} v={stats.schedulerStatus} mono />
          )}
          {stats?.sessionCount != null && stats.sessionCount > 0 && (
            <MetaRow k={t('summary.sessionCount')} v={String(stats.sessionCount)} />
          )}
          {workspace?.agentId && (
            <MetaRow k="Agent ID" v={workspace.agentId} mono />
          )}
        </dl>
      )}
    </div>
  );
}

function MetaRow({
  k,
  v,
  mono,
}: {
  k: string;
  v: ReactNode;
  mono?: boolean;
}) {
  return (
    <>
      <dt className="whitespace-nowrap text-[var(--ink-muted)]/70">{k}</dt>
      <dd
        className={`min-w-0 text-[var(--ink)] ${
          mono ? 'font-mono' : ''
        } break-words [overflow-wrap:anywhere]`}
      >
        {v}
      </dd>
    </>
  );
}

export default SummaryCard;
