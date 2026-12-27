import { workspacePathsEqual } from '@/../shared/workspacePath';
import type { Task, TaskLastExecution } from '@/../shared/types/task';

export type TaskFilter = 'current' | 'done' | 'archived';
export type TaskSort = 'priority' | 'next' | 'workspace';

export function lastExecutionOutcome(last: TaskLastExecution) {
  if (last.interrupted === true) return 'interrupted';
  return last.success ? 'succeeded' : 'failed';
}

// Older callers stored the path itself as workspaceId. A stable ID must not
// be rebound to a new workspace merely because it reused a directory.
export function matchesProject(task: Pick<Task, 'workspaceId' | 'workspacePath'>, project: { id: string; path: string }) {
  if (task.workspaceId && !workspacePathsEqual(task.workspaceId, task.workspacePath)) {
    return task.workspaceId === project.id;
  }
  return workspacePathsEqual(task.workspacePath, project.path);
}

export function needsRecovery(task: Task) {
  return !task.deleted && task.status !== 'deleted' && task.status !== 'done' && task.status !== 'archived' &&
    (task.status === 'blocked' || task.executionState === 'stop_failed');
}

export function filterTasks(tasks: Task[]) {
  const groups: Record<TaskFilter | 'attention', Task[]> = { current: [], attention: [], done: [], archived: [] };
  for (const task of tasks) {
    if (task.deleted || task.status === 'deleted') continue;
    if (task.status === 'done' || task.status === 'archived') groups[task.status].push(task);
    else {
      groups.current.push(task);
      if (needsRecovery(task)) groups.attention.push(task);
    }
  }
  return groups;
}

function priority(task: Task) {
  if (task.status === 'done' || task.status === 'archived') return 6;
  if (needsRecovery(task)) return 0;
  if (task.executionState) return 1;
  return { verifying: 2, running: 3, todo: 4, stopped: 5, done: 6, archived: 6, deleted: 7, blocked: 0 }[task.status];
}

export function compareTasks(a: Task, b: Task, order: TaskSort, workspaceName: (task: Task) => string) {
  const next = (a.nextExecutionAt ?? Infinity) - (b.nextExecutionAt ?? Infinity);
  const primary = order === 'workspace' ? workspaceName(a).localeCompare(workspaceName(b))
    : order === 'next' ? next : priority(a) - priority(b) || (priority(a) < 6 ? next : 0);
  return primary || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
}
