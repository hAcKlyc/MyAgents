import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  engine: {
    getCurrentSessionContext: vi.fn(() => ({ sessionId: 'source' })),
    retryUserMessage: vi.fn(async () => ({ success: true, content: 'retry text' })),
    compactContext: vi.fn(async () => ({ success: true })),
    retryMcpServer: vi.fn<(serverId: string) => Promise<Record<string, unknown>>>(async () => ({ success: true })),
    rewindToUserMessage: vi.fn<(userMessageId: string) => Promise<Record<string, unknown>>>(
      async () => ({ success: true, content: 'removed' }),
    ),
    forkAtAssistantMessage: vi.fn<(messageId: string, options?: { targetSessionId?: string }) => Promise<Record<string, unknown>>>(
      async () => ({ success: true, newSessionId: 'forked' }),
    ),
  },
  retryLastExternalUserMessageAtSelector: vi.fn<(userMessageId: string) => Promise<Record<string, unknown>>>(
    async () => ({ success: true, content: 'retry text' }),
  ),
}));

vi.mock('../SessionStore', () => ({ getSessionMetadata: vi.fn() }));

vi.mock('../session-engine', () => ({
  getSessionEngine: () => mocks.engine,
  retryLastExternalUserMessageAtSelector: mocks.retryLastExternalUserMessageAtSelector,
}));

import { getSessionMetadata } from '../SessionStore';
import { handleSessionOperationRoute } from './session-operations';
import { composeSidecarRequestHandler, resolveSidecarComposition } from '../sidecar-composition';

async function readJson(response: Response): Promise<Record<string, unknown>> {
  return await response.json() as Record<string, unknown>;
}

