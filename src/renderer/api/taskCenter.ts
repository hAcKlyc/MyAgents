import { track } from '@/analytics';
import type { PickerPage } from './pickerPage';
// Task Center API — thin wrappers around Tauri invoke()
// Handles both Tauri (desktop) and browser dev mode (no-op fallback).

import type {
  Thought,
  ThoughtArchiveFilter,
  ThoughtCreateInput,
  ThoughtUpdateInput,
} from '@/../shared/types/thought';
import type {
  RecordDetail,
  RecordListFilter,
  RecordMergeResult,
  RecordSummary,
  TextRecordCreateInput,
  TextRecordUpdateInput,
} from '@/../shared/types/record';
import type {
  Task,
  TaskCreateAttachedInput,
  TaskCreateDirectInput,
  TaskListFilter,
  TaskRunStats,
  TaskTrigger,
  TaskTriggerCheckNowResult,
  TaskTriggerRuntimeState,
  TaskTriggerTestResponse,
  TaskUpdateInput,
  TaskUpdateStatusInput,
} from '@/../shared/types/task';
import type {
  TaskComment,
  TaskCommentContextPage,
  TaskCommentPage,
} from '@/../shared/types/taskComment';

function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

async function inv<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) {
    throw new Error(
      `Task Center commands require Tauri runtime; ran in browser mode: ${cmd}`,
    );
  }
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}

// ==================== Thoughts ====================

// Legacy names below remain thin compatibility wrappers. New surfaces use
// these canonical Record APIs and never read the legacy Thought directory.
export function recordCreate(
  input: TextRecordCreateInput,
  surface: 'launcher_input' | 'task_center' = 'task_center',
): Promise<RecordDetail> {
  return inv('cmd_record_create', { input, surface });
}

export function recordList(
  filter?: RecordListFilter,
): Promise<RecordSummary[]> {
  return inv('cmd_record_list', { filter });
}

export function recordGet(id: string): Promise<RecordDetail | null> {
  return inv('cmd_record_get', { id });
}

export function recordUpdateText(
  input: TextRecordUpdateInput,
): Promise<RecordDetail> {
  return inv('cmd_record_update_text', { input });
}

export function recordSetArchived(
  id: string,
  archived: boolean,
  surface: 'record_detail' | 'task_center' = 'task_center',
): Promise<RecordDetail> {
  return inv('cmd_record_set_archived', { id, archived, surface });
}

export function recordDelete(
  id: string,
  surface: 'record_detail' | 'task_center' = 'task_center',
): Promise<void> {
  return inv('cmd_record_delete', { id, surface });
}

export function recordMergeText(
  sourceIds: string[],
): Promise<RecordMergeResult> {
  return inv('cmd_record_merge_text', { sourceIds });
}

export function thoughtCreate(
  input: ThoughtCreateInput,
  surface: 'launcher_input' | 'task_center' = 'task_center',
): Promise<Thought> {
  return inv('cmd_thought_create', { input, surface });
}

export function thoughtList(filter?: {
  tag?: string;
  query?: string;
  limit?: number;
  /**
   * Archive-state view filter (v0.2.16). Omit ≡ `'active'`. Pass `'all'`
   * if the caller really does want both (e.g. search). Bottom line: the
   * default behavior hides archived thoughts.
   */
  archived?: ThoughtArchiveFilter;
}): Promise<Thought[]> {
  return inv('cmd_thought_list', { filter });
}

export function thoughtListPage(query: string, cursor: string | null, limit: number): Promise<PickerPage<Thought>> {
  return inv('cmd_thought_list_page', { query, cursor, limit });
}

export function thoughtGet(id: string): Promise<Thought | null> {
  return inv('cmd_thought_get', { id });
}

export function thoughtUpdate(input: ThoughtUpdateInput): Promise<Thought> {
  return inv('cmd_thought_update', { input });
}

export function thoughtDelete(id: string): Promise<void> {
  return inv('cmd_thought_delete', { id, surface: 'task_center' });
}

/**
 * Toggle a thought's archive flag (v0.2.16). Idempotent — re-archiving an
 * already-archived thought is a no-op. Returns the updated Thought.
 */
export function thoughtSetArchived(
  id: string,
  archived: boolean,
): Promise<Thought> {
  return inv('cmd_thought_set_archived', {
    id,
    archived,
    surface: 'task_center',
  });
}

