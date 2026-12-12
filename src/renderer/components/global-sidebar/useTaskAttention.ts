import { useEffect, useState } from 'react';
import { isManagedScheduledJob } from '@/../shared/managedScheduledJob';
import { taskCenterAvailable, taskList } from '@/api/taskCenter';
import { needsRecovery } from '@/components/task-center/taskProjection';
import { listenWithCleanup } from '@/utils/tauriListen';

export function useTaskAttention() {
  const [count, setCount] = useState(0);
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
          if (!signal.aborted && !pending) setCount(rows.filter(task => !isManagedScheduledJob(task) && needsRecovery(task)).length);
        } catch {
          // An unavailable store is not an empty task list. Retry on the next event.
        }
      } while (pending && !signal.aborted);
      busy = false;
    }
    for (const name of ['task:updated', 'task:status-changed', 'cron:execution-state-changed']) {
      void listenWithCleanup(name, refresh, signal);
    }
    void refresh();
    return () => controller.abort();
  }, []);
  return count;
}