describe('handleSessionOperationRoute', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.engine.compactContext.mockResolvedValue({ success: true });
    mocks.engine.retryMcpServer.mockResolvedValue({ success: true });
    mocks.engine.rewindToUserMessage.mockResolvedValue({ success: true, content: 'removed' });
    mocks.retryLastExternalUserMessageAtSelector.mockResolvedValue({ success: true, content: 'retry text' });
    mocks.engine.forkAtAssistantMessage.mockResolvedValue({ success: true, newSessionId: 'forked' });
  });

  it('retries a selected MCP through the facade and preserves busy responses', async () => {
    const request = () => new Request('http://local/api/mcp/retry', {
      method: 'POST', body: JSON.stringify({ serverId: 'playwright' }),
    });
    const accepted = await handleSessionOperationRoute('/api/mcp/retry', request());
    expect(accepted?.status).toBe(200);
    expect(mocks.engine.retryMcpServer).toHaveBeenCalledWith('playwright');
    mocks.engine.retryMcpServer.mockResolvedValueOnce({ success: false, status: 409, errorCode: 'session_busy' });
    const busy = await handleSessionOperationRoute('/api/mcp/retry', request());
    expect(busy?.status).toBe(409);
    expect(await busy?.json()).toEqual({ success: false, errorCode: 'session_busy' });
  });

  it('admits MCP recovery through the production Session gate and real handler only', async () => {
    const composed = (role: 'session' | 'global') => composeSidecarRequestHandler(
      resolveSidecarComposition(role, false),
      async request => await handleSessionOperationRoute(new URL(request.url).pathname, request) ?? new Response('Not Found', { status: 404 }),
    );
    const request = (method = 'POST', body = '{"serverId":"playwright"}') => new Request('http://local/api/mcp/retry', {
      method, ...(method === 'POST' ? { body } : {}),
    });
    expect((await composed('global')(request())).status).toBe(404);
    const wrongMethod = await composed('session')(request('GET'));
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('Allow')).toBe('POST');
    expect(mocks.engine.retryMcpServer).not.toHaveBeenCalled();
    expect((await composed('session')(request())).status).toBe(200);
    expect(mocks.engine.retryMcpServer).toHaveBeenCalledExactlyOnceWith('playwright');
    mocks.engine.retryMcpServer.mockClear();
    for (const body of ['null', '[]', 'false', 'bad json', '{}', '{"serverId":42}']) {
      expect((await composed('session')(request('POST', body))).status).toBe(400);
    }
    expect(mocks.engine.retryMcpServer).not.toHaveBeenCalled();
    mocks.engine.retryMcpServer.mockResolvedValueOnce({ success: false, status: 409, errorCode: 'session_busy' });
    const busy = await composed('session')(request());
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({ success: false, errorCode: 'session_busy' });
  });

  it('rejects malformed retry input and never returns raw Runtime errors', async () => {
    for (const body of ['bad json', '{}', '{"serverId":42}']) {
      const result = await handleSessionOperationRoute('/api/mcp/retry', new Request('http://local/api/mcp/retry', {
        method: 'POST', body,
      }));
      expect(result?.status).toBe(400);
    }
    expect(mocks.engine.retryMcpServer).not.toHaveBeenCalled();
    mocks.engine.retryMcpServer.mockRejectedValueOnce(new Error('Bearer SECRET /private/path'));
    const result = await handleSessionOperationRoute('/api/mcp/retry', new Request('http://local/api/mcp/retry', {
      method: 'POST', body: '{"serverId":"playwright"}',
    }));
    expect(await result?.json()).toEqual({ success: false, errorCode: 'retry_failed' });
  });

  it('refuses plain resets before any Runtime mutation', async () => {
    const response = await handleSessionOperationRoute(
      '/chat/reset',
      new Request('http://local/chat/reset', { method: 'POST' }),
    );

    expect(response?.status).toBe(409);
  });

  it('routes native context compaction through the active SessionEngine', async () => {
    const response = await handleSessionOperationRoute(
      '/api/session/compact',
      new Request('http://local/api/session/compact', { method: 'POST' }),
    );

    expect(response?.status).toBe(200);
    expect(await readJson(response as Response)).toEqual({ success: true });
    expect(mocks.engine.compactContext).toHaveBeenCalledOnce();
  });

  it('requires a userMessageId before calling rewind', async () => {
    const response = await handleSessionOperationRoute(
      '/chat/rewind',
      new Request('http://local/chat/rewind', { method: 'POST', body: '{}' }),
    );

    expect(response?.status).toBe(400);
    expect(await readJson(response as Response)).toEqual({ success: false, error: 'Missing userMessageId' });
    expect(mocks.engine.rewindToUserMessage).not.toHaveBeenCalled();
  });

  it('routes rewind, external retry, and fork to active engine operations', async () => {
    const targetSessionId = '6d57334a-44d8-4fe1-a4f2-cd57fc8beb85';
    mocks.engine.rewindToUserMessage.mockResolvedValueOnce({
      success: true,
      content: 'removed',
      skippedLinks: 2,
      fileRewindStatus: 'partial',
    });
    const rewind = await handleSessionOperationRoute(
      '/chat/rewind',
      new Request('http://local/chat/rewind', {
        method: 'POST',
        body: JSON.stringify({ userMessageId: 'user-1' }),
      }),
    );
    const retry = await handleSessionOperationRoute(
      '/chat/external-retry',
      new Request('http://local/chat/external-retry', {
        method: 'POST',
        body: JSON.stringify({ userMessageId: 'user-2' }),
      }),
    );
    const fork = await handleSessionOperationRoute(
      '/sessions/fork',
      new Request('http://local/sessions/fork', {
        method: 'POST',
        body: JSON.stringify({ messageId: 'assistant-1', targetSessionId }),
      }),
    );

    expect(await readJson(rewind as Response)).toEqual({
      success: true,
      content: 'removed',
      skippedLinks: 2,
      fileRewindStatus: 'partial',
    });
    expect(await readJson(retry as Response)).toEqual({ success: true, content: 'retry text' });
    expect(await readJson(fork as Response)).toEqual({ success: true, newSessionId: 'forked' });
    expect(mocks.engine.rewindToUserMessage).toHaveBeenCalledWith('user-1');
    expect(mocks.engine.retryUserMessage).toHaveBeenCalledWith('user-2', { guardQuotes: expect.any(Function), model: undefined, reasoningEffort: undefined });
    expect(mocks.engine.forkAtAssistantMessage).toHaveBeenCalledWith('assistant-1', { targetSessionId });
  });

  it('rejects a malformed caller-owned fork Session identity', async () => {
    const response = await handleSessionOperationRoute(
      '/sessions/fork',
      new Request('http://local/sessions/fork', {
        method: 'POST',
        body: JSON.stringify({ messageId: 'assistant-1', targetSessionId: '../bad' }),
      }),
    );

    expect(response?.status).toBe(400);
    expect(mocks.engine.forkAtAssistantMessage).not.toHaveBeenCalled();
  });

  it('preserves legacy HTTP 200 for domain operation failures without explicit status', async () => {
    mocks.engine.rewindToUserMessage.mockResolvedValueOnce({ success: false, error: 'Message not found' });

    const response = await handleSessionOperationRoute(
      '/chat/rewind',
      new Request('http://local/chat/rewind', {
        method: 'POST',
        body: JSON.stringify({ userMessageId: 'missing' }),
      }),
    );

    expect(response?.status).toBe(200);
    expect(await readJson(response as Response)).toEqual({ success: false, error: 'Message not found' });
  });

  it('uses explicit engine status for unsupported runtime operation failures', async () => {
    mocks.engine.forkAtAssistantMessage.mockResolvedValueOnce({
      success: false,
      status: 400,
      error: 'Fork is not supported for external runtimes (CC/Codex)',
    });

    const response = await handleSessionOperationRoute(
      '/sessions/fork',
      new Request('http://local/sessions/fork', {
        method: 'POST',
        body: JSON.stringify({ messageId: 'assistant-1' }),
      }),
    );

    expect(response?.status).toBe(400);
    expect(await readJson(response as Response)).toEqual({
      success: false,
      error: 'Fork is not supported for external runtimes (CC/Codex)',
    });
  });


});

