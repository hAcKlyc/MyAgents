import { z } from 'zod';
import { getSessionMetadata, isHistoryVisibleSession } from '../SessionStore';
import { managementApi } from '../utils/management-api-client';

export const activitySchema = z.strictObject({ sessionId: z.string(), state: z.enum(['idle', 'running', 'waiting_user_action']) });

/** Same Rust owner resolver as text pages. No Sidecar creation or model turn. */
export async function readSessionActivity(sessionId: string, signal?: AbortSignal) {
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
  const metadata = getSessionMetadata(sessionId);
  if (!metadata || !isHistoryVisibleSession(metadata)) throw new Error('SESSION_NOT_FOUND');
  return { sessionId, state: 'idle' as const };
}
