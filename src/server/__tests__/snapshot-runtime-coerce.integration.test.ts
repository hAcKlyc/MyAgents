// Tests for issue #224: cron task with runtime=codex was carrying a Claude
// builtin model name in the session snapshot. Two sibling fixes:
//   1. snapshotForOwnedSession captures the runtime-appropriate model field
//   2. resolveSessionConfig coerces obviously-foreign stale snapshot values
//      back to undefined so the runtime CLI falls back to its default
//
// The dual-layer defense keeps existing stale snapshots from re-firing the
// bug on next execution (layer 2) while preventing new bad snapshots from
// being written (layer 1).

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { snapshotForOwnedSession } from '../utils/session-snapshot';
import { resolveSessionConfig } from '../utils/resolve-session-config';
import type { AgentConfig } from '../../shared/types/agent';
import type { SessionMetadata } from '../types/session';

function makeAgent(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: 'agent-1',
    name: 'Test Agent',
    enabled: true,
    permissionMode: 'auto',
    channels: [],
    ...overrides,
  };
}

describe('snapshotForOwnedSession (issue #224)', () => {
  it('captures agent.model for builtin runtime', () => {
    const agent = makeAgent({
      runtime: 'builtin',
      model: 'claude-opus-4-6',
      runtimeConfig: undefined,
    });
    const snap = snapshotForOwnedSession(agent);
    expect(snap.runtime).toBe('builtin');
    expect(snap.model).toBe('claude-opus-4-6');
  });

  it('captures runtimeConfig.model for codex (NOT agent.model)', () => {
    const agent = makeAgent({
      runtime: 'codex',
      // Stale leftover from when the agent was on builtin. The bug was that
      // this used to leak into the cron `effectiveRuntimeConfig.model`.
      model: 'claude-opus-4-6',
      runtimeConfig: { model: 'gpt-5.5-codex' },
    });
    const snap = snapshotForOwnedSession(agent);
    expect(snap.runtime).toBe('codex');
    expect(snap.model).toBe('gpt-5.5-codex');
  });

  it('captures runtimeConfig.model for Claude Code (NOT agent.model)', () => {
    const agent = makeAgent({
      runtime: 'claude-code',
      model: 'claude-opus-4-6',
      runtimeConfig: { model: 'sonnet' },
    });
    const snap = snapshotForOwnedSession(agent);
    expect(snap.runtime).toBe('claude-code');
    expect(snap.model).toBe('sonnet');
  });

  it('snapshot.model is undefined when runtimeConfig.model is unset on external runtime', () => {
    const agent = makeAgent({
      runtime: 'codex',
      model: 'claude-opus-4-6',
      // runtimeConfig.model unset — user has not picked a codex model yet
      runtimeConfig: undefined,
    });
    const snap = snapshotForOwnedSession(agent);
    // Critical: we DO NOT fall back to agent.model for external runtimes —
    // letting the runtime CLI use its own default is safer than feeding it
    // a builtin model name it will reject.
    expect(snap.model).toBeUndefined();
  });

  it('permissionMode dispatches on runtime (builtin → agent, external → runtimeConfig)', () => {
    expect(snapshotForOwnedSession(makeAgent({
      runtime: 'builtin',
      permissionMode: 'auto',
      runtimeConfig: { permissionMode: 'full-auto' },
    })).permissionMode).toBe('auto');

    expect(snapshotForOwnedSession(makeAgent({
      runtime: 'codex',
      permissionMode: 'auto',  // stale builtin value, ignored
      runtimeConfig: { permissionMode: 'full-auto' },
    })).permissionMode).toBe('full-auto');
  });
});

