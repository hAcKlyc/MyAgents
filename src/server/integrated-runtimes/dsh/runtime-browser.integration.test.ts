import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PRESET_PROVIDERS, PRESET_MCP_SERVERS } from '../../../shared/config-types';
import { type UnifiedEvent } from '../../runtimes/types';
import { DshRuntime } from './runtime';
import { DshAttachmentRegistry } from './attachments';
import { dshSessionOwnedPaths } from './owned-paths';
import type { DshRpcObject } from './protocol-types';

const fixture = vi.hoisted(() => ({ home: '', extensionRevision: '', snapshot: {} as DshRpcObject, adopt: vi.fn(), acquire: vi.fn(), request: vi.fn(), notify: (_params: DshRpcObject): unknown => undefined }));
vi.mock('../../utils/platform', async original => ({ ...await original<typeof import('../../utils/platform')>(), getHomeDir: () => fixture.home }));
vi.mock('../../utils/runtime', () => ({
  getBundledNodePath: () => join(fixture.home, 'node'), getBundledNodeDir: () => null, getSystemNodeDirs: () => [],
}));
vi.mock('../../utils/shell', () => ({ ensureShellPath: async () => '' }));
vi.mock('../../utils/sidecar-port', () => ({ getSidecarPort: () => 12345 }));
vi.mock('../../SessionStore', () => ({ getSessionMetadata: () => ({ providerRoute: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-flash' } }) }));
vi.mock('../../session-engine/dsh-turn-reconciliation', async original => ({ ...await original<typeof import('../../session-engine/dsh-turn-reconciliation')>(), reconcileDshTurnsAtStartup: async () => ({ transcriptChanged: false, reconciledOperations: 0, settledTurnIds: [] }) }));
vi.mock('../../session-engine/dsh-mutation-recovery', () => ({ recoverPendingDshMutation: async () => ({ recovered: false }) }));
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
    request = (method: string, params: DshRpcObject) => fixture.request(method, params);
    stop = async () => { this.state = 'stopped'; };
  },
}));

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (fixture.home) await rm(fixture.home, { recursive: true, force: true });
});


vi.mock('../../browser-host/capability-client', () => ({ retireBrowserRuntime: vi.fn(), adoptBrowserProductSession: fixture.adopt, acquireBrowserCapability: fixture.acquire }));

