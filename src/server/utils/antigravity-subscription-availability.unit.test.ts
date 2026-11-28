import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID as providerId } from '../../shared/config-types';
import { canonicalizeManagedProviderEnv, decodeProviderEnvSnapshot, getAllEffectiveProviders, isProviderDisabled, materializeProviderRouteEnv, resolveWorkspaceConfig } from './admin-config';
import { prepareProviderBinding } from './managed-proxy-binding';
import { managementApi } from './management-api-client';

vi.mock('./management-api-client', () => ({ managementApi: vi.fn() }));

describe('suspended Antigravity subscription', () => {
  const route = { kind: 'subscription', providerId, model: 'saved-model' } as const;
  const endpointSource = { kind: 'cliproxy', providerId } as const;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'myagents-suspended-provider-'));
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

  it('rejects saved proxy environments before requesting a local binding', async () => {
    expect(decodeProviderEnvSnapshot(JSON.stringify({ endpointSource }), undefined, {})).toBeUndefined();
    expect(() => canonicalizeManagedProviderEnv({ providerId, endpointSource })).toThrow('Antigravity 订阅暂不可用');
    await expect(prepareProviderBinding({ providerEnv: { providerId, endpointSource }, model: route.model,
      controller: new AbortController() })).rejects.toMatchObject({ code: 'provider_disabled' });
    expect(managementApi).not.toHaveBeenCalled();
  });

  it('keeps built-in removal protection and does not alter saved account settings', async () => {
    const dir = join(home, '.myagents');
    mkdirSync(dir);
    const path = join(dir, 'config.json');
    const config = JSON.stringify({ defaultProviderId: providerId, providerOrder: [providerId],
      providerVerifyStatus: { [providerId]: { status: 'valid', verifiedAt: '2026-11-28' } } });
    writeFileSync(path, config);
    const { handleModelRemove } = await import('../admin-api');
    await expect(handleModelRemove({ id: providerId })).resolves.toMatchObject({ success: false, error: expect.stringContaining('built-in') });
    expect(readFileSync(path, 'utf-8')).toBe(config);
  });

  it('keeps a frozen Provider identity when restoring a legacy SDK configuration', () => {
    const resolved = resolveWorkspaceConfig('/historical-workspace', {
      id: 'legacy', title: 'legacy', agentDir: '/historical-workspace',
      providerId, runtime: 'builtin', configSnapshotAt: '2026-11-29', model: route.model,
    } as Parameters<typeof resolveWorkspaceConfig>[1], { includeMcp: false });
    expect(resolved.providerEnv).toEqual({ providerId });
  });
});