describe('resolveSessionConfig — runtime-aware coercion (issue #224)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  function meta(partial: Partial<SessionMetadata> = {}): SessionMetadata {
    return {
      id: 'session-1',
      agentDir: '/tmp/agent',
      title: 't',
      createdAt: '2026-05-21T00:00:00Z',
      lastActiveAt: '2026-05-21T00:00:00Z',
      runtime: 'builtin',
      ...partial,
    };
  }

  it('owned/builtin: reads agent.model fallback unchanged', () => {
    const r = resolveSessionConfig(undefined, makeAgent({
      runtime: 'builtin',
      model: 'claude-opus-4-6',
    }), undefined, 'owned');
    expect(r.runtime).toBe('builtin');
    expect(r.model).toBe('claude-opus-4-6');
  });

  it('owned/external: snapshot model is the runtime model (e.g. gpt-5.5-codex)', () => {
    const r = resolveSessionConfig(meta({
      runtime: 'codex',
      model: 'gpt-5.5-codex',  // a correctly-snapshotted runtime model
    }), makeAgent({ runtime: 'codex' }), undefined, 'owned');
    expect(r.runtime).toBe('codex');
    expect(r.model).toBe('gpt-5.5-codex');
  });

  it('owned snapshot remains authoritative when the live Project no longer resolves an Agent', () => {
    const r = resolveSessionConfig(meta({
      configSnapshotAt: '2026-08-02T00:00:00.000Z',
      runtime: 'codex',
      runtimeSource: 'system-cli',
      model: 'gpt-5.5-codex',
      permissionMode: 'full-auto',
      mcpEnabledServers: ['snapshot-mcp'],
    }), undefined, undefined, 'owned');

    expect(r).toMatchObject({
      runtime: 'codex',
      runtimeSource: 'system-cli',
      model: 'gpt-5.5-codex',
      permissionMode: 'full-auto',
      mcpEnabledServers: ['snapshot-mcp'],
    });
  });

  it('owned/external: stale claude model in snapshot is coerced to undefined (issue #224 repro)', () => {
    // This is the exact field state the bug reporter had: cron session
    // snapshot frozen with runtime=codex but model=claude-opus-4-6 (leaked
    // from agent.model by the pre-fix snapshotForOwnedSession).
    const r = resolveSessionConfig(meta({
      runtime: 'codex',
      model: 'claude-opus-4-6',
    }), makeAgent({
      runtime: 'codex',
      model: 'claude-opus-4-6',  // stale builtin value on agent too
      runtimeConfig: undefined,
    }), undefined, 'owned');
    expect(r.runtime).toBe('codex');
    expect(r.model).toBeUndefined();
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('[runtime-coerce]'),
    );
  });

  it('legacy external: agent fallback reads runtimeConfig.model (not agent.model) when snapshot is not locked', () => {
    const r = resolveSessionConfig(meta({
      runtime: 'codex',
      model: undefined,
    }), makeAgent({
      runtime: 'codex',
      model: 'claude-opus-4-6',
      runtimeConfig: { model: 'gpt-5.5-codex' },
    }), undefined, 'owned');
    expect(r.model).toBe('gpt-5.5-codex');
  });

  it('legacy managed Codex provider fallback reads provider model and managed source', () => {
    const r = resolveSessionConfig(meta({
      runtime: undefined,
      runtimeSource: undefined,
      model: undefined,
    }), makeAgent({
      providerId: 'codex-sub',
      model: 'gpt-5.4-codex',
      runtimeConfig: { model: 'stale-system-cli-model' },
    }), undefined, 'owned', { managedCodexProviderReady: true });

    expect(r.runtime).toBe('codex');
    expect(r.runtimeSource).toBe('managed-provider');
    expect(r.model).toBe('gpt-5.4-codex');
    expect(r.providerId).toBeUndefined();
    expect(r.providerEnvJson).toBeUndefined();
  });

  it('rejects managed Agent birth when the provider is not ready', () => {
    expect(() => resolveSessionConfig(meta({
      runtime: undefined,
      runtimeSource: undefined,
      model: undefined,
    }), makeAgent({
      providerId: 'codex-sub',
      model: 'gpt-5.4-codex',
      runtimeConfig: { model: 'stale-system-cli-model' },
    }), undefined, 'owned')).toThrow(/not ready/);
  });

  it('im managed Codex channel uses the effective Channel permission default', () => {
    const r = resolveSessionConfig(
      undefined,
      makeAgent({
        permissionMode: 'plan',
        runtime: 'builtin',
        providerId: 'codex-sub', model: 'gpt-5.5-codex',
      }),
      {
        id: 'channel-1',
        type: 'feishu',
        enabled: true,
        overrides: {
          providerId: 'codex-sub',
          model: 'gpt-5.5-codex',
        },
      },
      'im',
      { managedCodexProviderReady: true },
    );

    expect(r.runtime).toBe('codex');
    expect(r.runtimeSource).toBe('managed-provider');
    expect(r.permissionMode).toBe('no-restrictions');
  });

  it('im full identity preserves explicit Claude Code despite dormant managed fields', () => {
    const r = resolveSessionConfig(
      undefined,
      makeAgent({
        providerId: 'codex-sub',
        model: 'gpt-5.5-codex',
        runtime: 'claude-code',
        runtimeConfig: { source: 'managed-provider' },
      }),
      undefined,
      'im',
      { managedCodexProviderReady: true },
    );

    expect(r.runtime).toBe('claude-code');
    expect(r.runtimeSource).toBe('system-cli');
  });

  it('owned/external: missing snapshot model uses runtime default instead of agent fallback', () => {
    const r = resolveSessionConfig(meta({
      runtime: 'codex',
      model: undefined,
      configSnapshotAt: '2026-06-23T00:00:00.000Z',
    }), makeAgent({
      runtime: 'codex',
      model: 'claude-opus-4-6',
      runtimeConfig: { model: 'gpt-5.5-codex' },
    }), undefined, 'owned');
    expect(r.model).toBeUndefined();
  });

  it('owned/external: claude-opus-4-6[1m] (1M suffix) is still recognized as Claude → coerced on codex', () => {
    const r = resolveSessionConfig(meta({
      runtime: 'codex',
      model: 'claude-opus-4-6[1m]',
    }), makeAgent({ runtime: 'codex' }), undefined, 'owned');
    expect(r.model).toBeUndefined();
  });

  it('owned/external: unknown model id passes through (conservative heuristic)', () => {
    const r = resolveSessionConfig(meta({
      runtime: 'codex',
      model: 'kimi-k2.5-preview',  // unknown — heuristic returns true → keep
    }), makeAgent({ runtime: 'codex' }), undefined, 'owned');
    expect(r.model).toBe('kimi-k2.5-preview');
  });

  it('owned/claude-code: gpt-* is coerced (cross-runtime drift)', () => {
    const r = resolveSessionConfig(meta({
      runtime: 'claude-code',
      model: 'gpt-5.5-codex',
    }), makeAgent({ runtime: 'claude-code' }), undefined, 'owned');
    expect(r.model).toBeUndefined();
  });

  it('owned/claude-code: gemini-* is coerced', () => {
    const r = resolveSessionConfig(meta({
      runtime: 'claude-code',
      model: 'gemini-3.1-pro-preview',
    }), makeAgent({ runtime: 'claude-code' }), undefined, 'owned');
    expect(r.model).toBeUndefined();
  });

  it('owned/external: stale builtin permissionMode in snapshot projects to the runtime default', () => {
    const r = resolveSessionConfig(meta({
      runtime: 'codex',
      permissionMode: 'fullAgency',
    }), makeAgent({
      runtime: 'codex',
      runtimeConfig: { permissionMode: 'full-auto' },
    }), undefined, 'owned');
    expect(r.permissionMode).toBe('full-auto');
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('permissionMode'),
    );
  });

  it('existing legacy external Session does not inherit current Agent permission', () => {
    const r = resolveSessionConfig(meta({
      runtime: 'codex',
      permissionMode: undefined,
    }), makeAgent({
      runtime: 'codex',
      permissionMode: 'fullAgency',
      runtimeConfig: { permissionMode: 'no-restrictions' },
    }), undefined, 'owned');
    expect(r.permissionMode).toBe('full-auto');
  });

  it('owned/external: missing snapshot permission uses runtime default instead of agent fallback', () => {
    const r = resolveSessionConfig(meta({
      runtime: 'codex',
      permissionMode: undefined,
      configSnapshotAt: '2026-06-23T00:00:00.000Z',
    }), makeAgent({
      runtime: 'codex',
      permissionMode: 'fullAgency',
      runtimeConfig: { permissionMode: 'full-auto' },
    }), undefined, 'owned');
    expect(r.permissionMode).toBe('full-auto');
  });

  it('owned/external: unknown historical permission uses the runtime default', () => {
    const r = resolveSessionConfig(meta({
      runtime: 'codex',
      permissionMode: 'unlimited',
    }), makeAgent({ runtime: 'codex' }), undefined, 'owned');
    expect(r.permissionMode).toBe('full-auto');
  });

  it('owned/builtin: missing provider and MCP snapshot do not fall back to agent defaults', () => {
    const r = resolveSessionConfig(meta({
      runtime: 'builtin',
      providerId: undefined,
      mcpEnabledServers: undefined,
      configSnapshotAt: '2026-06-23T00:00:00.000Z',
    }), makeAgent({
      runtime: 'builtin',
      providerId: 'deepseek',
      mcpEnabledServers: ['fs', 'git'],
    }), undefined, 'owned');
    expect(r.providerId).toBeUndefined();
    expect(r.mcpEnabledServers).toBeUndefined();
  });
});