describe('DSH product Browser capability lifecycle', () => {
  it.each([
    [false, false, false, undefined], [true, false, false, undefined],
    [false, true, false, undefined], [true, true, false, undefined], [false, false, true, undefined],
    [false, false, true, 'immediate'], [false, false, true, 'late'], [false, false, true, 'persistent'],
    [false, false, false, 'immediate'], [false, false, false, 'late'], [false, false, false, 'persistent'],
    [false, false, true, 'slow recovery'], [false, false, false, 'slow recovery'],
  ] as const)('projects the owner and refreshes at a boundary (resume=%s, rejected replacement=%s, CLI=%s, failure=%s)', async (resume, rejectReplacement, cli, failure) => {
    const browserId = cli ? 'playwright' : 'myagents-browser';
    const recoveryRevision = failure === 'slow recovery' ? 3 : 2;
    fixture.home = await mkdtemp(join(tmpdir(), 'dsh-browser-'));
    await writeFile(join(fixture.home, 'node'), 'synthetic fixture');
    await mkdir(join(fixture.home, 'integrated-runtimes/dsh/runtime-artifact'), { recursive: true });
    const workspacePath = join(fixture.home, 'workspace'); await mkdir(workspacePath);
    vi.stubEnv('MYAGENTS_INTERNAL_CLI_TOKEN', 'synthetic');
    fixture.adopt.mockReset().mockResolvedValue(undefined);
    fixture.acquire.mockReset().mockResolvedValue({ url: 'http://127.0.0.1:31337/mcp/playwright', token: 'a'.repeat(32), hostGeneration: 1 });
    let rejectNextReplacement = false;
    const revisions = new Map<string, unknown>();
    fixture.request.mockReset().mockImplementation(async (method: string, params: DshRpcObject) => {
      switch (method) {
        case 'extension/replace': {
          const registry = new DshAttachmentRegistry(dshSessionOwnedPaths(join(fixture.home, '.myagents'), 'product-browser').attachmentRoot);
          await registry.initialize();
          const candidate = await registry.readJson(params.snapshotAttachment as { attachmentId: string; mimeType: string; sizeBytes: number; sha256: string }) as DshRpcObject;
          const revision = String(candidate.revision);
          if (revisions.has(revision) && revisions.get(revision) !== candidate.digest) throw new Error('extension_revision_conflict');
          revisions.set(revision, candidate.digest);
          if (rejectNextReplacement) {
            rejectNextReplacement = false;
            return { state: 'failed', desiredRevision: revision, effectiveRevision: fixture.extensionRevision };
          }
          fixture.snapshot = candidate;
          fixture.extensionRevision = revision;
          if (((cli || failure) && revisions.size < recoveryRevision) || failure === 'persistent') return {
            state: 'applied', desiredRevision: revision, effectiveRevision: revision,
            components: [{ key: `mcp:${browserId}`, state: 'degraded', reason:
              !failure || failure === 'late' || revisions.size === 2 && failure === 'slow recovery'
                ? 'mcp_browser_preparing' : 'mcp_prepare_failed' }],
          };
          return { state: 'applied', desiredRevision: fixture.extensionRevision, effectiveRevision: fixture.extensionRevision };
        }
        case 'extension/status': return {
          state: 'applied', desiredRevision: fixture.extensionRevision, effectiveRevision: fixture.extensionRevision,
          components: [{ key: `mcp:${browserId}`, state: 'degraded', reason: failure === 'late' ? 'mcp_prepare_failed' : 'mcp_browser_prepared' }],
        };
        case 'extension/catalog': return { digest: 'a'.repeat(64), revision: fixture.extensionRevision, skills: [{ name: 'fixture' }],
          tools: failure && failure !== 'persistent' && revisions.size >= recoveryRevision ? [`mcp__${browserId}__browser_snapshot`] : [] };
        case 'session/resume':
        case 'session/create': return { runtimeSessionId: 'native-browser', state: 'ready', durableHead: { sequence: 0 }, toolCatalog: { effectiveTools: [] }, extensionCatalog: { digest: 'a'.repeat(64) } };
        case 'config/apply': return { state: 'applied', effectiveRevision: params.revision };
        case 'permission/rules/list': return { permissionMode: 'full-autonomous', revision: 'policy-1', autoAllowTools: [], rules: [] };
        case 'turn/start': return { state: 'accepted' };
        case 'turn/interrupt':
        case 'session/close': return {};
        default: throw new Error(`Unexpected fixture request: ${method}`);
      }
    });
    const runtime = new DshRuntime();
    const events: UnifiedEvent[] = [];
    const dispatcher = { descriptors: [], dispatch: vi.fn(), dispose: vi.fn() };
    const rejectedDispatcher = { descriptors: [], dispatch: vi.fn(), dispose: vi.fn() };
    const redundantDispatcher = { descriptors: [], dispatch: vi.fn(), dispose: vi.fn() };
    const skillPath = join(workspacePath, 'SKILL.md');
    const skillContent = '---\nname: fixture\ndescription: Browser fixture\n---\nFrozen instructions.';
    await writeFile(skillPath, skillContent);
    const source = { revision: 'browser-config', workspacePath,
      skills: [{ name: 'fixture', description: 'Browser fixture', path: skillPath, scope: 'project' as const,
        sourceId: 'workspace', contentSha256: createHash('sha256').update(skillContent).digest('hex') }], commands: [], agents: [],
      mcpServers: PRESET_MCP_SERVERS.filter(server => server.id === browserId), dynamicTools: [], hostToolDispatcher: dispatcher };
    const process = await runtime.startSession({ sessionId: 'product-browser', workspacePath,
      resumeSessionId: resume ? 'native-browser' : undefined, permissionMode: 'full-autonomous', scenario: { type: 'desktop' }, dshExtensions: source }, event => events.push(event));
    try {
      if (failure) {
        const first = fixture.extensionRevision;
        const finish = (sequence: number) => fixture.notify({
          runtimeGeneration: 'generation-1', productSessionId: 'product-browser', runtimeSessionId: 'native-browser',
          sequence, emittedAt: '2026-12-27T00:00:00.000Z',
          event: { kind: 'turn_terminal', clientOperationId: `turn-${sequence}`,
            terminal: { kind: 'succeeded', assistantEventId: `assistant-${sequence}` } },
        });
        await rm(skillPath);
        await runtime.sendMessage(process, 'read a file', [], { clientUserMessageId: 'user-1', clientOperationId: 'turn-1' });
        expect(fixture.extensionRevision).toBe(first);
        await finish(1);
        await runtime.sendMessage(process, 'continue', [], { clientUserMessageId: 'user-2', clientOperationId: 'turn-2' });
        expect(fixture.extensionRevision).not.toBe(first);
        expect(fixture.snapshot.components).toContainEqual(expect.objectContaining({ kind: 'skill', id: 'fixture' }));
        const tools = failure === 'persistent' ? [] : [`mcp__${browserId}__browser_snapshot`];
        expect(events.filter(event => event.kind === 'runtime_tool_catalog').at(-1))
          .toMatchObject({ tools: failure === 'slow recovery' ? [] : tools });
        await finish(2);
        await runtime.sendMessage(process, 'another input', [], { clientUserMessageId: 'user-3', clientOperationId: 'turn-3' });
        expect(events.filter(event => event.kind === 'runtime_tool_catalog').at(-1)).toMatchObject({ tools });
        expect(fixture.request.mock.calls.filter(([method]) => method === 'extension/replace')).toHaveLength(recoveryRevision);
        expect(fixture.request.mock.calls.filter(([method]) => method === 'extension/catalog')).toHaveLength(recoveryRevision);
        expect(fixture.request.mock.calls.filter(([method]) => method === 'session/create')).toHaveLength(1);
        expect(fixture.request.mock.calls.filter(([method]) => method === 'turn/start').map(([, params]) => params.clientOperationId))
          .toEqual(['turn-1', 'turn-2', 'turn-3']);
        return;
      }
      if (cli) {
        const first = fixture.extensionRevision;
        const profile = fixture.snapshot.mcpLaunchPolicy;
        expect(profile).toMatchObject({ profiles: [{
          argv: [expect.any(String), expect.stringMatching(/@playwright[/\\]mcp[/\\]cli\.js$/), ...source.mcpServers[0].args!.slice(1)],
        }] });
        await rm(skillPath);
        await runtime.sendMessage(process, 'continue', [], { clientUserMessageId: 'browser-user', clientOperationId: 'browser-turn' });
        expect(fixture.extensionRevision).not.toBe(first);
        expect(fixture.snapshot.components).toContainEqual(expect.objectContaining({ kind: 'skill', id: 'fixture' }));
        expect(fixture.snapshot.mcpLaunchPolicy).toMatchObject({
          profiles: (profile as { profiles: unknown[] }).profiles,
        });
        expect(fixture.request.mock.calls.filter(([method]) => method === 'extension/catalog')).toHaveLength(2);
        expect(fixture.acquire).not.toHaveBeenCalled();
        return;
      }
      expect(fixture.adopt).toHaveBeenCalledWith('product-browser');
      expect(fixture.adopt.mock.invocationCallOrder[0]).toBeLessThan(fixture.acquire.mock.invocationCallOrder[0]);
      expect(fixture.snapshot.components).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'myagents-browser',
        descriptor: expect.objectContaining({ transport: 'http', url: 'http://127.0.0.1:31337/mcp/playwright', credential: expect.objectContaining({ materialSlot: 'header' }) }) })]));
      expect(JSON.stringify(fixture.snapshot)).not.toContain('a'.repeat(32));
      const initialRevision = fixture.extensionRevision;
      // Reusing the desired source must not dispose its still-owned dispatcher.
      await runtime.replaceDshExtensions(process, source);
      expect(fixture.request.mock.calls.filter(([method]) => method === 'extension/replace')).toHaveLength(1);
      expect(dispatcher.dispose).not.toHaveBeenCalled();
      // Live disable/enable and unavailable Host preserve optional-component behavior.
      await runtime.replaceDshExtensions(process, { ...source, revision: 'browser-off', mcpServers: [] });
      expect(fixture.snapshot.components).not.toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'mcp', id: 'myagents-browser' })]));
      fixture.acquire.mockRejectedValueOnce(new Error('Host unavailable'));
      const unavailable = await runtime.replaceDshExtensions(process, source);
      expect(unavailable.components).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'myagents-browser', state: 'failed' })]));
      // A repeated desired generation can arrive with a fresh dispatcher.
      // Keep its retained generation's dispatcher for the next capability refresh.
      fixture.acquire.mockRejectedValueOnce(new Error('Host still unavailable'));
      await runtime.replaceDshExtensions(process, { ...source, hostToolDispatcher: redundantDispatcher });
      expect(redundantDispatcher.dispose).toHaveBeenCalledOnce();
      if (rejectReplacement) {
        rejectNextReplacement = true;
        const rejected = await runtime.replaceDshExtensions(process, { ...source, revision: 'rejected-source', hostToolDispatcher: rejectedDispatcher,
          commands: [{ name: 'candidate', description: 'Rejected command', body: 'Candidate body', scope: 'project', sourceId: 'workspace' }] });
        expect(rejected.state).toBe('failed');
        expect(rejectedDispatcher.dispose).toHaveBeenCalledOnce();
      }
      await rm(skillPath); // Browser refresh must retain the admitted Skill snapshot.
      if (!rejectReplacement) fixture.acquire.mockResolvedValue({ url: 'http://127.0.0.1:31338/mcp/playwright', token: 'b'.repeat(32), hostGeneration: 2 });
      await runtime.sendMessage(process, 'continue', [], { clientUserMessageId: 'browser-user', clientOperationId: 'browser-turn' });
      if (rejectReplacement) expect(fixture.extensionRevision).toBe(initialRevision);
      else expect(fixture.extensionRevision).not.toBe(initialRevision);
      expect(fixture.snapshot.components).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'skill', id: 'fixture' })]));
      expect(fixture.snapshot.components).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'myagents-browser',
        descriptor: expect.objectContaining({ url: `http://127.0.0.1:${rejectReplacement ? 31337 : 31338}/mcp/playwright` }) })]));
      expect(JSON.stringify(fixture.snapshot)).not.toContain('b'.repeat(32));
      expect(source.mcpServers[0].command).toBe('__browser_host__');
      expect(redundantDispatcher.dispose).toHaveBeenCalledOnce();
      expect(dispatcher.dispose).not.toHaveBeenCalled();
    } finally { await runtime.stopSession(process); }
    expect(dispatcher.dispose).toHaveBeenCalledOnce();
    expect(redundantDispatcher.dispose).toHaveBeenCalledOnce();
    expect(rejectedDispatcher.dispose).toHaveBeenCalledTimes(rejectReplacement ? 1 : 0);
  });
});
