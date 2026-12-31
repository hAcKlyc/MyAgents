import { insertLegacyRow } from '../__tests__/fixtures/session-store';
import { createTestIndex } from '../../test/session-index-fixture.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { NO_CHANNEL_DELIVERY } from '../session-core/channel-delivery';
import { parseLeadingSystemReminder } from '../../shared/systemReminder';
import { heartbeatReminderOpen } from '../utils/heartbeat-response';
import type { TranscriptOperation } from '../../shared/sessionTranscript';
import type { TurnTerminalOutcome } from '../session-core/turn-queue';
import type { Options } from '@anthropic-ai/claude-agent-sdk';

const state = vi.hoisted(() => ({ home: '', failProductIo: false, queryExitGate: null as Promise<void> | null, queryInputEnded: 0, backgroundTask: false, backgroundTaskGate: null as Promise<void> | null, independentInputPump: false, sdkInputs: [] as unknown[], resultMode: 'success' as 'success' | 'error' | 'rate-limit-once', rejectedResumeAt: null as string | null, sdkCumulativeBase: null as { input: number; output: number } | null, compactAtTurn: null as number | null, resetAtTurn: null as number | null, sdkCommands: [] as unknown[], interruptCloses: false, throwAfterInputEnd: false, query: vi.fn(), sdkRead: vi.fn(), sdkFork: vi.fn(), sdkDelete: vi.fn(), rewindFiles: vi.fn(), beforeResult: vi.fn(), events: [] as [string, unknown][], replayInputs: false, queuedFollowup: false, exitWithoutResult: false, toolFrames: false, childFrames: false, protocolFrames: [] as Record<string, unknown>[], beforeFrame: vi.fn(), media: vi.fn() }));
vi.mock('os', async original => ({ ...await original<typeof import('os')>(), homedir: () => state.home }));
vi.mock('../utils/fs-utils', async original => {
  const actual = await original<typeof import('../utils/fs-utils')>();
  return { ...actual, ensureDirSync: (...args: Parameters<typeof actual.ensureDirSync>) => {
    if (state.failProductIo && String(args[0]).endsWith(join('.myagents', 'sessions'))) {
      throw Object.assign(new Error('product directory denied'), { code: 'EACCES' });
    }
    return actual.ensureDirSync(...args);
  } };
});
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
    if (state.failProductIo && String(args[0]).endsWith(join('.myagents', 'sessions-v2'))) {
      return Promise.reject(Object.assign(new Error('product directory denied'), { code: 'EACCES' }));
    }
    return actual.mkdir(...args);
  } };
});
const boundaryProbe = vi.hoisted(() => vi.fn());
vi.mock('@anthropic-ai/claude-agent-sdk', async original => ({
  ...await original<typeof import('@anthropic-ai/claude-agent-sdk')>(), query: (request: { options: { persistSession?: boolean } }) => request.options.persistSession === false
    ? boundaryProbe(request) : state.query(request),
  getSessionMessages: (...args: unknown[]) => state.sdkRead(...args),
  forkSession: (...args: unknown[]) => state.sdkFork(...args),
  deleteSession: (...args: unknown[]) => state.sdkDelete(...args),
}));
vi.mock('../runtimes/builtin-media-attachments', () => ({ buildBuiltinMediaAttachments: (...args: unknown[]) => state.media(...args) }));
vi.mock('../sse', async original => ({
  ...await original<typeof import('../sse')>(),
  broadcast: (event: string, data: unknown) => { state.events.push([event, data]); },
  broadcastLive: (event: string, data: unknown) => { state.events.push([event, data]); },
}));

let agent: typeof import('../agent-session');
let store: typeof import('../SessionStore');
let releaseWrite: (() => void) | undefined;
let notificationReceipts = false;
const applyFlagSettings = vi.fn();

const rateLimitText = '[Error]: Concurrency limit exceeded for account, please retry later';