/** Per-source delete failure surfaced by `thoughtMerge` — the merge itself
 *  succeeds (the new thought is committed), but the named source's physical
 *  delete failed. The renderer prompts the user to manually clean up. */
export interface MergeSourceDeleteFailure {
  id: string;
  error: string;
}

/** Result of `thoughtMerge`. `merged` is always present; `failedSourceDeletes`
 *  lists any sources whose physical delete failed after the merge committed. */
export interface ThoughtMergeResult {
  merged: Thought;
  failedSourceDeletes: MergeSourceDeleteFailure[];
}

/**
 * Merge multiple thoughts into one new thought, then delete the originals.
 * `sourceIds` MUST be ordered top→bottom as displayed; the merged content
 * is joined with `\n—\n` separators in that order. See PRD 0.2.4 §需求 2.
 *
 * Atomicity: the merged thought is created atomically (pre-flight + tmp/rename).
 * Source deletes are best-effort — partial failures are surfaced via
 * `failedSourceDeletes` rather than rolling back the merge (which would lose
 * already-deleted source data).
 */
export function thoughtMerge(sourceIds: string[]): Promise<ThoughtMergeResult> {
  return inv('cmd_thought_merge', { sourceIds });
}

/** Reveal `~/.myagents/thoughts/` in the OS file manager (Finder/Explorer). */
export function thoughtOpenDir(): Promise<void> {
  return inv('cmd_thought_open_dir');
}

// ==================== Tasks ====================

export function taskCreateDirect(
  input: TaskCreateDirectInput & { taskMdContent: string },
): Promise<Task> {
  return inv('cmd_task_create_direct', { input });
}

export function taskCreateAttached(
  input: TaskCreateAttachedInput,
): Promise<Task> {
  return inv('cmd_task_create_attached', { input });
}

export function taskList(filter?: TaskListFilter): Promise<Task[]> {
  return inv('cmd_task_list', { filter });
}

export function taskGet(id: string): Promise<Task | null> {
  return inv('cmd_task_get', { id });
}

export function taskUpdate(input: TaskUpdateInput): Promise<Task> {
  return inv('cmd_task_update', { input });
}

export function taskTriggerValidate(
  trigger: TaskTrigger,
): Promise<TaskTrigger> {
  return inv('cmd_task_trigger_validate', { trigger });
}

export function taskTriggerTestTask(
  taskId: string,
): Promise<TaskTriggerTestResponse> {
  return inv('cmd_task_trigger_test', { taskId });
}

export function taskTriggerTestSpec(
  trigger: TaskTrigger,
  workspacePath: string,
  checkpointState?: Pick<
    TaskTriggerRuntimeState,
    'checkpoint' | 'checkpointRevision' | 'checkpointUpdatedAt'
  >,
  ownerTaskId?: string,
): Promise<TaskTriggerTestResponse> {
  return inv('cmd_task_trigger_test', {
    ownerTaskId,
    trigger,
    workspacePath,
    checkpoint: checkpointState?.checkpoint ?? undefined,
    checkpointRevision: checkpointState?.checkpointRevision,
    checkpointUpdatedAt: checkpointState?.checkpointUpdatedAt,
  });
}

export function taskCheckNow(id: string): Promise<TaskTriggerCheckNowResult> {
  return inv('cmd_task_check_now', { id });
}

/** Force one AI turn through the ordinary Task queue without running Detector. */
export function taskRunNow(id: string): Promise<string> {
  return inv('cmd_task_run_now', { id });
}

export function taskResetCheckpoint(
  id: string,
): Promise<TaskTriggerRuntimeState> {
  return inv('cmd_task_reset_checkpoint', { id });
}

export function taskUpdateStatus(input: TaskUpdateStatusInput): Promise<Task> {
  return inv('cmd_task_update_status', { input });
}

export function taskUpdateProgress(id: string, message: string): Promise<void> {
  return inv('cmd_task_update_progress', { id, message });
}

export function taskAppendSession(
  id: string,
  sessionId: string,
): Promise<Task> {
  return inv('cmd_task_append_session', { id, sessionId });
}

export function taskListComments(
  id: string,
  options: { before?: string; after?: string; limit?: number } = {},
): Promise<TaskCommentPage> {
  return inv('cmd_task_list_comments', { id, ...options });
}

export function taskGetCommentContext(
  id: string,
  commentId: string,
): Promise<TaskCommentContextPage> {
  return inv('cmd_task_get_comment_context', { id, commentId });
}

