import { randomUUID } from 'crypto';

import { getSessionData, getSessionMetadata } from '../SessionStore';
import type { SessionMetadata } from '../types/session';
import { cancellableFetch } from '../utils/cancellation';
import { managementRequestHeaders } from '../utils/management-api-client';
import { deriveSessionLabel } from './derive-label';
import { readLatestSessionResult, type LatestSessionResult } from '../session-observation';
import { renderSessionEventPrompt } from './session-event';
import { sanitizeInboxLabel } from './sanitize-label';
import type { SessionEvent } from './session-event';

export interface AdminSessionWatchRequest {
  targetSessionId: string;
}

/** Project the caller-scoped owner receipt; transport success alone does not
 * mean the requested observation was cancelled. */
export function projectSessionWatchManagement(result: unknown, cancel?: string, all = false) {
  const rows = (result as { watches?: unknown } | null)?.watches;
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row.watchId !== 'string' || typeof row.cancelled !== 'boolean')) {
    return { success: false, code: 'WATCH_OWNER_INVALID_RESPONSE', error: 'Observation owner returned an invalid receipt.' };
  }
  // Rust/Sidecar already scoped the receipt to the real caller. Only the
  // requested item decides single-ID cancellation; other active watches do not.
  const watches = cancel ? rows.filter(row => row.watchId === cancel) : rows;
  const data = { watches };
  if (cancel && watches.length === 0) {
    return { success: false, code: 'WATCH_NOT_FOUND', error: 'Observation not found for this caller Session.', data };
  }
  if ((cancel || all) && watches.some(row => !row.cancelled)) {
    return { success: false, code: 'WATCH_NOT_CANCELLED', error: 'Observation owner did not confirm cancellation; inspect data.watches. An already admitted notification cannot be retracted.', data };
  }
  return { success: true, data };
}

export interface AdminSessionWatchResponse {
  watched: boolean;
  watchId?: string;
  targetSessionId?: string;
  targetStateAtRegistration?: string;
  delivery?: 'registered' | 'already_idle' | 'error';
  eventPrompt?: string;
  coalesced?: boolean;
  turnId?: string;
  latestResult?: LatestSessionResult;
  error?: { code: string; message: string };
}

interface ManagementWatchResult {
  watchId: string;
  targetSessionId: string;
  targetStateAtRegistration: string;
  delivery: 'registered' | 'already_idle' | 'error' | 'not_found';
  finalState?: string;
  terminalReason?: string;
  latestResult?: string;
  turnId?: string;
  terminalStatus?: 'complete' | 'stopped' | 'error';
  coalesced?: boolean;
}

interface ManagementWatchApiResponse {
  ok: boolean;
  result?: ManagementWatchResult;
  error?: string;
}

async function getFirstUserMessageText(sessionId: string): Promise<string> {
  try {
    const data = (await getSessionData(sessionId));
    if (!data) return '';
    for (const msg of data.messages) {
      if (msg.role === 'user') return msg.content;
    }
  } catch {
    // ignore metadata fallback failures
  }
  return '';
}

async function deriveLabel(sessionId: string, meta: SessionMetadata | null): Promise<string> {
  const raw = deriveSessionLabel(
    meta,
    meta ? await getFirstUserMessageText(sessionId) : undefined,
  );
  return sanitizeInboxLabel(raw);
}

export function buildWatchEvent(params: {
  type: 'watch.already_idle' | 'watch.error';
  watchId: string;
  targetSessionId: string;
  targetLabel: string;
  watcherSessionId: string;
  targetStateAtRegistration: string;
  finalState?: string;
  terminalReason?: string;
  latestResult: string;
  turnId?: string;
  terminalStatus?: 'complete' | 'stopped' | 'error';
  resultSource?: 'live' | 'history' | 'none' | 'unavailable';
  resultScope?: 'latest-session-result';
}): SessionEvent {
  const event: SessionEvent = {
    version: 1,
    type: params.type,
    eventId: randomUUID(),
    watchId: params.watchId,
    sourceSessionId: params.targetSessionId,
    sourceLabel: params.targetLabel,
    targetSessionId: params.watcherSessionId,
    targetStateAtRegistration: params.targetStateAtRegistration,
    finalState: params.finalState,
    terminalReason: params.terminalReason,
    createdAt: new Date().toISOString(),
    latestResult: params.latestResult,
    turnId: params.turnId,
    terminalStatus: params.terminalStatus,
    resultSource: params.resultSource,
    resultScope: params.resultScope,
  };
  return event;
}

