import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RETIRED_ANTIGRAVITY_SUBSCRIPTION_ID as providerId } from '../../shared/config-types';
import { canonicalizeManagedProviderEnv, decodeProviderEnvSnapshot, getAllEffectiveProviders, isProviderDisabled, materializeProviderRouteEnv, resolveWorkspaceConfig } from './admin-config';

describe('retired Antigravity subscription', () => {
  const route = { kind: 'subscription', providerId, model: 'saved-model' } as const;
  const endpointSource = { kind: 'cliproxy', providerId } as const;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'myagents-retired-provider-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('excludes a previously verified account from the catalog and route execution', () => {
    const config = { providerVerifyStatus: { [providerId]: { status: 'valid' as const, verifiedAt: '2026-11-28' } } };
    const ids = getAllEffectiveProviders(config).map(provider => provider.id);
    expect(ids).not.toContain(providerId);
    expect(ids).toContain('xai-sub');
    expect(isProviderDisabled(providerId, config)).toBe(true);
    expect(materializeProviderRouteEnv(route, config)).toBeUndefined();
  });

  it('rejects saved proxy environments without materializing credentials', () => {
    expect(decodeProviderEnvSnapshot(JSON.stringify({ endpointSource }), undefined, {})).toBeUndefined();
    const stale = { providerId, endpointSource };
    expect(() => canonicalizeManagedProviderEnv(stale)).toThrow('Antigravity 订阅已下线');
  });

  it('keeps built-in removal protection and does not alter saved account settings', async () => {
    const dir = join(home, '.myagents');
    mkdirSync(dir);
    const path = join(dir, 'config.json');
    const config = JSON.stringify({ defaultProviderId: providerId, providerOrder: [providerId],
      providerVerifyStatus: { [providerId]: { status: 'valid', verifiedAt: '2026-11-28' } } });
    writeFileSync(path, config);
    const { handleModelAdd, handleModelRemove } = await import('../admin-api');
    expect(await handleModelAdd({ provider: { id: providerId, name: 'Custom', baseUrl: 'https://example.invalid', models: ['model'] } }))
      .toMatchObject({ success: false, error: 'Reserved provider ID' });
    await expect(handleModelRemove({ id: providerId })).resolves.toMatchObject({ success: false, error: expect.stringContaining('built-in') });
    expect(readFileSync(path, 'utf-8')).toBe(config);
  });

  it('does not infer another account from an old environment-only snapshot', () => {
    const resolved = resolveWorkspaceConfig('/historical-workspace', {
      id: 'old-env', title: 'legacy', agentDir: '/historical-workspace', runtime: 'builtin',
      configSnapshotAt: '2026-11-29', model: route.model, providerEnvJson: JSON.stringify({ endpointSource }),
    } as Parameters<typeof resolveWorkspaceConfig>[1], { includeMcp: false });
    expect(resolved.providerEnv).toEqual({ providerId });
    expect(resolved.providerRoute).toBeUndefined();
  });

  it('keeps a frozen Provider identity when restoring a legacy SDK configuration', () => {
    const resolved = resolveWorkspaceConfig('/historical-workspace', {
      id: 'legacy', title: 'legacy', agentDir: '/historical-workspace',
      providerId, runtime: 'builtin', configSnapshotAt: '2026-11-29', model: route.model,
    } as Parameters<typeof resolveWorkspaceConfig>[1], { includeMcp: false });
    expect(resolved.providerEnv).toEqual({ providerId });
  });
});
