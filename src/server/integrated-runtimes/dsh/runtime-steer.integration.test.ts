import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PRESET_PROVIDERS } from '../../../shared/config-types';
import { RuntimeSteerUnavailableError, type UnifiedEvent } from '../../runtimes/types';
import { DshRuntime } from './runtime';
import { DshAttachmentRegistry } from './attachments';
import { compileDshProductExtensionPlane } from './extension-compiler';
import { dshSessionOwnedPaths } from './owned-paths';
import type { DshRpcObject } from './protocol-types';

const fixture = vi.hoisted(() => ({ home: '', extensionRevision: '', request: vi.fn(), notify: (_params: DshRpcObject): unknown => undefined }));
vi.mock('../../utils/platform', async original => ({ ...await original<typeof import('../../utils/platform')>(), getHomeDir: () => fixture.home }));
vi.mock('../../utils/runtime', () => ({ getBundledNodePath: () => join(fixture.home, 'node') }));
vi.mock('../../utils/shell', () => ({ ensureShellPath: async () => '' }));
vi.mock('../../utils/sidecar-port', () => ({ getSidecarPort: () => 12345 }));
vi.mock('../../SessionStore', () => ({ getSessionMetadata: () => ({ providerRoute: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-flash' } }) }));
vi.mock('../../session-engine/dsh-mutation-recovery', () => ({ recoverPendingDshMutation: vi.fn(async () => ({ recovered: false, productDeleted: false })) }));
vi.mock('../../utils/admin-config', () => ({
  loadConfig: () => ({}), findProjectAgentByWorkspacePath: () => undefined,
  findEffectiveProvider: () => PRESET_PROVIDERS.find(provider => provider.id === 'deepseek'),
  resolveProviderEnv: () => ({ providerId: 'deepseek', apiProtocol: 'anthropic', authType: 'api_key', apiKey: 'synthetic', baseUrl: 'http://127.0.0.1:1' }),
}));
vi.mock('./installation', () => ({ resolveDshRuntimeInstallation: async (options: unknown) => options }));
vi.mock('./process-host', async original => ({
  ...await original<typeof import('./process-host')>(),
  DshRuntimeProcessHost: class {
    bindSessionPorts(_host: unknown, notifications: Record<string, (params: DshRpcObject) => unknown>) {
      fixture.notify = notifications['runtime/event'];
    }
    identity = { runtimeGeneration: 'generation-1' };
    state = 'protocol-ready';
    pid = 1;
    start = async () => this.identity;
    request = (method: string, params: DshRpcObject, options?: unknown) => fixture.request(method, params, options);
    stop = async () => { this.state = 'stopped'; };
  },
}));

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (fixture.home) await rm(fixture.home, { recursive: true, force: true });
});

describe('DSH native collaboration boundaries', () => {
  async function bindRuntime(reasoningEffort?: string, initialState?: 'ready' | 'recovery_required') {
    fixture.request.mockReset();
    fixture.home = await mkdtemp(join(tmpdir(), 'myagents-dsh-steer-'));
    await writeFile(join(fixture.home, 'node'), 'synthetic fixture');
    await mkdir(join(fixture.home, 'integrated-runtimes/dsh/runtime-artifact'), { recursive: true });
    const workspacePath = join(fixture.home, 'workspace'); await mkdir(workspacePath);
    vi.stubEnv('MYAGENTS_INTERNAL_CLI_TOKEN', 'synthetic');
    const ready = { runtimeSessionId: 'runtime-1', state: 'ready', durableHead: { sequence: 0 }, toolCatalog: { effectiveTools: [] }, extensionCatalog: { digest: 'a'.repeat(64) } };
    fixture.request.mockImplementation(async (method: string, params: DshRpcObject) => {
      switch (method) {
        case 'extension/replace': {
          const registry = new DshAttachmentRegistry(dshSessionOwnedPaths(join(fixture.home, '.myagents'), 'session-steer-reject').attachmentRoot);
          await registry.initialize();
          const snapshot = await registry.readJson(params.snapshotAttachment as { attachmentId: string; mimeType: string; sizeBytes: number; sha256: string }) as { revision: string };
          fixture.extensionRevision = snapshot.revision;
          return { state: 'applied', desiredRevision: snapshot.revision, effectiveRevision: snapshot.revision };
        }
        case 'extension/catalog': return { digest: 'a'.repeat(64), revision: fixture.extensionRevision, skills: [], tools: [] };
        case 'session/create': return ready;
        case 'session/resume': {
          const first = fixture.request.mock.calls.filter(([name]) => name === method).length === 1;
          if (first && initialState === 'recovery_required') {
            return { runtimeSessionId: 'runtime-1', state: 'recovery_required', unsettledMutations: ['rewind'] };
          }
          return { ...ready, durableHead: { sequence: first ? 100 : 5 } };
        }
        case 'config/apply': return { state: 'applied', effectiveRevision: params.revision };
        case 'permission/rules/list': return { permissionMode: 'full-autonomous', revision: 'policy-1', autoAllowTools: [], rules: [] };
        case 'turn/start': return { state: 'accepted' };
        case 'turn/followUp': throw Object.assign(new Error('native root just ended'), { code: 'turn_not_active' });
        case 'turn/interrupt':
        case 'session/close': return {};
        default: throw new Error(`Unexpected fixture request: ${method}`);
      }
    });
    const runtime = new DshRuntime();
    const events: UnifiedEvent[] = [];
    const options = { sessionId: 'session-steer-reject', workspacePath, reasoningEffort, resumeSessionId: initialState ? 'runtime-1' : undefined, permissionMode: 'full-autonomous', scenario: { type: 'desktop' as const } };
    const warm = await runtime.prewarmUnbound(options);
    expect(fixture.request).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    const process = await warm.bind(options, event => events.push(event));
    return { runtime, process, options, events, workspacePath };
  }

  it.each(['recovery_required', 'ready'] as const)('reads the recovered history length on the same admission after %s', async state => {
    const { recoverPendingDshMutation } = await import('../../session-engine/dsh-mutation-recovery');
    vi.mocked(recoverPendingDshMutation).mockResolvedValueOnce({ recovered: true, productDeleted: false });
    vi.spyOn(await import('../../session-engine/dsh-turn-reconciliation'), 'reconcileDshTurnsAtStartup')
      .mockResolvedValueOnce({ transcriptChanged: false, reconciledOperations: 0, settledTurnIds: [] });
    const { runtime, process } = await bindRuntime(undefined, state);
    try {
      const requests = fixture.request.mock.calls.filter(([name]) => name === 'session/resume');
      expect(requests).toHaveLength(2);
      expect(requests[1][1]).toEqual(requests[0][1]);
      expect(process).toMatchObject({ initialHistoryLength: 5 });
      await runtime.sendMessage(process, 'Next turn');
      expect(fixture.request.mock.calls.filter(([name]) => name === 'turn/start')).toHaveLength(1);
    } finally { await runtime.stopSession(process); }
  });

  it('clears an effort from startup when the live setter receives the default', async () => {
    const { runtime, process } = await bindRuntime('max');
    try {
      await runtime.setReasoningEffort(process, undefined);
      await runtime.sendMessage(process, 'Next turn');
      const efforts = fixture.request.mock.calls.filter(([method]) => method === 'config/apply')
        .map(([, params]) => params.provider.effort);
      // The native DeepSeek default is high. A reset must not read max from startup again.
      expect(efforts).toEqual(['max', 'high']);
    } finally { await runtime.stopSession(process); }
  });

  it('binds title generation to the owning session and model without creating another turn', async () => {
    const { runtime, process, options } = await bindRuntime();
    try {
      expect(process.captureTitleQuery?.('another-session')).toBeUndefined();
      const query = process.captureTitleQuery?.(options.sessionId);
      const revision = fixture.request.mock.calls.find(call => call[0] === 'session/create')![1].provider.revision;
      const request = { prompt: '摘要', systemPrompt: '生成标题', signal: new AbortController().signal };
      fixture.request.mockClear().mockResolvedValueOnce({ state: 'succeeded', text: '登录修复' });
      await expect(query?.(request)).resolves.toBe('登录修复');
      expect(fixture.request).toHaveBeenCalledOnce();
      expect(fixture.request).toHaveBeenCalledWith('utility/run', {
        clientOperationId: expect.any(String), modelProfileRevision: revision,
        prompt: request.prompt, systemPrompt: request.systemPrompt, maxTokens: expect.any(Number),
      }, { signal: request.signal });
      fixture.request.mockResolvedValueOnce({ state: 'failed', text: '未完成' });
      await expect(query?.(request)).resolves.toBeNull();
      await runtime.stopSession(process);
      fixture.request.mockClear();
      await expect(query?.(request)).resolves.toBeNull();
      expect(fixture.request).not.toHaveBeenCalled();
    } finally { await runtime.stopSession(process); }
  });

  it('keeps Plan independent of permission and reports definite realtime rejection through the actual adapter', async () => {
    const { runtime, process, events, workspacePath } = await bindRuntime();
    try {
      const liveSource = { revision: 'live-extensions', workspacePath,
        skills: [], commands: [], agents: [], mcpServers: [], dynamicTools: [] };
      const liveRevision = compileDshProductExtensionPlane(liveSource).snapshot.revision;
      expect(await runtime.replaceDshExtensions(process, liveSource)).toMatchObject({
        state: 'applied', desiredRevision: liveRevision,
        effectiveRevision: liveRevision,
      });
      expect(fixture.request.mock.calls.filter(call => call[0] === 'extension/replace')).toHaveLength(2);
      const publication = vi.spyOn(DshAttachmentRegistry.prototype, 'publishJson');
      publication.mockRejectedValueOnce(new Error('synthetic disk failure'));
      await expect(runtime.replaceDshExtensions(process, { ...liveSource, revision: 'unpublished' }))
        .rejects.toThrow('synthetic disk failure');
      expect(fixture.request.mock.calls.filter(call => call[0] === 'extension/replace')).toHaveLength(2);
      expect(await runtime.reconcileDshExtensions(process)).toBeNull();
      expect(fixture.extensionRevision).toBe(liveRevision);
      events.length = 0;
      await fixture.notify({
        runtimeGeneration: 'generation-1', productSessionId: 'session-steer-reject',
        runtimeSessionId: 'runtime-1', sequence: 1, emittedAt: '2026-10-04T00:00:00.000Z',
        event: { kind: 'plan', mode: 'plan', revision: 'plan-revision-1' },
      });
      // Native Plan state has its own owner; it cannot publish a permission
      // projection that overwrites the Product Session's desired mode.
      expect(events).toEqual([]);
      await runtime.sendMessage(process, 'A', [], { clientUserMessageId: 'user-A', clientOperationId: 'root-A', allowRealtimeSteer: true });
      const beforeDispatch = vi.fn(async () => {});
      await expect(runtime.steerMessage(process, 'C', [], { clientUserMessageId: 'user-C', clientOperationId: 'root-A', beforeDispatch }))
        .rejects.toBeInstanceOf(RuntimeSteerUnavailableError);
      expect(beforeDispatch).toHaveBeenCalledWith({ clientOperationId: 'root-A', inputFingerprint: expect.any(String) });
      expect(fixture.request.mock.calls.filter(call => call[0] === 'turn/followUp')).toHaveLength(1);
      expect(fixture.request.mock.calls.some(call => call[0] === 'session/history')).toBe(false);
      let releasePublication!: (value: Awaited<ReturnType<DshAttachmentRegistry['publishJson']>>) => void;
      let publicationStarted!: () => void;
      const started = new Promise<void>(resolve => { publicationStarted = resolve; });
      publication.mockImplementationOnce(() => {
        publicationStarted();
        return new Promise(resolve => { releasePublication = resolve; });
      });
      const dispatcher = { descriptors: [], dispatch: vi.fn(), dispose: vi.fn() };
      const replacement = runtime.replaceDshExtensions(process, {
        ...liveSource, revision: 'closing-generation', hostToolDispatcher: dispatcher,
      });
      const rejection = expect(replacement).rejects.toThrow('DSH extension owner is closed');
      await started;
      await runtime.stopSession(process);
      expect(dispatcher.dispose).not.toHaveBeenCalled();
      releasePublication({ attachmentId: `sha256:${'b'.repeat(64)}`, mimeType: 'application/json',
        sizeBytes: 1, sha256: 'b'.repeat(64) });
      await rejection;
      expect(dispatcher.dispose).toHaveBeenCalledTimes(1);
      expect(fixture.request.mock.calls.filter(call => call[0] === 'extension/replace')).toHaveLength(2);
    } finally { await runtime.stopSession(process); }
  });
});