export async function handleAdminSessionWatch(
  watcherSessionId: string,
  body: AdminSessionWatchRequest,
  historyScope?: string,
): Promise<{ status: number; response: AdminSessionWatchResponse }> {
  const targetSessionId = body.targetSessionId;
  if (!targetSessionId || typeof targetSessionId !== 'string') {
    return {
      status: 400,
      response: {
        watched: false,
        error: { code: 'invalid_args', message: 'targetSessionId is required' },
      },
    };
  }
  if (!watcherSessionId) {
    return {
      status: 500,
      response: {
        watched: false,
        error: { code: 'watch_failed', message: 'caller sidecar has no session id (not initialized)' },
      },
    };
  }
  if (targetSessionId === watcherSessionId) {
    return {
      status: 400,
      response: {
        watched: false,
        error: { code: 'invalid_args', message: 'cannot watch self' },
      },
    };
  }

  const targetMeta = getSessionMetadata(targetSessionId);
  // Only Rust can decide whether a target owned by another Sidecar exists.
  // Its active V2 metadata may not yet be visible in this process's index.

  const watcherMeta = getSessionMetadata(watcherSessionId);
  const watchId = randomUUID();
  const targetLabel = historyScope && historyScope !== 'personal'
    ? 'Session' : await deriveLabel(targetSessionId, targetMeta);
  const managementPort = process.env.MYAGENTS_MANAGEMENT_PORT;
  if (!managementPort) {
    return {
      status: 500,
      response: {
        watched: false,
        watchId,
        targetSessionId,
        error: { code: 'watch_failed', message: 'MYAGENTS_MANAGEMENT_PORT not set' },
      },
    };
  }

  let mgmt: ManagementWatchApiResponse | null = null;
  try {
    const resp = await cancellableFetch(
      `http://127.0.0.1:${managementPort}/api/session/watch`,
      {
        method: 'POST',
        headers: managementRequestHeaders(),
        body: JSON.stringify({
          watchId,
          watcherSessionId,
          historyScope,
          watcherResumeWorkspacePath: watcherMeta?.agentDir,
          targetSessionId,
          targetLabel,
        }),
      },
      { timeoutMs: 30_000 },
    );
    mgmt = await resp.json().catch(() => null) as ManagementWatchApiResponse | null;
    if (!resp.ok || !mgmt?.ok || !mgmt.result) {
      const message = mgmt?.error ?? `management API ${resp.status}`;
      return {
        status: 502,
        response: {
          watched: false,
          watchId,
          targetSessionId,
          error: { code: 'watch_failed', message },
        },
      };
    }
  } catch (err) {
    return {
      status: 502,
      response: {
        watched: false,
        watchId,
        targetSessionId,
        error: {
          code: 'watch_failed',
          message: `management API unreachable: ${err instanceof Error ? err.message : String(err)}`,
        },
      },
    };
  }

  const result = mgmt.result;
  // An unknown registration error can be a refusal by the target Sidecar.
  // Never fall back to the transcript for such a scoped request.
  if (result.delivery === 'not_found' ||
      (historyScope && result.delivery === 'error' && result.targetStateAtRegistration === 'unknown')) {
    return { status: 404, response: { watched: false, targetSessionId,
      error: { code: 'session_not_found', message: `target session ${targetSessionId} not found` } } };
  }
  if (result.delivery === 'already_idle' || result.delivery === 'error') {
    const allowed = async () => !historyScope || (await import('../session-history-visibility')).canDeliverObservation(
      targetSessionId, watcherSessionId, historyScope, watcherSessionId);
    const unavailable = { status: 404, response: { watched: false as const,
      error: { code: 'session_not_found' as const, message: 'Session not available.' } } };
    if (!await allowed()) return unavailable;
    const latestResult = await readLatestSessionResult(targetSessionId, result);
    if (!await allowed()) return unavailable;
    const eventPrompt = renderSessionEventPrompt(buildWatchEvent({
      type: result.delivery === 'already_idle' ? 'watch.already_idle' : 'watch.error',
      watchId: result.watchId,
      targetSessionId,
      targetLabel,
      watcherSessionId,
      targetStateAtRegistration: result.targetStateAtRegistration,
      finalState: result.finalState,
      terminalReason: result.terminalReason,
      latestResult: latestResult.text ?? (latestResult.source === 'unavailable' ? '(latest result unavailable)' : '(no text response)'),
      turnId: latestResult.turnId, terminalStatus: latestResult.terminalStatus,
      resultSource: latestResult.source, resultScope: latestResult.scope,
    }));
    return {
      status: 200,
      response: {
        watched: result.delivery !== 'error',
        watchId: result.watchId,
        targetSessionId,
        targetStateAtRegistration: result.targetStateAtRegistration,
        delivery: result.delivery,
        latestResult,
        eventPrompt,
      },
    };
  }

  return {
    status: 200,
    response: {
      watched: true,
      watchId: result.watchId,
      targetSessionId,
      targetStateAtRegistration: result.targetStateAtRegistration,
      delivery: 'registered',
      turnId: result.turnId, coalesced: result.coalesced,
    },
  };
}
