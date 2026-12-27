import { createSdkMcpServer, query, tool, type McpServerConfig, type Options, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { PLAYWRIGHT_MCP_PACKAGE_SPEC } from '../../shared/mcpPackages';
import { createPublishedSession, openTestSessionStore } from '../__tests__/fixtures/session-store';
import { browserTools } from '../browser-host/catalog';
import { PlaywrightBrowserHost } from '../browser-host/browser-host';
import { browserRoot, observeBrowserReceipt, settleBrowserTurn } from '../browser-host/execution';
import { startBrowserWorkerFixture } from '../browser-host/worker.test-support';
import { buildMcpStdioLaunchConfig } from '../utils/mcp-command';

// Explicit native opt-in. Use the installed SDK and CLI, a local model and a
// fresh profile. In particular no user OAuth tokens or provider env are needed.
const executable = process.env.MYAGENTS_BROWSER_SMOKE_EXECUTABLE;

function sdkEnv(home: string, origin: string): Options['env'] {
  return {
    HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    TMPDIR: home, TMP: home, TEMP: home, LANG: 'en_US.UTF-8', ANTHROPIC_BASE_URL: origin, ANTHROPIC_API_KEY: 'local-fixture',
    CLAUDE_CONFIG_DIR: join(home, 'claude'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    ENABLE_TOOL_SEARCH: 'false', NO_PROXY: 'localhost,127.0.0.1',
  };
}

function sendStep(res: ServerResponse, model: string, index: number, prefix: string, step: string, input: object) {
  const name = step === 'finish' ? undefined : step === 'Read' ? step : prefix + step;
  const block = name ? { type: 'tool_use', id: 'local-' + index, name, input: {} } : { type: 'text', text: '' };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type: string, data: object = {}) => res.write(
    'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
  send('message_start', { message: { id: 'msg_local' + index, type: 'message', role: 'assistant', model,
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } });
  send('content_block_start', { index: 0, content_block: block });
  send('content_block_delta', { index: 0, delta: name ? { type: 'input_json_delta', partial_json: JSON.stringify(input) }
    : { type: 'text_delta', text: 'verified' } });
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: name ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 15 } });
  send('message_stop');
  res.end();
}

