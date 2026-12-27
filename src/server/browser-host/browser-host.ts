import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type RequestId,
} from '@modelcontextprotocol/sdk/types.js';
import { browserTools } from './catalog';
import {
  verifyBrowserCapability,
  onBrowserRetired,
  type VerifiedBrowserCapability,
} from './capability-client';
import {
  SessionBrowser,
  toolFailure,
  type BrowserExecutionDependencies,
} from './session-browser';
import { workerClient } from './worker-client';

interface HostConnection {
  id: string;
  generation: number;
  productId: string;
  legacyBatch: boolean;
  suspended?: { id: RequestId; signal: AbortSignal };
  drains: Set<() => void>;
  server: Server;
  transport: WebStandardStreamableHTTPServerTransport;
  pending: Map<RequestId, AbortController>;
  retiring?: Promise<void>;
  active: Set<Promise<Response>>;
  idleSince: number;
}
export interface PlaywrightBrowserHostDependencies
  extends BrowserExecutionDependencies {
  verifyCapability(
    token: string,
    signal?: AbortSignal,
  ): Promise<VerifiedBrowserCapability>;
}

const MAX_MCP_REQUEST_BYTES = 4 * 1024 * 1024;
const MAX_MCP_CONNECTIONS = 64;
function extractBearer(request: Request): string | null {
  const authorization = request.headers.get('authorization');
  if (!authorization?.startsWith('Bearer ')) return null;
  const token = authorization.slice('Bearer '.length).trim();
  return /^[a-f0-9]{32}$/.test(token) ? token : null;
}

function jsonError(status: number, code: string, message: string): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      error: { code: -32_000, message, data: { code } },
      id: null,
    }),
    {
      status,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      },
    },
  );
}

async function readBoundedJsonBody(
  request: Request,
): Promise<{ ok: true; body: unknown } | { ok: false; response: Response }> {
  if (!request.body) {
    return {
      ok: false,
      response: jsonError(
        400,
        'BROWSER_REQUEST_INVALID',
        'Browser MCP request body is invalid',
      ),
    };
  }
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_MCP_REQUEST_BYTES) {
        await reader.cancel().catch(() => {});
        return {
          ok: false,
          response: jsonError(
            413,
            'BROWSER_REQUEST_TOO_LARGE',
            'Browser MCP request is too large',
          ),
        };
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return { ok: true, body: JSON.parse(text) as unknown };
  } catch {
    return {
      ok: false,
      response: jsonError(
        400,
        'BROWSER_REQUEST_INVALID',
        'Browser MCP request body is invalid',
      ),
    };
  } finally {
    reader.releaseLock();
  }
}

export type BrowserHttpResponse =
  | import('node:http').ServerResponse
  | import('node:http2').Http2ServerResponse;

