import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as cachePolicy from '../../shared/provider-prompt-cache';
import { createBridgeHandler } from './handler';
import type { UpstreamConfig } from './types/bridge';
import type { AnthropicRequest } from './types/anthropic';

// These tests exercise compatibility fallback against a confirmed-capability fixture.
// Real endpoint/model decisions are verified separately, including unknown targets below.
beforeEach(() => {
  vi.spyOn(cachePolicy, 'resolveProviderPromptCacheCapabilities').mockReturnValue({ key: true, breakpoints: true });
});
afterEach(() => { vi.restoreAllMocks(); });

type SeenRequest = {
  path: string;
  body: Record<string, unknown>;
  authorization?: string;
};

type FakeUpstream = {
  baseUrl: string;
  seen: SeenRequest[];
  close: () => Promise<void>;
};

const anthropicReq: AnthropicRequest = {
  model: 'claude-sonnet-4-6',
  messages: [{ role: 'user', content: 'hello' }],
  max_tokens: 32,
};

const markedAnthropicReq: AnthropicRequest = {
  model: 'claude-sonnet-4-6',
  system: [{
    type: 'text',
    text: 'stable system',
    cache_control: { type: 'ephemeral' },
  }],
  messages: [{
    role: 'user',
    content: [{
      type: 'text',
      text: 'hello',
      cache_control: { type: 'ephemeral' },
    }],
  }],
  max_tokens: 32,
};

const toolImageAnthropicReq: AnthropicRequest = {
  model: 'claude-sonnet-4-6',
  system: [{
    type: 'text',
    text: 'stable system',
    cache_control: { type: 'ephemeral' },
  }],
  messages: [
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tool-image', name: 'see', input: {} }],
    },
    {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'tool-image',
        content: [{
          type: 'image',
          source: {
            type: 'base64',
            media_type: 'image/png',
            data: Buffer.from('same-image').toString('base64'),
          },
        }],
      }],
    },
  ],
  max_tokens: 32,
};

const temporaryWorkspaces: string[] = [];

afterEach(() => {
  for (const workspace of temporaryWorkspaces.splice(0)) {
    rmSync(workspace, { recursive: true, force: true });
  }
});

const okResponsesBody = {
  id: 'resp_test',
  object: 'response',
  status: 'completed',
  model: 'gpt-5.5',
  output: [{
    type: 'message',
    id: 'msg_test',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: 'ok' }],
  }],
  usage: {
    input_tokens: 12,
    output_tokens: 1,
    total_tokens: 13,
    input_tokens_details: { cached_tokens: 7, cache_write_tokens: 2 },
  },
};

const okChatBody = {
  id: 'chatcmpl_test',
  object: 'chat.completion',
  created: 0,
  model: 'chat-model',
  choices: [{
    index: 0,
    message: { role: 'assistant', content: 'ok' },
    finish_reason: 'stop',
  }],
  usage: {
    prompt_tokens: 12,
    completion_tokens: 1,
    total_tokens: 13,
    prompt_tokens_details: { cached_tokens: 7, cache_write_tokens: 2 },
  },
};

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>;
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

