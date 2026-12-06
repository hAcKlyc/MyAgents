import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppConfig, Project } from '../types';
import { agentImSyncOffer, observeAgentImDefaults } from '../agentImSyncChanges';

const state = vi.hoisted(() => ({
  config: undefined as unknown as AppConfig,
  project: undefined as unknown as Project,
  failProject: false,
  concurrentAgentName: undefined as string | undefined,
  events: [] as string[],
}));

const invokeMock = vi.hoisted(() => vi.fn(async () => {
  state.events.push('live');
}));

vi.mock('./appConfigService', () => ({
  loadAppConfig: vi.fn(async () => state.config),
  atomicModifyConfig: vi.fn(async (
    modify: (config: AppConfig) => AppConfig | Promise<AppConfig>,
    options: { notification: 'immediate' | 'deferred' } = { notification: 'immediate' },
  ) => {
    state.events.push('agent-disk');
    const previous = state.config;
    state.config = await modify(previous);
    if (state.config === previous) return state.config;
    if (options.notification === 'immediate') state.events.push('config-notify');
    return state.config;
  }),
  notifyConfigChanged: vi.fn(() => {
    state.events.push('config-notify');
  }),
}));

vi.mock('./providerService', async original => {
  const { PRESET_PROVIDERS } = await import('../../../shared/config-types');
  return {
    ...await original<typeof import('./providerService')>(),
    loadApiKeys: vi.fn(async () => ({})),
    getAllProviders: vi.fn(async () => PRESET_PROVIDERS.map(provider => provider.id === 'deepseek' ? {
      ...provider,
      models: provider.models.map(model => model.model === 'deepseek-flash' ? {
        ...model, supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
      } : model),
    } : provider)),
  };
});

vi.mock('./projectService', () => ({
  loadProjects: vi.fn(async () => [state.project]),
  patchProjectInIntent: vi.fn(async (_projectId: string, patch: Partial<Project>) => {
    state.events.push('project-disk');
    if (state.concurrentAgentName && state.config.agents?.[0]) {
      state.config = {
        ...state.config,
        agents: [{ ...state.config.agents[0], name: state.concurrentAgentName }],
      };
    }
    if (state.failProject) throw new Error('project disk full');
    state.project = { ...state.project, ...patch };
    return { project: state.project, reconcileMode: false };
  }),
}));

vi.mock('./configStore', () => ({
  withAgentConfigIntentLock: vi.fn(async <T>(fn: () => Promise<T>) => {
    state.events.push('intent:start');
    try {
      return await fn();
    } finally {
      state.events.push('intent:end');
    }
  }),
}));