it('passes a stable fork target and reconciles only its matching published source', async () => {
  const targetSessionId = 'e94d808a-f990-43a0-9e31-e01199a267f7';
  await handleSessionOperationRoute('/sessions/fork', new Request('http://local/sessions/fork', {
    method: 'POST', body: JSON.stringify({ messageId: 'a', targetSessionId }),
  }));
  expect(mocks.engine.forkAtAssistantMessage).toHaveBeenCalledWith('a', { targetSessionId });
  vi.mocked(getSessionMetadata).mockReturnValue({ id: targetSessionId, agentDir: '/workspace', title: 'fork',
    createdAt: 't', lastActiveAt: 't', forkOrigin: { sessionId: 'source', messageId: 'a' } });
  const query = () => handleSessionOperationRoute('/sessions/fork', new Request(`http://local/sessions/fork?targetSessionId=${targetSessionId}`));
  expect(await (await query())?.json()).toMatchObject({ success: true, newSessionId: targetSessionId });
  vi.mocked(getSessionMetadata).mockReturnValue({ ...getSessionMetadata(targetSessionId)!, materializationState: 'prepared' });
  expect(await (await query())?.json()).toEqual({ success: false, pending: true });
});


it('forwards retry send choices and rejects malformed choices before history mutation', async () => {
  mocks.engine.retryUserMessage.mockClear();
  const send = (body: unknown) => handleSessionOperationRoute('/chat/retry', new Request('http://local/chat/retry', {
    method: 'POST', body: JSON.stringify(body),
  }));
  expect((await send({ userMessageId: 'u', model: 42 }))?.status).toBe(400);
  expect((await send({ userMessageId: 'u', reasoningEffort: {} }))?.status).toBe(400);
  expect(mocks.engine.retryUserMessage).not.toHaveBeenCalled();
  expect((await send({ userMessageId: 'u', model: 'selected-model', reasoningEffort: 'high' }))?.status).toBe(200);
  expect(mocks.engine.retryUserMessage).toHaveBeenCalledWith('u', { guardQuotes: expect.any(Function), model: 'selected-model', reasoningEffort: 'high' });
});
