import { CUSTOM_EVENTS } from '@/../shared/constants';
import type { Task } from '@/../shared/types/task';

// Ephemeral return path owned by the settings panel that opened the application dialog.
export interface TaskCreateReturn {
  onCreated?: (task: Task) => boolean;
  onLeaveSettings?: () => void;
}

export function locateInList(view: 'records', id?: string): boolean;
export function locateInList(view: 'taskcenter', id: string): boolean;
export function locateInList(view: 'records' | 'taskcenter', id?: string) {
  const detail = { view, id, opened: false };
  window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_TASK_CENTER, { detail }));
  return detail.opened;
}
