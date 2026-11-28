import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useHelperAgentModelDefaults } from './useHelperAgentModelDefaults';

const state = vi.hoisted(() => ({
  ensure: vi.fn(), patch: vi.fn(), refresh: vi.fn(), add: vi.fn(), patchProject: vi.fn(),
  data: { config: {}, projects: [] } as { config: Record<string, unknown>; projects: Array<{ agentId: string; internal: boolean }> },
}));
vi.mock('@/config/useConfigData', () => ({ useConfigData: () => state.data }));
vi.mock('@/config/useConfigActions', () => ({ useConfigActions: () => ({
  refreshConfig: state.refresh, addProject: state.add, patchProject: state.patchProject,
}) }));
vi.mock('@/config/services/agentConfigService', () => ({ patchAgentConfig: state.patch }));
vi.mock('@/config/configService', () => ({ ensureSelfAwarenessWorkspace: state.ensure }));

describe('helper Agent defaults', () => {
  it('creates the helper on its first runtime selection and writes the managed preference', async () => {
    state.data = { config: {}, projects: [] };
    state.ensure.mockResolvedValue({ agentId: 'helper' });
    const { result } = renderHook(useHelperAgentModelDefaults);
    act(() => result.current.runtimeSelection.onChange('managed-codex'));
    await waitFor(() => expect(state.refresh).toHaveBeenCalled());
    expect(state.ensure).toHaveBeenCalledWith([], state.add, state.patchProject);
    expect(state.patch).toHaveBeenCalledWith('helper', {
      runtime: 'codex', runtimePreference: { family: 'managed-provider', id: 'managed-codex' },
    });
  });

  it('restores a managed Agent and edits its native model independently of its dormant API model', async () => {
    state.data = { projects: [{ agentId: 'helper', internal: true }], config: { agents: [{
      id: 'helper', runtime: 'codex', runtimePreference: { family: 'managed-provider', id: 'managed-codex' },
      providerId: 'ordinary-provider', model: 'ordinary-model', runtimeConfig: { source: 'managed-provider' },
    }] } };
    const { result } = renderHook(useHelperAgentModelDefaults);
    expect(result.current.runtimeSelection.option).toBe('managed-codex');
    expect(result.current.initialModel).toBeUndefined();
    const modelCatalog = [{ value: 'native-model', displayName: 'Native', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }];
    act(() => result.current.onModelChange('', 'native-model', modelCatalog));
    await waitFor(() => expect(state.patch).toHaveBeenCalledWith('helper', { runtimeConfigPatch: { preference: { family: 'managed-provider', id: 'managed-codex' }, fields: { model: 'native-model' }, modelCatalog } }));
  });
});
