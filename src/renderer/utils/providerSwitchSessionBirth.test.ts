import { describe, expect, it, vi } from 'vitest';
import { reasoningEffortAfterModelChange } from '../../shared/reasoningEffort';
import { persistInputOptionChange } from '../api/persistInputOption';

import { CODEX_SUBSCRIPTION_PROVIDER_ID, PRESET_PROVIDERS } from '@/config/types';
import { IMAGE_UNDERSTANDING_TOOL_ID } from '../../shared/official-tools';
import type { ProviderExecutionIntent } from '../../shared/providerExecution';
import {
  buildProviderSwitchSessionBirth,
  buildRuntimeBackedInitialSessionBirth,
  resolveProviderSwitchIntegratedRuntime,
} from './providerSwitchSessionBirth';

describe('buildProviderSwitchSessionBirth', () => {
  it('carries managed Codex as session-scoped runtime-backed provider metadata', () => {
    const targetIntent: ProviderExecutionIntent = {
      kind: 'runtime-backed-provider',
      providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      model: 'gpt-5.5-codex',
    };

    expect(buildRuntimeBackedInitialSessionBirth({
      identity: targetIntent,
      permissionMode: 'auto',
      reasoningEffort: 'max',
      mcpEnabledServers: ['filesystem'],
      enabledPluginIds: ['plugin-a'],

    })).toEqual({
      runtime: 'codex',
      opts: {
        runtimeSource: 'managed-provider',
        providerExecutionIdentity: targetIntent,
        providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
        model: 'gpt-5.5-codex',
        permissionMode: 'auto-edit',
        reasoningEffort: 'max',
        mcpEnabledServers: ['filesystem'],
        enabledPluginIds: ['plugin-a'],
      },
    });
  });

  it('shares the normalized target effort between a confirmed managed birth and Agent defaults', async () => {
    const identity = { kind: 'runtime-backed-provider' as const, providerId: 'codex-sub' as const, runtime: 'codex' as const, runtimeSource: 'managed-provider' as const, model: 'target' };
    const effort = reasoningEffortAfterModelChange('max', { defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] });
    const birth = buildRuntimeBackedInitialSessionBirth({ identity, reasoningEffort: effort });
    const patchAgentConfig = vi.fn().mockResolvedValue(undefined);
    await persistInputOptionChange({ workspaceId: 'ws', agentId: 'agent', isExternalRuntime: false, fields: { runtimeBackedProviderSelection: identity, reasoningEffort: effort }, patchProject: vi.fn(), patchAgentConfig, patchAgentProjectConfig: async (id, patch) => { await patchAgentConfig(id, patch); } });
    expect(effort).toBe('default');
    expect(birth.opts.reasoningEffort).toBe('default');
    expect(patchAgentConfig).toHaveBeenCalledWith('agent', expect.objectContaining({ reasoningEffort: 'default' }));
  });

  it('creates builtin provider sessions without requiring a workspace template write', () => {
    expect(buildProviderSwitchSessionBirth({
      providerId: 'openrouter',
      model: 'anthropic/claude-sonnet-4.6',
      permissionMode: 'plan',
      reasoningEffort: 'default',
      mcpEnabledServers: [],
      enabledPluginIds: [],
      targetIntegratedRuntime: 'builtin',
    })).toEqual({
      runtime: 'builtin',
      opts: {
        providerId: 'openrouter',
        model: 'anthropic/claude-sonnet-4.6',
        permissionMode: 'plan',
        reasoningEffort: 'default',
        mcpEnabledServers: [],
        enabledPluginIds: [],
      },
    });
  });

  it('carries official CLI tool selections into the new session snapshot', () => {
    expect(buildProviderSwitchSessionBirth({
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      permissionMode: 'auto',
      reasoningEffort: 'default',
      mcpEnabledServers: [],
      enabledPluginIds: [],
      enabledOfficialToolIds: [IMAGE_UNDERSTANDING_TOOL_ID],
      targetIntegratedRuntime: 'builtin',
    }).opts.enabledOfficialToolIds).toEqual([IMAGE_UNDERSTANDING_TOOL_ID]);
  });

  it('keeps target-runtime permission and effort values for managed Codex session birth', () => {
    const targetIntent: ProviderExecutionIntent = {
      kind: 'runtime-backed-provider',
      providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      model: 'gpt-5.4-codex',
    };

    expect(buildRuntimeBackedInitialSessionBirth({
      identity: targetIntent,
      permissionMode: 'fullAgency',
      reasoningEffort: 'xhigh',
      mcpEnabledServers: [],
      enabledPluginIds: [],

    }).opts).toMatchObject({
      permissionMode: 'no-restrictions',
      reasoningEffort: 'xhigh',
    });
  });

  it('maps Managed Codex Provider permission semantics onto Codex runtime permissions', () => {
    const targetIntent: ProviderExecutionIntent = {
      kind: 'runtime-backed-provider',
      providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      model: 'gpt-5.4-codex',
    };

    expect(buildRuntimeBackedInitialSessionBirth({
      identity: targetIntent,
      permissionMode: 'plan',
      reasoningEffort: 'default',
      mcpEnabledServers: [],
      enabledPluginIds: [],

    }).opts.permissionMode).toBe('suggest');

    expect(buildRuntimeBackedInitialSessionBirth({
      identity: targetIntent,
      permissionMode: 'fullAgency',
      reasoningEffort: 'default',
      mcpEnabledServers: [],
      enabledPluginIds: [],

    }).opts.permissionMode).toBe('no-restrictions');
  });

  it('keeps a DSH Session on DSH when its Agent has since chosen MyAgents (Codex)', () => {
    const targetProvider = PRESET_PROVIDERS.find(provider => provider.id === 'zhipu')!;
    expect(resolveProviderSwitchIntegratedRuntime({
      targetProvider, currentSessionRuntime: 'dsh',
      agentRuntimePreference: { family: 'managed-provider', id: 'managed-codex' },
    })).toBe('dsh');
  });

  it('requires a runtime selection to enter managed Codex from an ordinary session', () => {
    expect(() => buildProviderSwitchSessionBirth({
      providerId: 'codex-sub', model: 'native-model', permissionMode: 'auto', reasoningEffort: 'default',
      targetIntegratedRuntime: 'builtin', mcpEnabledServers: [], enabledPluginIds: [],
    })).toThrow('Runtime menu');
  });

  it('lets a managed birth use its runtime default when no model is pinned', () => {
    expect(buildRuntimeBackedInitialSessionBirth({})).toEqual({
      runtime: 'codex', opts: { runtimeSource: 'managed-provider', providerId: 'codex-sub' },
    });
  });

  it('uses the global default when returning from a managed Provider with no Agent Runtime choice', () => {
    const targetProvider = PRESET_PROVIDERS.find(provider => provider.id === 'zhipu')!;
    expect(resolveProviderSwitchIntegratedRuntime({
      targetProvider, currentSessionRuntime: 'codex', configuredDefaultIntegratedRuntime: 'dsh',
    })).toBe('dsh');
    expect(resolveProviderSwitchIntegratedRuntime({
      targetProvider, currentSessionRuntime: 'codex', configuredDefaultIntegratedRuntime: 'dsh',
      legacyAgentRuntime: 'builtin',
    })).toBe('builtin');
    expect(resolveProviderSwitchIntegratedRuntime({
      targetProvider, currentSessionRuntime: 'builtin', configuredDefaultIntegratedRuntime: 'dsh',
    })).toBe('builtin');
  });

  it('keeps the official Claude routes on SDK and portable subscriptions on DSH', () => {
    for (const id of ['anthropic-sub', 'anthropic-api', 'xai-sub', 'antigravity-sub']) {
      const targetProvider = PRESET_PROVIDERS.find(provider => provider.id === id);
      expect(targetProvider).toBeDefined();
      expect(resolveProviderSwitchIntegratedRuntime({
        targetProvider: targetProvider!,
        currentSessionRuntime: 'dsh',
        agentRuntimePreference: { family: 'integrated', id: 'dsh' },
      })).toBe(id.startsWith('anthropic-') ? 'builtin' : 'dsh');
    }
  });

  it('creates an ordinary Provider Session on DSH when DSH remains selected', () => {
    expect(buildProviderSwitchSessionBirth({
      providerId: 'zhipu',
      model: 'glm-5.3',
      permissionMode: 'auto',
      reasoningEffort: 'default',
      mcpEnabledServers: [],
      enabledPluginIds: [],
      targetIntegratedRuntime: 'dsh',
    }).runtime).toBe('dsh');
  });

  it('maps runtime-backed initial session permission before session metadata is created', () => {
    const targetIntent: ProviderExecutionIntent = {
      kind: 'runtime-backed-provider',
      providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      model: 'gpt-5.5',
    };

    expect(buildRuntimeBackedInitialSessionBirth({
      identity: targetIntent,
      permissionMode: 'fullAgency',
      reasoningEffort: 'default',
      mcpEnabledServers: [],
      enabledPluginIds: [],
    })).toEqual({
      runtime: 'codex',
      opts: {
        runtimeSource: 'managed-provider',
        providerExecutionIdentity: targetIntent,
        providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
        model: 'gpt-5.5',
        permissionMode: 'no-restrictions',
        reasoningEffort: 'default',
        mcpEnabledServers: [],
        enabledPluginIds: [],
      },
    });
  });

  it('does not invent a runtime-backed initial session permission when the caller omitted it', () => {
    const targetIntent: ProviderExecutionIntent = {
      kind: 'runtime-backed-provider',
      providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      model: 'gpt-5.5',
    };

    expect(buildRuntimeBackedInitialSessionBirth({
      identity: targetIntent,
    }).opts.permissionMode).toBeUndefined();
  });
});