// Each Runtime keeps its MCP transport across Worker restarts.
// Discovery does not import Playwright or acquire a browser.
export class PlaywrightBrowserHost {
  private readonly connections = new Map<string, HostConnection>();
  private readonly verify: PlaywrightBrowserHostDependencies['verifyCapability'];
  private readonly unsubscribe: () => void;
  private readonly authority: string;
  readonly browser: SessionBrowser;
  private closing = false;
  constructor(
    port: number,
    deps: Pick<PlaywrightBrowserHostDependencies, 'authorize' | 'marker'> &
      Partial<PlaywrightBrowserHostDependencies>,
  ) {
    this.authority = `127.0.0.1:${port}`;
    this.verify = deps.verifyCapability ?? verifyBrowserCapability;
    this.browser = new SessionBrowser({ client: workerClient, ...deps });
    this.unsubscribe = onBrowserRetired((generation, disabled) => {
      for (const c of this.connections.values())
        if (c.generation === generation) void this.retire(c);
      if (disabled)
        void this.browser.control('close', this.browser.status().instance);
    });
  }
  private retire(c: HostConnection): Promise<void> {
    if (c.retiring) return c.retiring;
    this.connections.delete(c.id);
    for (const controller of c.pending.values()) controller.abort();
    this.browser.detach(c.id);
    c.retiring = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (c.active.size)
          await Promise.race([
            Promise.allSettled([...c.active]),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 2000);
              timer.unref();
            }),
          ]);
      } finally {
        clearTimeout(timer);
        for (const stop of c.drains) stop();
        await c.server.close().catch(() => {});
        c.pending.clear();
      }
    })();
    return c.retiring;
  }

  private async create(token: string, binding: VerifiedBrowserCapability) {
    const id = randomUUID();
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => id,
      enableJsonResponse: true,
      allowedHosts: [this.authority],
      enableDnsRebindingProtection: true,
      onsessionclosed: () => this.retire(c),
    });
    const server = new Server(
      { name: 'myagents-browser', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    const c: HostConnection = {
      id,
      server,
      transport,
      generation: binding.hostGeneration,
      pending: new Map(),
      active: new Set(),
      idleSince: Date.now(),
      productId: binding.productSessionId,
      legacyBatch: false,
      drains: new Set(),
    };
    this.connections.set(id, c);
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: browserTools,
    }));
    server.setRequestHandler(
      CallToolRequestSchema,
      async ({ params }, extra) => {
        const controller = c.pending.get(extra.requestId);
        if (!controller || c.retiring) return toolFailure('BROWSER_CANCELLED');
        if (!browserTools.some((t) => t.name === params.name))
          return toolFailure(
            params.name === 'browser_install'
              ? 'BROWSER_RESOURCE_NOT_READY'
              : 'BROWSER_DISABLED',
          );
        try {
          const now = await this.verify(token, controller.signal);
          if (now.hostGeneration !== c.generation || c.retiring)
            return toolFailure('BROWSER_DISABLED');
          const result = await this.browser.call(
            c.id,
            now,
            params.name,
            params.arguments ?? {},
            controller.signal,
          );
          if (this.browser.status().page === 'modal' && !c.suspended)
            c.suspended = { id: extra.requestId, signal: controller.signal };
          if (this.browser.status().page !== 'modal') c.suspended = undefined;
          return result;
        } catch {
          return toolFailure('BROWSER_DISABLED');
        }
      },
    );
    await server.connect(transport);
    const onmessage = transport.onmessage;
    transport.onmessage = (message, extra) => {
      if ('method' in message && message.method === 'notifications/cancelled') {
        const id = message.params?.requestId;
        if (typeof id === 'string' || typeof id === 'number') {
          c.pending.get(id)?.abort();
          if (c.suspended?.id === id)
            this.browser.cancelModal(c.id, c.suspended.signal);
        }
        // Protocol cancellation would discard the JSON reply and strand POST.
        return;
      }
      onmessage?.(message, extra);
    };
    return c;
  }

  async handleRequest(
    request: Request,
    outgoing?: BrowserHttpResponse,
  ): Promise<Response> {
    if (this.closing)
      return jsonError(
        503,
        'BROWSER_HOST_STOPPING',
        'Browser Host is stopping',
      );
    if (!['POST', 'GET', 'DELETE'].includes(request.method))
      return jsonError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
    if (
      request.headers.get('host') !== this.authority ||
      request.headers.has('origin')
    )
      return jsonError(403, 'BROWSER_HOST_FORBIDDEN', 'Invalid Host or Origin');
    const token = extractBearer(request);
    if (!token)
      return jsonError(
        401,
        'BROWSER_CAPABILITY_REQUIRED',
        'Browser capability is required',
      );
    if (
      Number(request.headers.get('content-length') ?? 0) > MAX_MCP_REQUEST_BYTES
    )
      return jsonError(413, 'BROWSER_REQUEST_TOO_LARGE', 'Request too large');
    const parsed =
      request.method === 'POST'
        ? await readBoundedJsonBody(request)
        : undefined;
    if (parsed && !parsed.ok) return parsed.response;
    const body = parsed?.body;
    let binding: VerifiedBrowserCapability;
    try {
      binding = await this.verify(token, request.signal);
    } catch {
      return jsonError(
        401,
        'BROWSER_CAPABILITY_INVALID',
        'Browser capability is invalid or expired',
      );
    }
    const sid = request.headers.get('mcp-session-id');
    const message = body as { method?: unknown; id?: unknown } | null;
    let c: HostConnection;
    if (sid) {
      const existing = this.connections.get(sid);
      if (!existing || existing.retiring)
        return jsonError(
          404,
          'BROWSER_CONNECTION_NOT_FOUND',
          'Browser MCP connection no longer exists',
        );
      if (existing.generation !== binding.hostGeneration)
        return jsonError(
          403,
          'BROWSER_CONNECTION_FORBIDDEN',
          'Browser connection belongs to another runtime',
        );
      if (existing.productId !== binding.productSessionId) {
        if (!existing.productId.startsWith('pending-'))
          return jsonError(
            403,
            'BROWSER_CONNECTION_FORBIDDEN',
            'Session changed',
          );
        existing.productId = binding.productSessionId;
      }
      c = existing;
    } else {
      if (message?.method !== 'initialize')
        return jsonError(
          400,
          'BROWSER_CONNECTION_REQUIRED',
          'MCP initialization is required',
        );
      for (const entry of this.connections.values()) {
        if (
          !entry.active.size &&
          !this.browser.isBusinessConnection(entry.id) &&
          Date.now() - entry.idleSince > 300_000
        )
          void this.retire(entry);
      }
      if (this.connections.size >= MAX_MCP_CONNECTIONS)
        return jsonError(
          503,
          'BROWSER_CONNECTION_CAPACITY',
          'Too many MCP connections',
        );
      c = await this.create(token, binding);
      c.legacyBatch =
        (message as { params?: { protocolVersion?: string } }).params
          ?.protocolVersion === '2025-03-26';
    }
    if (this.closing || c.retiring)
      return jsonError(
        503,
        'BROWSER_HOST_STOPPING',
        'Browser Host is stopping',
      );
    c.idleSince = Date.now();
    // The SDK waits on onsessionclosed before destroying its transport. DELETE
    // itself must never be one of the POSTs it waits for.
    if (request.method !== 'POST') return c.transport.handleRequest(request);
    if (
      Array.isArray(body) &&
      (!c.legacyBatch || !body.length || body.length > 32)
    ) {
      return jsonError(
        400,
        'BROWSER_BATCH_UNSUPPORTED',
        'Send one MCP request per POST',
      );
    }
    const records = (Array.isArray(body) ? body : [message]) as Array<
      typeof message
    >;
    const ids = records.flatMap((m) =>
      m?.method && (typeof m.id === 'string' || typeof m.id === 'number')
        ? [m.id]
        : [],
    );
    if (new Set(ids).size !== ids.length || ids.some((id) => c.pending.has(id)))
      return jsonError(
        409,
        'BROWSER_DUPLICATE_ID',
        'Request id already in flight',
      );
    if (c.pending.size + ids.length > 64)
      return jsonError(429, 'BROWSER_BUSY', 'Connection is busy');
    const controllers = ids.map((id) => {
      const controller = new AbortController();
      c.pending.set(id, controller);
      return controller;
    });
    // The SDK can finish before Node flushes the reply to the native client.
    // Capture just this POST's controllers until its actual response closes.
    outgoing?.once('close', () => {
      if (outgoing.writableFinished) return;
      for (const controller of controllers) {
        controller.abort();
        this.browser.markDeliveryUnknown(controller.signal);
      }
    });
    const abort = () => {
      for (const controller of controllers) controller.abort();
    };
    if (request.signal.aborted || outgoing?.destroyed) abort();
    else request.signal.addEventListener('abort', abort, { once: true });
    let end!: () => void;
    const drain = new Promise<Response>((resolve) => {
      end = () =>
        resolve(
          jsonError(503, 'BROWSER_CONNECTION_CLOSED', 'Connection closed'),
        );
    });
    c.drains.add(end);
    const pending = Promise.race([
      c.transport.handleRequest(request, { parsedBody: body }),
      drain,
    ]);
    c.active.add(pending);
    try {
      const response = await pending;
      if (!sid && (!response.ok || !c.transport.sessionId)) void this.retire(c);
      return response;
    } catch {
      void this.retire(c);
      return jsonError(
        500,
        'BROWSER_TRANSPORT_FAILED',
        'Browser transport failed',
      );
    } finally {
      c.active.delete(pending);
      c.idleSince = Date.now();
      c.drains.delete(end);
      for (const id of ids) c.pending.delete(id);
      request.signal.removeEventListener('abort', abort);
    }
  }
  async shutdown() {
    this.closing = true;
    this.unsubscribe();
    await Promise.allSettled(
      [...this.connections.values()].map((c) => this.retire(c)),
    );
    await this.browser.shutdown();
  }
}
