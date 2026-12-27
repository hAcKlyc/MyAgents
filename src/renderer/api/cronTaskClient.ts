// Compatibility client for scheduled Tasks. Command names remain `cron`, but
// Rust writes TaskStore and arms TaskSchedulerController.

import { isTauriEnvironment } from '@/utils/browserMock';
import type { ImageAttachment } from '@/components/chat-input/types';
import { USER_IMAGE_ATTACHMENT_MAX_BYTES } from '../../shared/fileTypes';
import type { CronTask, CronTaskConfig, CronRunRecord, CronSchedule, CronEndConditions, CronDelivery } from '@/types/cronTask';

// Cached invoke function to avoid repeated dynamic imports
let cachedInvoke: typeof import('@tauri-apps/api/core').invoke | null = null;

/**
 * Get the invoke function, caching it for subsequent calls
 */
async function getInvoke(): Promise<typeof import('@tauri-apps/api/core').invoke> {
  if (!cachedInvoke) {
    const { invoke } = await import('@tauri-apps/api/core');
    cachedInvoke = invoke;
  }
  return cachedInvoke;
}

/**
 * Helper to invoke a Tauri command with environment check
 * Throws error if not in Tauri environment
 */
async function invokeCommand<T>(cmd: string, args?: Record<string, unknown>, canSubmit?: () => boolean): Promise<T> {
  if (!isTauriEnvironment()) {
    throw new Error('Cron tasks are only available in Tauri environment');
  }
  const invoke = await getInvoke();
  if (canSubmit && !canSubmit()) throw new DOMException('Task creation canceled', 'AbortError');
  return invoke<T>(cmd, args);
}

/**
 * Helper to invoke a Tauri command with fallback for non-Tauri environment
 * Returns fallback value if not in Tauri environment
 */
async function invokeCommandWithFallback<T>(
  cmd: string,
  args: Record<string, unknown> | undefined,
  fallback: T
): Promise<T> {
  if (!isTauriEnvironment()) {
    return fallback;
  }
  const invoke = await getInvoke();
  return invoke(cmd, args);
}

// ============= Scheduled Task compatibility operations =============

/** Create a new cron task */
export const createCronTask = (config: CronTaskConfig): Promise<CronTask> =>
  invokeCommand('cmd_create_cron_task', { config });

type StartReceipt = { task: CronTask; error?: string | null };

export type ReadCronDraft = () => 'active' | 'canceled' | 'detached';

/** The same receipt policy applies to standalone and current-session Tasks. */
export async function createAndStartCronTask(
  { images, readDraft, onCancelFailure, ...config }: CronTaskConfig & {
    images?: ImageAttachment[];
    readDraft?: ReadCronDraft;
    onCancelFailure?: (taskId: string) => void;
  },
): Promise<StartReceipt> {
  const receipt = await submitTask(config, images, () => !readDraft || readDraft() === 'active');
  const state = readDraft?.();
  if (!state || state === 'active') return receipt;
  // Leaving the page does not cancel an accepted Task. Only an explicit
  // withdrawal or replacement may stop it, and neither may delete the row.
  if (state === 'canceled' && receipt.task.status === 'running') {
    try {
      await stopCronTask(receipt.task.id);
    } catch {
      onCancelFailure?.(receipt.task.id);
    }
  }
  throw new DOMException('Task draft is no longer current', 'AbortError');
}