function fakeQuery(args: { prompt: AsyncIterable<unknown>; options: { sessionId?: string; resume?: string; resumeSessionAt?: string } }) {
  const prompt = args.prompt[Symbol.asyncIterator]();
  const pullInput = () => prompt.next().then(next => {
    if (!next.done) state.sdkInputs.push(next.value);
    return next;
  });
  let prefetchedInput = state.independentInputPump ? pullInput() : null;
  let close!: () => void;
  const closed = new Promise<void>(resolve => { close = resolve; });
  const pending: unknown[] = [];
  let turn = 0;
  let rejectedResume = false;
  let backgroundTaskPending = false;
  const sessionId = args.options.sessionId ?? args.options.resume;
  if (!sessionId) throw new Error('SDK test transport requires a new or resumed Session identity');
  const iterator = {
    async next(): Promise<IteratorResult<unknown>> {
      if (args.options.resumeSessionAt === state.rejectedResumeAt) {
        if (rejectedResume) return { done: true, value: undefined };
        rejectedResume = true;
        await state.beforeFrame({ type: 'resume-rejected' });
        return { done: false, value: {
          type: 'result', subtype: 'error_during_execution', is_error: true,
          result: `No message found with message.uuid of: ${state.rejectedResumeAt}`,
          errors: [`No message found with message.uuid of: ${state.rejectedResumeAt}`],
          terminal_reason: 'error', session_id: sessionId, uuid: randomUUID(),
          duration_ms: 1, duration_api_ms: 0, num_turns: 0, total_cost_usd: 0,
          usage: { input_tokens: 0, output_tokens: 0 }, permission_denials: [],
        } };
      }
      if (pending.length) {
        const value = pending.shift();
        await state.beforeFrame(value);
        if ((value as { type?: string })?.type === 'result') {
          const consumeFollowup = await state.beforeResult(value);
          if (consumeFollowup === true && prefetchedInput) {
            const input = await prefetchedInput;
            if (input.done) throw new Error('Synthetic queued input ended before consumption');
            prefetchedInput = pullInput();
            pending.unshift(value);
            const message = input.value as { uuid: string; message: unknown };
            return { done: false, value: { type: 'user', isReplay: true, uuid: message.uuid,
              session_id: sessionId, parent_tool_use_id: null, message: message.message } };
          }
        }
        return { done: false, value };
      }
      if (backgroundTaskPending) {
        const outcome = await Promise.race([
          Promise.resolve(state.backgroundTaskGate).then(() => 'complete' as const),
          closed.then(() => 'closed' as const),
        ]);
        if (outcome === 'closed') return { done: true, value: undefined };
        backgroundTaskPending = false;
        pending.push({ type: 'system', subtype: 'task_notification', task_id: `background-${turn}`,
          status: 'completed', summary: 'done', output_file: '' });
        return { done: false, value: { type: 'system', subtype: 'background_tasks_changed', tasks: [] } };
      }
      if (state.exitWithoutResult && turn > 0) {
        if (state.throwAfterInputEnd) throw new Error('Claude Code process exited with code 1. stderr: [claude-code:unrecognized_model]');
        return { done: true, value: undefined };
      }
      const followup = state.queuedFollowup && turn === 1;
      if (followup) {
        const queue = await import('../builtin-session/queue');
        queue.setInFlightQueueItem('queued-followup', { messageText: 'queued question', channelDelivery: NO_CHANNEL_DELIVERY });
        queue.queueState.awaitingAssistantStartAckQueueId = 'queued-followup';
      }
      const next = followup ? { done: false, value: undefined }
        : await Promise.race([prefetchedInput ?? pullInput(), closed.then(() => ({ done: true as const, value: undefined }))]);
      if (next.done) {
        state.queryInputEnded++;
        await state.queryExitGate;
        if (state.throwAfterInputEnd) throw new Error('synthetic query exit failure');
        return { done: true, value: undefined };
      }
      if (state.independentInputPump) prefetchedInput = pullInput();
      turn++;
      const responseId = `response-${turn}`;
      const envelope = { session_id: sessionId, parent_tool_use_id: null };
      const stream = (event: unknown) => ({ ...envelope, type: 'stream_event', uuid: randomUUID(), event });
      const assistant = (content: unknown[], uuid: string) => ({ ...envelope, type: 'assistant', uuid,
        message: { id: responseId, role: 'assistant', model: 'test-model', content, usage: { input_tokens: 4, output_tokens: 5 } },
      });
      if (state.replayInputs && next.value) {
        const input = next.value as { uuid: string; message: unknown };
        pending.push({ ...envelope, type: 'user', isReplay: true, uuid: input.uuid, message: input.message });
      }
      pending.push(
        { type: 'system', subtype: 'init', session_id: sessionId, uuid: randomUUID(), model: 'test-model', tools: [], mcp_servers: [] },
        stream({ type: 'message_start', message: { id: responseId } }),
        stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
        stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `answer ${turn}` } }),
        assistant([{ type: 'text', text: `answer ${turn}` }], `text-frame-${turn}`),
        stream({ type: 'content_block_stop', index: 0 }),
        assistant([{ type: 'text', text: ' full-only tail' }], `tail-frame-${turn}`),
        { type: 'result', subtype: 'success', is_error: false, result: `answer ${turn} full-only tail`,
          session_id: sessionId, uuid: randomUUID(), duration_ms: 1, duration_api_ms: 1, num_turns: 1,
          total_cost_usd: 0, usage: { input_tokens: 4, output_tokens: 5 }, permission_denials: [],
          ...(state.sdkCumulativeBase === null ? {} : { modelUsage: { 'test-model': {
            inputTokens: state.sdkCumulativeBase.input + turn * 4,
            outputTokens: state.sdkCumulativeBase.output + turn * 5,
          } } }),
        },
      );
      if (state.compactAtTurn === turn) {
        pending.splice(1);
        pending.push(
          { ...envelope, type: 'system', subtype: 'compact_boundary', uuid: randomUUID() },
          { ...envelope, type: 'result', subtype: 'success', is_error: false, result: '',
            uuid: randomUUID(), terminal_reason: 'completed', duration_ms: 1, duration_api_ms: 1,
            num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 4, output_tokens: 0 }, permission_denials: [],
            modelUsage: { 'test-model': {
              inputTokens: (state.sdkCumulativeBase?.input ?? 0) + turn * 4,
              outputTokens: (state.sdkCumulativeBase?.output ?? 0) + (turn - 1) * 5,
            } },
          },
        );
      }
      if (state.resetAtTurn === turn) {
        pending.splice(1);
        pending.push(
          { ...envelope, type: 'conversation_reset', new_conversation_id: randomUUID(), uuid: randomUUID(), trigger: 'clear' },
          { ...envelope, type: 'result', subtype: 'success', is_error: false, result: '',
            uuid: randomUUID(), terminal_reason: 'completed', duration_ms: 1, duration_api_ms: 1,
            num_turns: 0, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, permission_denials: [],
            modelUsage: {},
          },
        );
      }
      if (state.resultMode === 'rate-limit-once') {
        state.resultMode = 'success';
        pending.splice(1, pending.length - 2, assistant([{ type: 'text', text: rateLimitText }], 'rate-limit'));
        Object.assign(pending.at(-1) as object, { result: rateLimitText });
      }
      if (state.resultMode === 'error') {
        Object.assign(pending[pending.length - 1] as object, {
          subtype: 'error_during_execution',
          is_error: true,
          result: 'synthetic provider failure',
          errors: ['synthetic provider failure'],
          terminal_reason: 'error_during_execution',
        });
      }
      pending.splice(1, 0, ...state.protocolFrames.map(frame => ({ ...envelope, uuid: randomUUID(), ...frame })));
      if (state.toolFrames) {
        pending.splice(1, 0,
          assistant([{ type: 'tool_use', id: `tool-${turn}`, name: 'Read', input: { file_path: '/synthetic' } }], `tool-frame-${turn}`),
          { ...envelope, type: 'user', uuid: randomUUID(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tool-${turn}`, content: 'tool result' }] } },
        );
      }
      if (state.childFrames) {
        const childEnvelope = { ...envelope, parent_tool_use_id: `parent-${turn}` };
        const childStream = (event: unknown) => ({ ...childEnvelope, type: 'stream_event', uuid: randomUUID(), event });
        const childFull = { ...childEnvelope, type: 'assistant', uuid: `child-frame-${turn}`, message: {
          id: `child-response-${turn}`, role: 'assistant', model: 'test-model', content: [{ type: 'text', text: 'child corrected' }],
          usage: { input_tokens: 1, output_tokens: 2 },
        } };
        pending.splice(1, 0,
          assistant([{ type: 'tool_use', id: `parent-${turn}`, name: 'Task', input: { prompt: 'child' } }], `parent-frame-${turn}`),
          childStream({ type: 'message_start', message: { id: `child-response-${turn}` } }),
          childStream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
          childStream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'child partial' } }),
          childFull, childFull,
          childStream({ type: 'content_block_stop', index: 0 }),
        );
      }
      if (state.backgroundTask) {
        pending.splice(pending.length - 1, 0, {
          type: 'system', subtype: 'task_started', task_id: `background-${turn}`,
          tool_use_id: `background-tool-${turn}`, description: 'background test task', task_type: 'agent',
        }, { type: 'system', subtype: 'background_tasks_changed', tasks: [
          { task_id: `background-${turn}`, task_type: 'local_agent', description: 'background test task' },
        ] });
        backgroundTaskPending = true;
      }
      if (state.exitWithoutResult) pending.pop();
      if (notificationReceipts) {
        // Receipts can precede output, or arrive after output but before its
        // real result. Neither may settle the product turn or clear usage.
        const receipt = () => ({ type: 'result', subtype: 'success', is_error: false,
          origin: { kind: 'task-notification' }, num_turns: 0, result: '',
          session_id: sessionId, uuid: randomUUID(), usage: { output_tokens: 0 }, modelUsage: {} });
        pending.unshift(receipt());
        pending.splice(pending.length - 1, 0, receipt());
      }
      return { done: false, value: pending.shift() };
    },
    [Symbol.asyncIterator]() { return this; },
    initializationResult: async () => ({ commands: state.sdkCommands }),
    supportedCommands: async () => state.sdkCommands,
    interrupt: async () => { if (state.interruptCloses) close(); },
    close,
    rewindFiles: state.rewindFiles,
    mcpServerStatus: async () => [],
    setModel: async () => undefined,
    applyFlagSettings,
    setPermissionMode: async () => undefined,
    setMcpServers: async () => undefined,
  };
  return iterator;
}

beforeEach(async () => {
  notificationReceipts = false;
  applyFlagSettings.mockReset().mockResolvedValue(undefined);
  state.home = await mkdtemp(join(tmpdir(), 'myagents-builtin-v2-'));
  createTestIndex(state.home);
  state.events.length = 0;
  state.failProductIo = false;
  state.queryExitGate = null;
  state.queryInputEnded = 0;
  state.backgroundTask = false;
  state.backgroundTaskGate = null;
  state.independentInputPump = false;
  state.sdkInputs.length = 0;
  state.resultMode = 'success';
  state.rejectedResumeAt = null;
  state.sdkCumulativeBase = null;
  state.compactAtTurn = null;
  state.resetAtTurn = null;
  state.sdkCommands = [];
  state.interruptCloses = false;
  state.throwAfterInputEnd = false;
  state.replayInputs = false;
  state.queuedFollowup = false;
  state.exitWithoutResult = false;
  state.toolFrames = false;
  state.childFrames = false;
  state.protocolFrames = [];
  state.beforeFrame.mockReset();
  state.beforeResult.mockReset();
  state.media.mockReset().mockResolvedValue([]);
  state.query.mockReset().mockImplementation(fakeQuery);
  state.sdkRead.mockReset().mockResolvedValue([]);
  state.sdkFork.mockReset();
  boundaryProbe.mockReset().mockImplementation(() => ({
    initializationResult: async () => ({}), close: vi.fn(), async *[Symbol.asyncIterator]() {},
  }));
  state.rewindFiles.mockReset().mockResolvedValue({ canRewind: true });
  state.sdkDelete.mockReset().mockResolvedValue(undefined);
  releaseWrite = undefined;
  vi.resetModules();
  store = await import('../SessionStore');
  agent = await import('../agent-session');
  // The fake Query does not write a real Claude transcript. Unless a test
  // overrides sdkRead to model branching/missing history, mirror the Product
  // rows as the synthetic native current chain.
  state.sdkRead.mockImplementation(async () => agent.getMessages()
    .filter(message => Boolean(message.sdkUuid))
    .map(message => ({ type: message.role, uuid: message.sdkUuid,
      message: { role: message.role, content: message.content } })));
});

afterEach(async () => {
  state.failProductIo = false;
  releaseWrite?.();
  vi.restoreAllMocks();
  const lifecycle = await import('../builtin-session/lifecycle');
  lifecycle.setPreWarmDisabled(true);
  lifecycle.clearPreWarmTimer();
  await agent.resetSession();
  await store.drainSessionTranscripts();
  await rm(state.home, { recursive: true, force: true });
});

describe('builtin V2 execution independent of product storage', () => {
  it.each([[false, null], [true, null], [false, 'parent'], [true, 'parent']] as const)(
    'authorizes browser calls against the live builtin Session and settles only after a native receipt (error=%s, parent=%s)', async (failed, parent) => {
    vi.spyOn(await import('../utils/platform'), 'getHomeDirOrNull').mockReturnValue(state.home);
    const workspace = join(state.home, 'workspace');
    const config = join(state.home, '.myagents');
    await mkdir(workspace);
    await mkdir(config, { recursive: true });
    const preset = { id: 'myagents-browser', name: 'Browser', type: 'stdio' as const, isBuiltin: true, command: '__browser_host__' };
    await writeFile(join(config, 'config.json'), JSON.stringify({ mcpEnabledServers: [preset.id] }));
    const { id } = await store.createSession(workspace, { runtime: 'builtin', mcpEnabledServers: [preset.id] });
    await store.publishSessionForHandoff(id);
    const { setSidecarPort, getSidecarPort } = await import('../utils/sidecar-port');
    const previousPort = getSidecarPort();
    const { verifyBrowserCapability, retireBrowserRuntime } = await import('../browser-host/capability-client');
    const { authorizeBrowserOperation } = await import('../session-engine/browser-execution');
    const { gateway, success } = await import('../browser-host/gateway.test-support');
    const marker = vi.fn(store.updateBrowserExecutionMarker);
    const send = vi.fn(async () => success);
    const engine = (await import('../session-engine/selector')).getSessionEngine();
    const h = gateway({
      authorize: authorizeBrowserOperation, marker,
      verifyCapability: () => {
        const projection = state.query.mock.calls[0][0].options.mcpServers[preset.id];
        return verifyBrowserCapability(projection.headers.Authorization.slice(7));
      },
      client: {
        acquire: async (productSessionId, headless) => ({
          workspacePath: workspace, productSessionId, headless, token: 'fixture',
          port: 1234, assignmentId: randomUUID(), workerId: 'worker',
        }),
        send, release: async () => true,
      },
    });
    try {
      setSidecarPort(31415);
      await agent.initializeAgent(workspace, null, id, { preWarmDisabled: true });
      vi.stubEnv('MYAGENTS_SIDECAR_ID', id);
      vi.spyOn(await import('../tools/channel-messaging'), 'readChannelPromptOptions')
        .mockResolvedValue({ channelBound: false, isPrimarySession: false });
      state.query.mockImplementation(args => {
        vi.unstubAllEnvs();
        return fakeQuery(args);
      });
      agent.setMcpServers([preset]);
      state.protocolFrames = [
        ...(parent ? [{ type: 'assistant', message: { id: 'task', role: 'assistant', model: 'test-model',
          content: [{ type: 'tool_use', id: parent, name: 'Task', input: { prompt: 'navigate' } }] } }] : []),
        { type: 'assistant', parent_tool_use_id: parent, message: { id: 'nav', role: 'assistant', model: 'test-model',
          content: [{ type: 'tool_use', id: 'navigate', name: 'mcp__myagents-browser__browser_navigate', input: {} }] } },
        { type: 'user', parent_tool_use_id: parent, message: { role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'navigate', is_error: failed, content: failed ? 'delivery failed' : 'done' }] } },
      ];
      const results: unknown[] = [];
      state.beforeFrame.mockImplementation(async frame => {
        const block = frame.message?.content?.[0];
        if (block?.type !== 'tool_use' || block.id !== 'navigate') return;
        block.name = 'mcp__myagents-browser__browser_navigate';
        block.input = { url: 'about:blank' };
        const connection = await h.init();
        results.push(await h.call(connection, 'browser_navigate', block.input));
      });
      await engine.sendDesktopMessage({ text: 'open', images: [], sessionId: id, workspacePath: workspace, scenario: { type: 'desktop' } });
      await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(1), {timeout: 5_000});
      expect(await engine.waitIdle(4_000, 10)).toBe(true);
      expect(results).toEqual([success.result]);
      expect(send).toHaveBeenCalledOnce();
      if (failed) {
        expect(marker).toHaveBeenCalledOnce();
        expect(store.getSessionMetadata(id)?.pendingBrowserExecutions).toEqual([marker.mock.calls[0][1]]);
        expect(await store.updateBrowserExecutionMarker(id, marker.mock.calls[0][1], true)).toBe(false);
      } else {
        await vi.waitFor(() => expect(marker).toHaveBeenCalledTimes(2));
        expect(marker.mock.calls.map(([session, , register]) => [session, register])).toEqual([[id, true], [id, false]]);
        await vi.waitFor(() => expect(store.getSessionMetadata(id)?.pendingBrowserExecutions).toBeUndefined());
      }
      expect(() => authorizeBrowserOperation({ productSessionId: id, workspacePath: workspace, hostGeneration: 1 })).toThrow();
    } finally {
      await h.host.shutdown();
      retireBrowserRuntime(undefined, true);
      setSidecarPort(previousPort);
      vi.unstubAllEnvs();
    }
  });

  it('keeps literal user JSON across cold init, paging, replay and a follow-up', async () => {
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    const { id } = await store.createSession(workspace, { runtime: 'builtin' });
    const inputs = ['[null]', '[ 1, 2 ]', '[{"type":"text","text":"原文"}]',
      JSON.stringify([{ type: 'tool_use', tool: { name: 'Read', id: 'call', result: 'x'.repeat(270_000) } }])];
    const rows = inputs.map((content, i) => ({
      role: 'user' as const, id: `literal-${i}`, timestamp: new Date().toISOString(), content,
    }));
    const { cursor } = await store.loadSessionTranscript(id);
    expect(await store.appendSessionMessages(id, cursor, rows)).toMatchObject({ ok: true });
    expect(await store.publishSessionForHandoff(id)).toBe(true);
    await agent.initializeAgent(workspace, null, id, { preWarmDisabled: true });
    const engine = (await import('../session-engine/selector')).getSessionEngine();
    const page = agent.getBuiltinLiveSessionSnapshot(id, { page: { before: 'literal-2', from: null, limit: 2 } });
    expect(page?.inMemoryMessages.map(row => row.content)).toEqual(inputs.slice(0, 2));
    expect(engine.getStreamReplaySnapshot().replayMessages.map(row => row.content)).toEqual(inputs);
    const sent = await engine.sendDesktopMessage({
      text: 'continue', images: [], sessionId: id, workspacePath: workspace, scenario: { type: 'desktop' },
    });
    expect(sent.success).toBe(true);
    expect(await engine.waitIdle(2_000, 10)).toBe(true);
    expect(agent.getMessages().filter(row => row.role === 'user').map(row => row.content)).toEqual([...inputs, 'continue']);
  });

  it('authorizes the first Launcher quote after a cold owned birth and a rejected source', async () => {
    const workspacePath = join(state.home, 'launcher-quote');
    await mkdir(workspacePath);
    const initialId = 'pending-quote';
    await agent.initializeAgent(workspacePath, null, initialId, { preWarmDisabled: true });
    const engine = (await import('../session-engine/selector')).getSessionEngine();
    const snapshot = { runtime: 'builtin' as const, configSnapshotAt: new Date().toISOString() };
    const { verifyLauncherQuote } = await import('../__tests__/fixtures/launcher-quote');
    await verifyLauncherQuote(engine, workspacePath, initialId, snapshot);
  });

  it('publishes the first desktop user row of a cold prepared Session before its live echo', async () => {
    const workspace = join(state.home, 'handoff-workspace');
    await mkdir(workspace);
    const { id: sessionId } = await store.createSession(workspace, {
      runtime: 'builtin', configSnapshotAt: 'frozen',
    });
    await agent.initializeAgent(workspace, null, sessionId, { preWarmDisabled: true });
    const engine = (await import('../session-engine/builtin-adapter')).createBuiltinSessionEngine();
    expect(engine.getStreamReplaySnapshot({ includeHistory: false })).toMatchObject({ replayMessages: [] });
    const clientRequestId = randomUUID();
    const admission = await engine.sendDesktopMessage({
      text: 'read the source session', clientRequestId, images: [],
      sessionId, workspacePath: workspace, scenario: { type: 'desktop' },
    });
    expect(admission.error).toBeUndefined();
    await expect(engine.waitIdle(2_000, 10)).resolves.toBe(true);

    const acceptedUser = state.events.filter(([event, payload]) => {
      if (event !== 'chat:transcript-operation') return false;
      const { operation } = payload as { operation: TranscriptOperation };
      return operation.kind === 'message-create' && operation.message.role === 'user';
    });
    expect(acceptedUser).toEqual([[
      'chat:transcript-operation', expect.objectContaining({
        sessionId, operation: expect.objectContaining({
          message: expect.objectContaining({ id: '0', metadata: { source: 'desktop', clientRequestId } }),
        }),
      }),
    ]]);
    const userText = state.events.findIndex(([event, payload]) => {
      if (event !== 'chat:transcript-operation') return false;
      const { operation } = payload as { operation: TranscriptOperation };
      return operation.kind === 'text-append' && operation.messageId === '0' &&
        operation.text === 'read the source session';
    });
    expect(userText).toBeGreaterThan(state.events.indexOf(acceptedUser[0]));
    expect(userText).toBeLessThan(state.events.findIndex(([event]) => event === 'chat:message-replay'));
    expect((await store.getSessionData(sessionId))?.messages.map(row => row.role)).toEqual(['user', 'assistant']);
  });

  it.each([
    { birth: 'fresh', selection: ['selected', 'disabled'], expected: ['selected'] },
    { birth: 'owned', selection: ['selected', 'disabled'], expected: ['selected'] },
    { birth: 'owned', selection: [], expected: [] },
    { birth: 'owned', selection: undefined, expected: [] },
    { birth: 'legacy', selection: undefined, expected: ['workspace-default'] },
    { birth: 'configured', selection: undefined, expected: [] },
  ])('mounts target MCPs on cold $birth Inbox dispatch (selection=$selection)', async ({ birth, selection, expected }) => {
    vi.spyOn(await import('../utils/platform'), 'getHomeDirOrNull').mockReturnValue(state.home);
    const workspace = join(state.home, 'inbox-workspace');
    const settings = join(state.home, '.myagents');
    await mkdir(workspace);
    await mkdir(settings, { recursive: true });
    const ids = ['selected', 'workspace-default', 'disabled'];
    await writeFile(join(settings, 'config.json'), JSON.stringify({
      mcpServers: ids.map(id => ({ id, name: id, type: 'http', url: 'http://127.0.0.1:1/mcp', isBuiltin: false })),
      mcpEnabledServers: ['selected', 'workspace-default'],
    }));
    await writeFile(join(settings, 'projects.json'), JSON.stringify([
      { id: 'project', path: workspace, mcpEnabledServers: ['workspace-default'] },
    ]));
    state.query.mockImplementation(args => ({
      ...fakeQuery(args), mcpServerStatus: async () => expected.map(name => ({ name, status: 'connected' })),
    }));
    const sessionId = randomUUID();
    if (birth !== 'fresh') {
      await store.createSession(workspace, {
        id: sessionId, runtime: 'builtin', mcpEnabledServers: selection,
        configSnapshotAt: birth === 'owned' ? 'frozen' : undefined,
      });
    }
    await agent.initializeAgent(workspace, null, sessionId);
    expect(agent.getMcpServers()).toBeNull();
    if (birth === 'configured') agent.setMcpServers([]);
    const engine = (await import('../session-engine/selector')).getSessionEngine();
    const target = { sessionId, workspacePath: workspace };
    if (birth === 'fresh') {
      const { handleFreshSessionStart } = await import('../inbox/start-handler');
      const result = await handleFreshSessionStart({
        kind: 'request', messageId: randomUUID(), sourceKind: 'external-cli', fromLabel: 'CLI',
        toSessionId: sessionId, text: 'use target tools', replyBack: false,
      }, { ...target, runtime: 'builtin', agent: {
        id: 'target', name: 'Target', enabled: true, channels: [], permissionMode: 'auto', mcpEnabledServers: selection,
      } }, (text, options) => engine.enqueueInboxMessage({ ...target, text, ...options }));
      expect(result).toEqual({ accepted: true });
    } else {
      await engine.enqueueInboxMessage({ ...target, text: 'use target tools' });
    }
    await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(1));
    const servers = state.query.mock.calls[0][0].options.mcpServers ?? {};
    expect(Object.keys(servers)).toEqual(expected);
    expect(await engine.waitIdle(2_000, 10)).toBe(true);
  });

  it('persists a primary heartbeat acknowledgement without desktop presentation', async () => {
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    const { id: sessionId } = await store.createSession(workspace, { runtime: 'builtin' });
    await agent.initializeAgent(workspace, null, sessionId, { preWarmDisabled: true });
    const engine = (await import('../session-engine/selector')).getSessionEngine();
    state.beforeFrame.mockImplementation(frame => {
      if (frame.event?.delta?.type === 'text_delta') frame.event.delta.text = 'HEARTBEAT_OK';
      if (frame.type === 'assistant' && frame.message.content[0]?.text?.startsWith('answer ')) {
        frame.message.content[0].text = 'HEARTBEAT_OK';
      }
    });
    const heartbeat = `<system-reminder>\n${heartbeatReminderOpen(300, true)}\nCheck progress\n</HEARTBEAT>\n</system-reminder>`;
    expect(await engine.runInjectedTurn({
      prompt: heartbeat, sessionId, workspacePath: workspace, scenario: { type: 'desktop' },
      analyticsOrigin: { kind: 'agent-channel', surface: 'channel_heartbeat' },
      assistantChannelDelivery: 'caller-owned', timeoutMs: 2_000, pollMs: 10,
    })).toMatchObject({ success: true, text: expect.stringContaining('HEARTBEAT_OK') });
    await vi.waitFor(() => expect(state.events).toContainEqual([
      'chat:message-complete', expect.objectContaining({ silent_heartbeat: true }),
    ]));
    const { messages } = await store.loadSessionTranscript(sessionId);
    expect(messages.at(-1)).toMatchObject({ role: 'assistant', silentHeartbeat: true });
  });

  it('keeps zero-IM primary commands native and refreshes a demoted live Query at idle', async () => {
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    const { id: sessionId } = await store.createSession(workspace, { runtime:'builtin', projectId:'work' });
    const peer = await store.createSession(workspace, { runtime:'builtin', projectId:'work', title:'Peer proposal' });
    const messaging = await import('../tools/channel-messaging');
    let primary = true;
    vi.spyOn(messaging, 'readChannelPromptOptions').mockImplementation(async () => ({ channelBound:false, isPrimarySession:primary }));
    vi.spyOn(messaging, 'readChannelScope').mockImplementation(async () => ({ channels:[], defaultTarget:null, sourceType:null, isPrimarySession:primary, primaryBindings:[] }));
    state.sdkCommands = [{ name:'compact', builtin:true },{ name:'context', builtin:true }];
    await agent.initializeAgent(workspace, null, sessionId, { preWarmDisabled:true });
    const engine = (await import('../session-engine/selector')).getSessionEngine();
    const send = async (text: string) => {
      const count = state.sdkInputs.length;
      await engine.sendDesktopMessage({text, images:[], sessionId, workspacePath:workspace, scenario:{type:'desktop'}});
      await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(count + 1), {timeout:4000});
      expect(await engine.waitIdle(2000,10)).toBe(true);
      return (state.sdkInputs.at(-1) as {message:{content:{text:string}[]}}).message.content.at(-1)?.text;
    };
    expect(await send('/context')).toBe('/context');
    expect(await send('/compact keep arguments')).toBe('/compact keep arguments');
    const rejected = vi.fn();
    await agent.enqueueUserMessage('canceled before SDK admission', [], undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, {
        channelDelivery:NO_CHANNEL_DELIVERY, onTerminal:rejected,
        beforeDispatch:async () => ({ accepted:true, validateAtCommit:() => ({ accepted:false, error:'canceled' }) }),
      });
    await vi.waitFor(() => expect(rejected).toHaveBeenCalledOnce());
    expect(state.sdkInputs).toHaveLength(2);
    const first = await send('check progress');
    expect(first).toContain(peer.id);
    expect(first).toContain('<SIBLING_SESSIONS version="1"');
    expect(first).not.toContain('CHANNEL_CONTEXT');
    expect(JSON.stringify(state.query.mock.calls.at(-1)?.[0].options.systemPrompt)).toContain('<myagents-primary-session>');
    const literal = '<system-reminder>desktop literal</system-reminder>';
    const throttled = await send(literal);
    expect(throttled).not.toContain('SIBLING_SESSIONS');
    expect(parseLeadingSystemReminder(throttled).visibleText).toBe(literal);
    primary = false;
    expect(await send('continue here')).toBe('continue here');
    expect(JSON.stringify(state.query.mock.calls.at(-1)?.[0].options.systemPrompt)).not.toContain('<myagents-primary-session>');
  });

  it('preserves native Claude commands across bound desktop and IM admissions', async () => {
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    const sessionId = (await store.createSession(workspace, { runtime: 'builtin' })).id;
    const channelMessaging = await import('../tools/channel-messaging');
    const channelScope = {
      channels: [{ channelId: 'c', platform: 'feishu', name: null, mode: 'tool_only', groupActivation: null, targetTypes: [], mediaTypes: [] }],
      defaultTarget: { channelId: 'c', type: 'chat', id: 'chat', idType: 'chat_id' },
      sourceType: 'private',
    };
    const readScope = vi.spyOn(channelMessaging, 'readChannelScope').mockResolvedValue(channelScope);
    vi.spyOn(await import('../utils/admin-config'), 'loadConfig').mockReturnValue({ chatQueueResponseMode: 'turn' });
    const builtinCommands = [
      { name: 'compact', builtin: true },
      { name: 'context', builtin: true },
      { name: 'usage', aliases: ['cost', 'stats'], builtin: true },
      { name: 'init' }, { name: 'init', builtin: true },
      { name: 'security-review', aliases: ['inspect-changes'], builtin: true },
    ];
    state.sdkCommands = builtinCommands;
    await agent.initializeAgent(workspace, null, sessionId, { preWarmDisabled: true });
    const engine = (await import('../session-engine/selector')).getSessionEngine();
    const desktop = (text: string) => engine.sendDesktopMessage({
      text, images: [], sessionId, workspacePath: workspace, scenario: { type: 'desktop' },
    });
    const waitIdle = () => expect(engine.waitIdle(2_000, 10)).resolves.toBe(true);
    const { imRequestRegistry } = await import('../utils/im-request-registry');
    const { normalizeImInbound } = await import('../session-core/channel-context');
    const im = async (requestId: string, sourceType: 'private' | 'group', parts: string[] = []) => {
      const request = imRequestRegistry.register(requestId, sessionId);
      request.channelInbound = normalizeImInbound({
        botId: 'c', requestId, receivedAt: '2026-11-14T02:00:00Z',
        sourceMetadata: { parts: parts.map(eventId => ({
          eventId, platformMessageId: null, senderId: 'user', senderName: null,
          senderUsername: null, senderIsBot: false, sentAt: null,
        })) },
      });
      const result = await engine.enqueueImMessage({ message: '/context', requestId, sessionId, workspacePath: workspace,
        scenario: { type: 'agent-channel', platform: 'feishu', sourceType } });
      return { request, result };
    };
    const firstResult = Promise.withResolvers<void>();
    releaseWrite = () => firstResult.resolve();
    state.beforeResult.mockImplementationOnce(() => firstResult.promise);
    const compact = '/compact\t保留决策\n和后续计划';
    await desktop(compact);
    await vi.waitFor(() => expect(state.beforeResult).toHaveBeenCalled());
    const privateCommand = await im('private-context', 'private');
    expect(privateCommand.result).toMatchObject({ success: true, queued: true });
    firstResult.resolve();
    await waitIdle();
    expect(privateCommand.request.channelDeliveryMode).toBe('tool_only');

    const commands = [compact, '/context', '/usage', '/cost', '/stats', '/init', '/security-review staged', '/inspect-changes'];
    for (const text of commands.slice(2)) {
      await desktop(text);
      await waitIdle();
    }
    state.sdkCommands = [...builtinCommands.filter(command => command.name !== 'context'),
      { name: 'context' }, { name: 'stats' }, { name: 'workspace-review', aliases: ['inspect-changes'] }];
    const decorated = ['/context', '/stats', '/inspect-changes', '/workspace-review', '/compact-extra', '/COMPACT', '解释 /compact'];
    for (const text of decorated) {
      await desktop(text);
      await waitIdle();
    }
    state.sdkCommands = builtinCommands;
    expect(await engine.runInjectedTurn({
      prompt: '<system-reminder>\n<HEARTBEAT>scheduled check</HEARTBEAT>\n</system-reminder>\n/compact',
      sessionId, workspacePath: workspace,
      scenario: { type: 'cron', taskId: 'heartbeat', intervalMinutes: 15, aiCanExit: false },
      assistantChannelDelivery: 'caller-owned', timeoutMs: 2_000, pollMs: 10,
    })).toMatchObject({ success: true });
    await im('combined-context', 'private', ['part-1', 'part-2']);
    await waitIdle();
    readScope.mockResolvedValue({ ...channelScope, sourceType: 'group' });
    await im('group-context', 'group');
    await waitIdle();
    const sdkTexts = state.sdkInputs.map(input => (input as { message: { content: { text: string }[] } }).message.content.at(-1)?.text);
    expect(sdkTexts.slice(0, commands.length)).toEqual(commands);
    for (const input of state.sdkInputs.slice(0, commands.length)) {
      const blocks = (input as { message: { content: { text: string }[] } }).message.content;
      expect(blocks).toHaveLength(2);
      expect(parseLeadingSystemReminder(blocks[0]!.text)).toMatchObject({ kind: 'CHANNEL_CONTEXT', visibleText: '' });
    }
    expect(sdkTexts.slice(commands.length).map(text => parseLeadingSystemReminder(text ?? ''))).toEqual(
      [
        ...decorated.map(text => expect.objectContaining({ kind: 'CHANNEL_CONTEXT', visibleText: text })),
        expect.objectContaining({ kind: 'HEARTBEAT', visibleText: '/compact', body: expect.stringContaining('<CHANNEL_CONTEXT ') }),
        ...['combined-context', 'group-context'].map(eventId => expect.objectContaining({ kind: 'CHANNEL_CONTEXT', visibleText: '/context', body: expect.stringContaining(eventId) })),
      ],
    );
  });

  it('persists a notification status once without a model turn, including a failed flush retry', async () => {
    const workspace = join(state.home,'workspace'); await mkdir(workspace);
    const metadata = await store.createSession(workspace,{runtime:'builtin'});
    await agent.initializeAgent(workspace,null,metadata.id,{preWarmDisabled:true});
    const writer = store.getActiveSessionTranscript(metadata.id)!.writer;
    const flush = vi.spyOn(writer,'flush').mockResolvedValueOnce(false);
    await expect(agent.recordNotificationEvent('task-status','Task status changed')).rejects.toThrow('Could not persist');
    await agent.recordNotificationEvent('task-status','Task status changed');
    expect(flush).toHaveBeenCalledTimes(2);
    expect((await store.getSessionData(metadata.id))?.messages.filter(message=>message.id==='task-status')).toHaveLength(1);
    expect(state.query).not.toHaveBeenCalled();
  });
  it.each(['dsh', 'claude-code', 'codex', 'antigravity'] as const)('leaves %s history to its owning adapter on cold startup', async runtime => {
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    vi.stubEnv('MYAGENTS_RUNTIME', runtime);
    try {
      const { id } = await store.createSession(workspace, { runtime });
      const { cursor } = await store.loadSessionTranscript(id);
      const rows = [{ role: 'user' as const, id: '7', timestamp: new Date().toISOString(), content: 'keep this' }];
      expect(await store.appendSessionMessages(id, cursor, rows)).toMatchObject({ ok: true });
      expect(await store.publishSessionForHandoff(id)).toBe(true);

      await agent.initializeAgent(workspace, null, id, { preWarmDisabled: true });
      const selector = await import('../session-engine/selector');
      expect(await selector.restoreInitialExternalSessionAtSelector(id, workspace)).toBe(true);
      expect(selector.getSessionEngine().getStreamReplaySnapshot().replayMessages).toMatchObject(rows);
      expect(agent.getMessages()).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['dsh', 'claude-code', 'codex'] as const)('does not start SDK prewarm or publish a %s transcript after a stray builtin reload', async runtime => {
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace, { recursive: true });
    vi.stubEnv('MYAGENTS_RUNTIME', runtime);
    try {
      await agent.initializeAgent(workspace);
      const metadata = await store.createSession(workspace, { id: agent.getSessionId(), runtime });
      const active = store.getActiveSessionTranscript(metadata.id)!;
      const { TranscriptPresentation } = await import('./presentation');
      const { ProductTranscriptContent } = await import('./content');
      const publish = vi.fn();
      const presentation = new TranscriptPresentation(new ProductTranscriptContent(active.writer), publish);

      // SDK config helpers used to attach a second publisher to the shared
      // Product writer even though another Runtime owns execution/presentation.
      agent.publishBuiltinTranscriptSaveStatus(active.writer.status);
      state.events.length = 0;
      presentation.record('chat:message-chunk', 'A single delta');
      expect(publish.mock.calls.filter(([op]) => op.kind === 'text-append')).toHaveLength(1);
      expect(state.events.filter(([event]) => event === 'chat:transcript-operation')).toHaveLength(0);

      agent.setMcpServers([]);
      agent.setAgents({});
      agent.forceReloadActiveSession('agents');
      const lifecycle = await import('../builtin-session/lifecycle');
      expect(lifecycle.getPreWarmTimer()).toBeNull();
      expect(state.query).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });


  it.each(['complete', 'stopped'] as const)('consumes builtin Inbox C/D during A before manual B, with %s terminal', async ending => {
    const workspace = join(state.home, 'workspace'); await mkdir(workspace);
    vi.spyOn(await import('../utils/admin-config'), 'loadConfig').mockReturnValue({ chatQueueResponseMode: 'turn' });
    const sessionId = (await store.createSession(workspace, { runtime: 'builtin' })).id;
    await agent.initializeAgent(workspace, null, sessionId, { preWarmDisabled: true });
    const engine = (await import('../session-engine/builtin-adapter')).createBuiltinSessionEngine();
    const delivery = vi.spyOn(await import('../inbox/watch-deliver'), 'deliverSessionWatchEvents').mockResolvedValue(undefined);
    state.independentInputPump = true;
    let release!: () => void;
    releaseWrite = () => release();
    const ready = new Promise<void>(resolve => { release = resolve; });
    let replays = 0;
    state.beforeResult.mockImplementation(async value => {
      if (replays < 2) { await ready; replays++; return true; }
      if (replays === 2) {
        replays++;
        if (ending === 'stopped') value.terminal_reason = 'aborted_streaming';
      }
      return false;
    });
    const a = await engine.sendDesktopMessage({ text: 'A', images: [], sessionId, workspacePath: workspace, scenario: { type: 'desktop' } });
    await a.dispatchAcceptance;
    await vi.waitFor(() => expect(state.beforeResult).toHaveBeenCalledOnce());
    const b = await engine.sendDesktopMessage({ text: 'B', images: [], sessionId, workspacePath: workspace, scenario: { type: 'desktop' } });
    expect(b.deliveryMode).toBe('turn');
    for (const id of ['C', 'D']) await engine.enqueueInboxMessage({ text: id, sessionId, workspacePath: workspace,
      inboxMeta: { fromSessionId: `caller-${id}`, fromLabel: id, originalMessageId: id, originalSnippet: id, replyBack: true } });
    release();
    await b.dispatchAcceptance;
    await expect(engine.waitIdle(2_000, 10)).resolves.toBe(true);
    await vi.waitFor(() => expect(delivery).toHaveBeenCalledWith(sessionId,
      expect.objectContaining({ terminalStatus: ending, requestEventIds: ['C', 'D'], text: expect.stringContaining('answer 1') }),
      expect.arrayContaining([expect.objectContaining({ originalMessageId: 'C' }), expect.objectContaining({ originalMessageId: 'D' })])));
    expect(state.sdkInputs.map(input => (input as { message: { content: { text?: string }[] } }).message.content.find(block => block.text)?.text)).toEqual(['A', 'C', 'D', 'B']);
    expect(delivery.mock.calls.find(call => call[1].text.includes('answer 2'))?.[2]).toEqual([]);
  });

  it.each(['v1', 'upgrade', 'v2'] as const)('keeps %s identity across real builtin IM, Inbox and injected-turn adapters', async format => {
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    const sessionId = randomUUID();
    if (format !== 'v2') await insertLegacyRow({ id: sessionId, agentDir: workspace, title: 'legacy',
      createdAt: 't', lastActiveAt: 't', runtime: 'builtin' });
    if (format === 'upgrade') {
      await writeFile(join(state.home, '.myagents/sessions', sessionId + '.jsonl'),
        JSON.stringify({ id: 'old', role: 'user', content: 'history', timestamp: 't' }) + '\n');
    }
    state.failProductIo = format !== 'upgrade';
    state.toolFrames = true;
    await agent.initializeAgent(workspace, null, sessionId, { preWarmDisabled: true });
    if (format === 'v1') state.failProductIo = false; // Exercise the actual fallback writer.
    if (format === 'upgrade') {
      expect(store.getActiveSessionTranscript(sessionId)?.writer.projection.messages.get('old')?.content).toBe('history');
    }
    const engine = (await import('../session-engine/builtin-adapter')).createBuiltinSessionEngine();
    const im = await engine.enqueueImMessage({ message: 'IM', requestId: 'first-im', sessionId, workspacePath: workspace,
      scenario: { type: 'agent-channel', platform: 'feishu', sourceType: 'private' }, metadataBirthPending: format === 'v2' });
    expect(im.success).toBe(true);
    await expect(engine.waitIdle(2_000, 10)).resolves.toBe(true);
    const inbox = await engine.enqueueInboxMessage({ text: 'Inbox', sessionId, workspacePath: workspace,
      scenario: { type: 'desktop' }, allowLazySessionMaterialization: true });
    expect(inbox.error).toBeUndefined();
    await expect(engine.waitIdle(2_000, 10)).resolves.toBe(true);
    for (const prompt of ['Task', 'Goal', 'Heartbeat']) {
      expect(await engine.runInjectedTurn({ prompt, sessionId, workspacePath: workspace,
        scenario: { type: 'cron', taskId: prompt, intervalMinutes: 15, aiCanExit: false },
        assistantChannelDelivery: 'caller-owned', timeoutMs: 2_000, pollMs: 10 })).toMatchObject({ success: true });
    }
    expect(agent.getSessionId()).toBe(sessionId);
    expect(store.getSessionMetadata(sessionId)?.transcriptFormat).toBe(format === 'v1' ? undefined : 2);
    expect((await store.getSessionData(sessionId))?.messages.filter(row => row.role === 'assistant')).toHaveLength(5);
    if (format === 'v2') {
      const active = store.getActiveSessionTranscript(sessionId)!;
      expect(await active.writer.flush(50)).toBe(false);
      state.failProductIo = false;
      expect(await active.writer.flush()).toBe(true);
    } else if (format === 'upgrade') {
      expect(await store.getActiveSessionTranscript(sessionId)!.writer.flush()).toBe(true);
    } else expect(store.getActiveSessionTranscript(sessionId)).toBeUndefined();
  });

  it('upgrades an unused V1 identity before Inbox admission without a legacy write', async () => {
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    const id = randomUUID();
    await insertLegacyRow({ id, agentDir: workspace, title: 'legacy', createdAt: 't', lastActiveAt: 't', runtime: 'builtin' });
    await agent.initializeAgent(workspace, null, id, { preWarmDisabled: true });
    let finish!: (outcome: TurnTerminalOutcome) => void;
    const terminal = new Promise<TurnTerminalOutcome>(resolve => { finish = resolve; });
    const admission = await agent.enqueueUserMessage('Inbox query', [], undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      { channelDelivery: NO_CHANNEL_DELIVERY, allowLazySessionMaterialization: true, onTerminal: finish });
    expect(admission.error).toBeUndefined();
    await expect(terminal).resolves.toMatchObject({ status: 'complete' });
    expect(store.getSessionMetadata(id)?.transcriptFormat).toBe(2);
    expect(await store.getActiveSessionTranscript(id)?.writer.flush()).toBe(true);
    expect((await store.getSessionData(id))?.messages.map(row => row.role)).toEqual(['user', 'assistant']);
  });

  it('refuses a known invalid history before touching SDK file checkpoints', async () => {
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    const metadata = await store.createSession(workspace, { runtime: 'builtin' });
    await agent.initializeAgent(workspace, null, metadata.id, { preWarmDisabled: true });
    await agent.enqueueUserMessage('question', [], undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
    await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toBe('answer 1 full-only tail'));
    await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
    const rows = agent.getMessages();
    store.getActiveSessionTranscript(metadata.id)!.writer.rejectIncompleteSource();
    expect(await agent.rewindSession(rows[0].id)).toMatchObject({ success: false, error: 'Conversation history contains data that cannot be safely rewound.' });
    expect(state.rewindFiles).not.toHaveBeenCalled();
    expect(agent.getMessages().map(row => row.id)).toEqual(rows.map(row => row.id));
  });

  it.each(['rewind', 'retry'] as const)('keeps the whole session usable on native %s rejection before file undo', async action => {
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    const meta = await store.createSession(workspace, { runtime: 'builtin' });
    state.queuedFollowup = true;
    await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
    await agent.enqueueUserMessage('original', [], undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
    await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toBe('answer 2 full-only tail'));
    await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
    const original = agent.getMessages().map(row => row.id);
    const closed = vi.fn();
    boundaryProbe.mockReturnValueOnce({
      initializationResult: async () => ({}), close: closed,
      async *[Symbol.asyncIterator]() {
        yield { type: 'result', is_error: true, errors: ['No message found with message.uuid of: tail-frame-1'] };
      },
    });
    const replay = vi.fn();
    const result = action === 'rewind' ? await agent.rewindSession(original[2])
      : await agent.retryBuiltinUserMessage(original[2], replay);
    expect(result).toMatchObject({ success: false, errorCode: 'rewind_unavailable' });
    expect(boundaryProbe).toHaveBeenCalledWith(expect.objectContaining({ options: expect.objectContaining({
      resume: meta.id, resumeSessionAt: 'tail-frame-1', persistSession: false, forkSession: true,
    }) }));
    expect(closed).toHaveBeenCalledOnce();
    expect(state.rewindFiles).not.toHaveBeenCalled();
    expect(replay).not.toHaveBeenCalled();
    expect(agent.getMessages().map(row => row.id)).toEqual(original);
    expect(store.getSessionMetadata(meta.id)?.sdkResumeSessionAt).toBeUndefined();
    expect((await store.getSessionData(meta.id))?.messages.map(row => row.id)).toEqual(original);
    const engine = (await import('../session-engine/selector')).getSessionEngine();
    const sent = await engine.sendDesktopMessage({ text: 'continue', images: [], sessionId: meta.id,
      workspacePath: workspace, scenario: { type: 'desktop' } });
    expect(sent.success).toBe(true);
    await vi.waitFor(() => expect(agent.getMessages().some(row => row.content === 'continue')).toBe(true));
  });

  it('does not treat absence from the SDK single-chain projection as an invalid rewind boundary', async () => {
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    const metadata = await store.createSession(workspace, { runtime: 'builtin' });
    const rows = [
      { id: 'u1', role: 'user' as const, content: 'first', timestamp: 't', sdkUuid: 'native-u1' },
      { id: 'a1', role: 'assistant' as const, content: 'orphaned answer', timestamp: 't', sdkUuid: 'native-orphan-a1' },
      { id: 'u2', role: 'user' as const, content: 'second', timestamp: 't', sdkUuid: 'native-u2' },
      { id: 'a2', role: 'assistant' as const, content: 'current answer', timestamp: 't', sdkUuid: 'native-current-a2' },
    ];
    const snapshot = await store.loadSessionTranscript(metadata.id);
    expect(await store.appendSessionMessages(metadata.id, snapshot.cursor, rows)).toMatchObject({ ok: true });
    state.sdkRead.mockResolvedValue([
      { type: 'user', uuid: 'native-u1' },
      { type: 'assistant', uuid: 'native-current-a2' },
    ]);
    await agent.initializeAgent(workspace, null, metadata.id, { preWarmDisabled: true });

    const result = await agent.rewindSession('u2');

    expect(result).toMatchObject({ success: true });
    expect(state.rewindFiles).not.toHaveBeenCalled();
    expect(agent.getMessages().map(row => row.id)).toEqual(['u1', 'a1']);
    expect(store.getSessionMetadata(metadata.id)?.sdkResumeSessionAt).toBe('native-orphan-a1');
  });

  it('lets native Query adjudicate a persisted boundary absent from the SDK projection', async () => {
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    const metadata = await store.createSession(workspace, { runtime: 'builtin' });
    const snapshot = await store.loadSessionTranscript(metadata.id);
    expect(await store.appendSessionMessages(metadata.id, snapshot.cursor, [
      { id: 'u1', role: 'user', content: 'first', timestamp: 't', sdkUuid: 'native-u1' },
      { id: 'a1', role: 'assistant', content: 'orphaned answer', timestamp: 't', sdkUuid: 'native-orphan-a1' },
    ])).toMatchObject({ ok: true });
    await store.updateSessionMetadata(metadata.id, {
      sdkSessionId: metadata.id,
      sdkResumeSessionAt: 'native-orphan-a1',
      unifiedSession: false,
    });
    state.sdkRead.mockResolvedValue([
      { type: 'user', uuid: 'native-u1' },
      { type: 'assistant', uuid: 'native-current-a2' },
    ]);
    await agent.initializeAgent(workspace, null, metadata.id, { preWarmDisabled: true });

    await agent.enqueueUserMessage('continue', [], undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });

    await vi.waitFor(() => expect(state.query).toHaveBeenCalled());
    expect(state.query.mock.calls.at(-1)?.[0].options.resumeSessionAt).toBe('native-orphan-a1');
    await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
    expect(store.getSessionMetadata(metadata.id)?.sdkResumeSessionAt).toBeUndefined();
    expect(state.events.some(([name]) => name === 'chat:message-error')).toBe(false);
  });

  it('does not silently drop a persisted boundary when a legacy Product Session has no native identity', async () => {
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    const legacySessionId = 'legacy-non-uuid-session';
    await insertLegacyRow({
      id: legacySessionId,
      agentDir: workspace,
      title: 'legacy',
      createdAt: 't',
      lastActiveAt: 't',
      runtime: 'builtin',
      sdkResumeSessionAt: 'native-boundary',
    });
    const snapshot = await store.loadSessionTranscript(legacySessionId);
    expect(await store.appendSessionMessages(legacySessionId, snapshot.cursor, [
      { id: 'u1', role: 'user', content: 'first', timestamp: 't', sdkUuid: 'native-u1' },
      { id: 'a1', role: 'assistant', content: 'answer', timestamp: 't', sdkUuid: 'native-boundary' },
    ])).toMatchObject({ ok: true });
    await agent.initializeAgent(workspace, null, legacySessionId, { preWarmDisabled: true });

    await agent.enqueueUserMessage('continue', [], undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });

    await vi.waitFor(() => expect(state.events).toContainEqual([
      'chat:message-error',
      expect.stringContaining('no native session identity'),
    ]));
    expect(state.query).not.toHaveBeenCalled();
    expect(store.getSessionMetadata(legacySessionId)?.sdkResumeSessionAt).toBe('native-boundary');
  });

  it('does not silently drop a cold-reload boundary when a legacy Product Session has no native identity', async () => {
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    const legacySessionId = 'legacy-cold-reload-session';
    await insertLegacyRow({
      id: legacySessionId,
      agentDir: workspace,
      title: 'legacy',
      createdAt: 't',
      lastActiveAt: 't',
      runtime: 'builtin',
    });
    const snapshot = await store.loadSessionTranscript(legacySessionId);
    expect(await store.appendSessionMessages(legacySessionId, snapshot.cursor, [
      { id: 'u1', role: 'user', content: 'first', timestamp: 't', sdkUuid: 'native-u1' },
      { id: 'a1', role: 'assistant', content: 'answer', timestamp: 't', sdkUuid: 'native-boundary' },
    ])).toMatchObject({ ok: true });
    await agent.initializeAgent(workspace, null, legacySessionId, { preWarmDisabled: true });

    await agent.enqueueUserMessage('continue', [], undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });

    await vi.waitFor(() => expect(state.events).toContainEqual([
      'chat:message-error',
      expect.stringContaining('no native session identity'),
    ]));
    expect(state.query).not.toHaveBeenCalled();
  });

  it.each([false, true])('executes first/next query with product EACCES before birth (provider boundary=%s)', async providerBoundary => {
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    state.failProductIo = true;
    await agent.initializeAgent(workspace, null, undefined, { preWarmDisabled: true });
    for (const prompt of ['first', 'next']) {
      let finish!: (outcome: TurnTerminalOutcome) => void;
      const terminal = new Promise<TurnTerminalOutcome>(resolve => { finish = resolve; });
      const admission = await agent.enqueueUserMessage(prompt, [], undefined, undefined, providerBoundary
        ? { providerId: 'synthetic-provider', baseUrl: 'https://example.invalid', apiKey: 'synthetic-test-key' } : undefined, undefined,
        undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY, onTerminal: finish });
      expect(admission.error).toBeUndefined();
      await expect(terminal).resolves.toMatchObject({ status: 'complete' });
    }
    const active = store.getActiveSessionTranscript(agent.getSessionId())!;
    expect(active.writer.projection.messages.size).toBe(4);
    expect(await active.writer.flush(100)).toBe(false);
    expect(active.writer.status.state).not.toBe('healthy');
  });

  it('starts a frozen V2 fork without waiting for optional provider route repair', async () => {
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    // Existing fork snapshots can carry a pinned provider/model without the
    // newer concrete route. Execution resolves it before its metadata repair.
    const metadata = await store.createSession(workspace, {
      runtime: 'builtin', model: 'claude-sonnet-4-6', providerId: 'anthropic-sub',
      configSnapshotAt: new Date().toISOString(),
    });
    const active = store.getActiveSessionTranscript(metadata.id)!;
    vi.spyOn(active.file, 'append').mockImplementation(() => new Promise<void>(resolve => { releaseWrite = resolve; }));
    expect(await active.writer.flush(20)).toBe(false);
    const config = await import('../utils/admin-config');
    expect(config.resolveWorkspaceConfig(workspace, metadata, { includeMcp: false }).providerRoute)
      .toMatchObject({ providerId: 'anthropic-sub', model: 'claude-sonnet-4-6' });
    const repair = vi.spyOn(store, 'updateSessionMetadata');
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const completed = (async () => {
        await agent.initializeAgent(workspace, null, metadata.id);
        let finish!: (outcome: TurnTerminalOutcome) => void;
        const terminal = new Promise<TurnTerminalOutcome>(resolve => { finish = resolve; });
        const admission = await agent.enqueueUserMessage('continue fork', [], undefined, undefined, undefined, undefined,
          undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY, onTerminal: finish });
        expect(admission.error).toBeUndefined();
        return terminal;
      })();
      await expect(Promise.race([completed, new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('AI waited for optional product route repair')), 1_000);
      })])).resolves.toMatchObject({ status: 'complete' });
      expect(repair).toHaveBeenCalledWith(metadata.id, expect.objectContaining({ providerRoute: expect.any(Object) }), expect.any(Function));
      expect(await active.writer.flush(20)).toBe(false);
    } finally { clearTimeout(timeout); }
  });

  it('preserves acknowledged queue order and exact materialized fork/rewind boundaries', async () => {
    state.queuedFollowup = true;
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    const metadata = await store.createSession(workspace, { runtime: 'builtin' });
    await agent.initializeAgent(workspace, null, metadata.id, { preWarmDisabled: true });
    await agent.enqueueUserMessage('first question', [], undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
    await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toBe('answer 2 full-only tail'));
    const rows = agent.getMessages();
    expect(rows.map(row => row.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(rows[1].sdkUuid).toBe('tail-frame-1');
    expect(rows[3].sdkUuid).toBe('tail-frame-2');
    expect(JSON.stringify(rows[1].content)).not.toContain('response-2');
    expect(rows[2]).toMatchObject({ content: 'queued question', sdkUuid: undefined });
    const active = store.getActiveSessionTranscript(metadata.id)!;
    expect(await active.writer.flush()).toBe(true);
    expect((await active.file.read()).projection.messages.get(rows[1].id)?.sdkUuid).toBe('tail-frame-1');
    await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
    const newSid = randomUUID();
    const sdkRows = rows.filter(row => row.sdkUuid).map(row => ({ type: row.role, uuid: row.sdkUuid! }));
    const sourcePrefix = sdkRows.slice(0, sdkRows.findIndex(row => row.uuid === 'tail-frame-1') + 1);
    state.sdkRead.mockImplementation(async (id: string) => id === newSid
      ? sourcePrefix.map(row => ({ ...row, uuid: `fork-${row.uuid}` })) : sdkRows);
    state.sdkFork.mockResolvedValue({ sessionId: newSid });
    active.patchMetadata({ configSnapshotAt: 'frozen', reasoningEffort: 'high', enabledPluginIds: ['synthetic-plugin'], enabledOfficialToolIds: ['image-understanding'] });
    const targetId = randomUUID();
    const forked = await agent.forkSession(rows[1].id, targetId);
    expect(forked.newSessionId).toBe(targetId);
    expect(await agent.forkSession(rows[1].id, targetId)).toMatchObject({ success: true, newSessionId: targetId });
    expect(state.sdkFork).toHaveBeenCalledOnce();
    expect(forked.success).toBe(true);
    const target = (await store.getSessionData(forked.newSessionId!))!;
    expect(target.messages.map(row => row.role)).toEqual(['user', 'assistant']);
    expect(state.sdkFork).toHaveBeenCalledWith(metadata.id, expect.objectContaining({ upToMessageId: 'tail-frame-1' }));
    expect(target.messages[1].sdkUuid).toBe('fork-tail-frame-1');
    expect(target.forkFrom).toBeUndefined();
    expect(target).toMatchObject({ reasoningEffort: 'high', enabledPluginIds: ['synthetic-plugin'], enabledOfficialToolIds: ['image-understanding'] });
    state.queuedFollowup = false;
    expect(await agent.rewindSession(rows[2].id)).toMatchObject({ success: true });
    expect(agent.getMessages().map(row => row.id)).toEqual(rows.slice(0, 2).map(row => row.id));
    await agent.enqueueUserMessage('after rewind', [], undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
    await vi.waitFor(() => {
      expect(agent.isSessionBusy()).toBe(false);
      expect(agent.getMessages().at(-1)?.role).toBe('assistant');
    });
    expect(state.query).toHaveBeenCalledTimes(2);
    expect(state.query.mock.calls[1][0].options.resumeSessionAt).toBe('tail-frame-1');
    expect(await active.writer.flush()).toBe(true);
    expect([...((await active.file.read()).projection.messages.keys())]).toEqual(agent.getMessages().map(row => row.id));
  });

  it('keeps partial/full child content under its parent while the root reuses the same stream index', async () => {
    state.childFrames = true;
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    const metadata = await store.createSession(workspace, { runtime: 'builtin' });
    await agent.initializeAgent(workspace, null, metadata.id, { preWarmDisabled: true });
    let finish!: (outcome: TurnTerminalOutcome) => void;
    const terminal = new Promise<TurnTerminalOutcome>(resolve => { finish = resolve; });
    await agent.enqueueUserMessage('question', [], undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      { channelDelivery: NO_CHANNEL_DELIVERY, onTerminal: finish });
    await expect(terminal).resolves.toMatchObject({ status: 'complete' });
    const blocks = agent.getMessages().flatMap(message => typeof message.content === 'string' ? [] : message.content);
    expect(blocks.filter(block => block.type === 'text').map(block => block.text)).toEqual(['answer 1', ' full-only tail']);
    expect(blocks.find(block => block.tool?.id === 'parent-1')?.tool?.subagentCalls).toMatchObject([
      { name: 'AgentMessage', result: 'child corrected', isLoading: false },
    ]);
    expect(blocks.find(block => block.tool?.id === 'parent-1')?.tool?.result).toBeUndefined();
    const active = store.getActiveSessionTranscript(metadata.id)!;
    expect(await active.writer.flush()).toBe(true);
    expect((await active.file.read()).projection.messages).toEqual(active.writer.projection.messages);
  });

  it('settles each background execution and rejects the previous run after resume', async () => {
    const start = (run: string) => ({ type: 'system', subtype: 'task_started', task_id: 'agent', run_id: run, tool_use_id: `tool-${run}` });
    const updated = (run: string) => ({ type: 'system', subtype: 'task_updated', task_id: 'agent', run_id: run, patch: { status: 'completed' } });
    const notified = (run: string) => ({ type: 'system', subtype: 'task_notification', task_id: 'agent', run_id: run, status: 'completed', summary: `report ${run}` });
    state.protocolFrames = [start('run-1'), updated('run-1'), notified('run-1'), start('run-2'), notified('run-1'), updated('run-2'), notified('run-2')];
    state.beforeFrame.mockImplementation(frame => {
      if (frame.run_id === 'run-2' && frame.subtype === 'task_updated') {
        return import('../builtin-session/lifecycle').then(lifecycle => expect(lifecycle.hasQueryBackgroundTask(lifecycle.getQuerySession(), 'agent')).toBe(true));
      }
    });
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    const metadata = await store.createSession(workspace, { runtime: 'builtin' });
    await agent.initializeAgent(workspace, null, metadata.id, { preWarmDisabled: true });
    let finish!: (outcome: TurnTerminalOutcome) => void;
    const terminal = new Promise<TurnTerminalOutcome>(resolve => { finish = resolve; });
    await agent.enqueueUserMessage('question', [], undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      { channelDelivery: NO_CHANNEL_DELIVERY, onTerminal: finish });
    await expect(terminal).resolves.toMatchObject({ status: 'complete' });
    const notifications = state.events.filter(([event]) => event === 'chat:task-notification').map(([, payload]) => payload);
    expect(notifications).toEqual([
      expect.objectContaining({ runId: 'run-1', toolUseId: 'tool-run-1', summary: '' }),
      expect.objectContaining({ runId: 'run-1', toolUseId: 'tool-run-1', summary: 'report run-1' }),
      expect.objectContaining({ runId: 'run-2', toolUseId: 'tool-run-2', summary: '' }),
      expect.objectContaining({ runId: 'run-2', toolUseId: 'tool-run-2', summary: 'report run-2' }),
    ]);
    const lifecycle = await import('../builtin-session/lifecycle');
    expect(lifecycle.hasQueryBackgroundTasks()).toBe(false);
  });

  it('projects replace-level background work through the builtin SessionEngine without treating ambient watchers as work', async () => {
    const frames = [
      { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'agent', task_type: 'local_agent', description: '' }] },
      { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'watch', task_type: 'monitor', description: '', ambient: true }] },
      { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'bash', task_type: 'local_bash', description: '' }] },
      { type: 'system', subtype: 'background_tasks_changed', tasks: [] },
    ];
    state.protocolFrames = frames;
    const { createBuiltinSessionEngine } = await import('../session-engine/builtin-adapter');
    const engine = createBuiltinSessionEngine();
    state.beforeFrame.mockImplementation(frame => {
      const index = frames.indexOf(frame);
      if (index >= 0) expect(engine.getLiveSessionState().hasBackgroundWork).toBe(index === 1 || index === 3);
    });
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    const metadata = await store.createSession(workspace, { runtime: 'builtin' });
    await agent.initializeAgent(workspace, null, metadata.id, { preWarmDisabled: true });
    let finish!: (outcome: TurnTerminalOutcome) => void;
    const terminal = new Promise<TurnTerminalOutcome>(resolve => { finish = resolve; });
    await agent.enqueueUserMessage('question', [], undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      { channelDelivery: NO_CHANNEL_DELIVERY, onTerminal: finish });
    await expect(terminal).resolves.toMatchObject({ status: 'complete' });
    expect(engine.getLiveSessionState().hasBackgroundWork).toBe(false);
  });

  it.each([
    [null, { structuredContentOmitted: true }],
    ['parent', { structuredContentOmitted: true }],
    [null, { detachedToolCall: true, content: [{ type: 'text', text: 'Readable result' }], structuredContent: { success: true } }],
    ['parent', { detachedToolCall: true, content: [{ type: 'text', text: 'Readable result' }], structuredContent: { success: true } }],
  ] as const)('waits for the actual detached tool result and retains readable text (parent=%s, output=%j)', async (parent, output) => {
    const completionEvent = parent ? 'chat:subagent-tool-result-complete' : 'chat:tool-result-complete';
    state.protocolFrames = [
      { type: 'assistant', parent_tool_use_id: parent, message: { id: 'fetch', role: 'assistant', model: 'test-model', content: [{ type: 'tool_use', id: 'fetch-tool', name: 'WebFetch', input: { url: 'https://example.invalid' } }] } },
      { type: 'user', parent_tool_use_id: parent, tool_use_result: { detachedToolCall: true }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'fetch-tool', content: 'Continuing in background' }] } },
      { type: 'user', parent_tool_use_id: parent, tool_use_result: output, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'fetch-tool', content: 'Readable result' }] } },
    ];
    state.beforeFrame.mockImplementation(frame => {
      if (frame.tool_use_result === output) expect(state.events.filter(([event]) => event === completionEvent)).toEqual([]);
    });
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    const metadata = await store.createSession(workspace, { runtime: 'builtin' });
    await agent.initializeAgent(workspace, null, metadata.id, { preWarmDisabled: true });
    let finish!: (outcome: TurnTerminalOutcome) => void;
    const terminal = new Promise<TurnTerminalOutcome>(resolve => { finish = resolve; });
    await agent.enqueueUserMessage('question', [], undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      { channelDelivery: NO_CHANNEL_DELIVERY, onTerminal: finish });
    await expect(terminal).resolves.toMatchObject({ status: 'complete' });
    expect(state.events.filter(([event]) => event === completionEvent)).toEqual([
      [completionEvent, expect.objectContaining({ toolUseId: 'fetch-tool', content: expect.stringContaining('Readable result') })],
    ]);
  });

  it('publishes full-only tools and completes subsequent turns while attachment archiving is hung', async () => {
    state.toolFrames = true;
    state.media.mockImplementation(() => new Promise(resolve => { releaseWrite = () => resolve([]); }));
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    const metadata = await store.createSession(workspace, { runtime: 'builtin' });
    await agent.initializeAgent(workspace, null, metadata.id, { preWarmDisabled: true });
    for (let turn = 1; turn <= 2; turn++) {
      let finish!: (outcome: TurnTerminalOutcome) => void;
      const terminal = new Promise<TurnTerminalOutcome>(resolve => { finish = resolve; });
      await agent.enqueueUserMessage(`question ${turn}`, [], undefined, undefined, undefined, undefined,
        undefined, undefined, undefined, undefined, undefined,
        { channelDelivery: NO_CHANNEL_DELIVERY, onTerminal: finish });
      await expect(terminal).resolves.toMatchObject({ status: 'complete' });
      expect(state.events).toContainEqual(['chat:tool-use-start', expect.objectContaining({ id: `tool-${turn}`, name: 'Read' })]);
      expect(state.events).toContainEqual(['chat:content-block-stop', expect.objectContaining({ toolId: `tool-${turn}`, input: { file_path: '/synthetic' } })]);
      expect(agent.getMessages().flatMap(message => typeof message.content === 'string' ? [] : message.content)).toContainEqual(expect.objectContaining({ tool: expect.objectContaining({ id: `tool-${turn}`, result: 'tool result' }) }));
    }
    expect(state.media).toHaveBeenCalledTimes(2);
  });

  it('settles an unexpected native exit without waiting for history IO', async () => {
    state.exitWithoutResult = true;
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    const metadata = await store.createSession(workspace, { runtime: 'builtin' });
    const active = store.getActiveSessionTranscript(metadata.id)!;
    vi.spyOn(active.file, 'append').mockRejectedValue(new Error('disk full'));
    await agent.initializeAgent(workspace, null, metadata.id, { preWarmDisabled: true });
    let resolveTerminal!: (outcome: TurnTerminalOutcome) => void;
    const terminal = new Promise<TurnTerminalOutcome>(resolve => { resolveTerminal = resolve; });
    await agent.enqueueUserMessage('question', [], undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      { channelDelivery: NO_CHANNEL_DELIVERY, onTerminal: outcome => { resolveTerminal(outcome); } });
    await expect(terminal).resolves.toMatchObject({ status: 'error', error: 'AI runtime ended before completing this turn' });
    expect([...active.writer.projection.turns.values()]).toMatchObject([{ status: 'error', usage: { inputTokens: 4, outputTokens: 5 } }]);
    expect(agent.getMessages()[1].content).toMatchObject([
      { text: 'answer 1' }, { text: ' full-only tail' },
    ]);
    expect(agent.getMessages()[2]).toMatchObject({ messageKind: 'diagnostic',
      content: 'Error: AI runtime ended before completing this turn' });
  });

  it.each(['hung', 'full'] as const)('completes current and subsequent native turns with %s history IO', async failure => {
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    const metadata = await store.createSession(workspace, { runtime: 'builtin' });
    const active = store.getActiveSessionTranscript(metadata.id)!;
    if (failure === 'hung') vi.spyOn(active.file, 'append').mockImplementation(() => new Promise<void>(resolve => { releaseWrite = resolve; }));
    else vi.spyOn(active.file, 'append').mockRejectedValue(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
    expect(await active.writer.flush(20)).toBe(false);
    expect(active.file.append).toHaveBeenCalled();
    await agent.initializeAgent(workspace, null, metadata.id, { preWarmDisabled: true });
    for (let turn = 1; turn <= 2; turn++) {
      let resolveTerminal!: (outcome: TurnTerminalOutcome) => void;
      const terminal = new Promise<TurnTerminalOutcome>(resolve => { resolveTerminal = resolve; });
      const result = await agent.enqueueUserMessage(`question ${turn}`, [], undefined, undefined, undefined, undefined,
        undefined, undefined, undefined, undefined, undefined,
        { channelDelivery: NO_CHANNEL_DELIVERY, onTerminal: outcome => { resolveTerminal(outcome); } });
      expect(result.error).toBeUndefined();
      const outcome = await Promise.race([terminal, new Promise<never>((_, reject) => {
        const timeout = setTimeout(() => reject(new Error('native turn waited for product storage')), 2_000);
        void terminal.finally(() => clearTimeout(timeout));
      })]);
      expect(outcome).toMatchObject({ status: 'complete' });
      expect(agent.getLastBuiltinAssistantText()).toBe(`answer ${turn} full-only tail`);
      expect(store.getSessionMetadata(metadata.id)).toMatchObject({ stats: { messageCount: turn, totalInputTokens: 4 * turn, totalOutputTokens: 5 * turn }, lastMessagePreview: `question ${turn}` });
    }
    expect(agent.getMessages().map(message => message.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect([...active.writer.projection.turns.values()].map(turn => turn.status)).toEqual(['complete', 'complete']);
    expect(state.events.some(([event]) => event === 'chat:agent-error')).toBe(false);
  });
});

  it('materializes a fork of an unstarted legacy lazy branch from its real source', async () => {
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    const source = await store.createSession(workspace, { runtime: 'builtin' });
    const { createSessionMetadata } = await import('../types/session');
    await mkdir(join(state.home, '.myagents'), { recursive: true });
    const branch = createSessionMetadata(workspace, { runtime: 'builtin', forkFrom: { sourceSessionId: source.id, messageUuid: 'native-a' } });
    await store.publishForkSession(branch, [
      { id: 'u', role: 'user', content: 'question', timestamp: 't', sdkUuid: 'native-u' },
      { id: 'a', role: 'assistant', content: 'answer', timestamp: 't', sdkUuid: 'native-a' },
    ], source.id);
    await agent.initializeAgent(workspace, null, branch.id, { preWarmDisabled: true });
    const newNative = randomUUID();
    state.sdkFork.mockResolvedValue({ sessionId: newNative });
    state.sdkRead.mockImplementation(async (id: string) => id === branch.id ? [] : [
      { type: 'user', uuid: id === newNative ? 'copy-u' : 'native-u' },
      { type: 'assistant', uuid: id === newNative ? 'copy-a' : 'native-a' },
    ]);
    const forked = await agent.forkSession('a');
    expect(forked.success).toBe(true);
    const target = store.getSessionMetadata(forked.newSessionId!)!;
    expect(target.forkFrom).toBeUndefined();
    expect(target.sdkSessionId).toBe(newNative);
    expect(state.sdkFork).toHaveBeenCalledWith(source.id, expect.objectContaining({ upToMessageId: 'native-a' }));
  });

  it('rewinds an unstarted legacy lazy branch using its real native source chain', async () => {
    const workspace = join(state.home, 'workspace');
    await mkdir(workspace);
    const source = await store.createSession(workspace, { runtime: 'builtin' });
    const { createSessionMetadata } = await import('../types/session');
    await mkdir(join(state.home, '.myagents'), { recursive: true });
    const branch = createSessionMetadata(workspace, {
      runtime: 'builtin',
      forkFrom: { sourceSessionId: source.id, messageUuid: 'native-a2' },
    });
    await store.publishForkSession(branch, [
      { id: 'u1', role: 'user', content: 'first', timestamp: 't', sdkUuid: 'native-u1' },
      { id: 'a1', role: 'assistant', content: 'first answer', timestamp: 't', sdkUuid: 'native-a1' },
      { id: 'u2', role: 'user', content: 'second', timestamp: 't', sdkUuid: 'native-u2' },
      { id: 'a2', role: 'assistant', content: 'second answer', timestamp: 't', sdkUuid: 'native-a2' },
    ], source.id);
    await agent.initializeAgent(workspace, null, branch.id, { preWarmDisabled: true });
    state.sdkRead.mockImplementation(async (id: string) => id === branch.id ? [] : [
      { type: 'user', uuid: 'native-u1' },
      { type: 'assistant', uuid: 'native-a1' },
      { type: 'user', uuid: 'native-u2' },
      { type: 'assistant', uuid: 'native-a2' },
    ]);

    expect(await agent.rewindSession('u2')).toMatchObject({ success: true });

    expect(agent.getMessages().map(message => message.id)).toEqual(['u1', 'a1']);
    expect(boundaryProbe).toHaveBeenCalledWith(expect.objectContaining({
      options: expect.objectContaining({ resume: source.id, resumeSessionAt: 'native-a1' }),
    }));
    expect(store.getSessionMetadata(branch.id)).toMatchObject({
      forkFrom: { sourceSessionId: source.id, messageUuid: 'native-a2' },
      sdkResumeSessionAt: 'native-a1',
    });
  });

it.each(['original', 'retained', 'removed'])('preserves local file restoration when later transcript persistence fails (fork point=%s)', async forkPoint => {
  const workspace = join(state.home, 'workspace');
  await mkdir(workspace);
  const metadata = await store.createSession(workspace, {
    runtime: 'builtin',
    ...(forkPoint === 'original' ? {} : { forkOrigin: { sessionId: 'parent', messageId: 'fork-point' } }),
  });
  if (forkPoint === 'retained') {
    const { cursor } = await store.loadSessionTranscript(metadata.id);
    expect(await store.appendSessionMessages(metadata.id, cursor, [
      { id: 'fork-point', role: 'assistant', content: 'inherited', timestamp: 't', sdkUuid: 'fork-assistant' },
    ])).toMatchObject({ ok: true });
  }
  await agent.initializeAgent(workspace, null, metadata.id, { preWarmDisabled: true });
  await agent.enqueueUserMessage('question', [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
  await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toBe('answer 1 full-only tail'));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  const user = agent.getMessages().find(row => row.role === 'user')!;
  state.sdkRead.mockResolvedValue([{ type: 'user', uuid: user.sdkInputUuid,
    message: { role: 'user', content: user.content } }]);
  expect(await store.getActiveSessionTranscript(metadata.id)!.writer.flush()).toBe(true);
  const persistence = await import('../builtin-session/transcript-persistence');
  vi.spyOn(persistence, 'truncateTranscriptPersistenceForRewind').mockRejectedValue(new Error('injected persistence failure'));
  state.rewindFiles.mockResolvedValue({ canRewind: true, filesChanged: ['synthetic-file'] });
  const response = await agent.rewindSession(user.id);
  expect(state.rewindFiles).toHaveBeenCalledWith(user.sdkInputUuid);
  expect(response.success).toBe(false);
  expect(response.fileRewindStatus).toBe('complete');
  expect(response.error).toContain('injected persistence failure');
});

it.each([false, true])('refuses an automatic receipt before retry can truncate history (worker update %s)', async updated => {
  const workspace = join(state.home, 'workspace');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, {runtime:'builtin'});
  await agent.initializeAgent(workspace, null, meta.id, {preWarmDisabled:true});
  const engine = (await import('../session-engine/builtin-adapter')).createBuiltinSessionEngine();
  const {renderSessionEventPrompt} = await import('../inbox/session-event');
  const {appendWorkspaceWorkersUpdate, WorkspaceWorkersCursor} = await import('../session-engine/workspace-workers-cursor');
  const event = renderSessionEventPrompt({type:'send.result', version:1, status:'ok', payload:'automatic receipt',
    eventId:'original-result', createdAt:'2026-12-17', targetSessionId:meta.id, sourceSessionId:'caller'});
  const input = await engine.enqueueInboxMessage({
    text:updated ? appendWorkspaceWorkersUpdate(event,new WorkspaceWorkersCursor(() => [],true).prepare(),true) : event,
    sessionId:meta.id, workspacePath:workspace,
    inboxMeta:{fromSessionId:'caller',fromLabel:'Caller',replyBack:false,
      originalMessageId:'event',originalSnippet:'result',historyScope:'deny'},
  });
  expect(input.error).toBeUndefined();
  await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toContain('answer 1'));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  expect(await store.getActiveSessionTranscript(meta.id)!.writer.flush()).toBe(true);
  const original = (await store.getSessionData(meta.id))!.messages;
  expect(original).toHaveLength(2);
  expect(await engine.retryUserMessage(original[0].id)).toMatchObject({success:false, status:409});
  expect((await store.getSessionData(meta.id))!.messages).toEqual(original);
  expect(state.rewindFiles).not.toHaveBeenCalled();
});

it('retains Task authority only on the task input and its desktop retry', async () => {
  const workspace = join(state.home, 'workspace');
  await mkdir(workspace);
  const { id: sessionId } = await store.createSession(workspace, { runtime: 'builtin' });
  await agent.initializeAgent(workspace, null, sessionId, { preWarmDisabled: true });
  const engine = (await import('../session-engine/builtin-adapter')).createBuiltinSessionEngine();
  const scope = 'peer:' + 'a'.repeat(64);
  const observed: string[][] = [];
  const executions: ReturnType<typeof engine.getBrowserExecution>[] = [];
  state.beforeResult.mockImplementation(() => {
    observed.push(engine.getHistoryRestrictions());
    executions.push(engine.getBrowserExecution());
  });
  const prompt = '<system-reminder>\n<CRON_TASK>task</CRON_TASK>\n</system-reminder>\nquestion';
  expect(await engine.runInjectedTurn({
    prompt, sessionId, workspacePath: workspace, turnOwner: { kind: 'task', id: 't' },
    scenario: { type: 'cron', taskId: 't', intervalMinutes: 15, aiCanExit: false },
    beforeDispatch: async () => ({ accepted: true, historyScope: scope }),
    assistantChannelDelivery: 'caller-owned', timeoutMs: 2_000, pollMs: 10,
  })).toMatchObject({ success: true });
  const task = (await store.getSessionData(sessionId))!.messages[0];
  expect(task.metadata?.historyScope).toBe(scope);
  expect(await engine.retryUserMessage(task.id)).toMatchObject({ success: true, retryQueued: true });
  await vi.waitFor(() => expect(observed).toEqual([[scope], [scope]]));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  await engine.sendDesktopMessage({ text: 'later', sessionId, workspacePath: workspace, scenario: { type: 'desktop' } });
  await vi.waitFor(() => expect(observed).toEqual([[scope], [scope], []]));
  expect(executions[0]?.root).toMatch(/^[0-9a-f]{64}$/);
  expect(task.metadata?.browserExecutionRoot).toBe(executions[0]?.root);
  expect(executions[1]?.turnId).not.toBe(executions[0]?.turnId);
  expect(executions[1]?.root).toBe(executions[0]?.root);
  expect(executions[2]?.root).not.toBe(executions[0]?.root);
  expect(store.getSessionMetadata(sessionId)?.historyScope).toBeUndefined();
});

it.each([false, true])('keeps a chat delegation restricted across desktop retry (worker update %s)', async updated => {
  const workspace = join(state.home, 'workspace');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, {runtime:'builtin'});
  await agent.initializeAgent(workspace, null, meta.id, {preWarmDisabled:true});
  const engine = (await import('../session-engine/builtin-adapter')).createBuiltinSessionEngine();
  const scope = 'peer:' + 'a'.repeat(64);
  const observed: string[][] = [];
  state.beforeResult.mockImplementation(() => { observed.push(engine.getHistoryRestrictions()); });
  const {renderSessionEventPrompt} = await import('../inbox/session-event');
  const {appendWorkspaceWorkersUpdate, WorkspaceWorkersCursor} = await import('../session-engine/workspace-workers-cursor');
  const {projectSessionTextMessage} = await import('../session-text-projection');
  const event = renderSessionEventPrompt({ type:'send.request',version:1,sourceNotification:'auto',
    eventId:'original-event',createdAt:'2026-12-17',targetSessionId:meta.id,sourceSessionId:'caller',
    payload:'delegated request' });
  const input = await engine.enqueueInboxMessage({
    text:updated ? appendWorkspaceWorkersUpdate(event,new WorkspaceWorkersCursor(() => [],true).prepare(),true) : event,
    sessionId:meta.id, workspacePath:workspace,
    inboxMeta:{fromSessionId:'caller',fromLabel:'Caller',replyBack:false,
      originalMessageId:'event',originalSnippet:'request',historyScope:scope},
  });
  expect(input.error).toBeUndefined();
  await vi.waitFor(() => expect(observed).toEqual([[scope]]));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  expect(await store.getActiveSessionTranscript(meta.id)!.writer.flush()).toBe(true);
  const original = (await store.getSessionData(meta.id))!.messages[0];
  expect(original.metadata?.historyScope).toEqual(scope);
  expect(await engine.retryUserMessage(original.id)).toMatchObject({ success:true, retryQueued:true });
  await vi.waitFor(() => expect(observed).toEqual([[scope],[scope]]));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  const replay = (await store.getSessionData(meta.id))!.messages[0];
  expect(replay.metadata?.historyScope).toEqual(scope);
  expect(replay.content).toContain('source_notification="none"');
  expect(replay.content).not.toContain('original-event');
  expect(projectSessionTextMessage(replay)?.content).toBe('delegated request');
  expect((await store.getSessionData(meta.id))!.historyScope).toBeUndefined();
});

it.each(['v1', 'v2'])('retries %s through the backend mutation owner and ordinary send admission', async format => {
  const workspace = join(state.home, 'workspace');
  await mkdir(workspace);
  const meta = format === 'v2' ? await store.createSession(workspace, { runtime: 'builtin' })
    : { id: randomUUID(), agentDir: workspace, title: 'legacy', createdAt: 't', lastActiveAt: 't', runtime: 'builtin' as const };
  if (format === 'v1') await insertLegacyRow(meta);
  state.failProductIo = format === 'v1';
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
  state.failProductIo = false;
  const engine = (await import('../session-engine/builtin-adapter')).createBuiltinSessionEngine();
  const sent = await engine.sendDesktopMessage({ sessionId: meta.id, workspacePath: workspace, scenario: { type: 'desktop' }, text: 'original question' });
  expect(sent.success).toBe(true);
  await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toContain('answer 1'));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  const original = agent.getMessages().slice();
  const user = original[0];
  expect(await engine.retryUserMessage(user.id)).toMatchObject({ success: true, retryQueued: true, conversationCommitted: true });
  if (format === 'v1') expect(state.events).toContainEqual(['chat:messages-retracted', {
    messageIds: original.map(message => message.id), retractedStreamingTail: true,
  }]);
  await vi.waitFor(() => {
    expect(agent.getMessages()).toHaveLength(2);
    expect(agent.getMessages()[0].id).not.toBe(user.id);
    expect(agent.getMessages()[0].content).toBe('original question');
    expect(agent.isSessionBusy()).toBe(false);
  });
});

async function prepareRejectedRewind() {
  const workspace = join(state.home, 'workspace');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  const snapshot = await store.loadSessionTranscript(meta.id);
  const rows = ['u1', 'a1', 'u2', 'a2', 'u3', 'a3'].map(id => ({
    id, role: id.startsWith('u') ? 'user' as const : 'assistant' as const,
    timestamp: 't', content: id, sdkUuid: 'native-' + id,
  }));
  expect(await store.appendSessionMessages(meta.id, snapshot.cursor, rows)).toMatchObject({ ok: true });
  state.sdkRead.mockResolvedValue(rows.filter(row => row.id !== 'a2').map(row => ({
    type: row.role, uuid: row.sdkUuid, message: { role: row.role, content: row.content },
  })));
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: false });
  expect(await agent.rewindSession('u3')).toMatchObject({ success: true });
  state.rejectedResumeAt = 'native-a2';
  return meta.id;
}

it('stops pre-warming a rejected explicit rewind without changing the previous turn', async () => {
  const id = await prepareRejectedRewind();
  const { lifecycleState } = await import('../builtin-session/lifecycle');
  await vi.waitFor(() => expect(state.events.some(([name]) => name === 'chat:agent-error')).toBe(true), { timeout: 3000 });
  await vi.waitFor(() => expect(lifecycleState.processing).toBe(false));
  agent.setMcpServers([]);
  expect(lifecycleState.preWarmTimer).toBeNull();
  expect(agent.getMessages().map(row => row.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
  expect(store.getSessionMetadata(id)?.sdkResumeSessionAt).toBe('native-a2');
  expect(state.query).toHaveBeenCalledTimes(1);
  expect(agent.isSessionBusy()).toBe(false);
});

it.each(['turn', 'realtime'] as const)('settles promoted and queued %s inputs once on explicit rewind rejection', async mode => {
  const id = await prepareRejectedRewind();
  const rejected = Promise.withResolvers<void>();
  const mcp = Promise.withResolvers<never[]>();
  state.independentInputPump = true;
  state.beforeFrame.mockImplementationOnce(() => rejected.promise);
  state.query.mockImplementation(args => ({ ...fakeQuery(args), mcpServerStatus: () => mcp.promise }));
  agent.setMcpServers([{ id: 'testserver', name: 'testserver', type: 'http', url: 'http://127.0.0.1:1/mcp', isBuiltin: false }]);
  const send = (text: string, onTerminal = vi.fn()) => agent.enqueueUserMessage(text,
    text === 'second' ? [{ id: 'pic', name: 'sample.png', mimeType: 'image/png', data: 'AQID' }] : [],
    undefined, undefined, undefined,
    undefined, { source: 'desktop', clientRequestId: text }, undefined, undefined, undefined, undefined, {
      fromDesktopChatSend: true, queueResponseModeOverride: mode, channelDelivery: NO_CHANNEL_DELIVERY, onTerminal,
    });
  const firstTerminal = vi.fn();
  const secondTerminal = vi.fn();
  const first = await send('first', firstTerminal);
  const { getPromotedSourceItem } = await import('../builtin-session/queue');
  await vi.waitFor(() => expect(getPromotedSourceItem()?.id).toBe(first.queueId));
  const second = await send('second', secondTerminal);
  expect(second.queued).toBe(true);
  rejected.resolve();
  await vi.waitFor(() => expect(state.events.some(([name]) => name === 'chat:message-error')).toBe(true));
  mcp.resolve([]);
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  expect(agent.getQueueStatus()).toEqual([]);
  expect(state.sdkInputs).toHaveLength(0);
  expect(state.query).toHaveBeenCalledTimes(1);
  for (const terminal of [firstTerminal, secondTerminal]) {
    expect(terminal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'error' }));
  }
  const cancellations = state.events.filter(([name]) => name === 'queue:cancelled').map(([, data]) => data);
  expect(cancellations).toHaveLength(2);
  expect(cancellations).toContainEqual({ queueId: first.queueId });
  expect(cancellations).toContainEqual(expect.objectContaining({
    queueId: second.queueId, sessionId: id, clientRequestId: 'second',
    failedUserMessage: expect.objectContaining({
      content: 'second', metadata: { source: 'desktop', clientRequestId: 'second' },
      attachments: [expect.objectContaining({ id: 'pic', name: 'sample.png', relativePath: expect.any(String) })],
    }),
  }));
  expect(agent.getMessages().map(row => row.content)).toEqual(['u1', 'a1', 'u2', 'a2', 'first']);
  expect(await send('blocked')).toMatchObject({ queued: false, error: expect.stringContaining('恢复点') });
  expect(await agent.rewindSession(agent.getMessages().at(-1)!.id)).toMatchObject({ success: false });
  expect(store.getSessionMetadata(id)?.sdkResumeSessionAt).toBe('native-a2');
  agent.setMcpServers([]);
  expect(await agent.rewindSession('u2')).toMatchObject({ success: true });
  await send('new branch');
  await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toContain('answer 1'));
  expect(state.query.mock.calls.at(-1)?.[0].options.resumeSessionAt).toBe('native-a1');
});

it('reports the rejected branch to the admitted Inbox request once', async () => {
  const sessionId = await prepareRejectedRewind();
  const delivery = vi.spyOn(await import('../inbox/watch-deliver'), 'deliverSessionWatchEvents').mockResolvedValue(undefined);
  state.independentInputPump = true;
  state.beforeFrame.mockImplementationOnce(() => vi.waitFor(() => expect(state.sdkInputs).toHaveLength(1)));
  await agent.enqueueUserMessage('inbox', [], undefined, undefined, undefined, undefined,
    undefined, undefined, {
      fromSessionId: 'sender', fromLabel: 'sender', originalMessageId: 'receipt', originalSnippet: 'inbox', replyBack: true,
    }, undefined, undefined, { inputSource: 'inbox', channelDelivery: NO_CHANNEL_DELIVERY });
  await vi.waitFor(() => expect(delivery).toHaveBeenCalledWith(sessionId, expect.objectContaining({
    terminalStatus: 'error', requestEventIds: ['receipt'], error: expect.objectContaining({ code: 'turn_failed' }),
  }), [expect.objectContaining({ originalMessageId: 'receipt' })]));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  expect(state.query).toHaveBeenCalledTimes(1);
  expect(delivery).toHaveBeenCalledOnce();
});

it.each([
  { skill: false, rewindAgain: false },
  { skill: true, rewindAgain: false },
  { skill: false, rewindAgain: true },
  { skill: true, rewindAgain: true },
])('rolls back a claimed guard before publishing explicit rewind failure (skill=$skill, rewindAgain=$rewindAgain)', async ({ skill, rewindAgain }) => {
  await prepareRejectedRewind();
  state.independentInputPump = true;
  const { transcriptState } = await import('../builtin-session/transcript');
  const claim = store.claimPreparedSessionForTurnAdmission;
  const entered = Promise.withResolvers<void>();
  vi.spyOn(store, 'claimPreparedSessionForTurnAdmission').mockImplementationOnce(async (...args) => {
    entered.resolve();
    await vi.waitFor(() => expect(transcriptState.rejectedResumeAt).toBe('native-a2'));
    return claim(...args);
  });
  state.beforeFrame.mockImplementationOnce(() => entered.promise);
  const order: string[] = [];
  const rollback = Promise.withResolvers<void>();
  const preceding = Object.assign(async () => ({ accepted: true }), {
    cancel: vi.fn(async () => { await rollback.promise; order.push('rollback'); }),
  });
  const { createScheduledDispatchGuard } = await import('../session-engine/scheduled-turn-preparation');
  const { TASK_ALIGNMENT_SKILL_REQUIREMENT } = await import('../../shared/systemSkills');
  const beforeDispatch = createScheduledDispatchGuard({
    preceding, requiredSystemSkill: skill ? TASK_ALIGNMENT_SKILL_REQUIREMENT : undefined,
    requireNativeSystemSkill: async () => {},
  });
  const turn = await agent.enqueueUserMessage('guarded', [], undefined, undefined, undefined, undefined,
    undefined, rewindAgain ? 'guarded-request' : undefined, undefined, undefined, undefined, {
      channelDelivery: NO_CHANNEL_DELIVERY, beforeDispatch,
      onTerminal: outcome => { order.push(outcome.status); },
    });
  await vi.waitFor(() => expect(preceding.cancel).toHaveBeenCalledOnce());
  const { getPromotedSourceItem } = await import('../builtin-session/queue');
  await vi.waitFor(() => expect(getPromotedSourceItem()).toBeNull());
  const { snapshotLifecycle } = await import('../builtin-session/lifecycle');
  const pendingCleanup = snapshotLifecycle().abortCleanupInFlight;
  const rewind = rewindAgain ? agent.rewindSession('u2') : undefined;
  try {
    if (rewind) {
      await vi.waitFor(() => expect(snapshotLifecycle().abortRequested).toBe(true));
      expect(await agent.cancelQueueItem(turn.queueId!)).toMatchObject({ status: 'unavailable' });
      expect(await agent.cancelImRequest('guarded-request')).toMatchObject({ aborted: false });
      expect(await agent.interruptCurrentResponse()).toBe(false);
      expect(await agent.forceExecuteQueueItem(turn.queueId!)).toBe(false);
    }
    expect(order).toEqual([]);
  } finally {
    rollback.resolve();
  }
  if (rewind) await expect(rewind).resolves.toMatchObject({ success: true });
  await expect(turn.dispatchAcceptance).resolves.toMatchObject({ accepted: false, error: expect.stringContaining('恢复点') });
  expect(preceding.cancel).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(order).toEqual(['rollback', 'error']));
  expect(pendingCleanup).toBe(true);
  expect(snapshotLifecycle().abortCleanupInFlight).toBe(false);
  expect(state.sdkInputs).toHaveLength(0);
  expect(agent.isSessionBusy()).toBe(false);
});

it.each([false, true])('honors a rejected explicit fork point without retrying the full source (steer=%s)', async steer => {
  const workspace = join(state.home, 'workspace');
  await mkdir(workspace);
  const source = await store.createSession(workspace, { runtime: 'builtin' });
  const { createSessionMetadata } = await import('../types/session');
  await mkdir(join(state.home, '.myagents'), { recursive: true });
  const forkFrom = { sourceSessionId: source.id, messageUuid: 'native-a' };
  const branch = createSessionMetadata(workspace, { runtime: 'builtin', forkFrom });
  await store.publishForkSession(branch, [
    { id: 'u', role: 'user', content: 'question', timestamp: 't', sdkUuid: 'native-u' },
    { id: 'a', role: 'assistant', content: 'answer', timestamp: 't', sdkUuid: 'native-a' },
  ], source.id);
  state.sdkRead.mockImplementation(async id => id === branch.id ? [] : [
    { type: 'user', uuid: 'native-u' }, { type: 'assistant', uuid: 'native-a' },
  ]);
  state.rejectedResumeAt = 'native-a';
  if (steer) {
    // Like SDK streamInput, read both user messages before emitting a result.
    state.query.mockImplementation(args => {
      const query = fakeQuery(args);
      const input = args.prompt[Symbol.asyncIterator]();
      state.beforeFrame.mockImplementationOnce(async () => {
        for (let i = 0; i < 2; i++) state.sdkInputs.push((await input.next()).value);
      });
      return query;
    });
  }
  await agent.initializeAgent(workspace, null, branch.id, { preWarmDisabled: false });
  const terminal = vi.fn();
  await agent.enqueueUserMessage('on branch', [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY, onTerminal: terminal });
  const followup = vi.fn();
  if (steer) {
    await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(1));
    const result = await agent.enqueueUserMessage('follow-up', [{ id: 'pic', name: 'test.png', mimeType: 'image/png', data: 'AQID' }],
      undefined, undefined, undefined, undefined, { source: 'desktop', clientRequestId: 'steer' },
      undefined, undefined, undefined, undefined, {
        channelDelivery: NO_CHANNEL_DELIVERY, fromDesktopChatSend: true, queueResponseModeOverride: 'realtime', onTerminal: followup,
      });
    expect(result.queued).toBe(true);
  }
  await vi.waitFor(() => expect(state.events.some(([name]) => name === 'chat:message-error')).toBe(true));
  await vi.waitFor(() => expect(agent.isSessionActive()).toBe(false));
  expect(state.query).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    options: expect.objectContaining({ resume: source.id, resumeSessionAt: 'native-a', forkSession: true }),
  }));
  expect(store.getSessionMetadata(branch.id)?.forkFrom).toMatchObject(forkFrom);
  expect((await import('../builtin-session/lifecycle')).getPreWarmTimer()).toBeNull();
  if (steer) {
    expect(state.sdkInputs).toHaveLength(2);
    expect(state.events.filter(([name]) => name === 'queue:cancelled')).toEqual([
      ['queue:cancelled', expect.objectContaining({
        clientRequestId: 'steer', failedUserMessage: expect.objectContaining({
          content: 'follow-up', attachments: [expect.objectContaining({ id: 'pic', relativePath: expect.any(String) })],
        }),
      })],
    ]);
    await vi.waitFor(() => expect(terminal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'error' })));
    expect(followup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'error' }));
  }
});

async function rewoundConversation() {
  const workspace = join(state.home, 'workspace');
  await mkdir(workspace);
  const { id } = await store.createSession(workspace, { runtime: 'builtin' });
  const { cursor } = await store.loadSessionTranscript(id);
  await store.appendSessionMessages(id, cursor, [
    { id: '0', role: 'user', content: 'base', timestamp: 't', sdkUuid: 'u0' },
    { id: '1', role: 'assistant', content: 'original', timestamp: 't', sdkUuid: 'A' },
    { id: '2', role: 'user', content: 'discard', timestamp: 't', sdkUuid: 'u2' },
  ]);
  const native: { type: string; uuid: string; message: { content: unknown } }[] = [
    { type: 'user', uuid: 'u0', message: { content: 'base' } },
    { type: 'assistant', uuid: 'A', message: { content: 'original' } },
  ];
  state.sdkRead.mockResolvedValue(native);
  const open = () => agent.initializeAgent(workspace, null, id, { preWarmDisabled: true });
  await open();
  const engine = (await import('../session-engine/builtin-adapter')).createBuiltinSessionEngine();
  const send = (text: string) => engine.sendDesktopMessage({
    text, images: [], sessionId: id, workspacePath: workspace, scenario: { type: 'desktop' },
  });
  expect(await engine.rewindToUserMessage('2')).toMatchObject({ success: true });
  return { id, engine, open, send, native };
}

it('retires the rewound query when stopped during the provider retry delay', async () => {
  const { id, send, native } = await rewoundConversation();
  state.resultMode = 'rate-limit-once';
  await send('try once');
  await vi.waitFor(() => expect(state.events.some(([name]) => name === 'chat:api-retry')).toBe(true));
  const input = (state.sdkInputs[0] as { uuid: string }).uuid;
  native.push(
    { type: 'user', uuid: input, message: { content: 'try once' } },
    { type: 'assistant', uuid: 'rate-limit', message: { content: rateLimitText } },
  );
  expect(await agent.interruptCurrentResponse()).toBe(true);
  await send('continue');
  await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(2));
  await vi.waitFor(() => expect(store.getSessionMetadata(id)?.sdkResumeSessionAt).toBeUndefined());
  expect(state.query.mock.calls.at(-1)?.[0].options.resumeSessionAt).toBe(input);
  expect(agent.getMessages().filter(m => m.role === 'user').map(m => m.content)).toEqual(['base', 'try once', 'continue']);
});

async function stoppedReplacement(hiddenRetry = false) {
  const { id, engine, open, send, native } = await rewoundConversation();
  const stop = () => state.beforeResult.mockImplementationOnce(result => {
    Object.assign(result, { is_error: true, subtype: 'error_during_execution', terminal_reason: 'aborted_streaming' });
  });
  if (hiddenRetry) {
    const policy = await import('../session-core/turn-result-policy');
    const decide = policy.decideTransientProviderTextRetry;
    vi.spyOn(policy, 'decideTransientProviderTextRetry').mockImplementation(input =>
      decide({ ...input, retryDelaysMs: [1] }));
    state.resultMode = 'rate-limit-once';
    state.beforeResult.mockImplementationOnce(() => {});
  }
  stop();
  await send('use tool');
  await vi.waitFor(() => expect(agent.getBuiltinSessionCompletionTerminal()?.status).toBe('stopped'));
  const [, , first, assistant] = agent.getMessages();
  expect(assistant.sdkUuid).toBe(hiddenRetry ? 'tail-frame-2' : 'tail-frame-1');
  native.push(
    { type: 'user', uuid: first.sdkInputUuid!, message: { content: 'use tool' } },
    ...(hiddenRetry ? [
      { type: 'assistant', uuid: 'rate-limit', message: { content: rateLimitText } },
      { type: 'user', uuid: (state.sdkInputs[1] as { uuid: string }).uuid, message: { content: 'use tool' } },
    ] : []),
    { type: 'assistant', uuid: assistant.sdkUuid!, message: { content: [{ type: 'tool_use', id: 'read' }] } },
    { type: 'user', uuid: 'read-result', message: { content: [{ type: 'tool_result', tool_use_id: 'read' }] } },
  );
  expect(store.getSessionMetadata(id)?.sdkResumeSessionAt).toBe('A');
  return { id, engine, open, send, stop, native, assistant };
}

it.each([false, true])('continues a stopped replacement after a hidden retry (cold=%s)', async cold => {
  const { id, send, open } = await stoppedReplacement(true);
  if (cold) {
    await agent.resetSession();
    await open();
  }
  await send('continue');
  await vi.waitFor(() => expect(store.getSessionMetadata(id)?.sdkResumeSessionAt).toBeUndefined());
  expect(state.query.mock.calls.at(-1)?.[0].options.resumeSessionAt).toBe('read-result');
  expect(agent.getMessages().filter(m => m.role === 'user').map(m => m.content)).toEqual(['base', 'use tool', 'continue']);
});

it.each(['rewind', 'retry'])('keeps the stopped replacement branch across another stop and %s', async operation => {
  const { id, engine, open, send, stop, native, assistant } = await stoppedReplacement();
  if (operation === 'rewind') {
    await agent.resetSession();
    await open();
  }
  // The second stop happens before any assistant event reaches the adapter.
  state.query.mockImplementationOnce(args => {
    const query = fakeQuery(args);
    const next = query.next.bind(query);
    query.next = async () => {
      let event = await next();
      while (!event.done && (event.value as { type: string }).type !== 'result') event = await next();
      return event;
    };
    return query;
  });
  stop();
  await send('next');
  await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(2));
  await vi.waitFor(() => expect(agent.getBuiltinSessionCompletionTerminal()?.status).toBe('stopped'));
  expect(state.query.mock.calls.at(-1)?.[0].options).toMatchObject({ resume: id, resumeSessionAt: 'read-result' });
  const second = agent.getMessages().at(-1)!;
  expect(second.role).toBe('user');
  native.push({ type: 'user', uuid: second.sdkInputUuid!, message: { content: 'next' } });
  if (operation === 'rewind') {
    expect(await engine.rewindToUserMessage(second.id)).toMatchObject({ success: true });
    expect(store.getSessionMetadata(id)?.sdkResumeSessionAt).toBe('read-result');
    expect(agent.getMessages().at(-1)?.sdkUuid).toBe(assistant.sdkUuid);
    await send('edit');
  } else {
    expect(await engine.retryUserMessage(second.id)).toMatchObject({ success: true, retryQueued: true });
  }
  expect(boundaryProbe.mock.calls.at(-1)?.[0].options).toMatchObject({ resumeSessionAt: 'read-result', persistSession: false });
  await vi.waitFor(() => expect(store.getSessionMetadata(id)?.sdkResumeSessionAt).toBeUndefined());
  expect(state.query.mock.calls.at(-1)?.[0].options.resumeSessionAt).toBe('read-result');
  expect(state.sdkInputs).toHaveLength(3);
  expect(agent.getMessages().filter(m => m.role === 'user').map(m => m.content))
    .toEqual(['base', 'use tool', operation === 'rewind' ? 'edit' : 'next']);
});

it.each([false, true])('retains the verified stop when the next provider call fails (cold=%s)', async cold => {
  const { id, send, open } = await stoppedReplacement();
  state.resultMode = 'error';
  await send('fails');
  await vi.waitFor(() => expect(agent.getBuiltinSessionCompletionTerminal()?.status).toBe('error'));
  expect(store.getSessionMetadata(id)?.sdkResumeSessionAt).toBe('read-result');
  if (cold) {
    await agent.resetSession();
    await open();
  }
  state.resultMode = 'success';
  await send('continue');
  await vi.waitFor(() => expect(store.getSessionMetadata(id)?.sdkResumeSessionAt).toBeUndefined());
  expect(state.query.mock.calls.map(([args]) => args.options.resumeSessionAt)).toEqual(['A', 'read-result', 'read-result']);
  expect(state.sdkInputs).toHaveLength(3);
});

it('keeps a stopped tool result inferred on cold load eligible for zero-turn recovery', async () => {
  const { id, send, open } = await stoppedReplacement();
  await agent.resetSession();
  await store.updateSessionMetadata(id, { sdkResumeSessionAt: undefined });
  await open();
  state.rejectedResumeAt = 'read-result';
  await send('continue once');
  await vi.waitFor(() => expect(agent.getBuiltinSessionCompletionTerminal()?.status).toBe('complete'));
  expect(state.query.mock.calls.map(([args]) => args.options.resumeSessionAt)).toEqual(['A', 'read-result', undefined]);
  expect(state.sdkInputs).toHaveLength(2);
  expect(agent.getMessages().filter(m => m.content === 'continue once')).toHaveLength(1);
});

it.each(['refused', 'cold', 'empty', 'read-error', 'bound-user'])('rechecks an unverified stopped branch before the next send (%s)', async failure => {
  const { id, send, open, assistant, native } = await stoppedReplacement();
  if (failure === 'bound-user') {
    const writer = store.getActiveSessionTranscript(id)!.writer;
    const input = agent.getMessages().at(-2)!;
    writer.observe({ kind: 'messages-remove', messageIds: [assistant.id] });
    writer.observe({ kind: 'message-update', messageId: input.id, details: { sdkUuid: input.sdkInputUuid } });
    native.splice(3);
  }
  if (failure === 'empty' || failure === 'bound-user') state.sdkRead.mockResolvedValueOnce([]);
  else if (failure === 'read-error') state.sdkRead.mockRejectedValueOnce(new Error('unreadable history'));
  else boundaryProbe.mockImplementationOnce(() => ({
    initializationResult: async () => ({}), close: vi.fn(),
    async *[Symbol.asyncIterator]() { yield { type: 'result', is_error: true }; },
  }));
  await send('do not guess');
  await vi.waitFor(() => expect(state.events.some(([name]) => name === 'chat:message-error')).toBe(true));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  expect(store.getSessionMetadata(id)?.sdkResumeSessionAt).toBe('A');
  expect(state.sdkInputs).toHaveLength(1);
  expect(agent.getMessages().filter(m => m.content === 'do not guess')).toHaveLength(1);
  if (failure === 'cold') {
    await agent.resetSession();
    await open();
  }
  await send('continue once');
  await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(2));
  expect(state.query.mock.calls.at(-1)?.[0].options.resumeSessionAt).toBe(native.at(-1)!.uuid);
  const [failed, next] = agent.getMessages().filter(m => m.role === 'user').slice(-2);
  expect(state.sdkInputs.at(-1)).toMatchObject({ uuid: next.sdkInputUuid });
  expect(next.turnId).not.toBe(failed.turnId);
});

it('preserves a stopped branch if the successor is cancelled during its native probe', async () => {
  const { id, send } = await stoppedReplacement();
  const gate = Promise.withResolvers<void>();
  releaseWrite = gate.resolve;
  boundaryProbe.mockImplementationOnce(() => ({
    initializationResult: () => gate.promise, close: vi.fn(), async *[Symbol.asyncIterator]() {},
  }));
  await send('cancel before dispatch');
  await vi.waitFor(() => expect(boundaryProbe).toHaveBeenCalledTimes(2));
  expect(await agent.interruptCurrentResponse()).toBe(true);
  gate.resolve();
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  expect(store.getSessionMetadata(id)?.sdkResumeSessionAt).toBe('A');
  (await import('../builtin-session/lifecycle')).setPreWarmDisabled(false);
  await send('continue once');
  await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(2), { timeout: 3_000 });
  expect(state.query.mock.calls.at(-1)?.[0].options.resumeSessionAt).toBe('read-result');
  const [cancelled, next] = agent.getMessages().filter(m => m.role === 'user').slice(-2);
  expect(next.turnId).not.toBe(cancelled.turnId);
});

it('keeps immediate send out of a stopped Query until its input has retired', async () => {
  const exit = Promise.withResolvers<void>();
  state.queryExitGate = exit.promise;
  releaseWrite = exit.resolve;
  state.throwAfterInputEnd = true;
  const { send } = await stoppedReplacement();
  await vi.waitFor(() => expect(state.queryInputEnded).toBe(1));
  const pending = send('immediate');
  await new Promise(resolve => setImmediate(resolve));
  expect(agent.getMessages().some(m => m.content === 'immediate')).toBe(false);
  exit.resolve();
  await pending;
  state.throwAfterInputEnd = false;
  await vi.waitFor(() => expect(agent.getBuiltinSessionCompletionTerminal()?.status).toBe('complete'));
  expect(state.query.mock.calls.at(-1)?.[0].options.resumeSessionAt).toBe('read-result');
  expect(state.sdkInputs).toHaveLength(2);
  expect(state.events.some(([event]) => event === 'chat:message-error')).toBe(false);
});

it('retains an exact rewind boundary across rejection and cold reopen', async () => {
  const workspace = join(state.home, 'workspace');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  state.queuedFollowup = true;
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
  await agent.enqueueUserMessage('original', [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
  await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toBe('answer 2 full-only tail'));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  const target = agent.getMessages()[2].id;
  state.queuedFollowup = false;
  expect(await agent.rewindSession(target)).toMatchObject({ success: true });
  expect(await store.getActiveSessionTranscript(meta.id)!.writer.flushForMutation()).toBe(true);
  expect(store.getSessionMetadata(meta.id)?.sdkResumeSessionAt).toBe('tail-frame-1');
  await agent.resetSession();
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
  state.query.mockImplementation(() => { throw new Error('No message found with message.uuid of: tail-frame-1'); });
  await agent.enqueueUserMessage('after reopen', [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
  await vi.waitFor(() => expect(state.query.mock.calls.at(-1)?.[0].options.resumeSessionAt).toBe('tail-frame-1'));
  await vi.waitFor(() => expect(state.events.some(([name]) => name === 'chat:message-error')).toBe(true));
  expect(agent.getMessages().some(message => message.role === 'user' && message.content === 'after reopen')).toBe(true);
  expect(store.getSessionMetadata(meta.id)?.sdkResumeSessionAt).toBe('tail-frame-1');
  expect(state.query.mock.calls.at(-1)?.[0].options.resume).toBe(meta.id);
  expect(agent.isSessionBusy()).toBe(false);
});

it.each([
  ['v1', 'result', false], ['v2', 'result', false], ['v1', 'throw', false], ['v2', 'throw', false],
  ['v1', 'result', true], ['v2', 'throw', true], ['v2', 'mcp', true], ['v2', 'guard', true],
] as const)('recovers a rejected derived reload anchor for %s (%s, no-pre-warm=%s) without repeating the user turn', async (format, failure, noPreWarm) => {
  const workspace = join(state.home, 'workspace');
  await mkdir(workspace);
  const id = randomUUID();
  if (format === 'v2') await store.createSession(workspace, { runtime: 'builtin', id });
  else await insertLegacyRow({ id, agentDir: workspace, title: 'legacy', createdAt: 't', lastActiveAt: 't', runtime: 'builtin', sdkSessionId: id });
  const snapshot = await store.loadSessionTranscript(id);
  expect(await store.appendSessionMessages(id, snapshot.cursor, [
    { id: 'u1', role: 'user', content: 'prior', timestamp: 't', sdkUuid: 'native-user' },
    { id: 'a1', role: 'assistant', content: 'prior answer', timestamp: 't', sdkUuid: 'native-tail' },
  ])).toMatchObject({ ok: true });
  state.sdkRead.mockResolvedValue([{ type: 'user', uuid: 'native-user' }, { type: 'assistant', uuid: 'native-tail' }]);
  const onTerminal = vi.fn();
  const beforeDispatch = vi.fn(async () => ({ accepted: true }));
  if (failure === 'guard') {
    state.rejectedResumeAt = 'native-tail';
    state.independentInputPump = true;
    const { lifecycleState } = await import('../builtin-session/lifecycle');
    state.beforeFrame.mockImplementationOnce(() => vi.waitFor(() => expect(beforeDispatch).toHaveBeenCalled()));
    beforeDispatch.mockImplementationOnce(async () => {
      await vi.waitFor(() => expect(lifecycleState.abortRequested).toBe(true));
      return { accepted: true };
    });
  } else if (failure === 'mcp') {
    state.rejectedResumeAt = 'native-tail';
    state.independentInputPump = true;
    const pending = Promise.withResolvers<never[]>();
    const probing = vi.fn(() => pending.promise);
    state.beforeFrame.mockImplementationOnce(() => vi.waitFor(() => expect(probing).toHaveBeenCalled()));
    state.query.mockImplementation(args => ({
      ...fakeQuery(args), mcpServerStatus: args.options.resumeSessionAt ? probing
        : async () => [{ name: 'testserver', status: 'connected' }],
    }));
  } else if (failure === 'result') state.rejectedResumeAt = 'native-tail';
  else state.query.mockImplementation((args: Parameters<typeof fakeQuery>[0]) => {
    if (args.options.resumeSessionAt === 'native-tail') {
      throw new Error('No message found with message.uuid of: native-tail');
    }
    return fakeQuery(args);
  });
  await agent.initializeAgent(workspace, null, id, { preWarmDisabled: true });
  if (!noPreWarm) (await import('../builtin-session/lifecycle')).setPreWarmDisabled(false);

  if (failure === 'mcp') {
    agent.setMcpServers([{ id: 'testserver', name: 'testserver', type: 'http', url: 'http://127.0.0.1:1/mcp', isBuiltin: false }]);
  }
  const turn = await agent.enqueueUserMessage('continue once', [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, {
      channelDelivery: NO_CHANNEL_DELIVERY,
      ...(failure === 'guard' && { beforeDispatch, onTerminal }),
    });

  await vi.waitFor(() => expect(state.query.mock.calls.some(([args]) =>
    args.options.resume === id && args.options.resumeSessionAt === undefined)).toBe(true));
  await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toContain('answer 1'));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  expect(state.query.mock.calls[0][0].options.resumeSessionAt).toBe('native-tail');
  expect(state.sdkInputs).toHaveLength(1);
  if (failure === 'guard') {
    await expect(turn.dispatchAcceptance).resolves.toMatchObject({ accepted: true });
    await vi.waitFor(() => expect(onTerminal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'complete' })));
  }
  expect(agent.getMessages().filter(message => message.role === 'user' && message.content === 'continue once')).toHaveLength(1);
  expect(state.events.some(([name]) => name === 'chat:message-error')).toBe(false);
  expect(store.getSessionMetadata(id)?.sdkResumeSessionAt).toBeUndefined();
});

it('pre-warm retries a rejected inferred anchor against the native head', async () => {
  const workspace = join(state.home, 'workspace');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  const snapshot = await store.loadSessionTranscript(meta.id);
  expect(await store.appendSessionMessages(meta.id, snapshot.cursor, [
    { id: 'u1', role: 'user', content: 'prior', timestamp: 't', sdkUuid: 'native-user' },
    { id: 'a1', role: 'assistant', content: 'prior answer', timestamp: 't', sdkUuid: 'native-tail' },
  ])).toMatchObject({ ok: true });
  state.sdkRead.mockResolvedValue([{ type: 'user', uuid: 'native-user' }, { type: 'assistant', uuid: 'native-tail' }]);
  state.rejectedResumeAt = 'native-tail';

  await agent.initializeAgent(workspace, null, meta.id);
  agent.setMcpServers([]);
  await vi.waitFor(() => {
    const calls = state.query.mock.calls.map(([args]) => args.options);
    const rejectedIndex = calls.findIndex(options => options.resume === meta.id && options.resumeSessionAt === 'native-tail');
    expect(rejectedIndex).toBeGreaterThanOrEqual(0);
    expect(calls.slice(rejectedIndex + 1).some(options =>
      options.resume === meta.id && options.resumeSessionAt === undefined)).toBe(true);
  }, { timeout: 3_000 });
  expect(state.events.some(([name]) => name === 'chat:message-error')).toBe(false);

  await agent.enqueueUserMessage('continue', [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
  await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toContain('answer 1'));
  expect(state.sdkInputs).toHaveLength(1);
});

it('preserves an IM turn across rejected inferred-anchor recovery', async () => {
  const workspace = join(state.home, 'workspace');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  const snapshot = await store.loadSessionTranscript(meta.id);
  expect(await store.appendSessionMessages(meta.id, snapshot.cursor, [
    { id: 'u1', role: 'user', content: 'prior', timestamp: 't', sdkUuid: 'native-user' },
    { id: 'a1', role: 'assistant', content: 'prior answer', timestamp: 't', sdkUuid: 'native-tail' },
  ])).toMatchObject({ ok: true });
  state.sdkRead.mockResolvedValue([{ type: 'user', uuid: 'native-user' }, { type: 'assistant', uuid: 'native-tail' }]);
  state.rejectedResumeAt = 'native-tail';
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
  (await import('../builtin-session/lifecycle')).setPreWarmDisabled(false);

  const onTerminal = vi.fn<(outcome: TurnTerminalOutcome) => void>();
  const engine = (await import('../session-engine/builtin-adapter')).createBuiltinSessionEngine();
  expect(await engine.enqueueImMessage({ message: 'IM once', requestId: 'im-reload', sessionId: meta.id, workspacePath: workspace,
    scenario: { type: 'agent-channel', platform: 'feishu', sourceType: 'private' }, turnBoundaryOnly: true, onTerminal })).toMatchObject({ success: true });

  await vi.waitFor(() => expect(state.query.mock.calls.some(([args]) =>
    args.options.resume === meta.id && args.options.resumeSessionAt === undefined)).toBe(true));
  await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(1));
  await vi.waitFor(() => expect(onTerminal).toHaveBeenCalledTimes(1));
  expect(onTerminal.mock.calls[0][0]).toMatchObject({ status: 'complete' });
});

it('admits the replay before a desktop send arriving during rewind', async () => {
  const workspace = join(state.home, 'workspace');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
  const engine = (await import('../session-engine/builtin-adapter')).createBuiltinSessionEngine();
  const request = (text: string) => ({ sessionId: meta.id, workspacePath: workspace, scenario: { type: 'desktop' as const }, text, turnBoundaryOnly: true });
  await engine.sendDesktopMessage(request('original'));
  await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toBe('answer 1 full-only tail'));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  const user = agent.getMessages()[0];
  state.sdkRead.mockResolvedValue([{ type: 'user', uuid: user.sdkInputUuid,
    message: { role: 'user', content: user.content } }]);
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  state.rewindFiles.mockImplementation(async () => { entered(); await gate; return { canRewind: true }; });
  const retry = engine.retryUserMessage(user.id);
  await started;
  const competitor = engine.sendDesktopMessage(request('competing send'));
  release();
  expect(await retry).toMatchObject({ success: true, retryQueued: true });
  expect(await competitor).toMatchObject({ success: true });
  await vi.waitFor(() => expect(agent.getMessages().filter(message => message.role === 'user').map(message => message.content)).toEqual(['original', 'competing send']));
});

it('publishes a rewound turn only after the native Query has materialized its selected head', async () => {
  const workspace = join(state.home, 'workspace');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  state.queuedFollowup = true;
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
  const send = (text: string) => agent.enqueueUserMessage(text, [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
  await send('original');
  await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toBe('answer 2 full-only tail'));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  state.queuedFollowup = false;
  expect(await agent.rewindSession(agent.getMessages()[2].id)).toMatchObject({ success: true });
  expect(store.getSessionMetadata(meta.id)?.sdkResumeSessionAt).toBe('tail-frame-1');

  state.queryInputEnded = 0;
  state.queryExitGate = new Promise<void>(resolve => { releaseWrite = resolve; });
  const completionsBeforeReplacement = state.events.filter(([event]) => event === 'chat:message-complete').length;
  await send('replacement');
  await vi.waitFor(() => expect(state.queryInputEnded).toBe(1));

  // The native rows and SDK result already exist, but the Query has not yet
  // exited and published its durable branch selector.
  expect(store.getSessionMetadata(meta.id)?.sdkResumeSessionAt).toBe('tail-frame-1');
  expect(state.events.filter(([event]) => event === 'chat:message-complete')).toHaveLength(completionsBeforeReplacement);
  expect(agent.isSessionBusy()).toBe(true);

  releaseWrite!();
  releaseWrite = undefined;
  await vi.waitFor(() => expect(store.getSessionMetadata(meta.id)?.sdkResumeSessionAt).toBeUndefined());
  await vi.waitFor(() => expect(state.events.filter(([event]) => event === 'chat:message-complete'))
    .toHaveLength(completionsBeforeReplacement + 1));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
});

it('waits for rewound Query background tasks before materializing the selected head', async () => {
  const workspace = join(state.home, 'workspace');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  state.queuedFollowup = true;
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
  const send = (text: string) => agent.enqueueUserMessage(text, [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
  await send('original');
  await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toBe('answer 2 full-only tail'));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  state.queuedFollowup = false;
  expect(await agent.rewindSession(agent.getMessages()[2].id)).toMatchObject({ success: true });

  state.queryInputEnded = 0;
  state.backgroundTask = true;
  state.independentInputPump = true;
  state.sdkInputs.length = 0;
  state.backgroundTaskGate = new Promise<void>(resolve => { releaseWrite = resolve; });
  const completionsBeforeReplacement = state.events.filter(([event]) => event === 'chat:message-complete').length;
  const resultsBeforeReplacement = state.beforeResult.mock.calls.length;
  await send('replacement');
  await vi.waitFor(() => expect(state.events.some(([event]) => event === 'chat:task-started')).toBe(true));
  await vi.waitFor(() => expect(state.beforeResult).toHaveBeenCalledTimes(resultsBeforeReplacement + 1));
  await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(1));

  expect(state.queryInputEnded).toBe(0);
  expect(store.getSessionMetadata(meta.id)?.sdkResumeSessionAt).toBe('tail-frame-1');
  expect(state.events.filter(([event]) => event === 'chat:message-complete')).toHaveLength(completionsBeforeReplacement);

  const successor = send('successor after replacement');
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(state.sdkInputs).toHaveLength(1);

  state.backgroundTask = false;
  releaseWrite!();
  releaseWrite = undefined;
  await successor;
  await vi.waitFor(() => expect(state.queryInputEnded).toBe(1));
  await vi.waitFor(() => expect(store.getSessionMetadata(meta.id)?.sdkResumeSessionAt).toBeUndefined());
  await vi.waitFor(() => expect(state.events.filter(([event]) => event === 'chat:message-complete'))
    .toHaveLength(completionsBeforeReplacement + 1));
});

it('does not publish deferred rewind success when the Query is explicitly aborted', async () => {
  const workspace = join(state.home, 'workspace');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  state.queuedFollowup = true;
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
  const send = (text: string) => agent.enqueueUserMessage(text, [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
  await send('original');
  await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toBe('answer 2 full-only tail'));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  state.queuedFollowup = false;
  expect(await agent.rewindSession(agent.getMessages()[2].id)).toMatchObject({ success: true });

  state.backgroundTask = true;
  state.backgroundTaskGate = new Promise<void>(() => {});
  state.interruptCloses = true;
  const completionsBeforeReplacement = state.events.filter(([event]) => event === 'chat:message-complete').length;
  const resultsBeforeReplacement = state.beforeResult.mock.calls.length;
  await send('replacement');
  await vi.waitFor(() => expect(state.events.some(([event]) => event === 'chat:task-started')).toBe(true));
  await vi.waitFor(() => expect(state.beforeResult).toHaveBeenCalledTimes(resultsBeforeReplacement + 1));

  await agent.resetSession();
  expect(store.getSessionMetadata(meta.id)?.sdkResumeSessionAt).toBe('tail-frame-1');
  expect(state.events.filter(([event]) => event === 'chat:message-complete')).toHaveLength(completionsBeforeReplacement);
});

it('retains the rewind boundary when native Query exit fails after a successful result', async () => {
  const workspace = join(state.home, 'workspace');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  state.queuedFollowup = true;
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
  const send = (text: string) => agent.enqueueUserMessage(text, [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
  await send('original');
  await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toBe('answer 2 full-only tail'));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  state.queuedFollowup = false;
  expect(await agent.rewindSession(agent.getMessages()[2].id)).toMatchObject({ success: true });

  state.throwAfterInputEnd = true;
  const completionsBeforeReplacement = state.events.filter(([event]) => event === 'chat:message-complete').length;
  await send('replacement');
  await vi.waitFor(() => expect(state.events.some(([event]) => event === 'chat:message-error')).toBe(true));

  expect(store.getSessionMetadata(meta.id)?.sdkResumeSessionAt).toBe('tail-frame-1');
  expect(state.events.filter(([event]) => event === 'chat:message-complete')).toHaveLength(completionsBeforeReplacement);
});

it('retires a rewound Query after an SDK error result and lets a new Query recover the retained boundary', async () => {
  const workspace = join(state.home, 'workspace');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  state.queuedFollowup = true;
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
  const send = (text: string) => agent.enqueueUserMessage(text, [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
  await send('original');
  await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toBe('answer 2 full-only tail'));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  state.queuedFollowup = false;
  expect(await agent.rewindSession(agent.getMessages()[2].id)).toMatchObject({ success: true });

  state.independentInputPump = true;
  state.sdkInputs.length = 0;
  state.queryInputEnded = 0;
  state.resultMode = 'error';
  await send('replacement fails');

  await vi.waitFor(() => expect(state.events.some(([event]) => event === 'chat:agent-error')).toBe(true));
  await vi.waitFor(() => expect(state.queryInputEnded).toBe(1));
  expect(store.getSessionMetadata(meta.id)?.sdkResumeSessionAt).toBe('tail-frame-1');
  expect(state.sdkInputs).toHaveLength(1);

  state.independentInputPump = false;
  state.resultMode = 'success';
  await send('replacement succeeds on a fresh Query');
  await vi.waitFor(() => expect(state.query).toHaveBeenCalledTimes(3));
  expect(state.query.mock.calls.at(-1)?.[0].options.resumeSessionAt).toBe('tail-frame-1');
  await vi.waitFor(() => expect(store.getSessionMetadata(meta.id)?.sdkResumeSessionAt).toBeUndefined());
});

describe('live Claude reasoning effort', () => {
  const send = (text: string, effort?: string) => agent.enqueueUserMessage(text, [], undefined, undefined, undefined, effort,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY, queueResponseModeOverride: 'turn' });
  async function ready() {
    const workspace = join(state.home, 'effort-workspace');
    await mkdir(workspace);
    await agent.initializeAgent(workspace, null, undefined, { preWarmDisabled: true });
    await agent.setSessionReasoningEffort('low');
    await send('first');
    await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
    expect(state.sdkInputs).toHaveLength(1);
    return (await import('../builtin-session/lifecycle')).lifecycleState.query;
  }

  it('waits for rapid idle changes before sending and restores model default without replacing Query', async () => {
    const query = await ready();
    let release!: () => void;
    applyFlagSettings.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const high = agent.setSessionReasoningEffort('high');
    const medium = agent.setSessionReasoningEffort('medium');
    await vi.waitFor(() => expect(applyFlagSettings).toHaveBeenCalledWith({ effortLevel: 'high' }));
    const next = send('after selection');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(state.sdkInputs).toHaveLength(1);
    release();
    await Promise.all([high, medium, next]);
    await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(2));
    await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
    expect(applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: 'medium' });
    await agent.setSessionReasoningEffort('default');
    expect(applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: null });
    expect((await import('../builtin-session/lifecycle')).lifecycleState.query).toBe(query);
    expect(state.query).toHaveBeenCalledTimes(1);
  });

  it('holds the current turn setting and applies its changed choice to a queued next turn', async () => {
    const query = await ready();
    let release!: () => void;
    state.beforeResult.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    await send('running');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    applyFlagSettings.mockClear();
    await agent.setSessionReasoningEffort('high');
    expect(applyFlagSettings).not.toHaveBeenCalled();
    await send('queued');
    expect(applyFlagSettings).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(3));
    await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
    expect(applyFlagSettings).toHaveBeenCalledExactlyOnceWith({ effortLevel: 'high' });
    expect((await import('../builtin-session/lifecycle')).lifecycleState.query).toBe(query);
    expect(state.query).toHaveBeenCalledTimes(1);
  });

  it('rejects a failed native control write before a new input reaches SDK', async () => {
    const query = await ready();
    applyFlagSettings.mockRejectedValue(new Error('native effort control failed'));
    await expect(agent.setSessionReasoningEffort('high')).rejects.toThrow('native effort control failed');
    await expect(send('must not run')).rejects.toThrow('native effort control failed');
    expect(state.sdkInputs).toHaveLength(1);
    expect((await import('../builtin-session/lifecycle')).lifecycleState.query).toBe(query);
    expect(state.query).toHaveBeenCalledTimes(1);
    applyFlagSettings.mockResolvedValue(undefined);
    await agent.setSessionReasoningEffort('low');
    await send('explicit recovery');
    await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(2));
  });

  it('captures picker changes during admission and rejects native failure without yielding that input', async () => {
    await ready();
    const lifecycle = await import('../builtin-session/lifecycle');
    const { promise, resolve } = Promise.withResolvers<{ ok: true }>();
    const mutation = vi.spyOn(lifecycle, 'getQueryMcpMutation').mockReturnValueOnce({ generation: 1, promise });
    const next = send('held at admission');
    await vi.waitFor(() => expect(mutation).toHaveBeenCalled());
    applyFlagSettings.mockRejectedValue(new Error('admission effort failed'));
    await agent.setSessionReasoningEffort('max');
    resolve({ ok: true });
    await next;
    await vi.waitFor(() => expect(applyFlagSettings).toHaveBeenCalledWith({ effortLevel: 'max' }));
    await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
    expect(state.sdkInputs).toHaveLength(1);
    expect(state.query).toHaveBeenCalledTimes(1);
    expect(state.events.some(([name, data]) => name === 'chat:message-error' && String(data).includes('admission effort failed'))).toBe(true);
  });

  it('cancels a promoted input while its native effort acknowledgement is still pending', async () => {
    const workspace = join(state.home, 'cancel-effort');
    await mkdir(workspace);
    await agent.initializeAgent(workspace, null, undefined, { preWarmDisabled: true });
    let release!: () => void;
    applyFlagSettings.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    await send('cancel before native configuration');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await expect(agent.interruptCurrentResponse()).resolves.toBe(true);
    release();
    await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
    expect(state.sdkInputs).toHaveLength(0);
    expect(state.events.some(([name]) => name === 'chat:message-error')).toBe(false);
  });

  it('omits a fixed spawn effort for default and clears lower-precedence settings before the first turn', async () => {
    const workspace = join(state.home, 'default-effort');
    await mkdir(workspace);
    await agent.initializeAgent(workspace, null, undefined, { preWarmDisabled: true });
    await send('use model default');
    await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(1));
    expect(state.query.mock.calls[0][0].options).not.toHaveProperty('effort');
    expect(applyFlagSettings).toHaveBeenCalledExactlyOnceWith({ effortLevel: null });
  });

  async function writeBrowserGrant(enabled: boolean, preset = 'playwright') {
    vi.spyOn(await import('../utils/platform'), 'getHomeDirOrNull').mockReturnValue(state.home);
    await mkdir(join(state.home, '.myagents'), {recursive:true});
    await writeFile(join(state.home, '.myagents', 'config.json'), JSON.stringify({
      mcpEnabledServers: enabled ? [preset, 'ordinary'] : ['ordinary'],
      mcpServers: [{ id: 'ordinary', name: 'ordinary', type: 'http', url: 'http://127.0.0.1:1/mcp' }],
    }));
  }

  it.each([[true, false], [false, false], [true, true]] as const)(
    'revokes Playwright on a resident IM Query without a Tab update (prewarm disabled=%s, desktop adoption=%s)', async (preWarmDisabled, adopt) => {
    await writeBrowserGrant(true);
    const workspace = join(state.home, 'im-browser');
    await mkdir(workspace);
    const selected = ['playwright', 'ordinary'];
    const { id } = await store.createSession(workspace, {runtime:'builtin', mcpEnabledServers:selected, configSnapshotAt:'frozen'});
    await agent.initializeAgent(workspace, null, id, {preWarmDisabled});
    const register = vi.fn(async () => ({ added: ['playwright'], removed: [], errors: {} }));
    state.query.mockImplementation(args => ({
      ...fakeQuery(args), setMcpServers: register,
      mcpServerStatus: async () => [{name:'ordinary',status:'connected'},
        {name:'playwright',status:'connected',tools:[{name:'browser_navigate'}]}],
    }));
    const engine = (await import('../session-engine/builtin-adapter')).createBuiltinSessionEngine();
    const im = async (requestId: string) => {
      const onTerminal = vi.fn();
      expect(await engine.enqueueImMessage({ message: requestId, requestId, sessionId: id, workspacePath: workspace,
        scenario: { type: 'agent-channel', platform: 'feishu', sourceType: 'private' }, turnBoundaryOnly:true, onTerminal }))
        .toMatchObject({success:true});
      await vi.waitFor(() => expect(onTerminal).toHaveBeenCalledOnce(), {timeout:5_000});
      expect(await engine.waitIdle(2_000, 10)).toBe(true);
    };
    await im('im-first');
    const options = state.query.mock.calls[0][0].options;
    expect(options.mcpServers.playwright || register.mock.calls.length).toBeTruthy();
    await writeBrowserGrant(false);
    const pre = options.hooks!.PreToolUse![0].hooks[0];
    const base = { hook_event_name: 'PreToolUse' as const, session_id: id, transcript_path: '', cwd: '',
      tool_name: 'mcp__playwright__browser_navigate', tool_input: {}, tool_use_id: 'revoked', permission_mode: 'bypassPermissions' };
    expect(await pre(base, undefined, { signal: new AbortController().signal }))
      .toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    const registrations = register.mock.calls.length;
    if (adopt) {
      expect(await engine.sendDesktopMessage({ text: 'adopted', sessionId: id, workspacePath: workspace,
        scenario: { type: 'desktop' } })).toMatchObject({ success: true });
      await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(2), {timeout:5_000});
      expect(await engine.waitIdle(2_000, 10)).toBe(true);
    } else {
      await im('im-next');
    }
    expect(state.sdkInputs).toHaveLength(2);
    expect(state.query).toHaveBeenCalledTimes(2);
    const next = state.query.mock.calls[1][0].options;
    expect(next.mcpServers.ordinary).toBeDefined();
    expect(next.mcpServers.playwright).toBeUndefined();
    expect(register.mock.calls).toHaveLength(registrations);
    expect(store.getSessionMetadata(id)?.mcpEnabledServers).toEqual(selected);
  });

  it.each([
    ['playwright', 'files'], ['myagents-browser', 'files'],
    ['playwright', 'query'], ['myagents-browser', 'resume'],
  ] as const)('rechecks %s before SDK prewarm after delayed %s admission', async (id, delay) => {
    await writeBrowserGrant(true, id);
    const workspace = join(state.home, 'mixed-revocation');
    await mkdir(workspace);
    const port = await import('../utils/sidecar-port');
    const previousPort = port.getSidecarPort();
    const capability = await import('../browser-host/capability-client');
    const acquire = vi.spyOn(capability, 'acquireBrowserCapability');
    const hold = Promise.withResolvers<void>();
    const waiting = vi.fn(() => hold.promise);
    const client = await import('../utils/mcp-startup-admission-client');
    const files = { requestId:'files', executableIdentity:'files', runtimeGeneration:1, configGeneration:1, leaseEpoch:1 };
    const browser = { ...files, requestId:'browser', executableIdentity:'browser', configGeneration:2 };
    vi.spyOn(client, 'startMcpStartupDemand').mockImplementation(({priority}) => {
      const lease = priority === 'browser' ? browser : files;
      const ready = lease === files && delay === 'files' ? waiting().then(() => lease) : Promise.resolve(lease);
      return { ...lease, cancel:vi.fn(), ready };
    });
    const settle = vi.spyOn(client, 'settleMcpStartupLease').mockResolvedValue(true);
    let attempts = 0;
    vi.spyOn(await import('../utils/management-api-client'), 'managementApi').mockImplementation(async path => {
      if (path === '/api/runtime/sdk-child/admit') {
        attempts++;
        if (delay === 'query' || (delay === 'resume' && attempts === 2)) await waiting();
        return { ok:true, admitted:true, admissionEpoch:attempts };
      }
      return { ok:true, channels:[], defaultTarget:null, sourceType:null };
    });
    if (delay === 'resume') state.query.mockImplementationOnce(() => { throw new Error('already in use'); });
    state.query.mockImplementation(args => ({
      ...fakeQuery(args), mcpServerStatus:async () => [{ name:'ordinary', status:'connected' }],
    }));
    vi.stubEnv('MYAGENTS_SIDECAR_ID', 'mixed-claude');
    port.setSidecarPort(31415);
    try {
      await agent.initializeAgent(workspace, null, undefined, { preWarmDisabled:false });
      agent.setMcpServers([
        { id:'ordinary', name:'Files', type:'stdio', command:'node', isBuiltin:false },
        { id, name:'Browser', type:'stdio', isBuiltin:true,
          ...id === 'playwright' ? { command:'npx', args:['@playwright/mcp@0.0.68'] } : { command:'__browser_host__' } },
      ]);
      await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce(), { timeout:4_000 });
      await writeBrowserGrant(false, id);
      hold.resolve();
      await vi.waitFor(() => expect(state.query).toHaveBeenCalledTimes(delay === 'resume' ? 2 : 1));
      const launched = state.query.mock.calls.at(-1)![0].options.mcpServers;
      expect(launched.ordinary).toBeDefined();
      expect(Object.hasOwn(launched, id)).toBe(false);
      expect(agent.getBuiltinMcpEffectiveSnapshot()?.servers.map(server => server.id)).toEqual(['ordinary']);
      expect(settle).toHaveBeenCalledWith(files, 'ready');
      if (id === 'playwright') expect(settle).toHaveBeenCalledWith(browser, 'released');
      else {
        expect(acquire).toHaveBeenCalledOnce();
        const { token } = await acquire.mock.results[0].value;
        await expect(capability.verifyBrowserCapability(token)).rejects.toThrow('Invalid browser credential');
      }
    } finally {
      hold.resolve();
      vi.unstubAllEnvs();
      capability.retireBrowserRuntime(undefined, true);
      port.setSidecarPort(previousPort);
    }
  });

  it.each([[true, 'grant'], [false, 'grant'], [true, 'late-denial'], [false, 'denial']] as const)(
    'isolates mixed Playwright admission (cold=%s, outcome=%s)', async (cold, outcome) => {
    vi.stubEnv('MYAGENTS_SIDECAR_ID', 'mixed-claude');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const messaging = await import('../tools/channel-messaging');
    vi.spyOn(messaging, 'readChannelPromptOptions').mockResolvedValue({ channelBound:false, isPrimarySession:false });
    vi.spyOn(messaging, 'readChannelScope').mockResolvedValue(null);
    await writeBrowserGrant(true);
    const workspace = join(state.home, 'mixed-start');
    await mkdir(workspace);
    const client = await import('../utils/mcp-startup-admission-client');
    const grant = Promise.withResolvers<void>();
    const files = { requestId:'files', executableIdentity:'files', runtimeGeneration:1, configGeneration:1, leaseEpoch:1 };
    const browser = { ...files, requestId:'browser', executableIdentity:'browser', configGeneration:2 };
    const demands = vi.spyOn(client, 'startMcpStartupDemand').mockImplementation(({priority}) => {
      const lease = priority === 'browser' ? browser : files;
      const ready = lease === files ? Promise.resolve(lease) : outcome === 'denial' ? Promise.resolve(null)
        : grant.promise.then(() => outcome === 'grant' ? lease : null);
      return { ...lease, cancel:vi.fn(), ready };
    });
    const settle = vi.spyOn(client, 'settleMcpStartupLease').mockResolvedValue(true);
    const register = vi.fn(async (_servers: Record<string, unknown>) => ({ added:['playwright'], removed:[], errors:{} }));
    state.query.mockImplementation(args => ({
      ...fakeQuery(args), setMcpServers: register,
      mcpServerStatus: async () => [
        { name:'ordinary', status:'connected' },
        ...register.mock.calls.length ? [{ name:'playwright', status:'failed' }] : [],
      ],
    }));
    await agent.initializeAgent(workspace, null, undefined, { preWarmDisabled:cold });
    agent.setMcpServers([
      { id:'ordinary', name:'Files', type:'stdio', command:'node', isBuiltin:false },
      { id:'playwright', name:'Playwright', type:'stdio', command:'npx', args:['@playwright/mcp@0.0.68'], isBuiltin:true },
    ]);
    if (!cold) {
      await vi.waitFor(() => expect(state.query).toHaveBeenCalledOnce(), { timeout:4_000 });
      await agent.ensureSdkMcpInSync();
      expect(register).not.toHaveBeenCalled();
    }
    await send('read the file');
    await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(1));
    expect(demands.mock.calls.map(([d]) => [d.priority === 'browser', d.executables.length])).toEqual([[false, 1], [true, 1]]);
    const launched = state.query.mock.calls[0][0].options.mcpServers;
    expect(launched.ordinary).toBeDefined();
    expect(launched.playwright).toBeUndefined();
    expect(register).not.toHaveBeenCalled();
    const browserState = () => agent.getBuiltinMcpEffectiveSnapshot()?.servers.find(server => server.id === 'playwright');
    expect(browserState()?.state).toBe(outcome === 'denial' ? 'failed' : 'queued');
    expect(settle).toHaveBeenCalledExactlyOnceWith(files, 'ready');
    grant.resolve();
    if (outcome !== 'grant') {
      await vi.waitFor(() => expect(browserState()).toMatchObject({state:'failed', errorCode:'MCP_STARTUP_FAILED'}));
      await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
      await agent.ensureSdkMcpInSync();
      await send('read another file');
      await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(2));
      expect(register).not.toHaveBeenCalled();
      expect(demands).toHaveBeenCalledTimes(2);
      expect(state.query).toHaveBeenCalledOnce();
      return;
    }
    await vi.waitFor(() => expect(settle).toHaveBeenCalledWith(browser, 'failed'));
    expect(register).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...launched, playwright:expect.anything() }));
    expect(state.sdkInputs).toHaveLength(1);
    expect(state.query).toHaveBeenCalledOnce();
  });

  it('attaches cold Playwright only after the SDK turn and its background work drain', async () => {
    await writeBrowserGrant(true);
    const workspace = join(state.home, 'browser-hook');
    await mkdir(workspace);
    await agent.initializeAgent(workspace, null, undefined, { preWarmDisabled: true });
    const pending = Promise.withResolvers<void>();
    state.backgroundTask = true;
    state.backgroundTaskGate = pending.promise;
    const register = vi.fn(async () => ({ added: ['playwright'], removed: [], errors: {} }));
    state.query.mockImplementation(args => ({
      ...fakeQuery(args), setMcpServers: register,
      mcpServerStatus: async () => register.mock.calls.length
        ? [{ name: 'playwright', status: 'connected', tools: [{ name: 'browser_navigate' }] }] : [],
    }));
    agent.setMcpServers([{ id: 'playwright', name: 'Playwright', type: 'stdio', command: 'npx',
      args: ['@playwright/mcp@0.0.68'], isBuiltin: true }]);
    try {
      await send('read independent file');
      await vi.waitFor(() => expect(state.events.some(([event]) => event === 'chat:message-complete')).toBe(true));
      expect(register).not.toHaveBeenCalled();
      expect(state.queryInputEnded).toBe(0);
    } finally {
      state.backgroundTask = false;
      pending.resolve();
    }
    await vi.waitFor(() => expect(register).toHaveBeenCalledOnce());
    await send('next question');
    await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(2));
    expect(state.query).toHaveBeenCalledOnce();
    expect(register).toHaveBeenCalledOnce();
  });

  it.each([true, false])('keeps one Playwright launch and preserves other MCPs with prewarm disabled=%s', async preWarmDisabled => {
    await writeBrowserGrant(true);
    const workspace = join(state.home, 'browser-start');
    await mkdir(workspace);
    await agent.initializeAgent(workspace, null, undefined, { preWarmDisabled });
    const pending = Promise.withResolvers<{ added: string[]; removed: string[]; errors: Record<string, string> }>();
    const register = vi.fn((_servers: Record<string, unknown>) => pending.promise);
    const beforeTerminal = Promise.withResolvers<void>();
    state.beforeResult.mockImplementationOnce(() => beforeTerminal.promise);
    state.query.mockImplementation(args => ({
      ...fakeQuery(args), setMcpServers: register,
      mcpServerStatus: async () => [
        { name: 'ordinary', status: 'connected' },
        ...preWarmDisabled ? [] : [{ name: 'playwright', status: 'connected', tools: [{ name: 'browser_navigate' }] }],
      ],
    }));
    agent.setMcpServers([
      { id: 'ordinary', name: 'ordinary', type: 'http', url: 'http://127.0.0.1:1/mcp', isBuiltin: false },
      { id: 'playwright', name: 'Playwright', type: 'stdio', command: 'npx', args: ['@playwright/mcp@0.0.68'], isBuiltin: true },
    ]);
    try {
      if (!preWarmDisabled) await vi.waitFor(() => expect(state.query).toHaveBeenCalledOnce(), { timeout: 4_000 });
      await send('first');
      await vi.waitFor(() => expect(state.beforeResult).toHaveBeenCalledOnce());
      expect(register).not.toHaveBeenCalled();
      beforeTerminal.resolve();
      await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
      expect(state.sdkInputs).toHaveLength(1);
      const { mcpServers } = state.query.mock.calls[0][0].options;
      expect(mcpServers.ordinary).toBeDefined();
      if (preWarmDisabled) {
        expect(mcpServers.playwright).toBeUndefined();
        expect(register).toHaveBeenCalledOnce();
        expect(register.mock.calls[0][0]).toMatchObject({ ...mcpServers, playwright: { command: expect.any(String) } });
      } else {
        expect(mcpServers.playwright).toBeDefined();
        expect(register).not.toHaveBeenCalled();
      }
      await send('ordinary follow-up while browser is connecting');
      await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(2), { timeout: 6_000 });
      expect(state.query).toHaveBeenCalledTimes(preWarmDisabled ? 2 : 1);
      if (preWarmDisabled) {
        const next = state.query.mock.calls[1][0].options;
        expect(next.resume).toBe(state.query.mock.calls[0][0].options.sessionId);
        expect(next.mcpServers.ordinary).toBeDefined();
        expect(next.mcpServers.playwright).toBeUndefined();
        expect(agent.getBuiltinMcpEffectiveSnapshot()?.servers).toContainEqual(expect.objectContaining({
          id: 'playwright', desired: true, state: 'failed', errorCode: 'MCP_CONNECTION_TIMEOUT',
        }));
        await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
        await send('third');
        await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(3));
        expect(state.query).toHaveBeenCalledTimes(2);
      }
      expect(register).toHaveBeenCalledTimes(preWarmDisabled ? 1 : 0);
    } finally {
      beforeTerminal.resolve();
      pending.resolve({ added: ['playwright'], removed: [], errors: {} });
    }
  });

  it('retires a confirmed pending Playwright prewarm before the first user input crosses the SDK boundary', async () => {
    await writeBrowserGrant(true);
    const workspace = join(state.home, 'pending-browser');
    await mkdir(workspace);
    await agent.initializeAgent(workspace, null, undefined, { preWarmDisabled: false });
    const owners: number[] = [];
    state.query.mockImplementation(args => {
      const index = state.query.mock.calls.length;
      const prompt = args.prompt;
      async function* observed() {
        for await (const input of prompt) { owners.push(index); yield input; }
      }
      return {
        ...fakeQuery({ ...args, prompt: observed() }),
        mcpServerStatus: async () => [{ name: 'playwright', status: 'pending' }],
      };
    });
    agent.setMcpServers([{ id: 'playwright', name: 'Playwright', type: 'stdio', command: 'npx',
      args: ['@playwright/mcp@0.0.68'], isBuiltin: true }]);
    await vi.waitFor(() => expect(state.query).toHaveBeenCalledOnce(), { timeout: 4_000 });
    await send('first');
    await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(1), { timeout: 5_000 });
    expect(owners).toEqual([2]);
    expect(state.query).toHaveBeenCalledTimes(2);
    expect(state.query.mock.calls[1][0].options.mcpServers.playwright).toBeUndefined();
  });

  it('filters reserved legacy MCP names and normalized collisions before SDK startup', async () => {
    const workspace = join(state.home, 'reserved-mcp');
    await mkdir(workspace);
    await agent.initializeAgent(workspace, null, undefined, { preWarmDisabled: true });
    const ids = ['__proto__', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__', '..proto..', 'ordinary'];
    state.query.mockImplementation(args => ({ ...fakeQuery(args), mcpServerStatus: async () => [{ name: 'ordinary', status: 'connected' }] }));
    agent.setMcpServers(ids.map(id => ({ id, name: id, type: 'http' as const, url: 'http://127.0.0.1:1/mcp', enabled: true, isBuiltin: false })));
    await send('MCP config check');
    await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(1));
    const { mcpServers: servers, mcpServersDelivery } = state.query.mock.calls[0][0].options;
    expect(mcpServersDelivery).toBe('initialize');
    expect(Object.keys(servers)).toContain('ordinary');
    for (const id of ids.slice(0, -1)) expect(Object.hasOwn(servers, id.replace(/[^a-zA-Z0-9_-]/g, '_'))).toBe(false);
  });
});

it('settles the rewind boundary before a successful turn triggers a deferred restart', async () => {
  const workspace = join(state.home, 'workspace');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  state.queuedFollowup = true;
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: false });
  const send = (text: string) => agent.enqueueUserMessage(text, [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
  await send('original');
  await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toBe('answer 2 full-only tail'));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  state.queuedFollowup = false;
  expect(await agent.rewindSession(agent.getMessages()[2].id)).toMatchObject({ success: true });
  state.beforeResult.mockImplementationOnce(() => agent.forceReloadActiveSession('agents'));
  await send('replacement');
  await vi.waitFor(() => expect(state.beforeResult).toHaveBeenCalledTimes(3));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  expect(store.getSessionMetadata(meta.id)?.sdkResumeSessionAt).toBeUndefined();
  await vi.waitFor(() => expect(state.query).toHaveBeenCalledTimes(3));
  expect(state.query.mock.calls[2][0].options.resumeSessionAt).toBeUndefined();
  await vi.waitFor(() => expect(agent.getMessages().filter(message => message.role === 'user').map(message => message.content))
    .toEqual(['original', 'replacement']));
});

it.each(['saved-route', 'legacy-env', 'pending-rebind'])('rejects retry before touching retired subscription history (%s)', async scenario => {
  const workspace = join(state.home, 'retired-provider-retry');
  await mkdir(workspace);
  const providerId = 'antigravity-sub';
  const meta = await store.createSession(workspace, {
    runtime: 'builtin', model: 'historical-model',
    ...(scenario === 'legacy-env'
      ? { providerEnvJson: JSON.stringify({ endpointSource: { kind: 'cliproxy', providerId } }) }
      : { providerId, providerRoute: { kind: 'subscription' as const, providerId, model: 'historical-model' } }),
  });
  const rows = [
    { id: 'u', role: 'user' as const, content: 'question', timestamp: 't', sdkUuid: 'native-u' },
    { id: 'a', role: 'assistant' as const, content: 'answer', timestamp: 't', sdkUuid: 'native-a' },
  ];
  const snapshot = await store.loadSessionTranscript(meta.id);
  expect(await store.appendSessionMessages(meta.id, snapshot.cursor, rows)).toMatchObject({ ok: true });
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
  const engine = (await import('../session-engine/builtin-adapter')).createBuiltinSessionEngine();
  if (scenario === 'pending-rebind') {
    const { setProviderEnv } = await import('../builtin-session/config');
    setProviderEnv({ providerId });
    await store.updateSessionMetadata(meta.id, {
      providerId: 'deepseek',
      providerRoute: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-chat' },
    });
  }
  await expect(engine.retryUserMessage('u')).resolves.toMatchObject({
    success: false, status: 409, error: expect.stringContaining(scenario === 'pending-rebind' ? '重新打开会话' : 'Antigravity 订阅已下线'),
  });
  expect((await store.loadSessionTranscript(meta.id)).messages).toMatchObject(rows);
  expect(state.query).not.toHaveBeenCalled();
});

it.each([false, true])('retries past an independent product diagnostic with cold restore=%s', async coldRestore => {
  const workspace = join(state.home, 'diagnostic-retry');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  const rows = [
    { id: 'u1', role: 'user' as const, content: 'confirmed input', timestamp: 't', sdkUuid: 'native-u1' },
    { id: 'd1', role: 'assistant' as const, content: 'Error: process exited', timestamp: 't', messageKind: 'diagnostic' as const },
    { id: 'u2', role: 'user' as const, content: 'send again', timestamp: 't' },
  ];
  const snapshot = await store.loadSessionTranscript(meta.id);
  expect(await store.appendSessionMessages(meta.id, snapshot.cursor, rows)).toMatchObject({ ok: true });
  if (coldRestore) await store.releaseSessionTranscriptForBinding(meta.id);
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
  const replay = vi.fn(async () => {
    expect(agent.getMessages().map(row => row.id)).toEqual(['u1', 'd1']);
    const result = await agent.enqueueUserMessage('send again', [], undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
    return { success: true as const, queued: result.queued };
  });
  expect(await agent.retryBuiltinUserMessage('u2', replay)).toMatchObject({ success: true });
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  expect(replay).toHaveBeenCalledTimes(1);
  expect(state.query.mock.calls.at(-1)?.[0].options.resumeSessionAt).toBe('native-u1');
  expect(agent.getMessages()[1]).toMatchObject({ id: 'd1', messageKind: 'diagnostic' });
});

it('does not promote a queued consumption id into a native rewind anchor', async () => {
  const workspace = join(state.home, 'queue-anchor');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  state.queuedFollowup = true;
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
  await agent.enqueueUserMessage('original', [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
  await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toBe('answer 2 full-only tail'));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  expect(agent.getMessages().find(message => message.content === 'queued question')).toMatchObject({ role: 'user', sdkUuid: undefined });
  expect(store.getSessionMetadata(meta.id)?.sdkResumeSessionAt).toBeUndefined();
});

it('never binds tool-result or child-user UUIDs to admitted Product users', async () => {
  const workspace = join(state.home, 'user-anchor-provenance');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  state.toolFrames = true;
  state.protocolFrames = [{ type: 'user', parent_tool_use_id: 'child-tool', uuid: 'child-user',
    message: { role: 'user', content: 'child input' } }];
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
  await agent.enqueueUserMessage('human question', [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  const users = agent.getMessages().filter(message => message.role === 'user');
  expect(users).toHaveLength(1);
  expect(users[0].sdkUuid).toBeUndefined();
  expect(users[0].sdkInputUuid).toBe((state.sdkInputs[0] as { uuid: string }).uuid);
  const active = store.getActiveSessionTranscript(meta.id)!;
  await active.writer.flush();
  expect((await active.file.read()).projection.messages.get(users[0].id)?.sdkUuid).toBeUndefined();
});

it.each(['later-tool', 'absent', 'queued-alias', 'exact-input'])(
  'forks a cold historical prefix with a %s user binding without guessing or rewriting the source', async shape => {
    const workspace = join(state.home, `historical-user-${shape}`);
    await mkdir(workspace);
    const meta = await store.createSession(workspace, { runtime: 'builtin' });
    const rows = [
      { id: 'u1', role: 'user' as const, content: 'original question', timestamp: 't',
        sdkUuid: shape === 'exact-input' ? 'later-tool' : shape,
        ...(shape === 'exact-input' ? { sdkInputUuid: 'native-u1' } : {}) },
      { id: 'a1', role: 'assistant' as const, content: 'first answer', timestamp: 't', sdkUuid: 'native-a1' },
      { id: 'u2', role: 'user' as const, content: 'next question', timestamp: 't' },
      { id: 'a2', role: 'assistant' as const, content: 'next answer', timestamp: 't', sdkUuid: 'native-a2' },
    ];
    const snapshot = await store.loadSessionTranscript(meta.id);
    expect(await store.appendSessionMessages(meta.id, snapshot.cursor, rows)).toMatchObject({ ok: true });
    await store.releaseSessionTranscriptForBinding(meta.id);
    await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
    const native = [
      { type: 'user', uuid: shape === 'queued-alias' ? 'queued-alias' : 'native-u1',
        message: { role: 'user', content: 'original question' }, ...(shape === 'queued-alias' ? { isQueuedCommand: true } : {}) },
      { type: 'assistant', uuid: 'native-a1' },
      { type: 'user', uuid: 'later-tool', message: { role: 'user', content: [{ type: 'tool_result' }] } },
      { type: 'assistant', uuid: 'native-a2' },
    ];
    const newSid = randomUUID();
    state.sdkRead.mockImplementation(async (id: string) => id === newSid
      ? native.slice(0, 2).map(row => ({ ...row, uuid: `fork-${row.uuid}` })) : native);
    state.sdkFork.mockResolvedValue({ sessionId: newSid });
    expect(await agent.forkSession('a1')).toMatchObject({ success: true, newSessionId: newSid });
    const fork = (await store.getSessionData(newSid))!;
    expect(fork.messages.map(row => row.content)).toEqual(['original question', 'first answer']);
    expect(fork.messages[0].sdkUuid).toBe(shape === 'exact-input' ? 'fork-native-u1' : undefined);
    expect(fork.messages[0].sdkInputUuid).toBeUndefined();
    expect(fork.messages[1].sdkUuid).toBe('fork-native-a1');
    expect((await store.getSessionData(meta.id))!.messages[0].sdkUuid).toBe(rows[0].sdkUuid);
  },
);

it('verifies a submitted input against native history before restoring its file checkpoint', async () => {
  const workspace = join(state.home, 'verified-input-checkpoint');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
  await agent.enqueueUserMessage('question', [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  const user = agent.getMessages()[0];
  expect(user.sdkUuid).toBeUndefined();
  expect(user.sdkInputUuid).toBe((state.sdkInputs[0] as { uuid: string }).uuid);
  state.sdkRead.mockResolvedValue([{ type: 'user', uuid: user.sdkInputUuid,
    message: { role: 'user', content: 'question' } }]);
  state.rewindFiles.mockResolvedValue({ canRewind: true, filesChanged: [] });
  expect(await agent.rewindSession(user.id)).toMatchObject({ success: true, fileRewindStatus: 'complete' });
  expect(state.rewindFiles).toHaveBeenCalledWith(user.sdkInputUuid);
});

it.each(['unconfirmed-user', 'partial-assistant', 'legacy-error', 'conflicting-diagnostic', 'runtime-anchor'] as const)(
  'refuses retry past %s without truncating history or replaying', async shape => {
    const workspace = join(state.home, shape);
    await mkdir(workspace);
    const meta = await store.createSession(workspace, { runtime: 'builtin' });
    const unknown = shape === 'unconfirmed-user'
      ? { id: 'unknown', role: 'user' as const, content: 'not acknowledged', timestamp: 't' }
      : { id: 'unknown', role: 'assistant' as const, content: shape === 'legacy-error' ? 'Error: old error' : 'partial', timestamp: 't',
        ...(shape === 'conflicting-diagnostic' ? { messageKind: 'diagnostic' as const, sdkUuid: 'conflict' } : {}) };
    if (shape === 'runtime-anchor') Object.assign(unknown, { messageKind: 'diagnostic',
      runtimeTurnAnchor: { turnId: 'native-turn', rootUserMessageId: 'u1' } });
    const rows = [
      { id: 'u1', role: 'user' as const, content: 'confirmed', timestamp: 't', sdkUuid: 'native-u1' },
      unknown,
      { id: 'd1', role: 'assistant' as const, content: 'Error: failed', timestamp: 't', messageKind: 'diagnostic' as const },
      { id: 'u2', role: 'user' as const, content: 'retry me', timestamp: 't' },
    ];
    const snapshot = await store.loadSessionTranscript(meta.id);
    expect(await store.appendSessionMessages(meta.id, snapshot.cursor, rows)).toMatchObject({ ok: true });
    await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
    const replay = vi.fn(async () => ({ success: true as const }));
    const before = agent.getMessages();
    expect(await agent.retryBuiltinUserMessage('u2', replay)).toMatchObject({ success: false,
      error: 'The retained history has no exact native rewind boundary' });
    expect(agent.getMessages()).toEqual(before);
    expect(replay).not.toHaveBeenCalled();
    expect(state.rewindFiles).not.toHaveBeenCalled();
    expect(state.query).not.toHaveBeenCalled();
    expect(store.getSessionMetadata(meta.id)?.sdkResumeSessionAt).toBeUndefined();
  });

it('retains a diagnostic-only product prefix while starting a new native execution', async () => {
  const workspace = join(state.home, 'diagnostic-only');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  const snapshot = await store.loadSessionTranscript(meta.id);
  expect(await store.appendSessionMessages(meta.id, snapshot.cursor, [
    { id: 'd', role: 'assistant', content: 'Error: local diagnostic', timestamp: 't', messageKind: 'diagnostic' },
    { id: 'u', role: 'user', content: 'question', timestamp: 't' },
  ])).toMatchObject({ ok: true });
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
  expect(await agent.rewindSession('u')).toMatchObject({ success: true });
  expect(agent.getMessages()).toMatchObject([{ id: 'd', messageKind: 'diagnostic' }]);
  expect(store.getSessionMetadata(meta.id)?.sdkSessionId).not.toBe(meta.id);
  expect(store.getSessionMetadata(meta.id)?.sdkResumeSessionAt).toBeUndefined();
});

it('refuses a diagnostic fork point even if its source contract carries a conflicting native UUID', async () => {
  const workspace = join(state.home, 'diagnostic-fork-conflict');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  const snapshot = await store.loadSessionTranscript(meta.id);
  expect(await store.appendSessionMessages(meta.id, snapshot.cursor, [
    { id: 'd', role: 'assistant', content: 'Error: failed', timestamp: 't', messageKind: 'diagnostic', sdkUuid: 'conflict' },
  ])).toMatchObject({ ok: true });
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
  expect(await agent.forkSession('d')).toMatchObject({ success: false, error: 'This message has no exact native fork boundary' });
  expect(state.sdkFork).not.toHaveBeenCalled();
});

it.each(['resume', 'rewind'] as const)('preserves builtin history when a missing primary returns and the user chooses %s', async action => {
  const workspace = join(state.home, 'missing-primary');
  const movedWorkspace = `${workspace}-moved`;
  const sdkSessionId = randomUUID();
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin', sdkSessionId });
  const snapshot = await store.loadSessionTranscript(meta.id);
  const history = [
    { id: 'u', role: 'user' as const, content: 'question', timestamp: 't', sdkUuid: 'native-u' },
    { id: 'a', role: 'assistant' as const, content: 'answer', timestamp: 't', sdkUuid: 'native-a' },
  ];
  expect(await store.appendSessionMessages(meta.id, snapshot.cursor, history)).toMatchObject({ ok: true });
  await rename(workspace, movedWorkspace);
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true, primaryUnavailable: true });
  expect(agent.getMessages().map(message => message.id)).toEqual(['u', 'a']);
  const send = () => agent.enqueueUserMessage('continue', [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
  await expect(send()).resolves.toMatchObject({ error: expect.stringContaining('primary directory is unavailable') });
  await expect(agent.rewindSession('u')).resolves.toMatchObject({ success: false, error: expect.stringContaining('primary directory is unavailable') });
  await expect(agent.forkSession('a')).resolves.toMatchObject({ success: false, error: expect.stringContaining('primary directory is unavailable') });
  expect(state.sdkRead).not.toHaveBeenCalled();
  expect(state.query).not.toHaveBeenCalled();
  expect(agent.getMessages().map(message => message.id)).toEqual(['u', 'a']);

  await rename(movedWorkspace, workspace);
  const nativeRows = [{ type: 'user', uuid: 'native-u', message: { role: 'user', content: 'question' } }];
  state.sdkRead.mockResolvedValue(nativeRows);
  if (action === 'resume') {
    await send();
  } else {
    const delayedProbe = Promise.withResolvers<typeof nativeRows>();
    state.sdkRead.mockImplementationOnce(() => delayedProbe.promise);
    const queued = send();
    await vi.waitFor(() => expect(state.sdkRead).toHaveBeenCalledTimes(1));
    try {
      await expect(agent.rewindSession('u')).resolves.toMatchObject({ success: true });
    } finally {
      delayedProbe.resolve(nativeRows);
    }
    await queued;
  }
  await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toBe('answer 1 full-only tail'));
  const options = state.query.mock.calls[0][0].options;
  const currentSdkSessionId = store.getSessionMetadata(meta.id)?.sdkSessionId;
  if (action === 'resume') {
    expect(options.resume).toBe(sdkSessionId);
    expect(currentSdkSessionId).toBe(sdkSessionId);
  } else {
    expect(options.resume).toBeUndefined();
    expect(currentSdkSessionId).not.toBe(sdkSessionId);
    expect(options.sessionId).toBe(currentSdkSessionId);
  }
});

it('preserves diagnostics through native fork and cold retry using remapped user UUIDs', async () => {
  const workspace = join(state.home, 'diagnostic-fork');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  const snapshot = await store.loadSessionTranscript(meta.id);
  expect(await store.appendSessionMessages(meta.id, snapshot.cursor, [
    { id: 'u1', role: 'user', content: 'one', timestamp: 't', sdkUuid: 'native-u1' },
    { id: 'd', role: 'assistant', content: 'Error: failed', timestamp: 't', messageKind: 'diagnostic' },
    { id: 'u2', role: 'user', content: 'two', timestamp: 't', sdkUuid: 'native-u2' },
    { id: 'a2', role: 'assistant', content: 'answer', timestamp: 't', sdkUuid: 'native-a2' },
  ])).toMatchObject({ ok: true });
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
  expect(await agent.forkSession('d')).toMatchObject({ success: false });
  expect(state.sdkFork).not.toHaveBeenCalled();
  const nativeFork = randomUUID();
  state.sdkRead.mockImplementation(async (id: string) => [
    { type: 'user', uuid: `${id === nativeFork ? 'fork-' : ''}native-u1`, message: { role: 'user', content: 'one' } },
    { type: 'user', uuid: `${id === nativeFork ? 'fork-' : ''}native-u2`, message: { role: 'user', content: 'two' } },
    { type: 'assistant', uuid: `${id === nativeFork ? 'fork-' : ''}native-a2` },
  ]);
  state.sdkFork.mockResolvedValue({ sessionId: nativeFork });
  const fork = await agent.forkSession('a2');
  expect(fork).toMatchObject({ success: true });
  const forkData = (await store.getSessionData(fork.newSessionId!))!;
  expect(forkData.messages[1]).toMatchObject({ id: 'd', messageKind: 'diagnostic' });
  expect(forkData.messages[1].sdkUuid).toBeUndefined();
  await agent.resetSession();
  await agent.initializeAgent(workspace, null, fork.newSessionId!, { preWarmDisabled: true });
  await agent.enqueueUserMessage('branch-local turn', [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
  await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toBe('answer 1 full-only tail'));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  expect(await agent.retryBuiltinUserMessage('u2', async result => {
    expect(result.fileRewindStatus).toBe('not_attempted');
    return { success: true };
  })).toMatchObject({ success: true });
  expect(state.rewindFiles).not.toHaveBeenCalled();
  expect(agent.getMessages().map(row => row.id)).toEqual(['u1', 'd']);
  expect(store.getSessionMetadata(fork.newSessionId!)?.sdkResumeSessionAt).toBe('fork-native-u1');
});

it.each(['iterator-close', 'transport-error'] as const)(
  'keeps an unexpected %s separate from output and can send the next query', async exit => {
  state.exitWithoutResult = exit === 'iterator-close';
  if (exit === 'transport-error') state.query.mockImplementationOnce((args: Parameters<typeof fakeQuery>[0]) => {
    const query = fakeQuery(args);
    return { ...query, async next() {
      const frame = await query.next();
      if ((frame.value as { type?: string } | undefined)?.type === 'result') {
        throw new Error('Claude Code process exited with code 1. stderr: [claude-code:unrecognized_model] {"model":"kimi-k3","query_source":"sdk"}');
      }
      return frame;
    } };
  });
  const workspace = join(state.home, 'diagnostic-output');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
  const send = async (text: string) => {
    let finish!: (outcome: TurnTerminalOutcome) => void;
    const terminal = new Promise<TurnTerminalOutcome>(resolve => { finish = resolve; });
    await agent.enqueueUserMessage(text, [], undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY, onTerminal: finish });
    return terminal;
  };
  expect(await send('first')).toMatchObject({ status: 'error' });
  const rows = agent.getMessages();
  expect(rows).toHaveLength(3);
  expect(rows[1]).toMatchObject({ sdkUuid: 'tail-frame-1', usage: { inputTokens: 4, outputTokens: 5 } });
  expect(JSON.stringify(rows[1].content)).not.toContain('Error:');
  expect(rows[2]).toMatchObject({ role: 'assistant', messageKind: 'diagnostic', content: expect.stringContaining('Error:') });
  expect(rows[2].sdkUuid).toBeUndefined();
  expect(rows[2].usage).toBeUndefined();
  expect(rows[2].turnId).toBe(rows[1].turnId);
  state.exitWithoutResult = false;
  await vi.waitFor(() => expect(agent.isSessionActive()).toBe(false));
  expect(await send('second')).toMatchObject({ status: 'complete' });
  expect(agent.getBuiltinSessionCompletionTerminal()?.status).toBe('complete');
  expect(state.query).toHaveBeenCalledTimes(2);
});

it('keeps the native local command assistant UUID as an exact retry boundary', async () => {
  state.query.mockImplementation((args: Parameters<typeof fakeQuery>[0]) => {
    const query = fakeQuery(args);
    return { ...query, async next() {
      const frame = await query.next();
      const value = frame.value as { type?: string } | undefined;
      return value?.type === 'assistant'
        ? { ...frame, value: { ...value, local_command_source: 'context' } } : frame;
    } };
  });
  const workspace = join(state.home, 'native-local-command');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
  for (const text of ['/context', 'next question']) {
    let finish!: (outcome: TurnTerminalOutcome) => void;
    const terminal = new Promise<TurnTerminalOutcome>(resolve => { finish = resolve; });
    await agent.enqueueUserMessage(text, [], undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      { channelDelivery: NO_CHANNEL_DELIVERY, onTerminal: finish });
    await expect(terminal).resolves.toMatchObject({ status: 'complete' });
  }
  const rows = agent.getMessages();
  expect(rows[1]).toMatchObject({ sdkUuid: 'tail-frame-1' });
  expect(rows[1].messageKind).toBeUndefined();
  expect(await agent.retryBuiltinUserMessage(rows[2].id, async () => ({ success: true })))
    .toMatchObject({ success: true });
  expect(store.getSessionMetadata(meta.id)?.sdkResumeSessionAt).toBe('tail-frame-1');
});

it.each([false, true])('keeps the immediate native user boundary with an earlier assistant=%s', async earlierAssistant => {
  const workspace = join(state.home, 'workspace');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  const prefix = earlierAssistant ? [
    { id: 'u1', role: 'user' as const, content: 'one', timestamp: 't', sdkUuid: 'native-u1' },
    { id: 'a1', role: 'assistant' as const, content: 'one answer', timestamp: 't', sdkUuid: 'native-a1' },
  ] : [];
  const rows = [...prefix,
    { id: 'u2', role: 'user' as const, content: 'unanswered retained user', timestamp: 't', sdkUuid: 'native-u2' },
    { id: 'u3', role: 'user' as const, content: 'discard', timestamp: 't', sdkUuid: 'native-u3' },
    { id: 'a3', role: 'assistant' as const, content: 'discard answer', timestamp: 't', sdkUuid: 'native-a3' },
  ];
  const snapshot = await store.loadSessionTranscript(meta.id);
  expect(await store.appendSessionMessages(meta.id, snapshot.cursor, rows)).toMatchObject({ ok: true });
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: true });
  expect(await agent.rewindSession('u3')).toMatchObject({ success: true });
  expect(agent.getMessages().map(row => row.id)).toEqual([...prefix.map(row => row.id), 'u2']);
  expect(store.getSessionMetadata(meta.id)).toMatchObject({ sdkSessionId: meta.id, sdkResumeSessionAt: 'native-u2' });
});

async function startSdkContractSession(): Promise<Options> {
  const workspace = join(state.home, 'sdk-contract');
  await mkdir(workspace);
  const metadata = await store.createSession(workspace, { runtime: 'builtin' });
  await agent.initializeAgent(workspace, null, metadata.id, { preWarmDisabled: true });
  await agent.enqueueUserMessage('contract question', [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
  await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toBe('answer 1 full-only tail'));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  return state.query.mock.calls.findLast(([call]) => call.options.cwd === workspace)![0].options as Options;
}

it.each([
  ['v1', 'late-exit'], ['v1', 'successor-error'],
  ['v2', 'late-exit'], ['v2', 'successor-error'],
  ['v1', 'replacement-startup-error'], ['v2', 'replacement-startup-error'],
] as const)('attributes SDK failures to the current turn after Stop (%s, %s)', async (format, mode) => {
  let releaseResult!: () => void;
  const resultGate = new Promise<void>(resolve => { releaseResult = resolve; });
  releaseWrite = releaseResult;
  let resultWaiting = false;
  state.beforeResult.mockImplementation(async (result: { terminal_reason?: string }) => {
    resultWaiting = true;
    await resultGate;
    result.terminal_reason = 'aborted_streaming';
  });
  const workspace = join(state.home, 'stop-late-exit');
  await mkdir(workspace);
  const metadata = format === 'v2' ? await store.createSession(workspace, { runtime: 'builtin' })
    : { id: randomUUID(), agentDir: workspace, title: 'legacy', createdAt: 't', lastActiveAt: 't', runtime: 'builtin' as const };
  if (format === 'v1') await insertLegacyRow(metadata);
  await agent.initializeAgent(workspace, null, metadata.id, { preWarmDisabled: true });
  const send = (text: string) => agent.enqueueUserMessage(text, [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
  await send('A');
  await vi.waitFor(() => expect(resultWaiting).toBe(true));
  const aSource = (await import('../builtin-session/turn')).getCurrentTurnSourceItem()!;
  const finishQueued = vi.fn();
  if (mode === 'replacement-startup-error') {
    // B is already admitted to the turn-boundary queue. Recovery launches its
    // replacement Query without another enqueue/reset of A's stopped terminal.
    await agent.enqueueUserMessage('B', [], undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      { channelDelivery: NO_CHANNEL_DELIVERY, fromDesktopChatSend: true, queueResponseModeOverride: 'turn', onTerminal: finishQueued });
    state.query.mockImplementation(args => {
      const replacement = fakeQuery(args);
      replacement.next = async () => {
        // One failing recovery launch is sufficient; don't start background
        // pre-warm retries after the assertion's target has ended.
        (await import('../builtin-session/lifecycle')).setPreWarmDisabled(true);
        throw new Error('real replacement startup failure');
      };
      return replacement;
    });
    (await import('../builtin-session/lifecycle')).setPreWarmDisabled(false);
  }
  const stop = agent.interruptCurrentResponse();
  if (mode !== 'successor-error') {
    state.exitWithoutResult = true;
    state.throwAfterInputEnd = true;
  }
  releaseResult();
  await stop;
  if (mode !== 'replacement-startup-error') await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  if (mode !== 'successor-error') {
    const lifecycle = await import('../builtin-session/lifecycle');
    await vi.waitFor(() => expect(lifecycle.getQuerySession()).toBeNull());
    if (mode === 'replacement-startup-error') {
      await vi.waitFor(() => expect(state.events.some(([event, data]) => event === 'chat:message-error'
        && JSON.stringify(data).includes('real replacement startup failure'))).toBe(true));
      const failure = state.events.find(([event, data]) => event === 'chat:message-error'
        && JSON.stringify(data).includes('real replacement startup failure'))![1];
      expect(failure).toBe('real replacement startup failure');
      expect(agent.getBuiltinSessionCompletionTerminal()).toMatchObject({ status: 'stopped', turnId: aSource.id });
      expect(finishQueued).toHaveBeenCalledTimes(1);
      expect(finishQueued.mock.calls[0][0]).toMatchObject({ status: 'stopped' });
    } else {
      expect(state.events.filter(([event]) => event === 'chat:message-error')).toEqual([]);
      expect(agent.getBuiltinSessionCompletionTerminal()?.status).toBe('stopped');
    }
  } else {
    state.beforeResult.mockImplementation(() => { throw new Error('real successor transport failure'); });
    await send('B');
    await vi.waitFor(() => expect(agent.getBuiltinSessionCompletionTerminal()?.status).toBe('error'));
    expect(state.events.some(([event, data]) => event === 'chat:message-error'
      && JSON.stringify(data).includes('real successor transport failure'))).toBe(true);
  }
  const settledTurns = format === 'v2'
    ? [...store.getActiveSessionTranscript(metadata.id)!.writer.projection.turns.values()]
    : null;
  await store.drainSessionTranscripts();
  const restored = await store.loadSessionTranscript(metadata.id);
  expect(JSON.stringify(restored)).not.toContain('unrecognized_model');
  if (mode === 'replacement-startup-error') {
    expect(JSON.stringify(restored)).not.toContain('real replacement startup failure');
    if (format === 'v2') {
      expect(settledTurns)
        .toEqual([expect.objectContaining({ status: 'stopped' })]);
    }
  }
});

it('persists SDK cumulative usage as per-turn deltas across a Query restart', async () => {
  state.sdkCumulativeBase = { input: 0, output: 0 };
  const workspace = join(state.home, 'usage');
  await mkdir(workspace);
  const metadata = await store.createSession(workspace, { runtime: 'builtin' });
  await agent.initializeAgent(workspace, null, metadata.id, { preWarmDisabled: true });
  const send = async (text: string) => {
    await agent.enqueueUserMessage(text, [], undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
    await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  };

  await send('first');
  await send('second');
  let assistants = agent.getMessages().filter(message => message.role === 'assistant');
  expect(assistants.map(message => message.usage?.inputTokens)).toEqual([4, 4]);
  expect(assistants.map(message => message.usage?.outputTokens)).toEqual([5, 5]);
  expect(assistants[1].usage?.sdkCumulativeModelUsage?.['test-model']).toMatchObject({ inputTokens: 8, outputTokens: 10 });

  await agent.resetSession();
  state.sdkCumulativeBase = { input: 8, output: 10 };
  await agent.initializeAgent(workspace, null, metadata.id, { preWarmDisabled: true });
  await send('after restart');
  assistants = agent.getMessages().filter(message => message.role === 'assistant');
  expect(state.query.mock.calls.at(-1)?.[0].options.resume).toBe(metadata.id);
  expect(assistants.map(message => message.usage?.inputTokens)).toEqual([4, 4, 4]);
  expect(assistants[2].usage?.sdkCumulativeModelUsage?.['test-model']).toMatchObject({ inputTokens: 12, outputTokens: 15 });
});

it('resumes usage from a compact control turn that has no assistant message', async () => {
  state.sdkCumulativeBase = { input: 0, output: 0 };
  state.compactAtTurn = 2;
  const workspace = join(state.home, 'compact-usage');
  await mkdir(workspace);
  const metadata = await store.createSession(workspace, { runtime: 'builtin' });
  await agent.initializeAgent(workspace, null, metadata.id, { preWarmDisabled: true });
  const send = async (text: string) => {
    await agent.enqueueUserMessage(text, [], undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
    await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  };

  await send('first');
  await send('/compact');
  expect(agent.getMessages().filter(message => message.role === 'assistant')).toHaveLength(1);
  const turns = [...store.getActiveSessionTranscript(metadata.id)!.writer.projection.turns.values()];
  expect(turns.at(-1)?.usage?.sdkCumulativeModelUsage?.['test-model']).toMatchObject({ inputTokens: 8, outputTokens: 5 });
  expect(await store.getActiveSessionTranscript(metadata.id)!.writer.flush()).toBe(true);

  await agent.resetSession();
  state.sdkCumulativeBase = { input: 8, output: 5 };
  state.compactAtTurn = null;
  await agent.initializeAgent(workspace, null, metadata.id, { preWarmDisabled: true });
  expect([...store.getActiveSessionTranscript(metadata.id)!.writer.projection.turns.values()].at(-1)
    ?.usage?.sdkCumulativeModelUsage?.['test-model']).toMatchObject({ inputTokens: 8, outputTokens: 5 });
  await send('after compact');
  const assistants = agent.getMessages().filter(message => message.role === 'assistant');
  expect(assistants.map(message => message.usage?.inputTokens)).toEqual([4, 4]);
  expect(assistants[1].usage?.sdkCumulativeModelUsage?.['test-model']).toMatchObject({ inputTokens: 12, outputTokens: 10 });
});

it('persists an SDK conversation reset baseline through a Query restart', async () => {
  state.sdkCumulativeBase = { input: 0, output: 0 };
  state.resetAtTurn = 2;
  const workspace = join(state.home, 'reset-usage');
  await mkdir(workspace);
  const metadata = await store.createSession(workspace, { runtime: 'builtin' });
  await agent.initializeAgent(workspace, null, metadata.id, { preWarmDisabled: true });
  const send = async (text: string) => {
    await agent.enqueueUserMessage(text, [], undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
    await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  };

  await send('first');
  await send('/clear');
  const active = store.getActiveSessionTranscript(metadata.id)!;
  expect([...active.writer.projection.turns.values()].at(-1)?.usage?.sdkCumulativeModelUsage).toEqual({});
  expect(await active.writer.flush()).toBe(true);

  await agent.resetSession();
  state.sdkCumulativeBase = { input: 10, output: 10 };
  state.resetAtTurn = null;
  await agent.initializeAgent(workspace, null, metadata.id, { preWarmDisabled: true });
  await send('after reset');
  const assistant = agent.getMessages().filter(message => message.role === 'assistant').at(-1);
  expect(assistant?.usage).toMatchObject({ inputTokens: 14, outputTokens: 15 });
});

it('shows the built-in slash command when the SDK returns a same-name plugin command first', async () => {
  state.sdkCommands = [
    { name: 'compact', description: 'Plugin compact', argumentHint: '', builtin: false },
    { name: 'Compact', description: 'Claude compact', argumentHint: '', builtin: true },
  ];
  await startSdkContractSession();
  const commandEvent = state.events.find(([event, payload]) =>
    event === 'chat:slash-commands' && (payload as { source?: string }).source === 'initialize');
  expect(commandEvent?.[1]).toMatchObject({
    commands: [{ name: 'Compact', description: 'Claude compact', source: 'sdk' }],
  });
});

it('keeps product append fresh and coalesced notification receipts outside product terminal handling', async () => {
  notificationReceipts = true;
  const options = await startSdkContractSession();
  expect(options.systemPrompt).toMatchObject({ type: 'preset', snapshot: false, append: expect.any(String) });
  expect(state.events.filter(([event]) => event === 'chat:message-error')).toEqual([]);
  expect(state.events.filter(([event]) => event === 'chat:message-complete')).toHaveLength(1);
  expect(agent.getMessages().map(message => message.role)).toEqual(['user', 'assistant']);
  expect(agent.getLastBuiltinAssistantText()).toBe('answer 1 full-only tail');
});

it('keeps constrained permissions per request through replay, approval, cascade and abort', async () => {
  const options = await startSdkContractSession();
  (await import('../builtin-session/config')).configState.currentPermissionMode = 'custom';
  const ask = options.canUseTool!;
  const controller = new AbortController();
  const hints = { defaultToNo: true, suppressAlwaysAllowRule: true };
  const first = ask('WebFetch', { url: 'https://example.invalid/first' }, { signal: controller.signal, toolUseID: 'first', requestId: 'first', ...hints });
  const second = ask('WebFetch', { url: 'https://example.invalid/second' }, { signal: controller.signal, toolUseID: 'second', requestId: 'second', ...hints });
  const plain = ask('WebFetch', {}, { signal: controller.signal, toolUseID: 'plain', requestId: 'plain' });
  const pending = () => agent.getPendingInteractiveRequests().filter(row => row.type === 'permission:request')
    .map(row => row.data as { requestId: string; defaultToNo?: boolean; suppressAlwaysAllowRule?: boolean });
  expect(pending()).toHaveLength(3);
  const [p1, p2, p3] = pending();
  expect(p1).toMatchObject(hints);
  expect(state.events.find(([event]) => event === 'permission:request')?.[1]).toMatchObject(hints);
  expect(agent.handlePermissionResponse(p1.requestId, 'always_allow')).toBe(false);
  expect(pending()).toHaveLength(3);
  expect(agent.handlePermissionResponse(p3.requestId, 'always_allow')).toBe(true);
  await expect(plain).resolves.toMatchObject({ behavior: 'allow' });
  expect(pending()).toHaveLength(2); // ordinary grant cannot cascade onto restricted calls
  expect(agent.handlePermissionResponse(p1.requestId, 'allow_once')).toBe(true);
  await expect(first).resolves.toMatchObject({ behavior: 'allow' });
  expect(pending().map(row => row.requestId)).toEqual([p2.requestId]);
  const rejected = expect(second).rejects.toMatchObject({ name: 'AbortError' });
  controller.abort();
  await rejected;
  expect(pending()).toHaveLength(0);
  expect(agent.handlePermissionResponse(p2.requestId, 'allow_once')).toBe(false);
  const againController = new AbortController();
  const again = ask('WebFetch', {}, { signal: againController.signal, toolUseID: 'again', requestId: 'again', ...hints });
  expect(pending()).toHaveLength(1); // an existing broad session grant cannot swallow the hints
  const aborted = expect(again).rejects.toMatchObject({ name: 'AbortError' });
  againController.abort();
  await aborted;
});

it('explains successful shell cwd reset notices without rewriting diagnostics or trusting output', async () => {
  const options = await startSdkContractSession();
  const post = options.hooks!.PostToolUse![0].hooks[0];
  const invoke = (tool: string, stderr: string, interrupted = false) => post({
    hook_event_name: 'PostToolUse', session_id: agent.getSessionId(), transcript_path: '', cwd: options.cwd!,
    tool_name: tool, tool_input: {}, tool_use_id: 'shell-call', tool_response: { stdout: 'ok', stderr, interrupted },
  }, undefined, { signal: new AbortController().signal });
  const notice = 'Shell cwd was reset to C:\\workspace with spaces';
  for (const name of ['Bash', 'PowerShell']) {
    const result = await invoke(name, 'other warning\r\n' + notice);
    expect(result).toMatchObject({ hookSpecificOutput: {
      hookEventName: 'PostToolUse', additionalContext: expect.stringContaining('Shell cwd was reset to'),
    } });
    expect(JSON.stringify(result)).not.toContain('workspace with spaces');
    expect(result).not.toHaveProperty('hookSpecificOutput.updatedToolOutput');
  }
  for (const result of [
    await invoke('Bash', notice, true), await invoke('Bash', 'error: ' + notice),
    await invoke('Bash', notice + '\nreal failure'), await invoke('mcp__server__Bash', notice),
  ]) expect(result).toEqual({ continue: true });
});

it('checks context MCP provenance in foreground, bypass hooks and background grants', async () => {
  const options = await startSdkContractSession();
  const { configState } = await import('../builtin-session/config');
  configState.frozenSdkMcpFingerprint = 'im-bridge-tools|';
  configState.currentPermissionMode = 'custom';
  const toolName = 'mcp__im-bridge-tools__send';
  const ask = (source?: string) => options.canUseTool!(toolName, {}, {
    signal: new AbortController().signal, toolUseID: 'mcp-call', requestId: 'mcp-call',
    ...(source ? { mcpServer: { name: 'im-bridge-tools', source } } : {}),
  });
  await expect(ask('sdk')).resolves.toMatchObject({ behavior: 'allow' });
  for (const source of ['plugin', 'project', 'dynamic', 'unknown', undefined]) {
    await expect(ask(source)).resolves.toMatchObject({ behavior: 'deny' });
  }
  const pre = options.hooks!.PreToolUse![0].hooks[0];
  const base = { hook_event_name: 'PreToolUse' as const, session_id: agent.getSessionId(), transcript_path: '', cwd: '',
    tool_name: toolName, tool_input: {}, tool_use_id: 'mcp-call', permission_mode: 'bypassPermissions' };
  expect(await pre({ ...base, mcp_server: { name: 'im-bridge-tools', source: 'plugin' } }, undefined,
    { signal: new AbortController().signal })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
  configState.frozenSdkMcpFingerprint = '';
  await expect(ask('sdk')).resolves.toMatchObject({ behavior: 'deny' });

  const { recordQueryBackgroundTask } = await import('../builtin-session/lifecycle');
  recordQueryBackgroundTask(state.query.mock.results[state.query.mock.calls.findIndex(([call]) => call.options === options)]!.value, 'background-agent', {});
  configState.currentMcpServers = null;
  const userTool = 'mcp__example__write';
  const grant = options.canUseTool!(userTool, {}, { signal: new AbortController().signal,
    toolUseID: 'grant', requestId: 'grant', mcpServer: { name: 'example', source: 'dynamic' } });
  const request = agent.getPendingInteractiveRequests().find(row => row.type === 'permission:request')!.data as { requestId: string };
  expect(agent.handlePermissionResponse(request.requestId, 'always_allow')).toBe(true);
  await expect(grant).resolves.toMatchObject({ behavior: 'allow' });
  const background = options.hooks!.PermissionRequest![0].hooks[0];
  const checkBackground = (source: string) => background({ hook_event_name: 'PermissionRequest',
    session_id: agent.getSessionId(), transcript_path: '', cwd: '', agent_id: 'background-agent',
    tool_name: userTool, tool_input: {}, mcp_server: { name: 'example', source } }, undefined,
  { signal: new AbortController().signal });
  await expect(checkBackground('dynamic')).resolves.toMatchObject({ hookSpecificOutput: { decision: { behavior: 'allow' } } });
  await expect(checkBackground('plugin')).resolves.toMatchObject({ hookSpecificOutput: { decision: { behavior: 'deny' } } });
  configState.currentMcpServers = [];
  await expect(checkBackground('dynamic')).resolves.toMatchObject({ hookSpecificOutput: { decision: { behavior: 'deny' } } });
});


it.each(['defaultToNo', 'suppressAlwaysAllowRule'] as const)('honors %s on product CLI calls without removing ordinary auto-approval', async hint => {
  const options = await startSdkContractSession();
  (await import('../builtin-session/config')).configState.currentPermissionMode = 'custom';
  const input = { command: "myagents record create 'note'" };
  const base = { signal: new AbortController().signal, toolUseID: 'record', requestId: 'record' };
  await expect(options.canUseTool!('Bash', input, base)).resolves.toMatchObject({ behavior: 'allow' });
  const restricted = options.canUseTool!('Bash', input, { ...base, [hint]: true });
  const pending = agent.getPendingInteractiveRequests().find(row => row.type === 'permission:request')!;
  expect(pending.data).toMatchObject({ [hint]: true });
  expect(agent.handlePermissionResponse((pending.data as { requestId: string }).requestId, 'deny')).toBe(true);
  await expect(restricted).resolves.toMatchObject({ behavior: 'deny' });
});

it('keeps plugin MCP enablement separate from user MCP selection without granting builtin trust', async () => {
  const options = await startSdkContractSession();
  const { configState } = await import('../builtin-session/config');
  configState.currentMcpServers = [];
  configState.currentPermissionMode = 'fullAgency';
  const toolName = 'mcp__plugin_example__write';
  const mcpServer = { name: 'plugin_example', source: 'plugin' };
  const signal = new AbortController().signal;
  const pre = options.hooks!.PreToolUse![0].hooks[0];
  const base = { hook_event_name: 'PreToolUse' as const, session_id: agent.getSessionId(), transcript_path: '', cwd: '',
    tool_name: toolName, tool_input: {}, tool_use_id: 'plugin-call', permission_mode: 'bypassPermissions' };
  expect(await pre({ ...base, mcp_server: mcpServer }, undefined, { signal })).toEqual({});
  const args = { signal, toolUseID: 'plugin-call', requestId: 'plugin-call', mcpServer };
  await expect(options.canUseTool!(toolName, {}, args)).resolves.toMatchObject({ behavior: 'allow' });
  expect(await pre({ ...base, mcp_server: { ...mcpServer, source: 'dynamic' } }, undefined, { signal }))
    .toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
  configState.currentPermissionMode = 'custom';
  const restricted = options.canUseTool!(toolName, {}, args);
  const pending = agent.getPendingInteractiveRequests().find(row => row.type === 'permission:request')!;
  expect(pending).toBeDefined();
  agent.handlePermissionResponse((pending.data as { requestId: string }).requestId, 'deny');
  await expect(restricted).resolves.toMatchObject({ behavior: 'deny' });
  expect(await pre({ ...base, permission_mode: 'plan', mcp_server: mcpServer }, undefined, { signal }))
    .toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
});

it.each(['stop', 'success', 'error'] as const)('keeps successor %s independent of a delayed force-send receipt through the real SDK loop', async nextOutcome => {
  const frames: unknown[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>(resolve => { resolveClosed = resolve; });
  const received: unknown[] = [];
  let releaseReceipt!: (receipt: { still_queued: string[] }) => void;
  const delayedReceipt = new Promise<{ still_queued: string[] }>(resolve => { releaseReceipt = resolve; });
  const interrupt = vi.fn(() => delayedReceipt);
  const close = vi.fn(() => { closed = true; resolveClosed(); wake?.(); });
  releaseWrite = () => { releaseReceipt({ still_queued: [] }); close(); };
  const emit = (...messages: unknown[]) => { frames.push(...messages); wake?.(); };
  state.query.mockImplementation((args: { prompt: AsyncIterable<unknown>; options: { sessionId: string } }) => {
    const prompt = args.prompt[Symbol.asyncIterator]();
    // Transport consumes input independently of delivering result/control frames,
    // like the SDK streaming protocol. No external provider or credentials.
    void (async () => {
      while (!closed) {
        const next = await Promise.race([prompt.next(), closedPromise.then(() => ({ done: true as const, value: undefined }))]);
        if (next.done) break;
        received.push(next.value);
      }
    })();
    emit({ type: 'system', subtype: 'init', session_id: args.options.sessionId, uuid: randomUUID(),
      model: 'test-model', tools: [], mcp_servers: [] });
    return {
      async next() {
        while (!closed && !frames.length) await new Promise<void>(resolve => { wake = resolve; });
        return closed ? { done: true, value: undefined } : { done: false, value: frames.shift() };
      },
      [Symbol.asyncIterator]() { return this; },
      initializationResult: async () => ({ commands: [] }), interrupt, close,
      mcpServerStatus: async () => [], setModel: async () => undefined,
      applyFlagSettings,
      setPermissionMode: async () => undefined, setMcpServers: async () => undefined,
    };
  });
  const workspace = join(state.home, 'workspace');
  await mkdir(workspace);
  const metadata = await store.createSession(workspace, { runtime: 'builtin' });
  await agent.initializeAgent(workspace, null, metadata.id, { preWarmDisabled: true });
  const send = (text: string) => agent.enqueueUserMessage(text, [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined,
    { channelDelivery: NO_CHANNEL_DELIVERY, queueResponseModeOverride: 'realtime' });
  const assistant = (text: string) => ({ type: 'assistant', session_id: metadata.id,
    parent_tool_use_id: null, uuid: randomUUID(), message: { id: randomUUID(), role: 'assistant', model: 'test-model',
      content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 } } });
  const result = (reason: string, error = false) => ({ type: 'result', session_id: metadata.id, uuid: randomUUID(),
    subtype: error ? 'error_during_execution' : 'success', is_error: error, terminal_reason: reason,
    ...(error ? { errors: ['synthetic provider failure'] } : { result: 'answer' }),
    duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 }, permission_denials: [] });
  await send('A');
  await vi.waitFor(() => expect(received).toHaveLength(1));
  emit(assistant('A partial'));
  await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toBe('A partial'));
  const b = await send('B');
  await vi.waitFor(() => expect(received).toHaveLength(2));
  const force = agent.forceExecuteQueueItem(b.queueId!);
  expect(interrupt).toHaveBeenCalledTimes(1);
  emit(result('aborted_streaming'));
  await vi.waitFor(() => expect(state.events.some(([event, data]) => event === 'queue:started'
    && (data as { queueId?: string }).queueId === b.queueId)).toBe(true));
  await force;
  expect(agent.isSessionBusy()).toBe(true);
  const eventsAfterA = state.events.length;
  emit(assistant('B answer'));
  await vi.waitFor(() => expect(agent.getLastBuiltinAssistantText()).toBe('B answer'));
  if (nextOutcome === 'stop') {
    const stop = agent.interruptCurrentResponse();
    expect(interrupt).toHaveBeenCalledTimes(2);
    emit(result('aborted_streaming'));
    await stop;
  } else {
    emit(result(nextOutcome === 'error' ? 'error_during_execution' : 'completed', nextOutcome === 'error'));
  }
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  await store.drainSessionTranscripts();
  const bEvents = state.events.slice(eventsAfterA);
  if (nextOutcome === 'error') {
    expect(bEvents.some(([event]) => event === 'chat:agent-error')).toBe(true);
  }
  if (nextOutcome !== 'stop') {
    expect(bEvents.some(([event]) => event === 'chat:message-stopped')).toBe(false);
  }
  expect(agent.getBuiltinSessionCompletionTerminal()?.status).toBe(nextOutcome === 'stop' ? 'stopped' : nextOutcome === 'error' ? 'error' : 'complete');
  releaseReceipt({ still_queued: [] });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(close).not.toHaveBeenCalled();
});


it('consumes recovered queued input and the next direct input after a capabilities restart (#648)', async () => {
  const platform = await import('../utils/platform');
  vi.spyOn(platform, 'getCrossPlatformEnv').mockReturnValue({ home: state.home, user: 'synthetic', temp: tmpdir() });
  vi.spyOn(platform, 'getHomeDir').mockReturnValue(state.home);
  vi.spyOn(platform, 'getHomeDirOrNull').mockReturnValue(state.home);
  const diagnostic = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const workspace = join(state.home, 'restart-workspace');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  state.independentInputPump = true;
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: false });
  const send = (text: string) => agent.enqueueUserMessage(text, [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY, queueResponseModeOverride: 'turn' });
  state.beforeResult.mockImplementationOnce(async () => {
    const skill = join(workspace, '.claude', 'skills', 'synthetic-restart');
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, 'SKILL.md'), '---\nname: synthetic-restart\ndescription: Isolated restart fixture\n---\nSynthetic instructions.\n');
    agent.syncProjectUserConfig(workspace);
    expect(await send('recovered synthetic input')).toMatchObject({ queued: true });
  });
  await send('initial synthetic input');
  await vi.waitFor(() => expect(state.beforeResult).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  expect(state.query).toHaveBeenCalledTimes(2);
  await send('direct synthetic input');
  await vi.waitFor(() => expect(state.beforeResult).toHaveBeenCalledTimes(3));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  expect(state.query).toHaveBeenCalledTimes(2);
  expect(agent.getMessages().filter(row => row.role === 'user').map(row => row.content))
    .toEqual(['initial synthetic input', 'recovered synthetic input', 'direct synthetic input']);
  const traces = diagnostic.mock.calls.filter(([prefix]) => prefix === '[builtin-input]')
    .map(([, payload]) => JSON.parse(payload as string) as Record<string, unknown>);
  expect(traces.filter(row => row.phase === 'sdk-yield')).toHaveLength(3);
  expect(traces.some(row => row.phase === 'terminal-ready')).toBe(true);
  expect(new Set(traces.filter(row => row.phase === 'sdk-yield').map(row => row.inputGeneration)).size).toBe(2);
  const traceText = JSON.stringify(traces);
  expect(traceText).not.toContain('synthetic input');
  expect(traceText).not.toContain(workspace);
  expect(traces.every(row => Object.values(row).every(value => value === null || ['string', 'number', 'boolean'].includes(typeof value)))).toBe(true);
});


it('rechecks background work after awaited materialization, before SDK yield', async () => {
  const workspace = join(state.home, 'commit-background-work');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  state.independentInputPump = true;
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: false });
  const lifecycle = await import('../builtin-session/lifecycle');
  const claim = store.claimPreparedSessionForTurnAdmission;
  vi.spyOn(store, 'claimPreparedSessionForTurnAdmission').mockImplementation(async (...args) => {
    const result = await claim(...args);
    lifecycle.replaceQueryBackgroundActivity(lifecycle.getQuerySession()!, [
      { task_id: 'late-background', task_type: 'local_agent', description: 'still working' },
    ]);
    return result;
  });
  const terminal = vi.fn();
  const rollback = vi.fn(async () => {});
  const beforeDispatch = async () => ({ accepted: true, validateAtCommit: () =>
    lifecycle.hasQueryBackgroundWork()
      ? { accepted: false, code: 'goal_work_pending', rollbackBeforeReject: rollback() }
      : { accepted: true },
  });
  await agent.enqueueUserMessage('deferred continuation', [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY, beforeDispatch, onTerminal: terminal });
  await vi.waitFor(() => expect(terminal).toHaveBeenCalledOnce());
  expect(state.sdkInputs).toHaveLength(0);
  expect(rollback).toHaveBeenCalledOnce();
  expect(terminal).toHaveBeenCalledWith(expect.objectContaining({ status: 'stopped' }));
});

it('retains a direct quote as a failed draft when dispatch can no longer read it', async () => {
  const platform = await import('../utils/platform');
  vi.spyOn(platform, 'getCrossPlatformEnv').mockReturnValue({ home: state.home, user: 'synthetic', temp: tmpdir() });
  vi.spyOn(platform, 'getHomeDir').mockReturnValue(state.home);
  vi.spyOn(platform, 'getHomeDirOrNull').mockReturnValue(state.home);
  const workspace = join(state.home, 'quote-workspace');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  state.independentInputPump = true;
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: false });
  const desktopQuery = {visibleText:'draft',sessionQuotes:[{kind:'session' as const,sessionId:'source',title:'Earlier chat'}]};
  const beforeDispatch = async () => ({accepted:false,code:'SESSION_HISTORY_CHANGED',error:'source unavailable'});
  await agent.enqueueUserMessage('draft', [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY, beforeDispatch, desktopQuery });
  await vi.waitFor(()=>expect(state.events).toContainEqual(['queue:cancelled',expect.objectContaining({
    failedUserMessage:expect.objectContaining({desktopQuery,content:'draft'}),
  })]));
  expect(state.sdkInputs).toHaveLength(0);
});

it('acknowledges Stop of promoted local input without yielding it to the SDK (#648)', async () => {
  const platform = await import('../utils/platform');
  vi.spyOn(platform, 'getCrossPlatformEnv').mockReturnValue({ home: state.home, user: 'synthetic', temp: tmpdir() });
  vi.spyOn(platform, 'getHomeDir').mockReturnValue(state.home);
  vi.spyOn(platform, 'getHomeDirOrNull').mockReturnValue(state.home);
  const workspace = join(state.home, 'promotion-workspace');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  state.independentInputPump = true;
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: false });
  let release!: (result: { accepted: true }) => void;
  const gate = new Promise<{ accepted: true }>(resolve => { release = resolve; });
  releaseWrite = () => release({ accepted: true });
  const beforeDispatch = Object.assign(vi.fn(() => gate), { cancel: vi.fn(async () => { release({ accepted: true }); }) });
  const terminal = vi.fn();
  const send = agent.enqueueUserMessage('cancelled synthetic input', [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY, beforeDispatch, onTerminal: terminal });
  await vi.waitFor(() => expect(beforeDispatch).toHaveBeenCalledOnce());
  await expect(agent.interruptCurrentResponse()).resolves.toBe(true);
  await send;
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  expect(state.sdkInputs).toHaveLength(0);
  expect(state.beforeResult).not.toHaveBeenCalled();
  expect(state.query).toHaveBeenCalledOnce();
  expect(terminal).toHaveBeenCalledOnce();
  expect(terminal).toHaveBeenCalledWith(expect.objectContaining({ status: 'stopped' }));
});


it('does not resurrect cancelled promoted input during a capability change (#648 review)', async () => {
  const platform = await import('../utils/platform');
  vi.spyOn(platform, 'getCrossPlatformEnv').mockReturnValue({ home: state.home, user: 'synthetic', temp: tmpdir() });
  vi.spyOn(platform, 'getHomeDir').mockReturnValue(state.home);
  vi.spyOn(platform, 'getHomeDirOrNull').mockReturnValue(state.home);
  const workspace = join(state.home, 'cancel-requeue-workspace'); await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  state.independentInputPump = true;
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: false });
  const lifecycle = await import('../builtin-session/lifecycle');
  const { promise, resolve } = Promise.withResolvers<{ ok: true }>();
  const mutation = vi.spyOn(lifecycle, 'getQueryMcpMutation').mockReturnValueOnce({ generation: 1, promise });
  const terminal = vi.fn();
  await agent.enqueueUserMessage('cancelled synthetic input', [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY, onTerminal: terminal });
  await vi.waitFor(() => expect(mutation).toHaveBeenCalled());
  const skill = join(workspace, '.claude', 'skills', 'synthetic-change');
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, 'SKILL.md'), '---\nname: synthetic-change\ndescription: Isolated cancel fixture\n---\nSynthetic.\n');
  agent.syncProjectUserConfig(workspace);
  await expect(agent.interruptCurrentResponse()).resolves.toBe(true);
  resolve({ ok: true });
  await vi.waitFor(() => expect(lifecycle.hasMessageResolver()).toBe(true));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  expect(state.sdkInputs).toHaveLength(0);
  expect(state.beforeResult).not.toHaveBeenCalled();
  expect(terminal).toHaveBeenCalledOnce();
  expect(terminal).toHaveBeenCalledWith(expect.objectContaining({ status: 'stopped' }));
});


// Change capabilities between enqueue and the generator's pre-dispatch check.
function changeSkillsOnNextPromotion(queue: typeof import('../builtin-session/queue'), workspace: string) {
  const begin = queue.beginPromotedItem;
  vi.spyOn(queue, 'beginPromotedItem').mockImplementationOnce(item => {
    begin(item);
    const skill = join(workspace, '.claude', 'skills', 'changed');
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), '---\nname: changed\ndescription: fixture\n---\nSynthetic.\n');
  });
}

it.each(['ambient', 'stop'] as const)('recovers capability rebuild input with %s background ownership (#676)', async mode => {
  const workspace = join(state.home, 'rebuild-owner');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  state.independentInputPump = true;
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: false });
  const lifecycle = await import('../builtin-session/lifecycle');
  const queue = await import('../builtin-session/queue');
  const config = await import('../builtin-session/config');
  const send = (text: string) => agent.enqueueUserMessage(text, [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY, queueResponseModeOverride: 'turn' });
  await send('old conversation');
  await vi.waitFor(() => expect(state.beforeResult).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  const oldQuery = lifecycle.getQuerySession()!;
  lifecycle.recordQueryBackgroundTask(oldQuery, 'long-lived-task', { description: 'task display record' });
  lifecycle.replaceQueryBackgroundActivity(oldQuery, [{
    task_id: 'long-lived-task', task_type: 'local_agent', description: 'current activity', ambient: mode === 'ambient',
  }]);
  changeSkillsOnNextPromotion(queue, workspace);
  const input = await send('rebuild input');
  if (mode === 'stop') {
    await vi.waitFor(() => {
      expect(config.hasDeferredRestart()).toBe(true);
      expect(queue.getMessageQueue().some(item => item.id === input.queueId)).toBe(true);
      expect(lifecycle.hasMessageResolver()).toBe(false);
    });
    await expect(agent.interruptCurrentResponse()).resolves.toBe(true);
    await send('after stop');
  }
  await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(2));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  expect(state.query).toHaveBeenCalledTimes(2);
  expect(lifecycle.getQuerySession()).not.toBe(oldQuery);
  expect(state.query.mock.calls[1][0].options.resume).toBe(meta.id);
  expect(agent.getMessages().filter(row => row.role === 'user').map(row => row.content))
    .toEqual(mode === 'stop' ? ['old conversation', 'rebuild input', 'after stop'] : ['old conversation', 'rebuild input']);
  expect(JSON.stringify(state.sdkInputs[1])).toContain(mode === 'stop' ? 'after stop' : 'rebuild input');
  if (mode === 'stop') expect(JSON.stringify(state.sdkInputs[1])).not.toContain('rebuild input');
});


it('releases a deferred rebuild when the SDK background snapshot becomes empty (#676)', async () => {
  const workspace = join(state.home, 'background-rebuild');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  state.independentInputPump = true;
  state.backgroundTask = true;
  state.backgroundTaskGate = new Promise<void>(resolve => { releaseWrite = resolve; });
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: false });
  const send = (text: string) => agent.enqueueUserMessage(text, [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY, queueResponseModeOverride: 'turn' });
  await send('start background work');
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  await vi.waitFor(() => expect(state.beforeResult).toHaveBeenCalledOnce());
  const lifecycle = await import('../builtin-session/lifecycle');
  const queue = await import('../builtin-session/queue');
  changeSkillsOnNextPromotion(queue, workspace);
  const pending = await send('queued behind real background work');
  await vi.waitFor(() => expect(queue.getMessageQueue().some(item => item.id === pending.queueId)).toBe(true));
  expect(lifecycle.hasQueryBackgroundWork()).toBe(true);
  expect(state.sdkInputs).toHaveLength(1);
  state.backgroundTask = false;
  releaseWrite!(); releaseWrite = undefined;
  await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(2));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  expect(state.query).toHaveBeenCalledTimes(2);
  expect(state.query.mock.calls[1][0].options.resume).toBe(meta.id);
});

it.each(['capability-rebuild', 'assistant-boundary'] as const)(
  'starts fresh turn accounting for %s instead of inheriting prior metrics', async boundary => {
    const workspace = join(state.home, 'turn-accounting');
    await mkdir(workspace);
    const meta = await store.createSession(workspace, { runtime: 'builtin' });
    const clockBase = Date.now();
  let now = clockBase;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    state.toolFrames = true;
    state.independentInputPump = boundary === 'capability-rebuild';
    state.queuedFollowup = boundary === 'assistant-boundary';
    state.beforeResult.mockImplementationOnce(() => {
      now = clockBase + 1_000;
      state.toolFrames = false;
    }).mockImplementationOnce(() => { now = clockBase + 191_000; });
    if (boundary === 'assistant-boundary') {
      state.beforeFrame.mockImplementation((frame: { type?: string; subtype?: string }) => {
        // The second assistant begins well after the previous result. No new
        // generator yield: this input was already delivered during the old turn.
        if (state.beforeResult.mock.calls.length === 1 && frame.type === 'stream_event') now = clockBase + 190_000;
      });
    }
    await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: false });
    const send = (text: string) => agent.enqueueUserMessage(text, [], undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      { channelDelivery: NO_CHANNEL_DELIVERY, queueResponseModeOverride: 'realtime' });
    await send('first turn with a tool');
    if (boundary === 'capability-rebuild') {
      await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
      now = clockBase + 190_000;
      state.replayInputs = true;
      const skill = join(workspace, '.claude', 'skills', 'changed');
      await mkdir(skill, { recursive: true });
      await writeFile(join(skill, 'SKILL.md'), '---\nname: changed\ndescription: fixture\n---\nSynthetic.\n');
      await send('new independent turn after capability change');
    }
    await vi.waitFor(() => expect(state.beforeResult).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
    const replies = agent.getMessages().filter(row => row.role === 'assistant');
    expect(replies[0].toolCount).toBe(1);
    expect(replies.at(-1)?.toolCount).toBe(0);
    expect(replies.at(-1)?.durationMs).toBe(1_000);
    expect(replies.at(-1)?.completedAt).toEqual(expect.any(String));
    const engine = (await import('../session-engine/builtin-adapter')).createBuiltinSessionEngine();
    expect(engine.getStreamReplaySnapshot({ includeHistory: true }).replayMessages.filter(row => row.role === 'assistant').at(-1)?.completedAt)
      .toBe(replies.at(-1)?.completedAt);
    await store.releaseSessionTranscriptForBinding(meta.id);
    const persisted = await store.getSessionData(meta.id);
    expect(persisted).not.toBeNull();
    expect(persisted?.messages.filter(row => row.role === 'assistant').at(-1)?.completedAt).toBe(replies.at(-1)?.completedAt);

  },
);

it('retains active-turn accounting when a realtime input is consumed before its result', async () => {
  const workspace = join(state.home, 'realtime-accounting');
  await mkdir(workspace);
  const meta = await store.createSession(workspace, { runtime: 'builtin' });
  state.independentInputPump = true;
  state.toolFrames = true;
  const clockBase = Date.now();
  let now = clockBase;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  await agent.initializeAgent(workspace, null, meta.id, { preWarmDisabled: false });
  const send = (text: string) => agent.enqueueUserMessage(text, [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined,
    { channelDelivery: NO_CHANNEL_DELIVERY, queueResponseModeOverride: 'realtime' });
  state.beforeResult.mockImplementationOnce(async () => {
    now = clockBase + 5_000;
    expect(await send('same-turn followup')).toMatchObject({ queued: true });
    await vi.waitFor(() => expect(state.sdkInputs).toHaveLength(2));
    return true; // SDK consumption replay, before the original terminal.
  }).mockImplementationOnce(() => { now = clockBase + 6_000; });
  await send('root input');
  await vi.waitFor(() => expect(state.beforeResult).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  await vi.waitFor(() => expect(state.events.filter(([event]) => event === 'chat:message-complete').at(-1)?.[1])
    .toMatchObject({ tool_count: 1, duration_ms: 6_000 }));
});

it('counts the first tool of a boundary-consumed legacy turn before async plan preparation', async () => {
  const workspace = join(state.home, 'legacy-boundary-accounting');
  await mkdir(workspace);
  const sessionId = randomUUID();
  await insertLegacyRow({ id: sessionId, agentDir: workspace, title: 'legacy',
    createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), runtime: 'builtin' });
  state.queuedFollowup = true;
  state.protocolFrames = [
    { type: 'stream_event', event: { type: 'content_block_start', index: 1,
      content_block: { type: 'tool_use', id: 'boundary-tool', name: 'Read', input: {} } } },
    { type: 'stream_event', event: { type: 'content_block_stop', index: 1 } },
  ];
  await agent.initializeAgent(workspace, null, sessionId, { preWarmDisabled: true });
  await agent.enqueueUserMessage('first question', [], undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, { channelDelivery: NO_CHANNEL_DELIVERY });
  await vi.waitFor(() => expect(state.beforeResult).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(agent.isSessionBusy()).toBe(false));
  await vi.waitFor(() => expect(state.events.filter(([event]) => event === 'chat:message-complete')).toHaveLength(2));
  expect(state.events.filter(([event]) => event === 'chat:message-complete').at(-1)?.[1])
    .toMatchObject({ tool_count: 1, completed_at: expect.any(String) });
});
