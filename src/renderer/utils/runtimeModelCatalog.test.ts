import { describe, expect, it } from 'vitest';
import {
  clearRuntimeModelOverride,
  formatRuntimeModelCatalogNotice,
  parseRuntimeModelCatalogError,
  resolveAgentRuntimeModelCatalogIdentity,
  resolveRuntimeModelCatalogIdentity,
  runtimeModelCatalogPath,
} from './runtimeModelCatalog';

describe('runtimeModelCatalogPath', () => {
  it('keeps the two Codex catalog owners distinct', () => {
    expect(runtimeModelCatalogPath('codex', 'managed-provider'))
      .toBe('/api/runtime/models?type=codex&source=managed-provider');
    expect(runtimeModelCatalogPath('codex', 'system-cli'))
      .toBe('/api/runtime/models?type=codex&source=system-cli');
    expect(runtimeModelCatalogPath('codex'))
      .toBe('/api/runtime/models?type=codex&source=system-cli');
  });

  it('forwards an opaque installation revision for system inventory discovery', () => {
    expect(runtimeModelCatalogPath('codex', 'system-cli', 'f27e'))
      .toBe('/api/runtime/models?type=codex&source=system-cli&inventoryRevision=f27e');
  });

  it('does not add a Codex source to other runtimes', () => {
    expect(runtimeModelCatalogPath('claude-code', 'managed-provider'))
      .toBe('/api/runtime/models?type=claude-code');
  });

  it('appends refresh=1 only when explicitly requested', () => {
    expect(runtimeModelCatalogPath('antigravity', 'system-cli', 'rev1', { refresh: true }))
      .toBe('/api/runtime/models?type=antigravity&inventoryRevision=rev1&refresh=1');
  });
});

describe('runtimeModelCatalog error and notice helpers', () => {
  it('parses validated errorCode/warningCode and ignores unknown codes', () => {
    expect(parseRuntimeModelCatalogError({
      errorCode: 'account_ineligible_location',
      error: 'region blocked',
    })).toEqual({
      code: 'account_ineligible_location',
      message: 'region blocked',
    });

    expect(parseRuntimeModelCatalogError({
      warningCode: 'network_error',
      warning: 'offline',
    })).toEqual({
      code: 'network_error',
      message: 'offline',
    });

    expect(parseRuntimeModelCatalogError({
      errorCode: 'not_a_real_code',
      error: 'boom',
    })).toEqual({
      message: 'boom',
    });
  });

  it('maps structured codes to specific i18n keys and preserves legacy fallbacks', () => {
    const t = (key: string) => key;
    expect(formatRuntimeModelCatalogNotice({
      failure: { code: 'account_ineligible_location' },
      hasSelectedModel: true,
      t,
    })).toBe('input.modelCatalogErrors.account_ineligible_location');

    expect(formatRuntimeModelCatalogNotice({
      failure: { code: 'account_ineligible_location' },
      degraded: true,
      t,
    })).toBe('input.modelCatalogDegraded.account_ineligible_location');

    expect(formatRuntimeModelCatalogNotice({
      failure: { code: 'cli_failed' },
      hasSelectedModel: true,
      t,
    })).toBe('input.modelCatalogFailed');

    expect(formatRuntimeModelCatalogNotice({
      failure: null,
      hasSelectedModel: false,
      t,
    })).toBe('input.runtimeModelCatalogFailed');
  });
});

describe('clearRuntimeModelOverride', () => {
  it('preserves the rest of the runtime identity and profile', () => {
    expect(clearRuntimeModelOverride({
      source: 'managed-provider',
      model: 'gpt-5.6-sol',
      permissionMode: 'no-restrictions',
      reasoningEffort: 'high',
      envPolicy: { proxy: 'myagents' },
    })).toEqual({
      source: 'managed-provider',
      permissionMode: 'no-restrictions',
      reasoningEffort: 'high',
      envPolicy: { proxy: 'myagents' },
    });
  });

  it('removes an otherwise empty override object', () => {
    expect(clearRuntimeModelOverride({ model: 'gpt-5.6-sol' })).toBeUndefined();
  });
});

describe('resolveRuntimeModelCatalogIdentity', () => {
  it('inherits the complete Agent identity when Task runtime is unset', () => {
    expect(resolveRuntimeModelCatalogIdentity(
      undefined,
      { source: 'managed-provider', model: 'stale-managed-model' },
      { runtime: 'codex', source: 'system-cli' },
    )).toEqual({ runtime: 'codex', source: 'system-cli' });

    expect(resolveRuntimeModelCatalogIdentity(
      undefined,
      { source: 'system-cli', model: 'stale-system-model' },
      { runtime: 'codex', source: 'managed-provider' },
    )).toEqual({ runtime: 'codex', source: 'managed-provider' });
  });

  it('uses the explicit Task source when Task owns the runtime', () => {
    expect(resolveRuntimeModelCatalogIdentity(
      'codex',
      { source: 'managed-provider' },
      { runtime: 'codex', source: 'system-cli' },
    )).toEqual({ runtime: 'codex', source: 'managed-provider' });
  });

  it('projects the canonical managed Agent storage shape', () => {
    expect(resolveAgentRuntimeModelCatalogIdentity({
      providerId: 'codex-sub',
      runtime: 'builtin',
    })).toEqual({ runtime: 'codex', source: 'managed-provider' });
  });

  it('keeps explicit DSH preference when the configured default changes', () => {
    const agent = {
      runtime: 'builtin' as const,
      runtimePreference: { family: 'integrated' as const, id: 'dsh' as const },
    };
    expect(resolveAgentRuntimeModelCatalogIdentity(agent)).toEqual({
      runtime: 'dsh',
      source: 'integrated',
    });
    expect(resolveAgentRuntimeModelCatalogIdentity(agent, 'claude-agent-sdk')).toEqual({
      runtime: 'dsh', source: 'integrated',
    });
    expect(resolveAgentRuntimeModelCatalogIdentity({}, 'dsh')).toEqual({
      runtime: 'dsh', source: 'integrated',
    });
    expect(resolveAgentRuntimeModelCatalogIdentity(agent, 'dsh')).toEqual({
      runtime: 'dsh',
      source: 'integrated',
    });
  });
});