async function startFakeUpstream(
  respond: (body: Record<string, unknown>, seen: SeenRequest[]) => { status: number; body: unknown },
): Promise<FakeUpstream> {
  const seen: SeenRequest[] = [];
  const server: Server = createServer(async (req, res) => {
    try {
      const body = await readJson(req);
      seen.push({
        path: req.url ?? '/',
        body,
        authorization: req.headers.authorization,
      });
      const response = respond(body, seen);
      writeJson(res, response.status, response.body);
    } catch (err) {
      writeJson(res, 500, { error: String(err) });
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error('failed to bind fake upstream');
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function callBridge(
  upstream: UpstreamConfig,
  logger: ((msg: string) => void) | null = null,
  body: AnthropicRequest = anthropicReq,
  workspacePath?: string,
): Promise<Response> {
  const handler = createBridgeHandler({
    getUpstreamConfig: async () => upstream,
    logger,
    workspacePath,
  });
  return handler(new Request('http://127.0.0.1/bridge/test/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

describe('OpenAI bridge Responses prompt_cache_key', () => {
  let fake: FakeUpstream | undefined;

  afterEach(async () => {
    await fake?.close();
    fake = undefined;
  });

  it('injects the same anonymous prompt_cache_key for repeated active-session requests', async () => {
    fake = await startFakeUpstream(() => ({ status: 200, body: okResponsesBody }));
    const upstream: UpstreamConfig = {
      providerId: 'fox',
      baseUrl: fake.baseUrl,
      apiKey: 'sk-test',
      model: 'gpt-5.5',
      upstreamFormat: 'responses',
      cacheAffinity: { sessionId: 'raw-session-id', promptCacheKeyMode: 'session' },
    };

    const firstResponse = await callBridge(upstream);
    const firstBody = await firstResponse.json() as {
      usage?: {
        input_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      };
    };
    expect(firstResponse.status).toBe(200);
    expect(firstBody.usage?.input_tokens).toBe(3);
    expect(firstBody.usage?.cache_read_input_tokens).toBe(7);
    expect(firstBody.usage?.cache_creation_input_tokens).toBe(2);
    await expect(callBridge(upstream).then((res) => res.status)).resolves.toBe(200);

    expect(fake.seen).toHaveLength(2);
    expect(fake.seen[0].path).toBe('/responses');
    const firstKey = fake.seen[0].body.prompt_cache_key;
    const secondKey = fake.seen[1].body.prompt_cache_key;
    expect(firstKey).toEqual(expect.stringMatching(/^myagents:responses:[a-f0-9]{32}$/));
    expect(secondKey).toBe(firstKey);
    expect(JSON.stringify(fake.seen[0].body)).not.toContain('raw-session-id');
  });

  it('omits prompt_cache_key when the bridge has no active-session cache affinity', async () => {
    fake = await startFakeUpstream(() => ({ status: 200, body: okResponsesBody }));
    const upstream: UpstreamConfig = {
      providerId: 'fox',
      baseUrl: fake.baseUrl,
      apiKey: 'sk-test',
      model: 'gpt-5.5',
      upstreamFormat: 'responses',
    };

    await expect(callBridge(upstream, null, markedAnthropicReq).then((res) => res.status)).resolves.toBe(200);

    expect(fake.seen).toHaveLength(1);
    expect('prompt_cache_key' in fake.seen[0].body).toBe(false);
    expect(fake.seen[0].body.instructions).toBe('stable system');
    expect(JSON.stringify(fake.seen[0].body)).not.toContain('prompt_cache_breakpoint');
  });

  it('retries once without prompt_cache_key and disables later injection for the same bridge', async () => {
    fake = await startFakeUpstream((body, seen) => {
      if (seen.length === 1 && body.prompt_cache_key) {
        return {
          status: 400,
          body: { error: { message: 'Unknown parameter: prompt_cache_key' } },
        };
      }
      return { status: 200, body: okResponsesBody };
    });

    let disabled = false;
    const logs: string[] = [];
    const upstream = (): UpstreamConfig => ({
      providerId: 'strict-provider',
      baseUrl: fake!.baseUrl,
      apiKey: 'sk-test',
      model: 'gpt-5.5',
      upstreamFormat: 'responses',
      cacheAffinity: {
        sessionId: 'raw-session-id',
        promptCacheKeyMode: 'session',
      },
      cacheCompatibility: {
        isKeyDisabled: () => disabled,
        isBreakpointsDisabled: () => false,
        disableKey: () => { disabled = true; },
        disableBreakpoints: () => {},
      },
    });

    await expect(callBridge(upstream(), (msg) => logs.push(msg)).then((res) => res.status)).resolves.toBe(200);
    await expect(callBridge(upstream()).then((res) => res.status)).resolves.toBe(200);

    expect(disabled).toBe(true);
    expect(fake.seen).toHaveLength(3);
    expect(fake.seen[0].body.prompt_cache_key).toEqual(expect.stringMatching(/^myagents:responses:[a-f0-9]{32}$/));
    expect('prompt_cache_key' in fake.seen[1].body).toBe(false);
    expect('prompt_cache_key' in fake.seen[2].body).toBe(false);
    const joinedLogs = logs.join('\n');
    expect(joinedLogs).toContain('responses prompt_cache_key unsupported');
    expect(joinedLogs).not.toContain(String(fake.seen[0].body.prompt_cache_key));
    expect(joinedLogs).not.toContain('raw-session-id');
    expect(joinedLogs).not.toContain('sk-test');
    expect(joinedLogs).not.toContain(JSON.stringify(fake.seen[0].body));
  });

  it('does not downgrade or leak when an unrelated upstream error echoes the request body', async () => {
    fake = await startFakeUpstream((body) => ({
      status: 400,
      body: {
        error: {
          type: 'invalid_request_error',
          message: `invalid payload echo ${JSON.stringify(body)}`,
        },
      },
    }));

    let keyDisabled = false;
    let breakpointsDisabled = false;
    const logs: string[] = [];
    const upstream: UpstreamConfig = {
      providerId: 'strict-provider',
      baseUrl: fake.baseUrl,
      apiKey: 'sk-test',
      model: 'gpt-5.5',
      upstreamFormat: 'responses',
      cacheAffinity: {
        sessionId: 'raw-session-id',
        promptCacheKeyMode: 'session',
      },
      cacheCompatibility: {
        isKeyDisabled: () => false,
        isBreakpointsDisabled: () => false,
        disableKey: () => { keyDisabled = true; },
        disableBreakpoints: () => { breakpointsDisabled = true; },
      },
    };

    const res = await callBridge(upstream, (msg) => logs.push(msg), markedAnthropicReq);
    const text = await res.text();
    const rawKey = String(fake.seen[0].body.prompt_cache_key);

    expect(res.status).toBe(400);
    expect(keyDisabled).toBe(false);
    expect(breakpointsDisabled).toBe(false);
    expect(fake.seen).toHaveLength(1);
    for (const output of [logs.join('\n'), text]) {
      expect(output).not.toContain(rawKey);
      expect(output).not.toContain('raw-session-id');
      expect(output).not.toContain('sk-test');
      expect(output).not.toContain('"input"');
      expect(output).not.toContain('hello');
    }
  });

  it.each([401, 403, 429, 500])('does not retry HTTP %s even if the body names both cache field families', async (status) => {
    fake = await startFakeUpstream(() => ({
      status,
      body: { error: { message: 'Unknown prompt_cache_key and unsupported prompt_cache_breakpoint' } },
    }));

    let keyDisabled = false;
    let breakpointsDisabled = false;
    const upstream: UpstreamConfig = {
      providerId: 'strict-provider',
      baseUrl: fake.baseUrl,
      apiKey: 'sk-test',
      model: 'gpt-5.5',
      upstreamFormat: 'responses',
      cacheAffinity: {
        sessionId: 'raw-session-id',
        promptCacheKeyMode: 'session',
      },
      cacheCompatibility: {
        isKeyDisabled: () => false,
        isBreakpointsDisabled: () => false,
        disableKey: () => { keyDisabled = true; },
        disableBreakpoints: () => { breakpointsDisabled = true; },
      },
    };

    const res = await callBridge(upstream, null, markedAnthropicReq);

    expect(res.status).toBe(status);
    expect(keyDisabled).toBe(false);
    expect(breakpointsDisabled).toBe(false);
    expect(fake.seen).toHaveLength(1);
  });

  it('downgrades cache key and breakpoint capabilities independently, then keeps both disabled', async () => {
    fake = await startFakeUpstream((body, seen) => {
      if (seen.length === 1) {
        return {
          status: 400,
          body: { error: { param: 'prompt_cache_key', message: 'Unsupported parameter' } },
        };
      }
      if (seen.length === 2) {
        return {
          status: 422,
          body: {
            error: {
              param: 'input[0].content[0].prompt_cache_breakpoint',
              message: 'Unsupported field',
            },
          },
        };
      }
      return { status: 200, body: okResponsesBody };
    });

    let keyDisabled = false;
    let breakpointsDisabled = false;
    const upstream = (): UpstreamConfig => ({
      providerId: 'strict-provider',
      baseUrl: fake!.baseUrl,
      apiKey: 'sk-test',
      model: 'gpt-5.5',
      upstreamFormat: 'responses',
      cacheAffinity: {
        sessionId: 'raw-session-id',
        promptCacheKeyMode: 'session',
      },
      cacheCompatibility: {
        isKeyDisabled: () => keyDisabled,
        isBreakpointsDisabled: () => breakpointsDisabled,
        disableKey: () => { keyDisabled = true; },
        disableBreakpoints: () => { breakpointsDisabled = true; },
      },
    });

    await expect(callBridge(upstream(), null, markedAnthropicReq).then(res => res.status)).resolves.toBe(200);
    await expect(callBridge(upstream(), null, markedAnthropicReq).then(res => res.status)).resolves.toBe(200);

    expect(keyDisabled).toBe(true);
    expect(breakpointsDisabled).toBe(true);
    expect(fake.seen).toHaveLength(4);
    expect(fake.seen[0].body.prompt_cache_key).toBeDefined();
    expect(JSON.stringify(fake.seen[0].body)).toContain('prompt_cache_breakpoint');
    expect('prompt_cache_key' in fake.seen[1].body).toBe(false);
    expect(JSON.stringify(fake.seen[1].body)).toContain('prompt_cache_breakpoint');
    for (const request of fake.seen.slice(2)) {
      expect('prompt_cache_key' in request.body).toBe(false);
      expect(request.body.instructions).toBe('stable system');
      expect(JSON.stringify(request.body)).not.toContain('prompt_cache_breakpoint');
      expect(JSON.stringify(request.body)).not.toContain('prompt_cache_options');
    }
  });

  it('falls back when Responses rejects structured content through an exact param path', async () => {
    fake = await startFakeUpstream((_body, seen) => seen.length === 1
      ? {
          status: 422,
          body: {
            error: {
              param: 'input[0].content',
              message: 'Input should be a valid string',
            },
          },
        }
      : { status: 200, body: okResponsesBody });

    let breakpointsDisabled = false;
    const upstream: UpstreamConfig = {
      providerId: 'strict-provider',
      baseUrl: fake.baseUrl,
      apiKey: 'sk-test',
      model: 'gpt-5.5',
      upstreamFormat: 'responses',
      cacheAffinity: {
        sessionId: 'raw-session-id',
        promptCacheKeyMode: 'session',
      },
      cacheCompatibility: {
        isKeyDisabled: () => true,
        isBreakpointsDisabled: () => false,
        disableKey: () => {},
        disableBreakpoints: () => { breakpointsDisabled = true; },
      },
    };

    await expect(callBridge(upstream, null, markedAnthropicReq).then(res => res.status)).resolves.toBe(200);

    expect(breakpointsDisabled).toBe(true);
    expect(fake.seen).toHaveLength(2);
    expect(fake.seen[0].body.input).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'developer' }),
    ]));
    expect(fake.seen[1].body.instructions).toBe('stable system');
  });

  it('keeps tool-result image bytes across cache fallback retranslations', async () => {
    fake = await startFakeUpstream((_body, seen) => {
      if (seen.length === 1) {
        return { status: 400, body: { error: { message: 'Unknown parameter: prompt_cache_key' } } };
      }
      if (seen.length === 2) {
        return {
          status: 400,
          body: {
            error: {
              param: 'input[0].content[0].prompt_cache_breakpoint',
              message: 'Unsupported field',
            },
          },
        };
      }
      return { status: 200, body: okResponsesBody };
    });
    const workspace = mkdtempSync(join(tmpdir(), 'myagents-cache-retry-'));
    temporaryWorkspaces.push(workspace);
    const upstream: UpstreamConfig = {
      providerId: 'strict-provider',
      baseUrl: fake.baseUrl,
      apiKey: 'sk-test',
      model: 'gpt-5.5',
      upstreamFormat: 'responses',
      cacheAffinity: {
        sessionId: 'raw-session-id',
        promptCacheKeyMode: 'session',
      },
      cacheCompatibility: {
        isKeyDisabled: () => false,
        isBreakpointsDisabled: () => false,
        disableKey: () => {},
        disableBreakpoints: () => {},
      },
    };

    await expect(callBridge(upstream, null, toolImageAnthropicReq, workspace).then(res => res.status))
      .resolves.toBe(200);

    const outputs = fake.seen.map(({ body }) => {
      const input = body.input as Array<Record<string, unknown>>;
      return input.find(item => item.type === 'function_call_output')?.output;
    });
    expect(outputs).toHaveLength(3);
    for (const output of outputs) {
      expect(output).toEqual([{ type: 'input_image', image_url: `data:image/png;base64,${Buffer.from('same-image').toString('base64')}` }]);
    }
    expect(existsSync(join(workspace, 'myagents_files', 'temp'))).toBe(false);
  });

  it('redacts a single rejected tool image from upstream diagnostics', async () => {
    const image = `data:image/png;base64,${Buffer.from('same-image').toString('base64')}`;
    const cacheKey = `myagents:responses:${'f'.repeat(32)}`;
    fake = await startFakeUpstream(() => ({ status: 400, body: { error: {
      message: `Invalid image ${image}`, param: 'input[1].output[0].image_url',
      details: { [image]: 'invalid', [cacheKey]: 'invalid' },
    } } }));
    const logs: string[] = [];
    const res = await callBridge({ providerId: 'strict-provider', baseUrl: fake.baseUrl,
      apiKey: 'sk-test', model: 'gpt-5.5', upstreamFormat: 'responses' },
    (line) => logs.push(line), toolImageAnthropicReq);
    expect(res.status).toBe(400);
    const diagnostics = `${await res.text()}\n${logs.join('\n')}`;
    expect(diagnostics).not.toContain(image);
    expect(diagnostics).not.toContain(cacheKey);
    expect(diagnostics).toContain('Invalid image [redacted-image]');
  });

  it('redacts echoed requests after prompt_cache_key has been removed', async () => {
    fake = await startFakeUpstream((body, seen) => {
      if (seen.length === 1) {
        return { status: 400, body: { error: { message: 'Unknown parameter: prompt_cache_key' } } };
      }
      if (seen.length === 2) {
        return {
          status: 422,
          body: {
            error: {
              param: 'input[0].content[0].prompt_cache_breakpoint',
              message: 'Unsupported field',
            },
          },
        };
      }
      return {
          status: 400,
          body: { error: { message: `invalid payload echo ${JSON.stringify(body)}` } },
      };
    });
    let keyDisabled = false;
    let breakpointsDisabled = false;
    const logs: string[] = [];
    const upstream: UpstreamConfig = {
      providerId: 'strict-provider',
      baseUrl: fake.baseUrl,
      apiKey: 'sk-test',
      model: 'gpt-5.5',
      upstreamFormat: 'responses',
      cacheAffinity: {
        sessionId: 'raw-session-id',
        promptCacheKeyMode: 'session',
      },
      cacheCompatibility: {
        isKeyDisabled: () => false,
        isBreakpointsDisabled: () => false,
        disableKey: () => { keyDisabled = true; },
        disableBreakpoints: () => { breakpointsDisabled = true; },
      },
    };

    const response = await callBridge(upstream, message => logs.push(message), markedAnthropicReq);
    const returned = await response.text();

    expect(response.status).toBe(400);
    expect(keyDisabled).toBe(true);
    expect(breakpointsDisabled).toBe(true);
    expect(fake.seen).toHaveLength(3);
    for (const output of [logs.join('\n'), returned]) {
      expect(output).not.toContain('stable system');
      expect(output).not.toContain('hello');
      expect(output).not.toContain('"input"');
    }
  });

  it('redacts request echoes in HTTP-200 response.failed payloads', async () => {
    fake = await startFakeUpstream((body) => ({
      status: 200,
      body: {
        id: 'resp_failed',
        object: 'response',
        status: 'failed',
        model: 'gpt-5.5',
        output: [],
        error: { code: 'provider_failed', message: `echo ${JSON.stringify(body)}` },
      },
    }));
    const logs: string[] = [];
    const upstream: UpstreamConfig = {
      providerId: 'strict-provider',
      baseUrl: fake.baseUrl,
      apiKey: 'sk-test',
      model: 'gpt-5.5',
      upstreamFormat: 'responses',
      cacheAffinity: {
        sessionId: 'raw-session-id',
        promptCacheKeyMode: 'session',
      },
      cacheCompatibility: {
        isKeyDisabled: () => true,
        isBreakpointsDisabled: () => false,
        disableKey: () => {},
        disableBreakpoints: () => {},
      },
    };

    const response = await callBridge(upstream, message => logs.push(message), markedAnthropicReq);
    const returned = await response.text();

    expect(response.status).toBe(502);
    for (const output of [logs.join('\n'), returned]) {
      expect(output).not.toContain('stable system');
      expect(output).not.toContain('hello');
      expect(output).not.toContain('"input"');
    }
  });
});

describe('OpenAI bridge Chat Completions prompt_cache_key', () => {
  let fake: FakeUpstream | undefined;

  afterEach(async () => {
    await fake?.close();
    fake = undefined;
  });

  it('injects the same anonymous prompt_cache_key for repeated active-session requests', async () => {
    fake = await startFakeUpstream(() => ({ status: 200, body: okChatBody }));
    const upstream: UpstreamConfig = {
      providerId: 'siliconflow',
      baseUrl: fake.baseUrl,
      apiKey: 'sk-test',
      model: 'chat-model',
      upstreamFormat: 'chat_completions',
      cacheAffinity: { sessionId: 'raw-session-id', promptCacheKeyMode: 'session' },
    };

    const firstResponse = await callBridge(upstream);
    const firstBody = await firstResponse.json() as {
      usage?: {
        input_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      };
    };
    expect(firstResponse.status).toBe(200);
    expect(firstBody.usage?.input_tokens).toBe(3);
    expect(firstBody.usage?.cache_read_input_tokens).toBe(7);
    expect(firstBody.usage?.cache_creation_input_tokens).toBe(2);
    await expect(callBridge(upstream).then((res) => res.status)).resolves.toBe(200);

    expect(fake.seen).toHaveLength(2);
    expect(fake.seen[0].path).toBe('/chat/completions');
    const firstKey = fake.seen[0].body.prompt_cache_key;
    const secondKey = fake.seen[1].body.prompt_cache_key;
    expect(firstKey).toEqual(expect.stringMatching(/^myagents:chat_completions:[a-f0-9]{32}$/));
    expect(secondKey).toBe(firstKey);
    expect(JSON.stringify(fake.seen[0].body)).not.toContain('raw-session-id');
  });

  it('omits prompt_cache_key when the bridge has no active-session cache affinity', async () => {
    fake = await startFakeUpstream(() => ({ status: 200, body: okChatBody }));
    const upstream: UpstreamConfig = {
      providerId: 'siliconflow',
      baseUrl: fake.baseUrl,
      apiKey: 'sk-test',
      model: 'chat-model',
      upstreamFormat: 'chat_completions',
    };

    await expect(callBridge(upstream, null, markedAnthropicReq).then((res) => res.status)).resolves.toBe(200);

    expect(fake.seen).toHaveLength(1);
    expect('prompt_cache_key' in fake.seen[0].body).toBe(false);
    expect(fake.seen[0].body.messages).toEqual(expect.arrayContaining([
      { role: 'system', content: 'stable system' },
    ]));
    expect(JSON.stringify(fake.seen[0].body)).not.toContain('prompt_cache_breakpoint');
  });

  it('retries once without prompt_cache_key and disables later injection for the same bridge', async () => {
    fake = await startFakeUpstream((body, seen) => {
      if (seen.length === 1 && body.prompt_cache_key) {
        return {
          status: 400,
          body: { error: { message: 'Unknown parameter: prompt_cache_key' } },
        };
      }
      return { status: 200, body: okChatBody };
    });

    let disabled = false;
    const logs: string[] = [];
    const upstream = (): UpstreamConfig => ({
      providerId: 'strict-chat-provider',
      baseUrl: fake!.baseUrl,
      apiKey: 'sk-test',
      model: 'chat-model',
      upstreamFormat: 'chat_completions',
      cacheAffinity: {
        sessionId: 'raw-session-id',
        promptCacheKeyMode: 'session',
      },
      cacheCompatibility: {
        isKeyDisabled: () => disabled,
        isBreakpointsDisabled: () => false,
        disableKey: () => { disabled = true; },
        disableBreakpoints: () => {},
      },
    });

    await expect(callBridge(upstream(), (msg) => logs.push(msg)).then((res) => res.status)).resolves.toBe(200);
    await expect(callBridge(upstream()).then((res) => res.status)).resolves.toBe(200);

    expect(disabled).toBe(true);
    expect(fake.seen).toHaveLength(3);
    expect(fake.seen[0].body.prompt_cache_key).toEqual(expect.stringMatching(/^myagents:chat_completions:[a-f0-9]{32}$/));
    expect('prompt_cache_key' in fake.seen[1].body).toBe(false);
    expect('prompt_cache_key' in fake.seen[2].body).toBe(false);
    const joinedLogs = logs.join('\n');
    expect(joinedLogs).toContain('chat_completions prompt_cache_key unsupported');
    expect(joinedLogs).not.toContain(String(fake.seen[0].body.prompt_cache_key));
    expect(joinedLogs).not.toContain('raw-session-id');
    expect(joinedLogs).not.toContain('sk-test');
    expect(joinedLogs).not.toContain(JSON.stringify(fake.seen[0].body));
  });

  it('falls back from structured system content only for an exact schema rejection', async () => {
    fake = await startFakeUpstream((_body, seen) => seen.length === 1
      ? {
          status: 400,
          body: {
            error: {
              param: 'messages[1].content',
              message: 'Input should be a valid string',
            },
          },
        }
      : { status: 200, body: okChatBody });

    let disabled = false;
    const upstream = (): UpstreamConfig => ({
      providerId: 'strict-chat-provider',
      baseUrl: fake!.baseUrl,
      apiKey: 'sk-test',
      model: 'chat-model',
      upstreamFormat: 'chat_completions',
      cacheAffinity: {
        sessionId: 'raw-session-id',
        promptCacheKeyMode: 'session',
      },
      cacheCompatibility: {
        isKeyDisabled: () => true,
        isBreakpointsDisabled: () => disabled,
        disableKey: () => {},
        disableBreakpoints: () => { disabled = true; },
      },
    });

    await expect(callBridge(upstream(), null, markedAnthropicReq).then(res => res.status)).resolves.toBe(200);
    await expect(callBridge(upstream(), null, markedAnthropicReq).then(res => res.status)).resolves.toBe(200);

    expect(disabled).toBe(true);
    expect(fake.seen).toHaveLength(3);
    expect(JSON.stringify(fake.seen[0].body)).toContain('prompt_cache_breakpoint');
    expect(fake.seen[1].body.messages).toEqual(expect.arrayContaining([
      { role: 'system', content: 'stable system' },
    ]));
    expect(JSON.stringify(fake.seen[1].body)).not.toContain('prompt_cache_breakpoint');
    expect(JSON.stringify(fake.seen[2].body)).not.toContain('prompt_cache_breakpoint');
  });

  it('does not downgrade for a content-array rejection when legacy translation has the same shape', async () => {
    fake = await startFakeUpstream(() => ({
      status: 400,
      body: {
        error: {
          param: 'messages[0].content',
          message: 'Input should be a valid string',
        },
      },
    }));
    let breakpointsDisabled = false;
    const upstream: UpstreamConfig = {
      providerId: 'strict-chat-provider',
      baseUrl: fake.baseUrl,
      apiKey: 'sk-test',
      model: 'chat-model',
      upstreamFormat: 'chat_completions',
      cacheAffinity: {
        sessionId: 'raw-session-id',
        promptCacheKeyMode: 'session',
      },
      cacheCompatibility: {
        isKeyDisabled: () => true,
        isBreakpointsDisabled: () => false,
        disableKey: () => {},
        disableBreakpoints: () => { breakpointsDisabled = true; },
      },
    };
    const multimodalRequest: AnthropicRequest = {
      model: 'claude-sonnet-4-6',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'describe this' },
          {
            type: 'image',
            source: { type: 'url', url: 'https://example.com/image.png' },
          },
        ],
      }],
      max_tokens: 32,
    };

    const response = await callBridge(upstream, null, multimodalRequest);

    expect(response.status).toBe(400);
    expect(breakpointsDisabled).toBe(false);
    expect(fake.seen).toHaveLength(1);
  });
});

