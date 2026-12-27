import { useEffect, useState } from 'react';
import { isManagedScheduledJob } from '@/../shared/managedScheduledJob';
import type { Task } from '@/../shared/types/task';
import { taskCenterAvailable, taskList } from '@/api/taskCenter';
import { needsRecovery } from '@/components/task-center/taskProjection';
import { listenWithCleanup } from '@/utils/tauriListen';

// Single-session uses select_execution_session, including its legacy first-session fallback.
// A new-session schedule follows its most recently admitted turn.
export function projectTaskAttention(tasks: readonly Task[]) {
  let count = 0;
  const scheduled = new Set<string>();
  for (const task of tasks) {
    if (isManagedScheduledJob(task) || task.deleted) continue;
    if (needsRecovery(task)) count++;
    if (task.status !== 'running' || !(task.executionMode === 'recurring'
      || (task.executionMode === 'scheduled' && task.dispatchAt != null))) continue;
    const bound = task.preselectedSessionId?.trim();
    const id = task.runMode === 'single-session'
      ? bound || task.sessionIds[0] : task.sessionIds.at(-1) || bound;
    if (id) scheduled.add(id);
  }
  return { count, scheduled };
}

export function useTaskAttention() {
  const [attention, setAttention] = useState(() => projectTaskAttention([]));
  useEffect(() => {
    if (!taskCenterAvailable()) return;
    const controller = new AbortController();
    const { signal } = controller;
    let busy = false;
    let pending = false;
    async function refresh() {
      if (busy) { pending = true; return; }
      busy = true;
      do {
        pending = false;
        try {
          const rows = await taskList({});
          if (!signal.aborted && !pending) setAttention(projectTaskAttention(rows));
        } catch {
          // An unavailable store is not an empty task list. Retry on the next event.
        }
      } while (pending && !signal.aborted);
      busy = false;
    }
    for (const name of [
      'task:updated', 'task:status-changed', 'task:session-appended', 'task:session-rebound',
      'task:execution-complete', 'cron:execution-state-changed',
    ]) {
      void listenWithCleanup(name, refresh, signal);
    }
    void refresh();
    return () => controller.abort();
  }, []);
  return attention;
}
