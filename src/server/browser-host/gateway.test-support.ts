import { randomUUID } from 'node:crypto';
import {
  PlaywrightBrowserHost,
  type PlaywrightBrowserHostDependencies,
} from './browser-host';

export const token = 'a'.repeat(32);
export const authority = '127.0.0.1:31415';
export const workspace = '/workspace';
export const execution = {
  sessionId: 'session-a',
  turnId: 'turn',
  root: 'root',
  workspacePath: workspace,
};
export const binding = {
  productSessionId: execution.sessionId,
  workspacePath: workspace,
  hostGeneration: 1,
};
export const success = {
  ok: true,
  pageState: 'open' as const,
  result: { content: [{ type: 'text' as const, text: 'Browser ready.' }] },
};

export function gateway(deps: Partial<PlaywrightBrowserHostDependencies> = {}) {
  const host = new PlaywrightBrowserHost(31415, {
    authorize: () => execution,
    verifyCapability: async (candidate) => {
      if (candidate !== token) throw new Error('Invalid token');
      return binding;
    },
    client: {
      acquire: async (productSessionId, headless) => ({
        assignmentId: randomUUID(),
        productSessionId,
        headless,
        workspacePath: workspace,
        token: 'local',
        workerId: 'worker',
        port: 1234,
      }),
      send: async (_t, _op, data) =>
        data.name === 'browser_close'
          ? { ...success, pageState: 'closed' }
          : success,
      release: async () => true,
    },
    marker: async () => true,
    ...deps,
  });
  function request(
    body: unknown,
    sid?: string,
    signal?: AbortSignal,
    headers?: Record<string, string>,
    method = 'POST',
  ) {
    return new Request(`http://${authority}/mcp/playwright`, {
      method,
      signal,
      headers: {
        host: authority,
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(sid ? { 'mcp-session-id': sid } : {}),
        ...headers,
      },
      ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
    });
  }
  const post = (...args: Parameters<typeof request>) =>
    host.handleRequest(request(...args));
  async function init(protocolVersion = '2025-06-18') {
    const response = await post({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: 'myagents-test', version: '1' },
      },
    });
    const id = response.headers.get('mcp-session-id');
    if (!id) throw new Error(await response.text());
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, id);
    return id;
  }
  const call = async (
    sid: string,
    name: string,
    args: Record<string, unknown> = {},
    id: string | number = randomUUID(),
    signal?: AbortSignal,
  ) => {
    const response = await post(tool(name, id, args), sid, signal);
    return (await response.json()).result;
  };
  const close = (id: string) => post(null, id, undefined, {}, 'DELETE');
  return { host, post, request, call, init, close };
}

export const tool = (name: string, id: number | string, args = {}) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args },
});
export const cancel = (requestId: number | string) => ({
  jsonrpc: '2.0',
  method: 'notifications/cancelled',
  params: { requestId },
});
