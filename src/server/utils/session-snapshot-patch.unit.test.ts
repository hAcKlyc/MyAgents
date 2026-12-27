import { describe, expect, it } from 'vitest';

import { buildSessionSnapshotPatchUpdates } from './session-snapshot-patch';
import type { SessionMetadata } from '../types/session';

function metadata(partial: Partial<SessionMetadata> = {}): SessionMetadata {
  return {
    id: 'session-1',
    agentDir: '/workspace',
    title: 'Session',
    createdAt: '2026-06-24T00:00:00.000Z',
    lastActiveAt: '2026-06-24T00:00:00.000Z',
    ...partial,
  };
}

describe('buildSessionSnapshotPatchUpdates', () => {
  it('rejects newly introduced browser conflicts before storing a Session patch', () => {
    const nowIso = '2026-06-24T01:00:00.000Z';
    const both = ['playwright', 'myagents-browser'];
    const payload = { mcpEnabledServers: [...both, 'files'] };
    const baseSnapshot = { mcpEnabledServers: both };
    for (const existing of [
      metadata({ mcpEnabledServers: [] }),
      metadata({ mcpEnabledServers: ['playwright'] }),
      metadata({ configSnapshotAt: nowIso }),
    ]) {
      expect(() => buildSessionSnapshotPatchUpdates({ existing, payload, baseSnapshot, nowIso }))
        .toThrow(expect.objectContaining({ status: 409 }));
    }
    expect(() => buildSessionSnapshotPatchUpdates({
      existing: metadata(), nowIso, payload: { mcpEnabledServers: ['playwright', 123] as string[] },
    })).toThrow(expect.objectContaining({ status: 400 }));
  });

  it('preserves inherited and saved conflicts until an explicit correction', () => {
    const nowIso = '2026-06-24T01:00:00.000Z';
    const both = ['myagents-browser', 'playwright'];
    const baseSnapshot = { mcpEnabledServers: both };
    const promoted = buildSessionSnapshotPatchUpdates({ existing: metadata(), baseSnapshot, payload: { model: 'new' }, nowIso });
    expect(promoted.mcpEnabledServers).toEqual(both);
    for (const existing of [metadata(), metadata(promoted)]) {
      for (const next of [[...both, 'custom'], ['playwright'], [], null]) {
        const updates = buildSessionSnapshotPatchUpdates({ existing, baseSnapshot, nowIso, payload: { mcpEnabledServers: next } });
        expect(updates.mcpEnabledServers).toEqual(next ?? undefined);
      }
    }
  });

  it('never imports a paid Agent tier when promoting an old Session and honors explicit resets', () => {
    const args = {
      existing: metadata({ runtime: 'codex', runtimeSource: 'system-cli' }),
      baseSnapshot: { runtime: 'codex', codexServiceTier: 'priority' } as const,
      nowIso: '2026-06-24T01:00:00.000Z',
    };
    expect(buildSessionSnapshotPatchUpdates({ ...args, payload: { reasoningEffort: 'high' } })).not.toHaveProperty('codexServiceTier');
    expect(buildSessionSnapshotPatchUpdates({ ...args, payload: { codexServiceTier: 'default' } })).toMatchObject({
      codexServiceTier: 'default', configSnapshotAt: args.nowIso,
    });
  });

  it('activates historical system Codex MCP intent only on an explicit session MCP edit', () => {
    const existing = metadata({ runtime: 'codex', runtimeSource: 'system-cli',
      mcpEnabledServers: ['legacy'], configSnapshotAt: '2026-06-24T00:00:00.000Z' });
    const nowIso = '2026-06-24T01:00:00.000Z';
    expect(buildSessionSnapshotPatchUpdates({
      existing, nowIso, payload: { model: 'gpt-5.4' },
    })).not.toHaveProperty('systemCodexMcpSelectionVersion');
    expect(buildSessionSnapshotPatchUpdates({
      existing, nowIso, payload: { mcpEnabledServers: [] },
    })).toMatchObject({ mcpEnabledServers: [], systemCodexMcpSelectionVersion: 1 });
  });
  it('promotes a legacy model-only patch with a complete snapshot baseline', () => {
    const updates = buildSessionSnapshotPatchUpdates({
      existing: metadata({ runtime: 'builtin' }),
      baseSnapshot: {
        runtime: 'builtin',
        providerId: 'zhipu',
        model: 'glm-4.7',
        permissionMode: 'fullAgency',
        reasoningEffort: 'default',
        mcpEnabledServers: ['fs'],
        enabledPluginIds: ['reviewer'],
      },
      payload: { model: 'glm-4.7-air' },
      nowIso: '2026-06-24T01:00:00.000Z',
    });

    expect(updates).toEqual({
      runtime: 'builtin',
      providerId: 'zhipu',
      model: 'glm-4.7-air',
      permissionMode: 'fullAgency',
      reasoningEffort: 'default',
      mcpEnabledServers: ['fs'],
      enabledPluginIds: ['reviewer'],
      configSnapshotAt: '2026-06-24T01:00:00.000Z',
    });
  });

  it('lets existing metadata override the agent baseline before applying the explicit patch', () => {
    const updates = buildSessionSnapshotPatchUpdates({
      existing: metadata({
        providerId: 'deepseek',
        model: 'deepseek-v4-flash',
        permissionMode: 'fullAgency',
      }),
      baseSnapshot: {
        providerId: 'zhipu',
        model: 'glm-4.7',
        permissionMode: 'auto',
      },
      payload: { model: 'deepseek-v4-pro' },
      nowIso: '2026-06-24T01:00:00.000Z',
    });

    expect(updates).toMatchObject({
      providerId: 'deepseek',
      model: 'deepseek-v4-pro',
      permissionMode: 'fullAgency',
      configSnapshotAt: '2026-06-24T01:00:00.000Z',
    });
  });

  it('clears stale providerEnvJson when providerId changes without an explicit env payload', () => {
    const updates = buildSessionSnapshotPatchUpdates({
      existing: metadata({
        configSnapshotAt: '2026-06-24T00:30:00.000Z',
        providerId: 'zhipu',
        providerEnvJson: '{"providerId":"zhipu","apiKey":"old"}',
      }),
      payload: { providerId: 'deepseek', model: 'deepseek-v4-pro' },
      nowIso: '2026-06-24T01:00:00.000Z',
    });

    expect(updates).toEqual({
      providerId: 'deepseek',
      model: 'deepseek-v4-pro',
      providerEnvJson: undefined,
      configSnapshotAt: '2026-06-24T01:00:00.000Z',
    });
  });

  it('preserves providerEnvJson when provider-scoped model patch stays on the same provider', () => {
    const updates = buildSessionSnapshotPatchUpdates({
      existing: metadata({
        configSnapshotAt: '2026-06-24T00:30:00.000Z',
        providerId: 'zhipu',
        providerEnvJson: '{"providerId":"zhipu","apiKey":"frozen"}',
      }),
      payload: { providerId: 'zhipu', model: 'glm-4.7-air' },
      nowIso: '2026-06-24T01:00:00.000Z',
    });

    expect(updates).toEqual({
      providerId: 'zhipu',
      model: 'glm-4.7-air',
      configSnapshotAt: '2026-06-24T01:00:00.000Z',
    });
    expect('providerEnvJson' in updates).toBe(false);
  });

  it('normalizes concrete providerRoute into providerId/model and clears frozen env', () => {
    const updates = buildSessionSnapshotPatchUpdates({
      existing: metadata({
        configSnapshotAt: '2026-06-24T00:30:00.000Z',
        providerId: 'zhipu',
        providerEnvJson: '{"providerId":"zhipu","apiKey":"frozen"}',
      }),
      payload: {
        providerRoute: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-v4-pro' },
      },
      nowIso: '2026-06-24T01:00:00.000Z',
    });

    expect(updates).toEqual({
      providerRoute: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-v4-pro' },
      providerId: 'deepseek',
      model: 'deepseek-v4-pro',
      providerEnvJson: undefined,
      configSnapshotAt: '2026-06-24T01:00:00.000Z',
    });
  });

  it('does not persist providerEnvJson even when the same payload sends a concrete providerRoute', () => {
    const updates = buildSessionSnapshotPatchUpdates({
      existing: metadata({
        configSnapshotAt: '2026-06-24T00:30:00.000Z',
        providerId: 'zhipu',
        providerEnvJson: '{"providerId":"zhipu","apiKey":"frozen"}',
      }),
      payload: {
        providerRoute: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-v4-pro' },
        providerEnvJson: '{"providerId":"deepseek","apiKey":"must-not-stick"}',
      },
      nowIso: '2026-06-24T01:00:00.000Z',
    });

    expect(updates).toEqual({
      providerRoute: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-v4-pro' },
      providerId: 'deepseek',
      model: 'deepseek-v4-pro',
      providerEnvJson: undefined,
      configSnapshotAt: '2026-06-24T01:00:00.000Z',
    });
  });

  it('clears provider identity when providerRoute is explicitly cleared', () => {
    const updates = buildSessionSnapshotPatchUpdates({
      existing: metadata({
        configSnapshotAt: '2026-06-24T00:30:00.000Z',
        providerId: 'zhipu',
        providerRoute: { kind: 'provider', providerId: 'zhipu', model: 'glm-4.7' },
        providerEnvJson: '{"providerId":"zhipu","apiKey":"frozen"}',
      }),
      payload: { providerRoute: null },
      nowIso: '2026-06-24T01:00:00.000Z',
    });

    expect(updates).toEqual({
      providerRoute: undefined,
      providerId: undefined,
      providerEnvJson: undefined,
      configSnapshotAt: '2026-06-24T01:00:00.000Z',
    });
  });

  it('keeps base providerEnvJson during first promotion when provider does not change', () => {
    const updates = buildSessionSnapshotPatchUpdates({
      existing: metadata(),
      baseSnapshot: {
        runtime: 'builtin',
        providerId: 'zhipu',
        providerEnvJson: '{"providerId":"zhipu","apiKey":"frozen"}',
        model: 'glm-4.7',
        permissionMode: 'fullAgency',
      },
      payload: { providerId: 'zhipu', model: 'glm-4.7-air' },
      nowIso: '2026-06-24T01:00:00.000Z',
    });

    expect(updates).toMatchObject({
      runtime: 'builtin',
      providerId: 'zhipu',
      providerEnvJson: '{"providerId":"zhipu","apiKey":"frozen"}',
      model: 'glm-4.7-air',
      permissionMode: 'fullAgency',
      configSnapshotAt: '2026-06-24T01:00:00.000Z',
    });
  });

  it('uses runtime defaults when no agent baseline exists during promotion', () => {
    const updates = buildSessionSnapshotPatchUpdates({
      existing: metadata(),
      payload: { model: 'deepseek-v4-pro' },
      nowIso: '2026-06-24T01:00:00.000Z',
    });

    expect(updates).toEqual({
      runtime: 'builtin',
      model: 'deepseek-v4-pro',
      permissionMode: 'auto',
      reasoningEffort: 'default',
      configSnapshotAt: '2026-06-24T01:00:00.000Z',
    });
  });

  it('does not stamp configSnapshotAt for metadata-only patches', () => {
    const updates = buildSessionSnapshotPatchUpdates({
      existing: metadata(),
      payload: {},
      nowIso: '2026-06-24T01:00:00.000Z',
    });

    expect(updates).toEqual({});
  });
});
