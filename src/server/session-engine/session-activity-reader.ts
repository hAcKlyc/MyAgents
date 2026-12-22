import { z } from 'zod';
import { getSessionMetadataBatch, getSessionMetadata, isHistoryVisibleSession } from '../SessionStore';
import { managementApi } from '../utils/management-api-client';

export const activitySchema = z.strictObject({ sessionId: z.string(), state: z.enum(['idle', 'running', 'waiting_user_action']) });

/** Same Rust owner resolver as text pages. No Sidecar creation or model turn. */
async function readLiveActivity(sessionId: string, signal?: AbortSignal) {
  const result = await managementApi('/api/session/text-page', 'POST', {
    sessionId, projection: 'activity',
  }, { timeoutMs: 18_000, ...(signal ? { parentSignal: signal } : {}) });
  if (result.ok !== true) throw new Error('SESSION_STATE_UNAVAILABLE');
  if (result.active === true) {
    const response = result.result as { success?: boolean; session?: unknown } | undefined;
    if (response?.success !== true) throw new Error('SESSION_STATE_UNAVAILABLE');
    const state = activitySchema.parse(response.session);
    if (state.sessionId !== sessionId) throw new Error('SESSION_OWNER_SCOPE_MISMATCH');
    return state;
  }
  if (result.active !== false) throw new Error('SESSION_STATE_UNAVAILABLE');
  return null;
}

/** Only the live owner can prove activity. Resolve worker identity once for
 * the whole request and recheck just before exposing running IDs. */
export async function runningWorkerSessions(ids: string[], signal?: AbortSignal) {
  if (!ids.length) return [];
  const workers = (targets: string[]) => getSessionMetadataBatch(targets)
    .filter(row => row.workerOrigin && isHistoryVisibleSession(row)).map(row => row.id);
  const candidates = workers(ids);
  const states = await Promise.all(candidates.map(id => readLiveActivity(id, signal).catch(() => null)));
  const running = states.flatMap(state => state?.state === 'running' ? [state.sessionId] : []);
  if (!running.length) return [];
  return workers(running);
}

export async function readSessionActivity(sessionId: string, signal?: AbortSignal) {
  const live = await readLiveActivity(sessionId, signal);
  if (live) return live;
  const metadata = getSessionMetadata(sessionId);
  if (!metadata || !isHistoryVisibleSession(metadata)) throw new Error('SESSION_NOT_FOUND');
  return { sessionId, state: 'idle' as const };
}