async function submitTask(
  config: CronTaskConfig,
  images: ImageAttachment[] | undefined,
  canSubmit: () => boolean,
): Promise<StartReceipt> {
  const command = 'cmd_create_and_start_cron_task';
  if (!images?.length) return invokeCommand(command, { config }, canSubmit);

  // Native drops already live in the user attachment store. For clipboard
  // images use the FS plugin's binary writer, never a base64 command payload.
  const imageRefs: string[] = [];
  const imageRequestId = crypto.randomUUID();
  const draft = 'task-draft-' + imageRequestId;
  let folder: string | undefined;
  const { mkdir, writeFile, remove } = await import('@tauri-apps/plugin-fs');
  try {
    for (const image of images) {
      if (image.source === 'attachment_ref' && image.relativePath) {
        imageRefs.push(image.relativePath);
        continue;
      }
      const bytes = image.file.size
        ? new Uint8Array(await image.file.arrayBuffer())
        : Uint8Array.from(atob(image.preview.split(',')[1] ?? ''), ch => ch.charCodeAt(0));
      if (!bytes.length || bytes.length > USER_IMAGE_ATTACHMENT_MAX_BYTES) {
        throw new Error('Invalid task image');
      }
      const { join } = await import('@tauri-apps/api/path');
      if (!folder) {
        const { getConfigDir } = await import('@/config/services/configStore');
        const attachments = await join(await getConfigDir(), 'attachments');
        await mkdir(attachments, { recursive: true });
        const dir = await join(attachments, draft);
        await mkdir(dir);
        folder = dir;
      }
      const name = String(imageRefs.length + 1);
      await writeFile(await join(folder, name), bytes, { createNew: true });
      imageRefs.push(draft + '/' + name);
    }
    try {
      return await invokeCommand<StartReceipt>(command, { config, imageRefs, imageRequestId }, canSubmit);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error;
      // Check the original submission, never match by prompt or create it again.
      const [task] = await invokeCommand<CronTask[]>('cmd_get_cron_tasks', { imageRequestId }).catch(async () => {
        const { i18n } = await import('@/i18n');
        throw new Error(i18n.t('chat:input.scheduledCreationUnknown'));
      });
      if (!task) throw error;
      if (task.status !== 'stopped') return { task };
      const { i18n } = await import('@/i18n');
      return { task, error: i18n.t('chat:input.scheduledCheckStatus') };
    }
  } finally {
    // Exclusive directory ownership covers partial writes too. Cleanup must
    // not delay delivery of a running Task's receipt and scheduler events.
    if (folder) void remove(folder, { recursive: true }).catch(() => undefined);
  }
}

/** Start a cron task */
export const startCronTask = (taskId: string): Promise<CronTask> =>
  invokeCommand('cmd_start_cron_task', { taskId });

/** Stop a cron task with optional exit reason */
export const stopCronTask = (taskId: string, exitReason?: string): Promise<CronTask> =>
  invokeCommand('cmd_stop_cron_task', { taskId, exitReason });

/** Delete a cron task */
export const deleteCronTask = (taskId: string): Promise<void> =>
  invokeCommand('cmd_delete_cron_task', { taskId });

/** Get a cron task by ID */
export const getCronTask = (taskId: string): Promise<CronTask> =>
  invokeCommand('cmd_get_cron_task', { taskId });

/** Get all cron tasks */
export const getAllCronTasks = (): Promise<CronTask[]> =>
  invokeCommandWithFallback('cmd_get_cron_tasks', undefined, []);

/** Get cron tasks for a specific workspace */
export const getWorkspaceCronTasks = (workspacePath: string): Promise<CronTask[]> =>
  invokeCommandWithFallback('cmd_get_workspace_cron_tasks', { workspacePath }, []);

/** Get active cron task for a session (running only) */
export const getSessionCronTask = (sessionId: string): Promise<CronTask | null> =>
  invokeCommandWithFallback('cmd_get_session_cron_task', { sessionId }, null);

// ============= Background Session Queries =============

/** Get session IDs that have active background completions */
export const getBackgroundSessions = (): Promise<string[]> =>
  invokeCommandWithFallback('cmd_get_background_sessions', undefined, []);

/** Check if a task is currently executing */
export const isTaskExecuting = (taskId: string): Promise<boolean> =>
  invokeCommandWithFallback('cmd_is_task_executing', { taskId }, false);

// ============= Cron Task Run History =============

/** Get execution history (run records) for a cron task */
export const getCronRuns = (taskId: string, limit?: number): Promise<CronRunRecord[]> =>
  invokeCommandWithFallback('cmd_get_cron_runs', { taskId, limit }, []);

// ============= Cron Task Field Updates =============

export interface CronTaskFieldUpdate {
  notification?: import('@/../shared/types/task').NotificationConfig;
  name?: string;
  prompt?: string;
  schedule?: CronSchedule;
  intervalMinutes?: number;
  endConditions?: CronEndConditions;
  notifyEnabled?: boolean;
  model?: string;
  permissionMode?: string;
  delivery?: CronDelivery;
  clearDelivery?: boolean;
}

export function normalizeCronTaskFieldUpdate(fields: CronTaskFieldUpdate): CronTaskFieldUpdate {
  const normalized = { ...fields };
  if (!normalized.schedule) {
    return normalized;
  }

  if (normalized.schedule.kind === 'every') {
    normalized.intervalMinutes = normalized.schedule.minutes;
  } else {
    delete normalized.intervalMinutes;
  }

  return normalized;
}

/** Update editable fields of a cron task */
export const updateCronTaskFields = (
  taskId: string,
  fields: CronTaskFieldUpdate
): Promise<CronTask> =>
  invokeCommand('cmd_update_cron_task_fields', { taskId, ...normalizeCronTaskFieldUpdate(fields) });
