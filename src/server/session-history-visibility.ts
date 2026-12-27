import { isAgentHistorySource, isCliProductSessionId } from '../shared/cli-session-scope';
import { getSessionMetadata, isHistoryVisibleSession } from './SessionStore';
import { managementApi } from './utils/management-api-client';
import type { SessionMetadata } from './types/session';

type Authority = { scope: string; current?: string };

export const peer = (value: unknown): value is string =>
  typeof value === 'string' && /^peer:[0-9a-f]{64}$/.test(value);

export const teamScope = (value: unknown): value is string =>
  typeof value === 'string' && /^team:[0-9a-f]{64}$/.test(value);

export function canObserveSession(id: unknown, auth: Authority) {
  if (typeof id !== 'string' || !isCliProductSessionId(id)) return false;
  const meta = getSessionMetadata(id);
  return !!meta && readable(meta, auth, true);
}

/** The target sends delayed observations. The observer handles idle results
 * locally. In either case check both the active Sidecar and the original grant. */
export async function canDeliverObservation(
  target: string, observer: string, scope: string, caller = target,
) {
  const grant = scope.startsWith('bound:');
  const auth = { scope: grant ? 'personal' : scope, current: observer };
  if (!canObserveSession(target, auth)) return false;
  const sidecarId = process.env.MYAGENTS_SIDECAR_ID;
  if (!sidecarId) return false;
  const live = await managementApi('/api/session/history-context', 'POST', {
    sidecarId, observerSessionId: observer, grants: grant ? [scope] : [],
  }).catch(() => null);
  if (!live?.ok || live.sessionId !== caller || !canObserveSession(target, auth)) return false;
  if (scope === 'personal') {
    if (live.observerBinding === 'primary') return true;
    const sender = getSessionMetadata(observer);
    return live.observerBinding === null && !!sender && sender.origin?.kind !== 'agent-channel' &&
      (!sender.historyScope || sender.historyScope === 'personal');
  }
  if (grant) return live.observerBinding === 'primary' && scope.startsWith(`bound:${observer}:`);
  if (live.observerBinding === scope) return true;
  // Delegated work has no live IM binding of its own.
  const origin = getSessionMetadata(observer);
  return live.observerBinding === null && origin?.historyScope === scope &&
    (!!origin.workerOrigin || origin.origin?.kind === 'automation');
}

export function readable(meta: SessionMetadata, auth: Authority, get = false) {
  return (
    isAgentHistorySource(meta) &&
    ((auth.scope === 'personal' && (!auth.current || (!teamScope(meta.historyScope) && !peer(meta.historyScope) && meta.historyScope !== 'deny'))) ||
      (peer(auth.scope) && auth.scope === meta.historyScope) ||
      (teamScope(auth.scope) && auth.scope === meta.historyScope &&
        (auth.current === meta.id || meta.origin?.kind === 'automation' || !!meta.workerOrigin))) &&
    (isHistoryVisibleSession(meta) || (get && meta.materializationState === 'prepared'))
  );
}
