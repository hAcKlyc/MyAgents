import { createRuntimeBackedProviderIdentity } from '../../shared/providerExecution';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionMetadata } from '../types/session';
import { createConcreteProviderRoute } from '../../shared/providerRoute';

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(), loadProjects: vi.fn(), agent: vi.fn(), providers: vi.fn(), env: vi.fn(),
  availability: vi.fn(), resolve: vi.fn(), ready: vi.fn(), models: vi.fn(), get: vi.fn(), update: vi.fn(),
  context: vi.fn(), apply: vi.fn(), commit: vi.fn(), broadcast: vi.fn(),
}));
vi.mock('../utils/admin-config', () => ({ loadConfig: mocks.loadConfig, loadProjects: mocks.loadProjects,
  findProjectAgentByWorkspacePath: mocks.agent, getAllEffectiveProviders: mocks.providers,
  resolveProviderEnv: mocks.env, getProviderSelectionError: mocks.availability, resolveWorkspaceConfig: mocks.resolve }));
vi.mock('../utils/managed-codex-readiness', () => ({ isManagedCodexProviderReady: mocks.ready }));
// Model-selection policy is tested with all providers available; platform
// availability is covered by runtimeProviderProjection's own tests.
vi.mock('../../shared/runtimeProviderProjection', async importOriginal => ({
  ...await importOriginal<typeof import('../../shared/runtimeProviderProjection')>(),
  platformHiddenProviderIds: () => [],
}));
vi.mock('../SessionStore', () => ({ getSessionMetadata: mocks.get, updateSessionMetadata: mocks.update }));
vi.mock('../session-engine', () => ({ queryRuntimeModels: mocks.models, getSessionEngine: () => ({ getCurrentSessionContext: mocks.context, applyModelSelection: mocks.apply }) }));
vi.mock('../admin-api', () => ({ commitAgentModelSelection: mocks.commit }));
vi.mock('../sse', () => ({ broadcast: mocks.broadcast }));
import { composeSidecarRequestHandler, resolveSidecarComposition } from '../sidecar-composition';
import { handleImModelRoute, imSnapshotObservation, modelContext } from './im-model-selection';

const env = { providerId: 'alpha', baseUrl: 'https://alpha.example/v1', apiProtocol: 'anthropic', apiKey: 'isolated-test-key' };
let metadata: SessionMetadata;
function selection(providerId = 'alpha', model = 'two') { return { kind: 'product-provider', providerId, model }; }
async function options(sessionId = 's') {
  const response = await handleImModelRoute('/api/im/model-options', new Request(`http://localhost/api/im/model-options?agentId=a&sessionId=${sessionId}`));
  return response!.json();
}
async function choose(chosen = selection(), observation = imSnapshotObservation(metadata), allowNewSession = true) {
  return handleImModelRoute('/api/im/model-selection', new Request('http://localhost/api/im/model-selection', { method: 'POST', body: JSON.stringify({ agentId: 'a', sessionId: 's', configSnapshotAt: metadata.configSnapshotAt, snapshotObservation: observation, selection: chosen, allowNewSession }) }));
}

beforeEach(() => {
  vi.resetAllMocks();
  metadata = { id: 's', agentDir: '/workspace/', title: '', createdAt: '', lastActiveAt: '',
    configSnapshotAt: '2026-10-01T00:00:00.000Z', runtime: 'builtin', providerId: 'alpha',
    model: 'one', permissionMode: 'plan', providerRoute: createConcreteProviderRoute('alpha', 'one'),
    providerEnvJson: JSON.stringify(env), reasoningEffort: 'high', mcpEnabledServers: ['mcp-a'], enabledPluginIds: ['plugin-a'] };
  mocks.loadConfig.mockReturnValue({  });
  mocks.loadProjects.mockReturnValue([{ id: 'p', agentId: 'a', path: '/workspace' }]);
  mocks.agent.mockReturnValue({ id: 'a', name: 'Agent', enabled: true, permissionMode: 'plan', runtime: 'builtin', providerId: 'alpha', model: 'one' });
  mocks.providers.mockReturnValue([
    { id: 'alpha', name: 'Alpha', type: 'api', models: [{ model: 'one', modelName: 'One' }, { model: 'two', modelName: 'Two' }] },
    { id: 'beta', name: 'Beta', type: 'api', models: [{ model: 'two', modelName: 'Beta Two' }] },
    { id: 'codex-sub', name: 'Codex subscription', type: 'subscription', execution: { kind: 'runtime-backed', runtime: 'codex', source: 'managed-provider' }, models: [{ model: 'codex-live', modelName: 'Codex Live', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }] },
  ]);
  mocks.env.mockImplementation((id: string) => ({ ...env, providerId: id, baseUrl: `https://${id}.example/v1` }));
  mocks.resolve.mockReturnValue({ providerEnv: env });
  mocks.ready.mockReturnValue(true);
  mocks.models.mockResolvedValue([{ value: 'codex-live', displayName: 'Codex Live', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }]);
  mocks.get.mockImplementation(() => metadata);
  mocks.context.mockReturnValue({ sessionId: 's' });
  mocks.update.mockImplementation(async (_id: string, patch: Partial<SessionMetadata>, predicate: (current: SessionMetadata) => boolean) => {
    if (!predicate(metadata)) return null;
    metadata = { ...metadata, ...patch };
    return metadata;
  });
  mocks.apply.mockResolvedValue({ success: true, status: 'applied' });
  mocks.commit.mockResolvedValue({ success: true, data: { reloadPatch: { model: 'two' } } });
});

