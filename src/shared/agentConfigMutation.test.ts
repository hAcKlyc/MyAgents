import { describe, expect, it } from 'vitest';
import { resolveAgentConfigMutation, mutationForAgentModelSelection } from './agentConfigMutation';
import { agentUsesManagedCodexProvider, createRuntimeBackedProviderIdentity } from './providerExecution';
import { resolveAgentRuntimeSelection } from './types/runtime';
import type { AgentConfig } from './types/agent';

const systemCodex = { family: 'external', id: 'codex' } as const;
const managedCodex = { family: 'managed-provider', id: 'managed-codex' } as const;

const agent: AgentConfig = { id: 'a', name: 'test', enabled: false, permissionMode: 'auto', runtime: 'codex', channels: [], runtimeConfig: { model: 'model-b', permissionMode: 'full-auto', envPolicy: { proxy: 'terminal' } } };

describe('Agent execution edits at the config writer', () => {
  it('chooses a managed model without overwriting the dormant ordinary route', () => {
    const current: AgentConfig = { ...agent, runtime: 'dsh', providerId: 'deepseek', model: 'deepseek-example' };
    const identity = createRuntimeBackedProviderIdentity({ providerId: 'codex-sub', model: 'gpt-example' });
    const next = { ...current, ...resolveAgentConfigMutation(current, { runtimeBackedProviderSelection: identity }) };
    expect(next).toMatchObject({ providerId: 'deepseek', model: 'deepseek-example', runtimeConfig: { source: 'managed-provider', model: 'gpt-example' } });
    expect(resolveAgentRuntimeSelection(next)).toBe('codex');
    expect(agentUsesManagedCodexProvider(next)).toBe(true);
    const restored = { ...next, ...resolveAgentConfigMutation(next, { runtime: 'dsh' }) };
    expect(restored).toMatchObject({ runtime: 'dsh', providerId: 'deepseek', model: 'deepseek-example', runtimeConfig: { envPolicy: { proxy: 'terminal' } } });
    expect(restored.runtimeConfig?.model).toBeUndefined();
  });
  it('preserves Claude plan permissions when changing the base under a fixed Claude model', () => {
    const current: AgentConfig = { ...agent, runtime: 'builtin', providerId: 'anthropic-sub', permissionMode: 'plan' };
    const next = { ...current, ...resolveAgentConfigMutation(current, { runtime: 'dsh' }) };
    expect(resolveAgentRuntimeSelection(next)).toBe('dsh');
    expect(next.permissionMode).toBe('plan');
  });
  it('persists the SDK when leaving managed Codex without a legacy integrated preference', () => {
    let current: AgentConfig = { ...agent, runtime: undefined, runtimeConfig: undefined, providerId: 'deepseek' };
    const identity = createRuntimeBackedProviderIdentity({ providerId: 'codex-sub', model: 'gpt-example' });
    current = { ...current, ...resolveAgentConfigMutation(current, { runtimeBackedProviderSelection: identity }) };
    expect(resolveAgentRuntimeSelection(current, 'dsh')).toBe('codex');
    current = { ...current, ...resolveAgentConfigMutation(current, { providerId: 'deepseek', model: 'deepseek-example' }) };
    expect(current).toMatchObject({ runtime: 'builtin', runtimePreference: { family: 'integrated', id: 'claude-agent-sdk' } });
    expect(resolveAgentRuntimeSelection(current, 'dsh')).toBe('builtin');
    expect(resolveAgentRuntimeSelection(current, 'claude-agent-sdk')).toBe('builtin');
  });
  it('reads an already saved DSH + Codex subscription workspace and clears legacy carrier fields on an explicit SDK switch', () => {
    const current: AgentConfig = {
      ...agent, providerId: 'codex-sub', runtime: 'dsh', runtimePreference: { family: 'integrated', id: 'dsh' },
      permissionMode: 'plan', runtimeConfig: { reasoningEffort: 'high', envPolicy: { proxy: 'terminal' } },
    };
    expect(resolveAgentRuntimeSelection(current)).toBe('codex');
    expect(agentUsesManagedCodexProvider(current)).toBe(true);
    const next = { ...current, ...resolveAgentConfigMutation(current, { runtime: 'builtin' }) };
    expect(resolveAgentRuntimeSelection(next)).toBe('builtin');
    expect(next.runtimeConfig).toEqual({ envPolicy: { proxy: 'terminal' } });
    expect(next.providerId).toBeUndefined();
    expect(next.permissionMode).toBe('plan');
  });
  it('changes only the requested field against latest state', () => {
    const patch = resolveAgentConfigMutation(agent, { runtimeConfigPatch: { preference: systemCodex, fields: { reasoningEffort: 'high' } } });
    expect(patch).toEqual({ runtimeConfig: { ...agent.runtimeConfig, reasoningEffort: 'high' } });
    expect(patch).not.toHaveProperty('runtimeConfigPatch');
  });
  it('keeps a newly selected integrated model when replacing a legacy Codex carrier', () => {
    const current: AgentConfig = { ...agent, providerId: 'codex-sub', model: 'gpt-legacy' };
    expect(resolveAgentConfigMutation(current, { runtime: 'dsh', providerId: 'deepseek', model: 'deepseek-v4-pro' }))
      .toMatchObject({ runtime: 'dsh', providerId: 'deepseek', model: 'deepseek-v4-pro', providerEnvJson: undefined });
  });
  it('keeps historical model, permission, and effort when reselecting Managed Codex', () => {
    const current: AgentConfig = {
      ...agent, runtime: 'builtin', providerId: 'codex-sub', model: 'gpt-fixture',
      runtimePreference: { family: 'integrated', id: 'claude-agent-sdk' },
      permissionMode: 'plan', runtimeConfig: { reasoningEffort: 'high', envPolicy: { proxy: 'terminal' } },
    };
    expect(resolveAgentConfigMutation(current, { runtime: 'codex', runtimePreference: managedCodex })).toMatchObject({
      runtime: 'codex', runtimePreference: managedCodex, providerId: undefined, model: undefined,
      runtimeConfig: { source: 'managed-provider', model: 'gpt-fixture', permissionMode: 'suggest',
        reasoningEffort: 'high', envPolicy: { proxy: 'terminal' } },
    });
  });
  it('rejects a stale native edit for a different Codex source', () => {
    expect(() => resolveAgentConfigMutation(agent, {
      runtimeConfigPatch: { preference: managedCodex, fields: { permissionMode: 'no-restrictions' } },
    })).toThrow('Agent Runtime changed');
  });
  it('checks a selected model against the latest saved effort', () => {
    const current: AgentConfig = { ...agent, runtimeConfig: { ...agent.runtimeConfig, reasoningEffort: 'high' } };
    const change = (reasoningEffort: string) => resolveAgentConfigMutation(current, {
      runtimeConfigPatch: { preference: systemCodex, fields: { model: 'next' },
        modelCatalog: [{ value: 'next', displayName: 'Next', supportedReasoningEfforts: [{ reasoningEffort }] }] },
    });
    expect(change('high').runtimeConfig?.reasoningEffort).toBe('high');
    expect(change('low').runtimeConfig?.reasoningEffort).toBe('default');
  });
  it('validates latest Agent effort against the actual catalog default when clearing the model', () => {
    const current: AgentConfig = { ...agent, runtimePreference: managedCodex, runtimeConfig: { ...agent.runtimeConfig, reasoningEffort: 'high' } };
    const patch = resolveAgentConfigMutation(current, {
      runtimeConfigPatch: { preference: managedCodex, fields: { model: undefined },
        modelCatalog: [{ value: 'default-model', displayName: 'Native Default', isDefault: true,
          supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }] },
    });
    expect(patch.runtimeConfig).toMatchObject({ reasoningEffort: 'default', model: undefined });
  });
  it('preserves the latest effort encoded in a historical Antigravity family selection', () => {
    const current: AgentConfig = {
      ...agent, runtime: 'antigravity', runtimeConfig: { model: 'gemini-neon-high' },
    };
    const preference = { family: 'external', id: 'antigravity' } as const;
    const modelCatalog = [
      { value: 'gemini-neon', displayName: 'Gemini Neon',
        supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'low' }] },
      { value: 'another', displayName: 'Another',
        supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
    ];
    expect(resolveAgentConfigMutation(current, {
      runtimeConfigPatch: { preference, fields: { model: 'another' }, modelCatalog },
    }).runtimeConfig).toEqual({ model: 'another', reasoningEffort: 'high' });
  });
  it('scrubs runtime-specific values while retaining current environment policy', () => {
    const patch = resolveAgentConfigMutation(agent, { runtime: 'claude-code' });
    expect(patch.runtime).toBe('claude-code');
    expect(patch.runtimeConfig).toEqual({ envPolicy: { proxy: 'terminal' } });
  });
  it('keeps explicit full replacements distinct from field patches', () => {
    expect(resolveAgentConfigMutation(agent, { runtimeConfig: {} })).toEqual({ runtimeConfig: {} });
  });
  it('scrubs top-level DSH permissions when switching to Claude SDK', () => {
    const patch = resolveAgentConfigMutation({
      ...agent, runtime: 'dsh', permissionMode: 'full-autonomous',
    }, { runtime: 'builtin' });
    expect(patch).toMatchObject({ runtime: 'builtin', permissionMode: 'auto' });
    expect(patch.runtimeConfig).toEqual({ envPolicy: { proxy: 'terminal' } });
  });
  it('uses DSH permission keys when switching from Claude SDK', () => {
    const patch = resolveAgentConfigMutation({
      ...agent, runtime: 'builtin', permissionMode: 'fullAgency',
    }, { runtime: 'dsh' });
    expect(patch).toMatchObject({ runtime: 'dsh', permissionMode: 'approval-required' });
  });
  it('preserves an explicit valid permission selected with the target runtime', () => {
    expect(resolveAgentConfigMutation({
      ...agent, runtime: 'dsh', permissionMode: 'full-autonomous',
    }, { runtime: 'builtin', permissionMode: 'fullAgency' })).toMatchObject({
      runtime: 'builtin', permissionMode: 'fullAgency',
    });
  });
  it('resolves managed provider selection using the latest environment and product permission', () => {
    const patch = resolveAgentConfigMutation(agent, {
      runtimeBackedProviderSelection: { kind: 'runtime-backed-provider', providerId: 'codex-sub', model: 'model-c', runtime: 'codex', runtimeSource: 'managed-provider' },
      permissionMode: 'fullAgency',
    });
    expect(patch).toMatchObject({ runtime: 'codex', runtimeConfig: { source: 'managed-provider', permissionMode: 'no-restrictions', model: 'model-c', envPolicy: { proxy: 'terminal' } } });
    expect(patch).not.toHaveProperty('providerId');
  });
});