vi.mock('@/utils/browserMock', () => ({
  isTauriEnvironment: () => true,
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));

import {
  saveOrdinarySessionRuntimeDefault,
  patchAgentConfig,
  patchAgentProjectConfig,
  setProactiveAgentEnabled,
  setAgentEnabledForLifecycle,
  stopAgentChannelsForLifecycle,
  startAndEnableAgentChannel,
  stopAndDisableAgentChannel,
} from './agentConfigService';

function initialConfig(): AppConfig {
  return {
    defaultPermissionMode: 'auto',
    themeId: 'myagents-default',
    appearanceMode: 'system',
    minimizeToTray: true,
    showDevTools: false,
    autoStart: false,
    osNotifications: true,
    notificationSound: true,
    providerApiKeys: { deepseek: 'test-only' },
    agents: [{
      id: 'agent-1',
      name: 'Agent',
      enabled: true,
      providerId: 'anthropic-sub',
      model: 'claude-sonnet-4-6',
      permissionMode: 'auto',
      channels: [],
    }],
  };
}

describe('Agent/Project configuration intent ownership', () => {
  beforeEach(() => {
    state.config = initialConfig();
    observeAgentImDefaults({ ...state.config, agents: [] });
    state.project = {
      id: 'project-1',
      name: 'Agent',
      path: '/tmp/agent',
      agentId: 'agent-1',
      providerId: 'anthropic-sub',
      model: 'claude-sonnet-4-6',
      permissionMode: 'auto',
    };
    state.failProject = false;
    state.concurrentAgentName = undefined;
    state.events = [];
    invokeMock.mockClear();
  });

  it('uses the persisted primary to classify a click before the Renderer receives its new role', async () => {
    state.config.agents![0].primarySessionId = 'source';
    await expect(saveOrdinarySessionRuntimeDefault('source', undefined, undefined, { runtime: 'codex' }))
      .rejects.toThrow('primary Session changed');
    expect(state.events).toEqual(['intent:start', 'intent:end']);
  });

  it('skips all Team AI default writes under the shared intent lock', async () => {
    state.project.purpose = 'team-ai';
    await expect(saveOrdinarySessionRuntimeDefault('source', 'project-1', 'agent-1', { runtime: 'codex' })).resolves.toBeUndefined();
    expect(state.events).toEqual(['intent:start', 'intent:end']);
  });

  it('commits integrated Runtime, provider and model together, and preserves them on a system CLI switch', async () => {
    await saveOrdinarySessionRuntimeDefault('ordinary', 'project-1', 'agent-1',
      { runtime: 'dsh', providerId: 'deepseek', model: 'deepseek-v4-pro' });
    expect(state.config.agents![0]).toMatchObject({ runtime: 'dsh', providerId: 'deepseek', model: 'deepseek-v4-pro' });
    expect(state.project).toMatchObject({ providerId: 'deepseek', model: 'deepseek-v4-pro' });
    await saveOrdinarySessionRuntimeDefault('ordinary', 'project-1', 'agent-1', { runtime: 'codex' });
    expect(state.config.agents![0]).toMatchObject({ runtime: 'codex', providerId: 'deepseek', model: 'deepseek-v4-pro' });
  });

  it('keeps a newer model when a stale toolbar edits only effort', async () => {
    const { persistInputOptionChange } = await import('../../api/persistInputOption');
    const stale = { model: 'model-a', permissionMode: 'full-auto' };
    const runtimePreference = { family: 'external', id: 'codex' } as const;
    Object.assign(state.config.agents![0], { runtime: 'codex', runtimePreference, runtimeConfig: stale });
    await patchAgentConfig('agent-1', { runtimeConfigPatch: { preference: runtimePreference, fields: { model: 'model-b' } } });
    await persistInputOptionChange({
      workspaceId: 'project-1', agentId: 'agent-1', isExternalRuntime: true, runtimePreference, fields: { reasoningEffort: 'high' },
      patchAgentConfig, patchAgentProjectConfig, patchProject: async () => {},
    });
    expect(state.config.agents![0].runtimeConfig).toEqual({ model: 'model-b', permissionMode: 'full-auto', reasoningEffort: 'high' });
    expect(state.config.agents![0]).not.toHaveProperty('runtimeConfigPatch');
  });

  it.each([
    { runtime: 'builtin' as const, providerId: 'deepseek', model: 'deepseek-v4-pro' },
    { runtime: 'builtin' as const, providerId: 'other-provider', model: 'deepseek-flash' },
    { runtime: 'dsh' as const, runtimeSource: 'integrated' as const, providerId: 'deepseek', model: 'deepseek-flash' },
    { runtime: 'builtin' as const, providerId: 'deepseek', model: 'deepseek-flash' },
  ])('writes effort back only for the matching execution context $runtime $providerId $model', async source => {
    const { persistInputOptionChange } = await import('../../api/persistInputOption');
    Object.assign(state.config.agents![0], { runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'xhigh' });
    observeAgentImDefaults(state.config);
    const patchSnapshot = vi.fn(async () => {});
    const same = source.runtime === 'builtin' && source.providerId === 'deepseek' && source.model === 'deepseek-flash';

    await expect(persistInputOptionChange({
      workspaceId: 'project-1', agentId: 'agent-1', isExternalRuntime: source.runtime === 'dsh',
      usesProductConfiguration: source.runtime === 'dsh', fields: { reasoningEffort: 'max' },
      reasoningEffortSource: source, patchSnapshot, snapshotWriteMode: 'required',
      patchAgentConfig, patchAgentProjectConfig, patchProject: async () => {},
    })).resolves.toMatchObject({ ok: true });

    expect(patchSnapshot).toHaveBeenCalledWith({ reasoningEffort: 'max' });
    expect(state.config.agents![0]).toMatchObject({ model: 'deepseek-flash', reasoningEffort: same ? 'max' : 'xhigh' });
    expect(agentImSyncOffer('agent-1')?.fields).toEqual(same ? ['effort'] : undefined);
    expect(state.config.agents![0]).not.toHaveProperty('reasoningEffortSource');
  });

  it('resolves the first available Provider and its primary model override from the latest config', async () => {
    Object.assign(state.config.agents![0], { runtime: 'builtin', providerId: undefined, model: undefined, reasoningEffort: 'xhigh' });
    state.project.providerId = null;
    state.project.model = null;
    state.config.providerPrimaryModels = { deepseek: 'deepseek-v4-pro' };
    const effort = (model: string) => patchAgentConfig('agent-1', {
      reasoningEffort: 'max', reasoningEffortSource: { runtime: 'builtin', providerId: 'deepseek', model },
    });
    await effort('deepseek-flash');
    expect(state.config.agents![0].reasoningEffort).toBe('xhigh');
    await effort('deepseek-v4-pro');
    expect(state.config.agents![0].reasoningEffort).toBe('max');
  });

  it('compares the latest default after the Session snapshot write', async () => {
    const { persistInputOptionChange } = await import('../../api/persistInputOption');
    const source = { runtime: 'builtin' as const, providerId: 'deepseek', model: 'deepseek-v4-pro' };
    Object.assign(state.config.agents![0], source, { reasoningEffort: 'xhigh' });
    await persistInputOptionChange({
      workspaceId: 'project-1', agentId: 'agent-1', isExternalRuntime: false, reasoningEffortSource: source,
      fields: { reasoningEffort: 'max' }, snapshotWriteMode: 'required',
      patchSnapshot: async () => { state.config = { ...state.config, agents: [{ ...state.config.agents![0], model: 'deepseek-flash' }] }; },
      patchAgentConfig, patchAgentProjectConfig, patchProject: async () => {},
    });
    expect(state.config.agents![0]).toMatchObject({ model: 'deepseek-flash', reasoningEffort: 'xhigh' });
  });

  it('does not carry a system CLI effort into a Managed Codex default with the same model', async () => {
    Object.assign(state.config.agents![0], {
      runtime: 'codex', runtimePreference: { family: 'managed-provider', id: 'managed-codex' },
      runtimeConfig: { source: 'managed-provider', model: 'gpt-model', reasoningEffort: 'medium' },
    });
    await patchAgentConfig('agent-1', {
      runtimeConfigPatch: { preference: { family: 'external', id: 'codex' }, fields: { reasoningEffort: 'high' } },
      reasoningEffortSource: { runtime: 'codex', runtimeSource: 'system-cli', model: 'gpt-model' },
    });
    expect(state.config.agents![0].runtimeConfig?.reasoningEffort).toBe('medium');
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it.each([{ before: 'max', after: 'default' }, { before: 'high', after: 'high' }])(
    'validates the Agent effort for a new model, and preserves its current permission ($before)',
    async ({ before, after }) => {
      const { persistInputOptionChange } = await import('../../api/persistInputOption');
      Object.assign(state.config.agents![0], {
        runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: before,
      });
      const patchSnapshot = vi.fn(async () => {});
      await persistInputOptionChange({
        workspaceId: 'project-1', agentId: 'agent-1', isExternalRuntime: false,
        fields: { builtinSelection: { providerId: 'deepseek', model: 'deepseek-flash' } },
        sessionModelEffort: 'default',
        patchSnapshot, patchAgentConfig, patchAgentProjectConfig, patchProject: async () => {},
      });
      expect(patchSnapshot).toHaveBeenCalledWith(expect.objectContaining({ model: 'deepseek-flash', reasoningEffort: 'default' }));
      expect(state.config.agents![0]).toMatchObject({ model: 'deepseek-flash', reasoningEffort: after, permissionMode: 'auto' });
      expect(state.project).toMatchObject({ model: 'deepseek-flash', permissionMode: 'auto' });
    },
  );

  it('validates a user-added per-model protocol using the same catalog as the picker', async () => {
    Object.assign(state.config.agents![0], { runtime: 'builtin', reasoningEffort: 'xhigh' });
    state.config.presetCustomModels = { 'opencode-go': [{
      model: 'future-go', source: 'manual', executionProtocol: 'openai:responses',
      supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
    }] };

    await patchAgentConfig('agent-1', { providerId: 'opencode-go', model: 'future-go' });

    expect(state.config.agents![0]).toMatchObject({ providerId: 'opencode-go', model: 'future-go', reasoningEffort: 'default' });
    expect(state.project).toMatchObject({ providerId: 'opencode-go', model: 'future-go' });
  });

  it.each([
    { alreadyManaged: false, targetEfforts: ['low', 'high'], expectedDefault: 'default' },
    { alreadyManaged: true, targetEfforts: ['low', 'high'], expectedDefault: 'default' },
    { alreadyManaged: true, targetEfforts: ['low', 'high', 'xhigh'], expectedDefault: 'xhigh' },
  ])('validates Managed Codex defaults separately for a confirmed provider selection ($targetEfforts)', async ({ alreadyManaged, targetEfforts, expectedDefault }) => {
    const { persistInputOptionChange } = await import('../../api/persistInputOption');
    if (alreadyManaged) Object.assign(state.config.agents![0], {
      runtime: 'codex', runtimePreference: { family: 'managed-provider', id: 'managed-codex' },
      runtimeConfig: { source: 'managed-provider', model: 'previous', reasoningEffort: 'xhigh', permissionMode: 'suggest' },
    });
    const patchSnapshot = vi.fn(async () => {});
    await persistInputOptionChange({
      workspaceId: 'project-1', agentId: 'agent-1', isExternalRuntime: false,
      fields: {
        runtimeBackedProviderSelection: { kind: 'runtime-backed-provider', providerId: 'codex-sub', runtime: 'codex', runtimeSource: 'managed-provider', model: 'target' },
      },
      sessionModelEffort: 'high',
      runtimeModelCatalog: [{
        value: 'target', displayName: 'Target',
        supportedReasoningEfforts: targetEfforts.map(reasoningEffort => ({ reasoningEffort })),
      }],
      patchSnapshot, patchAgentConfig, patchAgentProjectConfig, patchProject: async () => {},
    });
    expect(patchSnapshot).toHaveBeenCalledWith(expect.objectContaining({ model: 'target', reasoningEffort: 'high' }));
    expect(state.config.agents![0].runtimeConfig).toMatchObject({ model: 'target', reasoningEffort: expectedDefault });
    if (alreadyManaged) expect(state.config.agents![0].runtimeConfig?.permissionMode).toBe('suggest');
  });

  it('makes direct mirrored-field writers commit both authorities before live projection', async () => {
    await patchAgentConfig('agent-1', { model: 'claude-opus-4-6' });

    expect(state.events).toEqual([
      'intent:start',
      'agent-disk',
      'project-disk',
      'intent:end',
      'config-notify',
      'live',
    ]);
    expect(state.config.agents?.[0].model).toBe('claude-opus-4-6');
    expect(state.project.model).toBe('claude-opus-4-6');
  });

  it('remembers committed Agent edits when the final config refresh coalesces both writes', async () => {
    observeAgentImDefaults(state.config);
    await patchAgentProjectConfig('agent-1', { model: 'claude-opus-4-6' }, 'project-1', {});
    await patchAgentConfig('agent-1', { model: 'claude-sonnet-4-6' });
    await patchAgentConfig('agent-1', { enabledPluginIds: ['plugin'] });
    observeAgentImDefaults(state.config);

    expect(agentImSyncOffer('agent-1')?.fields).toEqual(['model', 'plugins']);
  });

  it('preserves an old raw workspacePath while patching another Agent field', async () => {
    Object.assign(state.config.agents?.[0] ?? {}, { workspacePath: '/legacy/location' });

    await patchAgentConfig('agent-1', { model: 'claude-opus-4-6' });

    expect(state.config.agents?.[0]).toMatchObject({
      model: 'claude-opus-4-6',
      workspacePath: '/legacy/location',
    });
  });

  it('delegates proactive runtime and managed-task reconciliation to Rust', async () => {
    await patchAgentConfig('agent-1', { enabled: false });

    expect(invokeMock).toHaveBeenCalledWith('cmd_update_agent_config', {
      agentId: 'agent-1',
      patch: { enabled: false },
    });
  });

  it('derives the master toggle from disk-latest state and resets every child', async () => {
    const current = state.config.agents![0];
    state.config = {
      ...state.config,
      agents: [{
        ...current,
        enabled: false,
        heartbeat: { enabled: false, intervalMinutes: 48 },
        memoryEvolution: { enabled: false, lastMoltStatus: 'completed' },
        channels: [{ id: 'channel-1', type: 'telegram', enabled: false }],
      }],
    };

    await setProactiveAgentEnabled('agent-1', true);

    expect(state.config.agents?.[0]).toMatchObject({
      enabled: true,
      heartbeat: { enabled: true, intervalMinutes: 48 },
      memoryAutoUpdate: { enabled: true, intervalHours: 24 },
      memoryEvolution: { enabled: true, lastMoltStatus: 'completed' },
      channels: [{ id: 'channel-1', enabled: false }],
    });
    expect(invokeMock).toHaveBeenCalledWith('cmd_update_agent_config', {
      agentId: 'agent-1',
      patch: expect.objectContaining({ enabled: true }),
    });
  });

  it('leaves an archived legacy Agent eligible for migration when its prior enabled state is restored', async () => {
    await setAgentEnabledForLifecycle('agent-1', false);
    await setAgentEnabledForLifecycle('agent-1', true);
    expect(state.config.agents![0].primaryImAutoBindState).toBeUndefined();
    expect(invokeMock).toHaveBeenLastCalledWith('cmd_update_agent_config', { agentId: 'agent-1', patch: { enabled: true } });
  });

  it('reports a proactive toggle failure when runtime or managed tasks do not converge', async () => {
    invokeMock.mockRejectedValueOnce(new Error('managed task reconcile failed'));

    await expect(setProactiveAgentEnabled('agent-1', false))
      .rejects.toThrow('managed task reconcile failed');

    expect(state.config.agents?.[0]).toMatchObject({
      enabled: false,
      heartbeat: { enabled: false },
      memoryAutoUpdate: { enabled: false },
      memoryEvolution: { enabled: false },
    });
  });

  it('does not report archive Channel shutdown success when any stop fails', async () => {
    const current = state.config.agents![0];
    const agent = {
      ...current,
      channels: [
        { id: 'channel-ok', type: 'telegram' as const, enabled: true },
        { id: 'channel-fails', type: 'telegram' as const, enabled: true },
      ],
    };
    invokeMock
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('IPC unavailable'));

    await expect(stopAgentChannelsForLifecycle(agent))
      .rejects.toThrow('channel-fails: IPC unavailable');
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it('commits both disk stores before releasing the intent lock and hot-reloading', async () => {
    await patchAgentProjectConfig(
      'agent-1',
      { model: 'claude-opus-4-6' },
      'project-1',
      { model: 'claude-opus-4-6' },
    );

    expect(state.events).toEqual([
      'intent:start',
      'agent-disk',
      'project-disk',
      'intent:end',
      'config-notify',
      'live',
    ]);
    expect(state.config.agents?.[0].model).toBe('claude-opus-4-6');
    expect(state.project.model).toBe('claude-opus-4-6');
  });

  it('rolls back an automatically mirrored direct write when the Project save fails', async () => {
    state.failProject = true;
    observeAgentImDefaults(state.config);

    await expect(patchAgentConfig(
      'agent-1',
      { model: 'claude-opus-4-6' },
    )).rejects.toThrow('Project mirror could not be saved');

    expect(state.config.agents?.[0].model).toBe('claude-sonnet-4-6');
    expect(state.project.model).toBe('claude-sonnet-4-6');
    expect(agentImSyncOffer('agent-1')).toBeUndefined();
    expect(state.events).toEqual([
      'intent:start',
      'agent-disk',
      'project-disk',
      'agent-disk',
      'intent:end',
      'config-notify',
    ]);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('rolls the Agent record back and skips live projection when the Project write fails', async () => {
    state.failProject = true;

    await expect(patchAgentProjectConfig(
      'agent-1',
      { model: 'claude-opus-4-6' },
      'project-1',
      { model: 'claude-opus-4-6' },
    )).rejects.toThrow('Project mirror could not be saved');

    expect(state.config.agents?.[0].model).toBe('claude-sonnet-4-6');
    expect(state.project.model).toBe('claude-sonnet-4-6');
    expect(state.events).toEqual([
      'intent:start',
      'agent-disk',
      'project-disk',
      'agent-disk',
      'intent:end',
      'config-notify',
    ]);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it.each(['permission', 'effort'])('managed %s edit preserves latest model and provider defaults', async field => {
    const { persistInputOptionChange } = await import('@/api/persistInputOption');
    state.config.agents![0] = { ...state.config.agents![0]!, providerId: 'ordinary-provider', model: 'ordinary-model',
      runtime: 'codex', runtimePreference: { family: 'managed-provider', id: 'managed-codex' },
      runtimeConfig: { source: 'managed-provider', model: 'model-b', reasoningEffort: 'medium', envPolicy: { proxy: 'terminal' } } };
    const writeSnapshot = vi.fn();
    const result = await persistInputOptionChange({ workspaceId: 'project-1', agentId: 'agent-1', isExternalRuntime: true,
      runtimePreference: { family: 'managed-provider', id: 'managed-codex' },
      fields: field === 'permission' ? { permissionMode: 'no-restrictions' } : { reasoningEffort: 'high' },
      patchProject: vi.fn(), patchAgentConfig, patchAgentProjectConfig, patchSnapshot: writeSnapshot,
    });
    expect(result.ok).toBe(true);
    expect(writeSnapshot).toHaveBeenCalledWith(field === 'permission' ? { permissionMode: 'no-restrictions' } : { reasoningEffort: 'high' });
    expect(state.config.agents![0]).toMatchObject({ providerId: 'ordinary-provider', model: 'ordinary-model', runtime: 'codex', runtimeConfig: { model: 'model-b' } });
    if (field === 'permission') expect(state.config.agents![0]!.runtimeConfig?.permissionMode).toBe('no-restrictions');
    else expect(state.config.agents![0]!.runtimeConfig?.reasoningEffort).toBe('high');
  });

  it('saves a session edit without changing Agent defaults after a runtime switch', async () => {
    const { persistInputOptionChange } = await import('@/api/persistInputOption');
    const current = { source: 'system-cli' as const, model: 'system-model', permissionMode: 'suggest' };
    Object.assign(state.config.agents![0], { runtime: 'codex', runtimePreference: { family: 'external', id: 'codex' },
      runtimeConfig: current });
    const patchSnapshot = vi.fn();
    const pushRuntimeConfigToSidecar = vi.fn();
    const result = await persistInputOptionChange({ workspaceId: 'project-1', agentId: 'agent-1', isExternalRuntime: true,
      runtimePreference: { family: 'managed-provider', id: 'managed-codex' }, fields: { permissionMode: 'no-restrictions' },
      patchProject: vi.fn(), patchAgentConfig, patchAgentProjectConfig, patchSnapshot, pushRuntimeConfigToSidecar,
    });
    expect(result.snapshotWriteFailed).toBe(false);
    expect(result.errors[0]).toContain('Agent Runtime changed');
    expect(patchSnapshot).toHaveBeenCalledWith({ permissionMode: 'no-restrictions' });
    expect(pushRuntimeConfigToSidecar).toHaveBeenCalledWith({ permissionMode: 'no-restrictions' });
    expect(state.config.agents![0].runtimeConfig).toEqual(current);
  });

  it('keeps a Managed Codex toolbar model change in place after the Agent default switches', async () => {
    const { persistInputOptionChange } = await import('@/api/persistInputOption');
    const current = { source: 'system-cli' as const, model: 'system-model' };
    Object.assign(state.config.agents![0], { runtime: 'codex', runtimePreference: { family: 'external', id: 'codex' },
      runtimeConfig: current });
    const patchSnapshot = vi.fn();
    const pushRuntimeConfigToSidecar = vi.fn();
    const selection = { kind: 'runtime-backed-provider', providerId: 'codex-sub',
      runtime: 'codex', runtimeSource: 'managed-provider', model: 'managed-model' } as const;
    const result = await persistInputOptionChange({ workspaceId: 'project-1', agentId: 'agent-1', isExternalRuntime: true,
      runtimePreference: { family: 'managed-provider', id: 'managed-codex' },
      fields: { runtimeBackedProviderSelection: selection, reasoningEffort: 'default' },
      runtimeModelCatalog: [{ value: 'managed-model', displayName: 'Managed Model', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }],
      patchProject: vi.fn(), patchAgentConfig, patchAgentProjectConfig, patchSnapshot, pushRuntimeConfigToSidecar,
    });
    expect(result.snapshotWriteFailed).toBe(false);
    expect(result.errors[0]).toContain('Agent Runtime changed');
    expect(patchSnapshot).toHaveBeenCalledWith(expect.objectContaining({ providerExecutionIdentity: selection, model: 'managed-model' }));
    expect(pushRuntimeConfigToSidecar).toHaveBeenCalledWith({ model: 'managed-model', reasoningEffort: 'default' });
    expect(state.config.agents![0].runtimeConfig).toEqual(current);
  });

  it('restores only committed fields and preserves an unrelated concurrent Agent update', async () => {
    state.failProject = true;
    state.concurrentAgentName = 'Renamed elsewhere';

    await expect(patchAgentProjectConfig(
      'agent-1',
      { model: 'claude-opus-4-6' },
      'project-1',
      { model: 'claude-opus-4-6' },
    )).rejects.toThrow('Project mirror could not be saved');

    expect(state.config.agents?.[0]).toMatchObject({
      name: 'Renamed elsewhere',
      model: 'claude-sonnet-4-6',
    });
  });
});

describe('Channel lifecycle intent', () => {
  it('sends one backend command and propagates failure while refreshing durable intent', async () => {
    invokeMock.mockRejectedValueOnce(new Error('connection failed'));
    await expect(startAndEnableAgentChannel('agent-1', 'channel-1')).rejects.toThrow('connection failed');
    expect(invokeMock).toHaveBeenLastCalledWith('cmd_set_agent_channel_enabled', { agentId: 'agent-1', channelId: 'channel-1', enabled: true });
    expect(state.events.at(-1)).toBe('config-notify');
    invokeMock.mockRejectedValueOnce(new Error('stop failed'));
    await expect(stopAndDisableAgentChannel('agent-1', 'channel-1')).rejects.toThrow('stop failed');
    expect(invokeMock).toHaveBeenLastCalledWith('cmd_set_agent_channel_enabled', { agentId: 'agent-1', channelId: 'channel-1', enabled: false });
  });
});
