import { expect, vi } from 'vitest';
import type { SessionEngine } from '../../session-engine/types';
import type { SessionMetadata } from '../../types/session';

/** Exercise the actual selector and quote guard. Only the Rust management
 * boundary is simulated. Import the store after the harness isolates HOME. */
export async function verifyLauncherQuote(
  engine: SessionEngine,
  workspacePath: string,
  initialId: string,
  snapshot: Partial<SessionMetadata>,
) {
  const store = await import('../../SessionStore');
  const { id: source } = await store.createSession(workspacePath, { runtime: 'builtin', title: 'Earlier' });
  const { cursor } = await store.loadSessionTranscript(source);
  await expect(store.appendSessionMessages(source, cursor, [
    { id: 'first', role: 'user', content: 'Earlier question', timestamp: new Date().toISOString() },
  ])).resolves.toMatchObject({ ok: true });
  const host = await import('../../utils/management-api-client');
  const { guardDesktopQuotes } = await import('../../session-history');
  const quotes = [{ kind: 'session' as const, sessionId: source, title: 'Earlier' }];
  vi.stubEnv('MYAGENTS_SIDECAR_ROLE', 'session');
  try {
    vi.spyOn(host, 'managementApi').mockImplementation(async path => path.endsWith('history-context')
      ? { ok: true, sessionId: engine.getCurrentSessionContext().sessionId, binding: null }
      : { ok: true, active: false });
    expect(store.getSessionMetadata(initialId)).toBeNull();
    await expect(guardDesktopQuotes(initialId, quotes)).rejects.toThrow('SESSION_HISTORY_UNAVAILABLE');
    const prepared = await engine.materializePendingDesktopSession({
      workspacePath, phase: 'prepare', birthSnapshot: snapshot,
    });
    expect(prepared.success).toBe(true);
    const committed = await engine.materializePendingDesktopSession({
      workspacePath, phase: 'commit', preparedSessionId: prepared.sessionId,
    });
    expect(committed.success).toBe(true);
    const sessionId = committed.sessionId!;
    expect(engine.getCurrentSessionContext().sessionId).toBe(sessionId);
    const request = { text: '', sessionId, workspacePath, scenario: { type: 'desktop' as const },
      images: [], guardQuotes: guardDesktopQuotes, sessionQuotes: quotes };
    await expect(engine.sendDesktopMessage({ ...request, sessionQuotes: [{ ...quotes[0], sessionId: 'missing' }] }))
      .rejects.toThrow('SESSION_NOT_FOUND');
    const admitted = await engine.sendDesktopMessage(request);
    expect(admitted.error).toBeUndefined();
    await expect(engine.waitIdle(3_000, 10)).resolves.toBe(true);
    const messages = (await store.getSessionData(sessionId))?.messages;
    expect(messages?.filter(row => row.role === 'user').map(row => row.desktopQuery?.sessionQuotes)).toEqual([quotes]);
  } finally {
    vi.unstubAllEnvs();
  }
}