describe('private IM Session model owner', () => {
  it('only lists ordinary providers in an integrated session', async () => {
    const menu = await options();
    expect(menu.options.map((option: { group: string }) => option.group)).toEqual(['Alpha', 'Alpha', 'Beta']);
    expect(mocks.models).not.toHaveBeenCalled();
    expect(mocks.apply).not.toHaveBeenCalled();
    expect(mocks.commit).not.toHaveBeenCalled();
  });
  it.each(['codex', 'claude-code', 'antigravity'] as const)('keeps the first %s model choice in the current CLI Session', async runtime => {
    metadata = { ...metadata, runtime, runtimeSource: 'system-cli', providerId: undefined, providerRoute: undefined, model: undefined };
    mocks.models.mockResolvedValue([{ value: 'native', displayName: 'Native' }]);
    const menu = await options();
    expect(menu.options).toHaveLength(1);
    expect(menu.options[0]).toMatchObject({ selection: { kind: 'external-cli', runtime, runtimeSource: 'system-cli', model: 'native' }, requiresNewSession: false });
    expect(mocks.providers).not.toHaveBeenCalled();
  });
  it.each(['builtin', 'dsh'] as const)('keeps the first %s model choice in the current provider', async runtime => {
    metadata = { ...metadata, runtime, runtimeSource: runtime === 'dsh' ? 'integrated' : undefined,
      providerRoute: undefined, model: undefined, providerEnvJson: undefined };
    mocks.providers.mockReturnValue([{ id: 'alpha', type: 'api', config: { baseUrl: env.baseUrl },
      models: [{ model: 'two', modelName: 'Two' }] }]);
    expect((await options()).options).toEqual([expect.objectContaining({ selection: selection(), requiresNewSession: false })]);
    expect(await (await choose(selection(), imSnapshotObservation(metadata), false))!.json()).toMatchObject({ success: true });
    expect(metadata).toMatchObject({ id: 's', runtime, providerId: 'alpha', model: 'two' });
  });
  it('retains the SDK subscription boundary when it has no pinned model or third-party environment', async () => {
    metadata = { ...metadata, providerId: 'anthropic-sub', providerRoute: undefined, model: undefined, providerEnvJson: undefined };
    mocks.resolve.mockReturnValue({ providerEnv: undefined });
    mocks.providers.mockReturnValue([{ id: 'alpha', type: 'api', config: { baseUrl: env.baseUrl },
      models: [{ model: 'two', modelName: 'Two' }] }]);
    expect((await options()).options).toEqual([expect.objectContaining({ selection: selection(), requiresNewSession: true })]);
  });
  it('marks the current provider/model without marking another provider with the same model id', async () => {
    metadata.model = 'two';
    const menu = await options();
    expect(menu.options.filter((option: { isCurrent: boolean }) => option.isCurrent)).toEqual([
      expect.objectContaining({ selection: selection('alpha', 'two') }),
    ]);
  });
  it('offers custom DSH efforts for Chat Completions only', async () => {
    const currentEnv = { ...env, apiProtocol: 'openai' };
    metadata = { ...metadata, runtime: 'dsh' };
    mocks.resolve.mockReturnValue({ providerEnv: currentEnv });
    mocks.env.mockReturnValue(currentEnv);
    const provider = { id: 'alpha', name: 'Alpha', isBuiltin: false, type: 'api', apiProtocol: 'openai',
      config: { baseUrl: env.baseUrl }, models: [{ model: 'one', modelName: 'One' }] };
    mocks.providers.mockReturnValue([provider]);
    expect((await options()).reasoningEffortChoices).toContain('max');
    metadata = { ...metadata, model: undefined, providerRoute: undefined };
    mocks.providers.mockReturnValue([{ ...provider, primaryModel: 'one' }]);
    expect((await options()).reasoningEffortChoices).toContain('max');
    metadata.model = 'one';
    mocks.providers.mockReturnValue([{ ...provider, upstreamFormat: 'responses' }]);
    expect((await options()).reasoningEffortChoices).toBeNull();
  });

  it('clears incompatible DSH effort before IM creates a new session', async () => {
    mocks.agent.mockReturnValue({ id: 'a', name: 'Agent', enabled: true, runtime: 'dsh',
      runtimePreference: { family: 'integrated', id: 'dsh' }, providerId: 'alpha', model: 'one', reasoningEffort: 'max' });
    mocks.providers.mockReturnValue([{ id: 'alpha', name: 'Alpha', isBuiltin: false, type: 'api', apiProtocol: 'openai',
      upstreamFormat: 'responses', config: { baseUrl: env.baseUrl }, models: [{ model: 'two', modelName: 'Two' }] }]);
    const response = await handleImModelRoute('/api/im/model-options', new Request('http://localhost/api/im/model-options', {
      method: 'POST', body: JSON.stringify({ agentId: 'a', selection: selection() }),
    }));
    expect(await response!.json()).toMatchObject({ success: true, agentReasoningEffort: 'max', birth: { runtime: 'dsh', model: 'two', reasoningEffort: 'default' } });
  });

  it('resets an inherited max when switching DSH to a Responses model', async () => {
    metadata = { ...metadata, runtime: 'dsh', reasoningEffort: 'max' };
    const currentEnv = { ...env, apiProtocol: 'openai', upstreamFormat: 'responses' };
    mocks.resolve.mockReturnValue({ providerEnv: currentEnv });
    mocks.env.mockReturnValue(currentEnv);
    mocks.providers.mockReturnValue([{ id: 'alpha', name: 'Alpha', isBuiltin: false, type: 'api',
      apiProtocol: 'openai', upstreamFormat: 'responses', config: { baseUrl: env.baseUrl },
      models: [{ model: 'one', modelName: 'One' }, { model: 'two', modelName: 'Two' }] }]);
    expect(await (await choose())!.json()).toMatchObject({ success: true });
    expect(metadata.reasoningEffort).toBe('default');
    expect(mocks.commit).toHaveBeenCalledWith('a', selection());
  });

  it('uses product model effort capabilities while preserving the rest of the Session', async () => {
    mocks.providers.mockReturnValue([{ id: 'alpha', name: 'Alpha', type: 'api', models: [
      { model: 'two', modelName: 'Two', supportedReasoningEfforts: [{ reasoningEffort: 'low' }], defaultReasoningEffort: 'low' },
    ] }]);
    const response = await choose();
    expect(await response!.json()).toMatchObject({ success: true });
    expect(metadata).toMatchObject({ reasoningEffort: 'default', permissionMode: 'plan', mcpEnabledServers: ['mcp-a'] });
  });
  it.each([['xai-sub', 'grok-4.3', 'none'], ['alpha', 'two', 'minimal']])(
    'preserves %s per-model effort during IM model selection', async (providerId, model, effort) => {
      const provider = { id: providerId, name: providerId, type: 'api', apiProtocol: 'openai', models: [{ model, modelName: model }] };
      const currentEnv = { ...env, providerId, apiProtocol: 'openai' };
      mocks.providers.mockReturnValue([provider]);
      mocks.resolve.mockReturnValue({ providerEnv: currentEnv });
      mocks.env.mockReturnValue(currentEnv);
      metadata = { ...metadata, providerId, model, providerRoute: createConcreteProviderRoute(providerId, model), reasoningEffort: effort };
      const response = await choose(selection(providerId, model));
      expect(await response!.json()).toMatchObject({ success: true });
      expect(mocks.env).toHaveBeenCalledWith(providerId, expect.anything(), model);
      expect(metadata.reasoningEffort).toBe(effort);
    },
  );
  it('keeps low permission, MCP and plugins while canonical routes materialize current credentials', async () => {
    const response = await choose();
    expect(response!.status).toBe(200);
    expect(await response!.json()).toMatchObject({ success: true, sessionConfig: 'saved', agentDefault: 'saved' });
    expect(metadata).toMatchObject({ model: 'two', permissionMode: 'plan', providerEnvJson: undefined, mcpEnabledServers: ['mcp-a'], enabledPluginIds: ['plugin-a'] });
    expect(mocks.apply).toHaveBeenCalledWith({ model: 'two', providerEnv: env, reasoningEffort: 'high' });
    expect(mocks.commit).toHaveBeenCalledWith('a', selection());
    expect(mocks.broadcast).toHaveBeenCalledWith('chat:session-config-changed', { sessionId: 's' });
  });
  it('rejects crossing into managed Codex with the IM model command', async () => {
    const response = await choose(selection('codex-sub', 'codex-live'));
    expect(response!.status).toBe(409);
    expect(await response!.json()).toMatchObject({ success: false });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.commit).not.toHaveBeenCalled();
  });
  it('only lists managed models even for a native-default thread with no concrete identity', async () => {
    metadata.runtime = 'codex'; metadata.runtimeSource = 'managed-provider';
    metadata.providerId = 'codex-sub'; metadata.providerRoute = undefined;
    metadata.model = undefined;
    const menu = await options();
    expect(menu.options).toEqual([expect.objectContaining({ selection: selection('codex-sub', 'codex-live'), requiresNewSession: false })]);
    expect(mocks.models).toHaveBeenCalledWith('codex', { runtimeSource: 'managed-provider' });
    expect((await choose(selection('alpha', 'two')))!.status).toBe(409);
  });
  it('rejects same-millisecond Session edits using execution observation', async () => {
    const observation = imSnapshotObservation(metadata);
    metadata.model = 'other';
    const response = await choose(selection(), observation);
    expect(response!.status).toBe(409); expect(mocks.update).not.toHaveBeenCalled();
  });
  it('keeps a managed Session menu local to that runtime after its Agent changes to system Codex', async () => {
    metadata.runtime = 'codex'; metadata.runtimeSource = 'managed-provider'; metadata.providerId = 'codex-sub';
    metadata.providerRoute = undefined;
    mocks.agent.mockReturnValue({ id: 'a', name: 'Agent', enabled: true, runtime: 'codex',
      runtimePreference: { family: 'external', id: 'codex' }, runtimeConfig: { source: 'system-cli', model: 'native-default' } });
    expect((await choose(selection()))!.status).toBe(409);
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it('does not reject transcript/activity-only changes or JSON property order', () => {
    const observation = imSnapshotObservation(metadata);
    metadata.lastActiveAt = 'later'; metadata.title = 'new title';
    metadata.providerRoute = { model: 'one', providerId: 'alpha', kind: 'provider' };
    expect(imSnapshotObservation(metadata)).toBe(observation);
    expect(observation).not.toContain('isolated-test-key');
  });
  it('rechecks observation in the metadata writer lock', async () => {
    mocks.update.mockImplementation(async (_id, _patch, predicate) => predicate({ ...metadata, permissionMode: 'auto' }) ? metadata : null);
    const response = await choose();
    expect(response!.status).toBe(409); expect(mocks.apply).not.toHaveBeenCalled(); expect(mocks.commit).not.toHaveBeenCalled();
  });
  it('rejects a stale Session binding and removed/unavailable model', async () => {
    mocks.context.mockReturnValue({ sessionId: 'other' });
    expect((await choose())!.status).toBe(409);
    mocks.context.mockReturnValue({ sessionId: 's' });
    mocks.availability.mockReturnValue('missing credentials');
    expect((await choose())!.status).toBe(409); expect(mocks.update).not.toHaveBeenCalled();
  });
  it('reports partial Runtime failure after the snapshot commit without writing defaults', async () => {
    mocks.apply.mockRejectedValue(new Error('Runtime gone'));
    const response = await choose();
    expect(await response!.json()).toMatchObject({ success: false, sessionConfig: 'saved', runtimeApply: 'failed' });
    expect(metadata.model).toBe('two'); expect(mocks.commit).not.toHaveBeenCalled();
  });
  it('reports separate default-write failure and a busy Runtime pending next turn', async () => {
    mocks.apply.mockResolvedValue({ success: true, status: 'pending-next-turn' });
    mocks.commit.mockResolvedValue({ success: false, error: 'default disk failure' });
    expect(await (await choose())!.json()).toMatchObject({ success: false, sessionConfig: 'saved', runtimeApply: 'pending-next-turn', agentDefault: 'failed' });
    expect(metadata.model).toBe('two');
  });
  it('resets unsupported Managed Codex effort from the real catalog', async () => {
    metadata.runtime = 'codex'; metadata.runtimeSource = 'managed-provider'; metadata.providerId = 'codex-sub'; metadata.model = 'old'; metadata.providerRoute = undefined;
    metadata.providerExecutionIdentity = createRuntimeBackedProviderIdentity({ providerId: 'codex-sub', model: 'old' });
    await choose(selection('codex-sub', 'codex-live'));
    expect(metadata.reasoningEffort).toBe('default');
    expect(mocks.commit).toHaveBeenCalledWith('a', {
      kind: 'external-cli', runtime: 'codex', runtimeSource: 'managed-provider', model: 'codex-live',
    }, [expect.objectContaining({ value: 'codex-live', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] })]);
  });
  it('refuses unproven legacy metadata without promoting it from current defaults', async () => {
    metadata.configSnapshotAt = undefined;
    expect((await choose())!.status).toBe(409); expect(mocks.update).not.toHaveBeenCalled();
  });
});