describe('IM model default intents against fresh Agent records', () => {
  it('preserves the latest CLI environment and permission while patching only model/effort', () => {
    const mutation = mutationForAgentModelSelection(agent, { kind: 'external-cli', runtime: 'codex', runtimeSource: 'system-cli', model: 'next' }, 'low');
    expect(resolveAgentConfigMutation(agent, mutation)).toEqual({ runtimeConfig: { ...agent.runtimeConfig, model: 'next', reasoningEffort: 'low' } });
  });
  it('refuses to copy native CLI models into another Agent default Runtime', () => {
    expect(() => mutationForAgentModelSelection({ ...agent, runtime: 'builtin' }, { kind: 'external-cli', runtime: 'codex', runtimeSource: 'system-cli', model: 'next' })).toThrow('Runtime');
  });
  it('restores authoritative DSH preference when leaving Managed Codex', () => {
    const current: AgentConfig = { ...agent, runtime: 'builtin', providerId: 'codex-sub', runtimePreference: { family: 'integrated', id: 'dsh' } };
    const mutation = mutationForAgentModelSelection(current, { kind: 'product-provider', providerId: 'deepseek', model: 'next' });
    expect(resolveAgentConfigMutation(current, mutation)).toMatchObject({ runtime: 'dsh', providerId: 'deepseek', model: 'next' });
    expect(current.providerId).toBe('codex-sub');
  });
});