describe('OpenAI bridge managed OAuth recovery', () => {
  let fake: FakeUpstream | undefined;

  afterEach(async () => {
    await fake?.close();
    fake = undefined;
  });

  it('refreshes and retries the byte-equivalent request exactly once after 401', async () => {
    fake = await startFakeUpstream((_body, seen) => seen.length === 1
      ? { status: 401, body: { error: { message: 'expired' } } }
      : { status: 200, body: okResponsesBody });
    let recoverCalls = 0;
    let rejectCalls = 0;
    const reported: Array<[number, number]> = [];
    const upstream: UpstreamConfig = {
      providerId: 'xai-sub',
      baseUrl: fake.baseUrl,
      apiKey: 'old-access',
      credentialVersion: 1,
      model: 'grok-4.5',
      upstreamFormat: 'responses',
      recoverAuth: async (rejected) => {
        recoverCalls += 1;
        expect(rejected).toBe(1);
        return { apiKey: 'new-access', credentialVersion: 2 };
      },
      rejectCredential: async () => { rejectCalls += 1; },
      reportOutcome: async (version, status) => { reported.push([version, status]); },
    };

    const response = await callBridge(upstream);

    expect(response.status).toBe(200);
    expect(recoverCalls).toBe(1);
    expect(rejectCalls).toBe(0);
    expect(reported).toEqual([]);
    expect(fake.seen).toHaveLength(2);
    expect(fake.seen[0].authorization).toBe('Bearer old-access');
    expect(fake.seen[1].authorization).toBe('Bearer new-access');
    expect(fake.seen[1].body).toEqual(fake.seen[0].body);
  });

  it('quarantines after the recovery retry is also 401 and never retries a third time', async () => {
    fake = await startFakeUpstream(() => ({
      status: 401,
      body: { error: { message: 'still expired' } },
    }));
    const rejected: number[] = [];
    const reported: Array<[number, number]> = [];
    const upstream: UpstreamConfig = {
      providerId: 'xai-sub',
      baseUrl: fake.baseUrl,
      apiKey: 'old-access',
      credentialVersion: 7,
      model: 'grok-4.5',
      upstreamFormat: 'responses',
      recoverAuth: async () => ({ apiKey: 'new-access', credentialVersion: 8 }),
      rejectCredential: async (version) => { rejected.push(version); },
      reportOutcome: async (version, status) => { reported.push([version, status]); },
    };

    const response = await callBridge(upstream);

    expect(response.status).toBe(401);
    expect(fake.seen).toHaveLength(2);
    expect(rejected).toEqual([8]);
    expect(reported).toEqual([[8, 401]]);
  });

  it.each([403, 429])('does not refresh on upstream HTTP %s', async (status) => {
    fake = await startFakeUpstream(() => ({
      status,
      body: { error: { message: 'not an auth-refresh signal' } },
    }));
    let recoverCalls = 0;
    const reported: Array<[number, number]> = [];
    const upstream: UpstreamConfig = {
      providerId: 'xai-sub',
      baseUrl: fake.baseUrl,
      apiKey: 'access',
      credentialVersion: 1,
      model: 'grok-4.5',
      upstreamFormat: 'responses',
      recoverAuth: async () => {
        recoverCalls += 1;
        return { apiKey: 'unexpected', credentialVersion: 2 };
      },
      reportOutcome: async (version, reportedStatus) => {
        reported.push([version, reportedStatus]);
      },
    };

    const response = await callBridge(upstream);

    expect(response.status).toBe(status);
    expect(recoverCalls).toBe(0);
    expect(reported).toEqual([[1, status]]);
    expect(fake.seen).toHaveLength(1);
  });
});