describe('Team AI Session-only model surface', () => {
  it('persists and applies the selected model without updating Agent defaults', async () => {
    const response = await handleImModelRoute('/api/im/session-model-selection', new Request('http://localhost/api/im/session-model-selection', {
      method: 'POST', body: JSON.stringify({ agentId: 'a', sessionId: 's', snapshotObservation: imSnapshotObservation(metadata), selection: selection(), allowNewSession: true }),
    }));
    expect(await response!.json()).toMatchObject({ success: true, sessionConfig: 'saved' });
    expect(metadata.model).toBe('two');
    expect(metadata.permissionMode).toBe('plan');
    expect(mocks.apply).toHaveBeenCalled();
    expect(mocks.commit).not.toHaveBeenCalled();
  });
  it('rejects a cross-runtime model change without writing tools or defaults', async () => {
    const response = await handleImModelRoute('/api/im/session-model-selection', new Request('http://localhost/api/im/session-model-selection', {
      method: 'POST', body: JSON.stringify({ agentId: 'a', sessionId: 's', snapshotObservation: imSnapshotObservation(metadata), selection: selection('codex-sub', 'codex-live'), allowNewSession: true }),
    }));
    expect(response!.status).toBe(409);
    expect(await response!.json()).toMatchObject({ success: false });
    expect(mocks.update).not.toHaveBeenCalled(); expect(mocks.commit).not.toHaveBeenCalled();
  });
});