it.runIf(!!executable).each(['prewarmed', 'cold', 'unresponsive'] as const)(
  'preserves independent tools with a %s SDK Playwright server', async mode => {
    const home = await mkdtemp(join(tmpdir(), 'claude-browser-'));
    const note = join(home, 'note.txt');
    await writeFile(note, 'Independent local file was read.');
    const newFixture = () => createSdkMcpServer({ name: 'fixture', version: '1.0',
      tools: [tool('echo', 'Echo', {}, async () => ({ content: [{ type: 'text', text: 'echo' }] }))] });
    const fixture = newFixture();
    const handshake = join(home, 'handshake-started');
    const playwright: McpServerConfig = mode === 'unresponsive'
      ? { command: process.execPath, args: ['-e',
        "process.stdin.resume();require('node:fs').writeFileSync(process.argv[1],'ready');setTimeout(()=>process.exit(0),30000)",
        handshake] }
      : buildMcpStdioLaunchConfig({ id: 'playwright', isBuiltin: true, command: 'npx',
        args: [PLAYWRIGHT_MCP_PACKAGE_SPEC, '--isolated', '--headless', '--executable-path', executable!] });
    const prefix = 'mcp__playwright__browser_';
    const turns = mode === 'cold' ? 2 : 1;
    let origin = '';
    const script = [
      ...mode === 'prewarmed' ? [] : ['Read', 'finish'],
      ...mode === 'unresponsive' ? ['Read', 'finish'] : ['navigate', 'snapshot', 'close', 'navigate', 'snapshot', 'Read', 'finish'],
    ];
    const requests: { names: string[]; previous: string }[] = [];
    const listener = createServer(async (req, res) => {
      if (req.url?.startsWith('/page/')) {
        res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Verified ' + req.url + '</h1>');
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      if (!req.url?.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":100}');
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const index = requests.length;
      requests.push({ names: body.tools.map((entry: {name: string}) => entry.name), previous: JSON.stringify(body.messages.at(-1)) });
      const step = script[index] ?? 'finish';
      const input = step === 'Read' ? { file_path: note } : step === 'navigate' ? { url: origin + '/page/' + index } : {};
      sendStep(res, body.model, index, prefix, step, input);
    });
    await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('No loopback server');
    origin = 'http://127.0.0.1:' + address.port;
    const ready = Promise.withResolvers<void>();
    const followup = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    async function* prompts(): AsyncGenerator<SDKUserMessage> {
      if (mode === 'prewarmed') await ready.promise;
      yield { type: 'user', message: { role: 'user', content: 'Test local tools.' }, parent_tool_use_id: null };
      if (turns > 1) {
        await followup.promise;
        yield { type: 'user', message: { role: 'user', content: 'Continue with local tools.' }, parent_tool_use_id: null };
      }
      await done.promise;
    }
    // Hook replies share the SDK control stream with setMcpServers. Without
    // real hooks, an unresponsive registration can falsely look independent.
    const readHooks: string[] = [];
    const observeRead = (stage: string) => [{ matcher: 'Read', hooks: [async () => {
      readHooks.push(stage);
      return { continue: true };
    }] }];
    const options: Options = {
      cwd: home, env: sdkEnv(home, origin),
      hooks: { PreToolUse: observeRead('pre'), PostToolUse: observeRead('post') },
      mcpServersDelivery: 'initialize', mcpServers: mode === 'prewarmed' ? { fixture, playwright } : { fixture },
      model: 'claude-sonnet-4-6', settingSources: [], tools: ['Read'], allowedTools: ['Read', 'mcp__playwright__*'],
      maxTurns: script.length + 1, strictMcpConfig: true, persistSession: mode === 'unresponsive',
    };
    const run = query({ prompt: prompts(), options });
    let replacement: ReturnType<typeof query> | undefined;
    let session: string | undefined;
    const timer = setTimeout(() => { run.close(); replacement?.close(); }, mode === 'unresponsive' ? 18_000 : 45_000);
    try {
      let completed = 0;
      let registration: Promise<void> | undefined;
      const consume = (async () => {
        for await (const message of run) {
          if (message.type !== 'result') continue;
          expect(message.subtype).toBe('success');
          // Mirror the product's first idle boundary. A cold query runs the
          // whole first turn before adding Playwright, including its hooks.
          if (!registration && mode !== 'prewarmed') {
            expect(requests[0].names).not.toContain(prefix + 'navigate');
            expect(requests[1].previous).toContain('Independent local file was read.');
            expect(readHooks).toEqual(['pre', 'post']);
            registration = run.setMcpServers({ fixture, playwright }).then(result => {
              if (result.removed.length || Object.keys(result.errors).length) throw new Error('Browser registration failed');
            });
            void registration.catch(() => {}); // Closing a deliberately hung handshake rejects its pending control request.
          }
          session = message.session_id;
          if (++completed === turns) break;
          if (mode === 'cold') {
            await registration;
            expect((await run.mcpServerStatus()).find(server => server.name === 'playwright')?.tools?.length).toBeGreaterThan(0);
          }
          followup.resolve();
        }
      })();
      if (mode === 'prewarmed') {
        await expect.poll(async () => (await run.mcpServerStatus()).find(({ name }) => name === 'playwright')?.tools?.length,
          { timeout: 15_000 }).toBeGreaterThan(0);
        ready.resolve();
      }
      await consume;
      expect(completed).toBe(turns);
      if (mode === 'unresponsive') {
        // The native input loop waits on the hung control request. Close
        // the idle owner and send only the new prompt to the same Session.
        expect(session).toBeTruthy();
        await expect.poll(() => existsSync(handshake), { timeout: 5_000 }).toBe(true);
        run.close();
        replacement = query({ prompt: 'Read a local file again.', options: {
          ...options, resume: session, mcpServers: { fixture: newFixture() },
        } });
        for await (const message of replacement) {
          if (message.type !== 'result') continue;
          expect(message.subtype).toBe('success');
          expect(message.session_id).toBe(session);
          completed++;
        }
        expect(completed).toBe(2);
      }
      expect(requests).toHaveLength(script.length);
      expect(readHooks).toEqual(script.filter(step => step === 'Read').flatMap(() => ['pre', 'post']));
      for (const [index, step] of script.entries()) {
        expect(requests[index].names).toContain('mcp__fixture__echo');
        if (step === 'Read') expect(requests[index + 1].previous).toContain('Independent local file was read.');
        if (step === 'navigate') {
          expect(requests[index].names).toContain(prefix + 'navigate');
          expect(requests[index + 2].previous).toContain('Verified /page/' + index);
        }
        expect(requests[index].previous).not.toContain('"is_error":true');
      }
    } finally {
      clearTimeout(timer);
      ready.resolve(); followup.resolve(); done.resolve();
      run.close();
      replacement?.close();
      listener.closeAllConnections(); listener.close();
      await rm(home, { recursive: true, force: true });
    }
  }, 55_000,
);

// The harness supplies the turn IDs and identity. The SDK, Session gateway,
// SessionStore, built Worker and headless Chromium run unmodified.
it.runIf(!!executable)('reads a file after an in-flight managed browser timeout and accepts a new request', async ({ onTestFinished }) => {
  const home = await mkdtemp(join(tmpdir(), 'claude-inflight-'));
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const note = join(home, 'note.txt');
  const fileFact = randomUUID();
  await writeFile(note, fileFact);
  const { store, dispose } = await openTestSessionStore();
  onTestFinished(dispose);
  const { id: sessionId } = await createPublishedSession(store, home, {});
  const worker = await startBrowserWorkerFixture(home);
  onTestFinished(worker.shutdown);
  const token = randomUUID().replaceAll('-', '');
  const turns = [randomUUID(), randomUUID()];
  let turn = 0;
  const ready = Promise.withResolvers<void>();
  const next = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  async function* prompts(): AsyncGenerator<SDKUserMessage> {
    await ready.promise;
    yield { type: 'user', uuid: turns[0], parent_tool_use_id: null, message: { role: 'user', content: 'Submit once and read the note.' } };
    await next.promise;
    yield { type: 'user', uuid: turns[1], parent_tool_use_id: null, message: { role: 'user', content: 'New request. Inspect the second page.' } };
    await done.promise;
  }

  const prefix = 'mcp__myagents-browser__browser_';
  const steps = ['navigate', 'run_code', 'Read', 'run_code', 'finish', 'navigate', 'snapshot', 'finish'];
  const submit = { code: `async page => { await page.evaluate(async () => { await fetch('/submit', {method: 'POST'}); }); }` };
  const site: string[] = [];
  const rpc: string[] = [];
  const connections = new Set<string | undefined>();
  const dispatched: string[] = [];
  const assignments = new Set<string>();
  type Result = { type: string; tool_use_id: string; is_error?: boolean; content: unknown };
  const model: { at: number; names: string[]; result?: Result }[] = [];
  const listener = createServer(async (req, res) => {
    if (req.url === '/submit' && req.method === 'POST') {
      site.push('submitted');
      res.once('close', () => site.push('disconnected'));
      return; // Keep this real page request pending until the allocation is stopped.
    }
    if (req.url?.startsWith('/page/')) {
      site.push(req.url);
      res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Verified ' + req.url + '</h1>');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const bytes = Buffer.concat(chunks);
    if (req.url === '/mcp/playwright') {
      if (bytes.length) {
        const message = JSON.parse(bytes.toString());
        if (message.method === 'tools/call') {
          rpc.push(message.params.name);
          connections.add(req.headersDistinct['mcp-session-id']?.[0]);
        }
        if (message.method === 'initialize' || message.method === 'tools/list') rpc.push(message.method);
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(key, value);
      const reply = await host.handleRequest(new Request(origin + req.url, {
        method: req.method, headers, ...(bytes.length ? { body: bytes } : {}),
      }), res);
      res.writeHead(reply.status, Object.fromEntries(reply.headers)).end(Buffer.from(await reply.arrayBuffer()));
      return;
    }
    if (!req.url?.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":100}');
      return;
    }
    const body = JSON.parse(bytes.toString());
    const index = model.length;
    const content = body.messages.at(-1)?.content;
    const result = Array.isArray(content) ? content.find((b: Result) => b.type === 'tool_result') : undefined;
    model.push({ at: performance.now(), names: body.tools.map((t: { name: string }) => t.name), result });
    const step = steps[index] ?? 'finish';
    const input = step === 'Read' ? { file_path: note } : step === 'run_code' ? submit
      : step === 'navigate' ? { url: origin + '/page/' + index, headless: true } : {};
    sendStep(res, body.model, index, prefix, step, input);
  });

  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => {
    listener.closeAllConnections();
    return new Promise<void>(resolve => listener.close(() => resolve()));
  });
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('No loopback server');
  const origin = 'http://127.0.0.1:' + address.port;
  const host = new PlaywrightBrowserHost(address.port, {
    client: {
      ...worker.client,
      send(target, operation, data, signal) {
        if (operation === 'execute') {
          assignments.add(target.assignmentId);
          dispatched.push(String(data.name));
        }
        return worker.client.send(target, operation, data, signal);
      },
      async release(target) {
        const released = await worker.client.release(target);
        if (released) dispatched.push('retired');
        return released;
      },
    },
    marker: store.updateBrowserExecutionMarker,
    authorize: () => ({ sessionId, turnId: turns[turn], root: browserRoot(turns[turn]), workspacePath: home, runtime: 'builtin' }),
    verifyCapability: async candidate => {
      if (candidate !== token) throw new Error('Invalid fixture token');
      return { productSessionId: sessionId, workspacePath: home, hostGeneration: 1 };
    },
  });
  onTestFinished(() => host.shutdown());
  const started = performance.now();
  const run = query({ prompt: prompts(), options: {
    cwd: home, env: sdkEnv(home, origin), model: 'claude-sonnet-4-6', settingSources: [], tools: ['Read'],
    allowedTools: ['Read', 'mcp__myagents-browser__*'], strictMcpConfig: true, persistSession: false,
    mcpServersDelivery: 'initialize', mcpServers: { 'myagents-browser': {
      type: 'http', url: origin + '/mcp/playwright', headers: { Authorization: 'Bearer ' + token },
    } },
  } });
  const timer = setTimeout(() => run.close(), 45_000);
  onTestFinished(() => {
    clearTimeout(timer);
    ready.resolve(); next.resolve(); done.resolve();
    run.close();
  });

  const toolCount = async () => {
    const server = (await run.mcpServerStatus()).find(s => s.name === 'myagents-browser');
    return server?.status === 'connected' ? server.tools?.length : undefined;
  };
  await expect.poll(toolCount, { timeout: 15_000 }).toBe(browserTools.length);
  ready.resolve();
  const receipts: string[] = [];
  const names = new Map<string, string>();
  const sources: string[] = [];
  const sessions = new Set<string>();
  for await (const message of run) {
    if (message.type === 'assistant') {
      if (message.user_message_uuid) sources.push(message.user_message_uuid);
      for (const b of message.message.content) if (b.type === 'tool_use') names.set(b.id, b.name);
    }
    if (message.type === 'user' && Array.isArray(message.message.content)) {
      for (const b of message.message.content) {
        if (b.type !== 'tool_result') continue;
        receipts.push(b.tool_use_id);
        observeBrowserReceipt(sessionId, turns[turn], b.tool_use_id, names.get(b.tool_use_id), !!b.is_error);
      }
    }
    if (message.type !== 'result') continue;
    expect(message.subtype).toBe('success');
    sessions.add(message.session_id);
    settleBrowserTurn({ sessionId, turnId: turns[turn], status: 'complete' });
    if (++turn === turns.length) {
      expect(await toolCount()).toBe(browserTools.length);
      break;
    }
    next.resolve();
  }
  expect(turn).toBe(2);
  expect(sessions.size).toBe(1);
  expect(sources).toEqual(turns);
  expect(model).toHaveLength(steps.length);
  expect(receipts).toEqual(model.flatMap(m => m.result ? [m.result.tool_use_id] : []));
  for (const [i, step] of steps.entries()) {
    if (step === 'finish') continue;
    expect(model[i].names).toContain(step === 'Read' ? step : prefix + step);
    const result = model[i + 1].result;
    expect(result?.tool_use_id).toBe('local-' + i);
    expect(!!result?.is_error).toBe(step === 'run_code');
    if (step === 'run_code') {
      expect(JSON.stringify(result?.content)).toContain('BROWSER_OUTCOME_UNKNOWN');
      expect(JSON.stringify(result?.content)).toContain('Do not repeat it');
    }
  }
  expect(JSON.stringify(model[3].result?.content)).toContain(fileFact);
  expect(JSON.stringify(model[7].result?.content)).toContain('Verified /page/5');
  expect(site).toEqual(['/page/0', 'submitted', 'disconnected', '/page/5']);
  expect(connections.size).toBe(1);
  expect(connections.has(undefined)).toBe(false);
  expect(rpc).toEqual(['initialize', 'tools/list', 'browser_navigate', 'browser_run_code',
    'browser_run_code', 'browser_navigate', 'browser_snapshot']);
  expect(assignments.size).toBe(2);
  expect(dispatched).toEqual(['browser_navigate', 'browser_run_code', 'retired', 'browser_navigate', 'browser_snapshot']);
  await expect.poll(() => store.getSessionMetadata(sessionId)?.pendingBrowserExecutions).toEqual([browserRoot(turns[0])]);
  const elapsed = model[2].at - model[1].at;
  console.info('Managed SDK model request offsets since Query start (ms)', model.map(m => Math.round(m.at - started)));
  // The 15 s script deadline reserves its last second for the reply.
  expect(elapsed).toBeGreaterThanOrEqual(14_000);
  expect(elapsed).toBeLessThanOrEqual(15_000);
}, 60_000);