describe('Codex model and runtime changes', () => {
  it.each([managedCodex, systemCodex])('retains only compatible speed for $id', preference => {
    const current: AgentConfig = { ...agent, runtimePreference: preference, runtimeConfig: {
      ...agent.runtimeConfig, codexServiceTier: 'priority', source: preference.family === 'managed-provider' ? 'managed-provider' : 'system-cli',
    } };
    const modelCatalog = [
      { value: 'supported', displayName: 'Supported', serviceTiers: [{ id: 'priority', name: 'Fast', description: '' }] },
      { value: 'other', displayName: 'Other', serviceTiers: [] },
    ];
    const change = (model: string) => resolveAgentConfigMutation(current, {
      runtimeConfigPatch: { preference, fields: { model }, modelCatalog },
    }).runtimeConfig;
    expect(change('supported')?.codexServiceTier).toBe('priority');
    expect(change('other')?.codexServiceTier).toBe('default');
    expect(change('unknown')?.codexServiceTier).toBe('priority');
    expect(resolveAgentConfigMutation(current, {
      runtimeConfigPatch: { preference, fields: { model: undefined }, modelCatalog: [] },
    }).runtimeConfig?.codexServiceTier).toBe('priority');
    if (preference.family === 'managed-provider') {
      expect(resolveAgentConfigMutation(current, {
        runtimeBackedProviderSelection: createRuntimeBackedProviderIdentity({ providerId: 'codex-sub', model: 'model-b' })!,
      }).runtimeConfig?.codexServiceTier).toBe('priority');
    }
    expect(resolveAgentConfigMutation(current, { runtime: 'codex',
      runtimePreference: preference === managedCodex ? systemCodex : managedCodex }).runtimeConfig?.codexServiceTier).toBeUndefined();
  });
});
