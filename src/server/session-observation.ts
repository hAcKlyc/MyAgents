import { activitySchema } from './session-engine/session-activity-reader';
export { readSessionActivity } from './session-engine/session-activity-reader';
import { getSessionEngine } from './session-engine';
import { projectSessionActivity } from './session-engine/observation';
import { getSessionData } from './SessionStore';
import { strictAssistantText } from './session-text-projection';

export function readLocalSessionActivity(sessionId: string) {
  const engine = getSessionEngine();
  if (engine.getRuntimeIdentity().sessionId !== sessionId) throw new Error('SESSION_OWNER_SCOPE_MISMATCH');
  return { success: true, session: activitySchema.parse({ sessionId, state: projectSessionActivity(engine.getLiveSessionState()) }) };
}

export type LatestSessionResult = {
  text: string | null;
  source: 'live' | 'history' | 'none' | 'unavailable';
  scope: 'latest-session-result';
  timestamp?: string;
  terminalStatus?: 'complete' | 'stopped' | 'error';
  turnId?: string;
};

/** The target history owner supplements a missing live answer. A failed read
 * is deliberately distinct from a Session that never produced an assistant. */
export async function readLatestSessionResult(sessionId: string, live?: {
  latestResult?: string; terminalStatus?: LatestSessionResult['terminalStatus']; turnId?: string;
}): Promise<LatestSessionResult> {
  const base = { scope: 'latest-session-result' as const,
    ...(live?.terminalStatus ? { terminalStatus: live.terminalStatus } : {}),
    ...(live?.turnId ? { turnId: live.turnId } : {}),
  };
  if (live?.latestResult?.trim() && live.latestResult !== '(no text response)') {
    return { ...base, text: live.latestResult, source: 'live' };
  }
  try {
    const data = await getSessionData(sessionId);
    if (!data || data.transcriptRecovery === 'unavailable') return { ...base, text: null, source: 'unavailable' };
    const message = [...data.messages].reverse().find(item => item.role === 'assistant');
    if (!message) return { ...base, text: null, source: 'none' };
    const text = strictAssistantText(message.content).trim();
    // Imported replies can carry their own terminal state without a product turn.
    const turnStatus = data.transcriptTurns?.find(turn => turn.id === message.turnId)?.status;
    const terminalStatus = turnStatus === 'complete' || turnStatus === 'stopped' || turnStatus === 'error'
      ? turnStatus : turnStatus === undefined ? message.terminalStatus : undefined;
    return { scope: 'latest-session-result', text: text || null, source: text ? 'history' : 'none', timestamp: message.timestamp,
      ...(message.turnId ? { turnId: message.turnId } : {}),
      ...(terminalStatus ? { terminalStatus } : {}),
    };
  } catch {
    return { ...base, text: null, source: 'unavailable' };
  }
}
