import { useEffect, useRef, useState } from 'react';
import { workspacePathsEqual } from '@/../shared/workspacePath';
import type { Task } from '@/../shared/types/task';
import type { ListTarget } from '@/features/task-center/tabContract';
import { TaskListPanel } from '@/components/task-center/TaskListPanel';

interface Props {
  workspacePath: string;
  workspaceId: string;
  onLeaveSettings?: () => void;
  onCreateTask?: (onCreated: (task: Task) => boolean) => void;
}

export default function AgentTasksSection({ workspacePath, workspaceId, onLeaveSettings, onCreateTask }: Props) {
  const [target, setTarget] = useState<ListTarget>();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return <TaskListPanel workspaceId={workspaceId} onLeaveSettings={onLeaveSettings} workspacePath={workspacePath} target={target}
    onTargetConsumed={(_, generation) => setTarget(value => value?.generation === generation ? undefined : value)}
    onCreateTask={() => onCreateTask?.(task => {
      if (!mounted.current || !workspacePathsEqual(task.workspacePath, workspacePath)) return false;
      setTarget({ id: task.id, generation: Date.now() });
      return true;
    })} />;
}
