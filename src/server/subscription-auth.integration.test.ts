import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { buildClaudeSessionEnv } from './agent-session';
import { checkAnthropicSubscription } from './provider-verify';
import { cliStatus } from './runtimes/cli-installation';
import {
  cancelSubscriptionLogin, getSubscriptionLoginState, logoutSubscription, startSubscriptionLogin,
} from './subscription-auth';
import { loadConfig } from './utils/admin-config';
import { broadcastAppConfigChanged } from './utils/app-config-events';

vi.mock('./utils/app-config-events', () => ({ broadcastAppConfigChanged: vi.fn() }));
vi.mock('./runtimes/cli-installation', () => ({ cliStatus: vi.fn() }));
vi.mock('./agent-session', () => ({
  resolveClaudeCodeCli: () => '/fixture/claude',
  buildClaudeSessionEnv: vi.fn(() => ({ CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR })),
}));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));
vi.mock('./utils/sdk-child-launch-guard', () => ({
  createGuardedSdkQuery: (_path: string, create: () => unknown) => create(),
}));

describe('Claude Code shared subscription logout', () => {
  let home: string;
  let config: string;
  let profile: string;
  const account = (id: string) => JSON.stringify({ oauthAccount: { accountUuid: id } });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'myagents-claude-login-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, 'profile'));
    mkdirSync(join(home, '.myagents'));
    mkdirSync(join(home, 'profile'));
    config = join(home, '.myagents', 'config.json');
    profile = join(home, 'profile', '.claude.json');
    writeFileSync(join(home, '.claude.json'), account('unrelated'));
    writeFileSync(profile, account('old'));
    writeFileSync(config, JSON.stringify({
      providerVerifyStatus: {
        'anthropic-sub': { status: 'valid', accountEmail: 'fixture@example.invalid' },
        'xai-sub': { status: 'valid' },
      },
      availableProvidersJson: '[{"id":"anthropic-sub"}]',
    }));
    vi.clearAllMocks();
    vi.mocked(cliStatus).mockImplementation(async () => {
      writeFileSync(profile, '{}');
      return true;
    });
  });
  afterEach(() => {
    cancelSubscriptionLogin();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('uses the bundled logout command, clears only Claude verification and recognizes a new CLI login', async () => {
    expect(checkAnthropicSubscription().info?.accountUuid).toBe('old');
    await expect(logoutSubscription()).resolves.toEqual({ cacheCleared: true });
    expect(cliStatus).toHaveBeenCalledExactlyOnceWith(
      ['/fixture/claude', 'auth', 'logout'], { CLAUDE_CONFIG_DIR: join(home, 'profile') }, expect.any(AbortSignal),
    );
    expect(buildClaudeSessionEnv).toHaveBeenCalledWith(
      { providerId: 'anthropic-sub' }, undefined, { providerId: 'anthropic-sub' },
    );
    expect(getSubscriptionLoginState().status).toBe('idle');
    expect(loadConfig().providerVerifyStatus).toEqual({ 'xai-sub': { status: 'valid' } });
    expect(loadConfig().availableProvidersJson).not.toContain('anthropic-sub');
    expect(broadcastAppConfigChanged).toHaveBeenCalledOnce();
    expect(checkAnthropicSubscription().available).toBe(false);
    expect(readFileSync(join(home, '.claude.json'), 'utf8')).toBe(account('unrelated'));
    writeFileSync(profile, account('new'));
    expect(checkAnthropicSubscription().info?.accountUuid).toBe('new');
    expect(query).not.toHaveBeenCalled();
  });

  it('keeps the verification cache on a nonzero exit or timeout and allows retry', async () => {
    const original = readFileSync(config, 'utf8');
    vi.mocked(cliStatus).mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('timeout'));
    await expect(logoutSubscription()).rejects.toThrow();
    await expect(logoutSubscription()).rejects.toThrow();
    expect(readFileSync(config, 'utf8')).toBe(original);
    expect(broadcastAppConfigChanged).not.toHaveBeenCalled();
    await expect(logoutSubscription()).resolves.toEqual({ cacheCleared: true });
  });

  it('distinguishes a completed logout from a failed local cache update', async () => {
    writeFileSync(config, 'invalid');
    await expect(logoutSubscription()).resolves.toEqual({ cacheCleared: false });
    expect(readFileSync(config, 'utf8')).toBe('invalid');
    expect(checkAnthropicSubscription().available).toBe(false);
  });

  it('does not start concurrent login or logout commands', async () => {
    let finish!: (ok: boolean) => void;
    vi.mocked(cliStatus).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = logoutSubscription();
    await expect(startSubscriptionLogin()).rejects.toThrow();
    await expect(logoutSubscription()).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
    expect(cliStatus).toHaveBeenCalledOnce();
    finish(true);
    await pending;
  });

  it('blocks logout during login and ignores the cancelled SDK startup after logout', async () => {
    const authenticate = vi.fn();
    const close = vi.fn();
    vi.mocked(query).mockReturnValueOnce({
      claudeAuthenticate: authenticate, close, return: vi.fn(),
    } as unknown as ReturnType<typeof query>);
    const starting = startSubscriptionLogin();
    const blocked = logoutSubscription();
    cancelSubscriptionLogin();
    const logout = logoutSubscription();
    await expect(blocked).rejects.toThrow();
    await Promise.all([starting, logout]);
    expect(cliStatus).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(authenticate).not.toHaveBeenCalled();
    expect(getSubscriptionLoginState().status).toBe('idle');
  });
});
