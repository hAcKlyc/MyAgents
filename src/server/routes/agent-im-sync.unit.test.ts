import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionMetadata } from '../types/session';
import { agentRuntimePreferenceForRuntime } from '../../shared/integrated-runtimes/identity';
import { createConcreteProviderRoute } from '../../shared/providerRoute';
import { withFileLock } from '../utils/file-lock';

const mocks = vi.hoisted(() => ({
  get: vi.fn(), update: vi.fn(), target: vi.fn(), catalog: vi.fn(), apply: vi.fn(), engine: vi.fn(), mcp: vi.fn(), config: vi.fn(), home: vi.fn(),
}));
vi.mock('../utils/platform', async importOriginal => ({ ...await importOriginal<typeof import('../utils/platform')>(), getHomeDirOrNull: mocks.home }));
vi.mock('../SessionStore', () => ({ getSessionMetadata: mocks.get, updateSessionMetadata: mocks.update }));
vi.mock('../session-engine', () => ({ getSessionEngine: mocks.engine }));
vi.mock('../sse', () => ({ broadcast: vi.fn() }));
vi.mock('../utils/managed-codex-readiness', () => ({ isManagedCodexProviderReady: () => true }));
vi.mock('../utils/session-snapshot', () => ({ snapshotForImSession: mocks.target }));
vi.mock('../utils/admin-config', () => ({ loadCurrentConfig: mocks.config, resolveProviderEnv: () => undefined, resolveWorkspaceConfig: () => ({}),
  loadProjects: () => [{ id: 'project', agentId: 'agent', path: '/workspace' }],
}));
vi.mock('./im-model-selection', () => ({
  agentContext: () => ({ config: {}, workspacePath: '/workspace', projectId: 'project', agent: mocks.config().agents[0] }),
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
function request(fields: string[], expected?: string, active = false, signal?: AbortSignal, peer?: { channelId: string; keys: string[] }) {
  return handleAgentImSync(new Request('http://localhost' + AGENT_IM_SYNC_PATH, {
    method: 'POST', body: JSON.stringify({ agentId: 'agent', sessionId: 'session', fields, expected, peer }), signal,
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
  mocks.config.mockReturnValue({ agents: [{ id: 'agent' }] });
  mocks.target.mockReturnValue(next);
  mocks.update.mockImplementation(async (_id, patch, guard) => guard(existing) ? { ...existing, ...patch } : null);
  mocks.engine.mockReturnValue({ getCurrentSessionContext: () => ({ sessionId: 'session' }), isBusy: () => true, applyModelSelection: mocks.apply, updateMcpServers: mocks.mcp });
  mocks.apply.mockResolvedValue({ success: true, status: 'deferred' });
  mocks.mcp.mockResolvedValue({ success: true });
  catalog();
});

let routeFixtureHome: string | undefined;
afterEach(() => {
  if (routeFixtureHome) rmSync(routeFixtureHome, { recursive: true, force: true });
  routeFixtureHome = undefined;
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

  it.each([undefined, 'codex-live'])('carries the managed model choice (%s) into the replacement primary chat', async model => {
    const { snapshotForImSession } = await vi.importActual<typeof import('../utils/session-snapshot')>('../utils/session-snapshot');
    mocks.target.mockImplementation(snapshotForImSession);
    mocks.config.mockReturnValue({ agents: [{
      id: 'agent', enabled: true, primarySessionId: existing.id,
      runtime: 'codex', runtimePreference: { family: 'managed-provider', id: 'managed-codex' },
      providerId: 'provider', model: 'old', runtimeConfig: { source: 'managed-provider', model },
    }] });
    const fields = ['runtime', 'model'];
    const plan = await (await request(fields)).json();
    expect(plan).toMatchObject({ changes: true, replace: true });
    const { birth } = await (await request(fields, plan.token)).json();
    expect(birth.peerProfile).toMatchObject({ runtime: 'codex', runtimeSource: 'managed-provider', providerId: 'codex-sub' });
    expect(birth.peerProfile.model).toBe(model);
    expect(birth.peerProfile.providerExecutionIdentity).toEqual(model
      ? expect.objectContaining({ providerId: 'codex-sub', model }) : undefined);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it.each([
    ['builtin', undefined], ['dsh', 'integrated'], ['codex', 'managed-provider'],
    ['codex', 'system-cli'], ['claude-code', 'system-cli'], ['antigravity', 'system-cli'],
  ] as const)('syncs an explicit Agent model to a default %s/%s primary without replacement', async (runtime, runtimeSource) => {
    const { snapshotForImSession } = await vi.importActual<typeof import('../utils/session-snapshot')>('../utils/session-snapshot');
    mocks.target.mockImplementation(snapshotForImSession);
    const integrated = runtime === 'builtin' || runtime === 'dsh';
    const providerId = integrated ? 'provider' : runtimeSource === 'managed-provider' ? 'codex-sub' : undefined;
    const current = { ...existing, runtime, runtimeSource, providerId, model: undefined };
    mocks.get.mockReturnValue(current);
    mocks.update.mockImplementation(async (_id, patch, guard) => guard(current) ? { ...current, ...patch } : null);
    mocks.config.mockReturnValue({ agents: [{
      id: 'agent', enabled: true, primarySessionId: current.id, runtime,
      runtimePreference: agentRuntimePreferenceForRuntime(runtime, runtimeSource),
      providerId: 'provider', model: integrated ? 'new' : 'dormant',
      runtimeConfig: integrated ? undefined : { source: runtimeSource, model: 'new' },
    }] });
    mocks.catalog.mockResolvedValue({ options: [{
      selection: providerId ? { kind: 'product-provider', providerId, model: 'new' }
        : { kind: 'external-cli', runtime, runtimeSource, model: 'new' },
      requiresNewSession: false,
    }] });
    const plan = await (await request(['model'])).json();
    expect(plan).toMatchObject({ changes: true, replace: false });
    expect(await (await request(['model'], plan.token, true)).json()).toEqual({ status: 'deferred' });
    expect(mocks.update.mock.calls[0].slice(0, 2)).toEqual([current.id, expect.objectContaining({ model: 'new' })]);
    expect(mocks.apply).toHaveBeenCalledWith(expect.objectContaining({ model: 'new' }));
  });

  it('rejects a stale plan when the selected Agent settings or the Session change', async () => {
    const { token } = await (await request(['model'])).json();
    mocks.target.mockReturnValue({ ...next, reasoningEffort: 'low' });
    expect((await request(['model', 'effort'], token)).status).toBe(409);
    mocks.get.mockReturnValue({ ...existing, configSnapshotAt: 'later' });
    expect((await request(['model'], token)).status).toBe(409);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it.each(['binding changed', 'transport closed'])('blocks the prepared write after %s', async change => {
    const { token } = await (await request(['model'])).json();
    const controller = new AbortController();
    let resume!: () => void;
    const blocked = new Promise<void>(resolve => { resume = resolve; });
    const write = vi.fn();
    mocks.update.mockImplementationOnce(async (_id, patch, guard) => {
      await blocked;
      return guard(existing) ? write({ ...existing, ...patch }) : null;
    });
    const response = request(['model'], token, true, controller.signal);
    await vi.waitFor(() => expect(mocks.update).toHaveBeenCalledOnce());
    if (change === 'binding changed') {
      mocks.config.mockReturnValue({ agents: [{ id: 'agent', primarySessionId: 'replacement' }] });
    } else {
      controller.abort();
    }
    resume();
    expect((await response).status).toBe(409);
    expect(write).not.toHaveBeenCalled();
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it('keeps a valid peer selected after a different peer changes and rejects an ordinary route that moves before commit', async () => {
    const home = mkdtempSync(join(tmpdir(), 'myagents-sync-route-'));
    routeFixtureHome = home;
    mocks.home.mockReturnValue(home);
    const dir = join(home, '.myagents', 'agents', 'agent', 'channels', 'channel');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'state.json');
    const peer = { channelId: 'channel', keys: ['agent:agent:telegram:private:a', 'im:telegram:private:a'] };
    const writeRoute = (sessionId: string) => writeFileSync(path, JSON.stringify({ activeSessions: [
      { sessionKey: peer.keys[1], sessionId }, { sessionKey: 'im:telegram:private:b', sessionId: 'other' },
    ] }));
    writeRoute('session');
    mocks.config.mockReturnValue({ agents: [{ id: 'agent', enabled: true, channels: [{ id: 'channel' }] }] });
    const { token } = await (await request(['model'], undefined, false, undefined, peer)).json();
    mocks.config.mockReturnValue({ agents: [{ id: 'agent', enabled: true, channels: [{ id: 'channel', peerProfiles: { 'im:telegram:private:b': {} } }] }] });
    expect(await (await request(['model'], token, false, undefined, peer)).json()).toEqual({ status: 'saved' });

    let resume!: () => void;
    const blocked = new Promise<void>(resolve => { resume = resolve; });
    const write = vi.fn();
    mocks.update.mockImplementationOnce(async (_id, patch, guard) => {
      await blocked;
      return guard(existing) ? write({ ...existing, ...patch }) : null;
    });
    const response = request(['model'], token, false, undefined, peer);
    await vi.waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(2));
    writeRoute('replacement');
    resume();
    expect((await response).status).toBe(409);
    expect(write).not.toHaveBeenCalled();

    writeRoute('session');
    let release!: () => void;
    const claimed = vi.fn();
    const hold = new Promise<void>(resolve => { release = resolve; });
    mocks.update.mockImplementationOnce(async (_id, patch, guard, authority) => {
      let saved: SessionMetadata | undefined;
      await authority(async () => {
        if (!guard(existing)) return;
        claimed();
        await hold;
        saved = { ...existing, ...patch };
      });
      return saved;
    });
    const committedResponse = request(['model'], token, false, undefined, peer);
    await vi.waitFor(() => expect(claimed).toHaveBeenCalledOnce());
    const replaceRoute = withFileLock({ lockPath: `${path}.lock`, timeoutMs: 0 }, async () => writeRoute('replacement'));
    await expect(replaceRoute).rejects.toThrow(/busy/i);
    release();
    expect(await (await committedResponse).json()).toEqual({ status: 'saved' });
    await expect(withFileLock({ lockPath: `${path}.lock` }, async () => writeRoute('replacement'))).resolves.toBeUndefined();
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