export function taskCreateUserComment(input: {
  id: string;
  body: string;
  replyToCommentId?: string;
}): Promise<TaskComment> {
  return inv('cmd_task_create_user_comment', input);
}

export function taskRetryComment(
  id: string,
  commentId: string,
): Promise<TaskComment> {
  return inv('cmd_task_retry_comment', { id, commentId });
}

export function taskArchive(id: string, message?: string): Promise<Task> {
  return inv('cmd_task_archive', { id, message });
}

export function taskDelete(id: string): Promise<void> {
  return inv('cmd_task_delete', { id });
}

/** Names of the markdown documents attached to a Task. */
export type TaskDocName = 'task' | 'verify' | 'progress';

/** Read canonical task.md or a retained legacy document. Missing legacy files return "". */
export function taskReadDoc(id: string, doc: TaskDocName, reportMissing = false): Promise<string> {
  return inv('cmd_task_read_doc', { id, doc, reportMissing });
}

/**
 * Write canonical task.md. Legacy Task documents are read-only compatibility
 * inputs and cannot become a second editable authority.
 * Rejected while the task is running / verifying (PRD §9.4 lock).
 */
export function taskWriteDoc(
  id: string,
  doc: Extract<TaskDocName, 'task'>,
  content: string,
): Promise<void> {
  return inv('cmd_task_write_doc', { id, doc, content });
}

/**
 * Reveal `~/.myagents/tasks/<id>/` in the OS file manager. Creates the
 * directory on demand for tasks that haven't written any doc yet.
 * Tauri-only (no browser fallback — the editor surface is desktop).
 */
export function taskOpenDocsDir(id: string): Promise<void> {
  return inv('cmd_task_open_docs_dir', { id });
}

/**
 * Aggregate runtime telemetry for the detail overlay — execution count,
 * last-run result and next trigger. Composed from TaskStore and the run
 * history keyed by the same Task id.
 */
export function taskGetRunStats(id: string): Promise<TaskRunStats> {
  return inv('cmd_task_get_run_stats', { id });
}

// ============================================================
// Search (Task Center — v0.1.69, §13.2)
// ============================================================

export interface ThoughtSearchHit {
  id: string;
  snippet: string;
  tags: string[];
  updatedAt: number;
}

export interface ThoughtSearchResult {
  hits: ThoughtSearchHit[];
  total: number;
}

export interface TaskSearchHit {
  id: string;
  name: string;
  snippet: string;
  status: string;
  workspaceId: string;
  updatedAt: number;
}

export interface TaskSearchResult {
  hits: TaskSearchHit[];
  total: number;
}

export function searchThoughts(
  query: string,
  limit = 50,
): Promise<ThoughtSearchResult> {
  return inv('cmd_search_thoughts', { query, limit });
}

export function searchTasks(
  query: string,
  workspaceId?: string,
  limit = 50,
): Promise<TaskSearchResult> {
  return inv('cmd_search_tasks', { query, workspaceId, limit });
}

// ============================================================
// Execution triggers
// ============================================================

export interface TaskRunResult {
  task: Task;
  /** An idempotent run has no newly accepted attempt. */
  attemptOrdinal: number | null;
  changed: boolean;
}

// Task Center actions come from the desktop user. The Global Sidecar has no
// calling Session with which to authorize a delegated Admin API request.
async function dispatchTask(id: string, rerun: boolean): Promise<TaskRunResult> {
  const result = await inv<TaskRunResult>('cmd_task_run', { id, rerun });
  if (result.changed && result.attemptOrdinal != null) {
    track('task_run', {
      source: 'desktop',
      run_count: result.attemptOrdinal,
      execution_mode: result.task.executionMode,
      detector_type: result.task.trigger?.detector?.type ?? 'always',
      trigger_cause: rerun ? 'rerun' : 'manual',
    });
  }
  return result;
}

export function taskRun(id: string): Promise<TaskRunResult> {
  return dispatchTask(id, false);
}

export function taskRerun(id: string): Promise<TaskRunResult> {
  return dispatchTask(id, true);
}

/** True if the current environment exposes Task Center commands (Tauri-only). */
export function taskCenterAvailable(): boolean {
  return isTauri();
}

export function taskNotificationOperate(taskId: string, deliveryId: string, action: 'retry' | 'resend' | 'cancel') {
  return inv('cmd_task_notification_operate', { taskId, deliveryId, action });
}