describe('cache capability and concrete target regressions (#654)', () => {
  let fake: FakeUpstream | undefined;
  afterEach(async () => { await fake?.close(); fake = undefined; });
  it.each(['responses', 'chat_completions'] as const)('keeps unknown %s active and one-shot requests in the basic shape', async format => {
    vi.mocked(cachePolicy.resolveProviderPromptCacheCapabilities).mockRestore();
    fake = await startFakeUpstream(() => ({ status: 200, body: format === 'responses' ? okResponsesBody : okChatBody }));
    for (const active of [false, true]) {
      const res = await callBridge({ providerId: 'unknown', baseUrl: fake.baseUrl, apiKey: 'test', model: 'gpt-5.6', upstreamFormat: format,
        ...(active ? { cacheAffinity: { sessionId: 's', promptCacheKeyMode: 'session' as const } } : {}),
      }, null, markedAnthropicReq);
      expect(res.status).toBe(200);
    }
    for (const request of fake.seen) {
      expect(request.body.prompt_cache_key).toBeUndefined();
      expect(JSON.stringify(request.body)).not.toContain('prompt_cache_breakpoint');
      if (format === 'responses') expect(request.body.instructions).toBe('stable system');
    }
    expect(fake.seen[0].body).toEqual(fake.seen[1].body);
  });
  it('uses the concrete alias model for capability, key and downgrade scope', async () => {
    fake = await startFakeUpstream(() => ({ status: 200, body: okResponsesBody }));
    const common: UpstreamConfig = { providerId: 'p', baseUrl: fake.baseUrl, apiKey: 'test', upstreamFormat: 'responses',
      cacheAffinity: { sessionId: 's', promptCacheKeyMode: 'session' },
    };
    await callBridge({ ...common, modelMapping: { [anthropicReq.model]: 'gpt-5.6[1m]' } });
    await callBridge({ ...common, model: 'gpt-5.6' });
    await callBridge({ ...common, modelMapping: { [anthropicReq.model]: 'gpt-5.5' } });
    expect(cachePolicy.resolveProviderPromptCacheCapabilities).toHaveBeenCalledWith(fake.baseUrl, 'gpt-5.6');
    expect(fake.seen[0].body.prompt_cache_key).toEqual(fake.seen[1].body.prompt_cache_key);
    expect(fake.seen[2].body.prompt_cache_key).not.toEqual(fake.seen[0].body.prompt_cache_key);
  });
  it.each([
    { error: { message: 'Invalid parameter type', param: 'tools.0.parameters.properties.prompt_cache_breakpoint.type' } },
    { detail: [{ loc: ['body', 'tools', 0, 'parameters', 'properties', 'prompt_cache_breakpoint', 'type'], msg: 'Invalid parameter type' }] },
    { error: { message: 'Unsupported parameter', param: 'input[0].content[0].prompt_cache_breakpoint_count' } },
    { error: { message: 'Unsupported prompt_cache_key', param: 'tools.0.parameters.properties.prompt_cache_key' } },
  ])('never downgrades a schema property or similarly named unrelated field %j', async rejection => {
    fake = await startFakeUpstream(() => ({ status: 400, body: rejection }));
    const disableKey = vi.fn();
    const disableBreakpoints = vi.fn();
    const res = await callBridge({ providerId: 'p', baseUrl: fake.baseUrl, apiKey: 'test', model: 'gpt-5.6', upstreamFormat: 'responses',
      cacheAffinity: { sessionId: 's', promptCacheKeyMode: 'session' },
      cacheCompatibility: { isKeyDisabled: () => false, isBreakpointsDisabled: () => false, disableKey, disableBreakpoints },
    }, null, { ...markedAnthropicReq, tools: [{ name: 'tool', input_schema: { type: 'object', properties: { prompt_cache_breakpoint: { type: 'invalid' } } } }] });
    expect(res.status).toBe(400);
    expect(fake.seen).toHaveLength(1);
    expect(disableKey).not.toHaveBeenCalled();
    expect(disableBreakpoints).not.toHaveBeenCalled();
  });
  it.each([false, true])('does not downgrade a tool-schema developer-role value (system marker %s)', async marked => {
    fake = await startFakeUpstream(() => ({ status: 400, body: { error: {
      param: 'tools.0.parameters.properties.role.enum.0', message: "Invalid value: 'developer'",
    } } }));
    const disableBreakpoints = vi.fn();
    const res = await callBridge({ providerId: 'p', baseUrl: fake.baseUrl, apiKey: 'test', model: 'gpt-5.6', upstreamFormat: 'responses',
      cacheAffinity: { sessionId: 's', promptCacheKeyMode: 'session' },
      cacheCompatibility: { isKeyDisabled: () => false, isBreakpointsDisabled: () => false, disableKey: () => {}, disableBreakpoints },
    }, null, { ...markedAnthropicReq, ...(!marked ? { system: [{ type: 'text' as const, text: 'system' }] } : {}) });
    expect(res.status).toBe(400);
    expect(fake.seen).toHaveLength(1);
    expect(disableBreakpoints).not.toHaveBeenCalled();
  });
  it.each([
    { error: { message: 'Invalid parameter', param: 'input[0].content[0].prompt_cache_breakpoint' } },
    { error: { error: { message: '参数无效', param: 'input.0.content.0.prompt_cache_breakpoint' } } },
    { detail: [{ loc: ['body', 'input', 0, 'content', 0, 'prompt_cache_breakpoint'], msg: '不支持此字段', type: 'extra_forbidden' }] },
  ])('downgrades precisely attributed structured cache rejection %j once', async rejection => {
    fake = await startFakeUpstream((_, seen) => seen.length === 1 ? { status: 400, body: rejection } : { status: 200, body: okResponsesBody });
    let disabled = false;
    const res = await callBridge({ providerId: 'p', baseUrl: fake.baseUrl, apiKey: 'test', model: 'gpt-5.6', upstreamFormat: 'responses',
      cacheAffinity: { sessionId: 's', promptCacheKeyMode: 'session' },
      cacheCompatibility: { isKeyDisabled: () => false, isBreakpointsDisabled: () => disabled,
        disableKey: () => {}, disableBreakpoints: () => { disabled = true; } },
    }, null, markedAnthropicReq);
    expect(res.status).toBe(200);
    expect(disabled).toBe(true);
    expect(fake.seen).toHaveLength(2);
    expect(fake.seen[1].body.instructions).toBe('stable system');
    expect(fake.seen[1].body.prompt_cache_key).toBe(fake.seen[0].body.prompt_cache_key);
  });
});