it('serves the real Session model catalogue through Global production composition', async () => {
  const serve=composeSidecarRequestHandler(resolveSidecarComposition('global',false),async request=>(await handleImModelRoute(new URL(request.url).pathname,request))!);
  const response=await serve(new Request('http://localhost/api/im/model-options?agentId=a&sessionId=s'));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({runtime:'builtin',reasoningEffort:'high',reasoningEffortChoices:expect.arrayContaining(['high'])});
  expect(mocks.commit).not.toHaveBeenCalled();
});

describe('Team AI peer-config base', () => {
  it('matches a Managed Codex profile to its model through the runtime-backed identity', async () => {
    const identity = createRuntimeBackedProviderIdentity({ providerId: 'codex-sub', model: 'codex-live' });
    const context = await modelContext('a', undefined, { runtime: 'codex', runtimeSource: 'managed-provider', providerExecutionIdentity: identity, model: 'codex-live' });
    expect(context.options.find(option => option.isCurrent)?.selection).toEqual(selection('codex-sub', 'codex-live'));
  });

  it('resolves the Provider endpoint of the peer config, not the Agent default', async () => {
    const context = await modelContext('a', undefined, { runtime: 'builtin', providerId: 'beta', model: 'two' });
    expect(mocks.env).toHaveBeenCalledWith('beta', expect.anything(), 'two');
    expect(context.currentEnv).toMatchObject({ providerId: 'beta' });
    expect(context.options.find(option => option.isCurrent)?.selection).toEqual(selection('beta', 'two'));
  });
});
