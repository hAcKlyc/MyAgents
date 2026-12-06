import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionMetadata } from '../types/session';
import { createConcreteProviderRoute } from '../../shared/providerRoute';

const mocks = vi.hoisted(() => ({
  get: vi.fn(), update: vi.fn(), target: vi.fn(), catalog: vi.fn(), apply: vi.fn(), engine: vi.fn(), mcp: vi.fn(),
}));
vi.mock('../SessionStore', () => ({ getSessionMetadata: mocks.get, updateSessionMetadata: mocks.update }));
vi.mock('../session-engine', () => ({ getSessionEngine: mocks.engine }));
vi.mock('../sse', () => ({ broadcast: vi.fn() }));
vi.mock('../utils/managed-codex-readiness', () => ({ isManagedCodexProviderReady: () => true }));
vi.mock('../utils/session-snapshot', () => ({ snapshotForImSession: mocks.target }));
vi.mock('../utils/admin-config', () => ({ resolveProviderEnv: () => undefined, resolveWorkspaceConfig: () => ({}) }));
vi.mock('./im-model-selection', () => ({
  agentContext: () => ({ config: {}, workspacePath: '/workspace', projectId: 'project', agent: { id: 'agent' } }),
  modelContext: mocks.catalog,
  sessionEffortChoices: () => ['high'],
  effortForModelSelection: () => 'high',
  imSnapshotObservation: (session: SessionMetadata) => session.configSnapshotAt,
}));
import { AGENT_IM_SYNC_PATH, handleAgentImSync } from './agent-im-sync';

const existing: SessionMetadata = {
  id: 'session', projectId: 'project', agentDir: '/workspace', title: '', createdAt: '', lastActiveAt: '',
  runtime: 'builtin', providerId: 'provider', model: 'old', permissionMode: 'plan',
  configSnapshotAt: 'snapshot', mcpEnabledServers: ['my-tools'],
};
const next = {
  runtime: 'builtin', providerId: 'provider', model: 'new',
  providerRoute: createConcreteProviderRoute('provider', 'new'),
  reasoningEffort: 'high', mcpEnabledServers: ['agent-tools'],
};
function request(fields: string[], expected?: string, active = false) {
  return handleAgentImSync(new Request('http://localhost' + AGENT_IM_SYNC_PATH, {
    method: 'POST', body: JSON.stringify({ agentId: 'agent', sessionId: 'session', fields, expected }),
  }), active);
}
function catalog(requiresNewSession = false) {
  mocks.catalog.mockResolvedValue({ options: [{
    selection: { kind: 'product-provider', providerId: 'provider', model: 'new' }, requiresNewSession,
  }] });
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.get.mockReturnValue(existing);
  mocks.target.mockReturnValue(next);
  mocks.update.mockImplementation(async (_id, patch, guard) => guard(existing) ? { ...existing, ...patch } : null);
  mocks.engine.mockReturnValue({ getCurrentSessionContext: () => ({ sessionId: 'session' }), isBusy: () => true, applyModelSelection: mocks.apply, updateMcpServers: mocks.mcp });
  mocks.apply.mockResolvedValue({ success: true, status: 'deferred' });
  mocks.mcp.mockResolvedValue({ success: true });
  catalog();
});

describe('syncing Agent defaults to a bound Session', () => {
  it('saves a dormant Session through SessionStore without opening a runtime or copying tools', async () => {
    const plan = await (await request(['model'])).json();
    expect(plan).toMatchObject({ changes: true, replace: false });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(await (await request(['model'], plan.token)).json()).toEqual({ status: 'saved' });
    expect(mocks.update.mock.calls[0][1]).toMatchObject({ model: 'new', providerRoute: next.providerRoute });
    expect(mocks.update.mock.calls[0][1]).not.toHaveProperty('mcpEnabledServers');
    expect(mocks.engine).not.toHaveBeenCalled();
  });

  it('applies active model changes through the same Session and reports busy turns accurately', async () => {
    const { token } = await (await request(['model'])).json();
    expect(await (await request(['model'], token, true)).json()).toEqual({ status: 'deferred' });
    expect(mocks.apply).toHaveBeenCalledWith(expect.objectContaining({ model: 'new' }));
  });

  it('returns a birth without mutating the old Session and carries over untouched tool choices', async () => {
    catalog(true);
    const plan = await (await request(['model'])).json();
    expect(plan).toMatchObject({ changes: true, replace: true });
    expect(await (await request(['model'], plan.token)).json()).toMatchObject({
      birth: { peerProfile: { model: 'new', mcpEnabledServers: ['my-tools'] } },
    });
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('rejects a stale plan when the selected Agent settings or the Session change', async () => {
    const { token } = await (await request(['model'])).json();
    mocks.target.mockReturnValue({ ...next, reasoningEffort: 'low' });
    expect((await request(['model', 'effort'], token)).status).toBe(409);
    mocks.get.mockReturnValue({ ...existing, configSnapshotAt: 'later' });
    expect((await request(['model'], token)).status).toBe(409);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('does not change the model or runtime when only tools were selected', async () => {
    const plan = await (await request(['mcp'])).json();
    expect(plan).toMatchObject({ changes: true, replace: false });
    await request(['mcp'], plan.token);
    expect(mocks.update.mock.calls[0][1]).toMatchObject({ mcpEnabledServers: ['agent-tools'] });
    expect(mocks.update.mock.calls[0][1]).not.toHaveProperty('model');
  });

  it('preserves tool choices on a model-only replacement across Runtimes', async () => {
    mocks.target.mockReturnValue({ ...next, runtime: 'dsh', runtimeSource: 'integrated' });
    const plan = await (await request(['model'])).json();
    expect(await (await request(['model'], plan.token)).json()).toMatchObject({
      birth: { peerProfile: { runtime: 'dsh', model: 'new', mcpEnabledServers: ['my-tools'] } },
    });
  });

  it('separates a committed snapshot from a Runtime that rejects the new model', async () => {
    mocks.apply.mockRejectedValue(new Error('Runtime apply failed'));
    const { token } = await (await request(['model', 'mcp'])).json();
    expect(await (await request(['model', 'mcp'], token, true)).json()).toEqual({ status: 'runtime-pending' });
    expect(mocks.update).toHaveBeenCalledOnce();
    expect(mocks.mcp).toHaveBeenCalledOnce();
  });

  it('clears the live native model when the Agent chooses its CLI default', async () => {
    const self = { ...existing, runtime: 'codex', runtimeSource: 'system-cli', providerId: undefined };
    mocks.get.mockReturnValue(self);
    mocks.target.mockReturnValue({ ...self, model: undefined });
    const { token } = await (await request(['model'])).json();
    expect(await (await request(['model'], token, true)).json()).toEqual({ status: 'deferred' });
    expect(mocks.apply).toHaveBeenCalledWith(expect.objectContaining({ model: '' }));
  });
});