describe('Responses non-stream terminal parity (#654)', () => {
  let fake: FakeUpstream | undefined;
  afterEach(async () => { await fake?.close(); fake = undefined; });
  it.each([
    ['completed', undefined, 200, 'end_turn'],
    ['failed', undefined, 502, undefined],
    ['incomplete', 'max_output_tokens', 200, 'max_tokens'],
    ['incomplete', 'content_filter', 502, undefined],
    ['in_progress', undefined, 502, undefined],
  ])('preserves %s / %s over HTTP-200 upstream', async (status, reason, expectedStatus, stopReason) => {
    fake = await startFakeUpstream(() => ({ status: 200, body: {
      ...okResponsesBody, status, ...(reason ? { incomplete_details: { reason } } : {}),
      ...(status === 'failed' ? { error: { code: 'api_error', message: 'failed' } } : {}),
    } }));
    const res = await callBridge({ providerId: 'p', baseUrl: fake.baseUrl, apiKey: 'test', model: 'm', upstreamFormat: 'responses' });
    const body = await res.json() as Record<string, unknown>;
    expect(res.status).toBe(expectedStatus);
    expect(body.stop_reason).toBe(stopReason);
    if (expectedStatus === 200) expect(body.usage).toEqual({ input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 7, cache_creation_input_tokens: 2 });
    else expect(body.type).toBe('error');
    expect(fake.seen).toHaveLength(1);
  });
});
