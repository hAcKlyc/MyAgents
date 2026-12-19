import { describe, expect, it } from 'vitest';

import { MANAGED_CODEX_PROVIDER, type Provider } from '@/config/types';
import { projectTaskExecutionOverrides } from './taskProviderProjection';

function apiProvider(id: string): Pick<Provider, 'id' | 'execution'> {
  return { id };
}

describe('task provider projection', () => {
  it.each(['system-cli', 'managed-provider'] as const)('does not persist desktop speed in a %s task', source => {
    const runtimeConfig = { source, model: 'model', codexServiceTier: 'priority' };
    expect(projectTaskExecutionOverrides({ providers: [], runtime: 'codex', runtimeConfig }).runtimeConfig)
      .toEqual({ source, model: 'model' });
    expect(runtimeConfig.codexServiceTier).toBe('priority');
  });

  it('projects a runtime-backed provider into runtime initialization fields', () => {
    expect(projectTaskExecutionOverrides({
      providers: [MANAGED_CODEX_PROVIDER],
      runtime: 'builtin',
      providerId: 'codex-sub',
      model: 'gpt-5.5-codex',
      runtimeConfig: { envPolicy: { proxy: 'terminal' } },
    })).toEqual({
      runtime: 'codex',
      providerId: undefined,
      model: undefined,
      runtimeConfig: {
        source: 'managed-provider',
        model: 'gpt-5.5-codex',
        envPolicy: { proxy: 'terminal' },
      },
    });
  });

  it('keeps a native-default managed task and a system Codex task separate from dormant product fields', () => {
    for (const source of ['managed-provider', 'system-cli'] as const) {
      expect(projectTaskExecutionOverrides({
        providers: [MANAGED_CODEX_PROVIDER], runtime: 'codex', runtimeConfig: { source },
        providerId: 'openrouter', model: 'dormant-product-model',
      })).toEqual({ runtime: 'codex', runtimeConfig: { source } });
    }
    expect(projectTaskExecutionOverrides({ providers: [], providerId: 'codex-sub' })).toEqual({
      runtime: 'codex', runtimeConfig: { source: 'managed-provider' },
    });
  });

  it('keeps an API provider as provider identity without credential material', () => {
    expect(projectTaskExecutionOverrides({
      providers: [apiProvider('openrouter')],
      runtime: 'builtin',
      providerId: 'openrouter',
      model: 'anthropic/claude-sonnet-4.6',
    })).toEqual({
      runtime: 'builtin',
      providerId: 'openrouter',
      model: 'anthropic/claude-sonnet-4.6',
      runtimeConfig: undefined,
    });
  });
});
