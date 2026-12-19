import { describe, expect, it } from 'vitest';

import { toClientSessionMetadata } from './session-metadata-wire';

describe('toClientSessionMetadata', () => {
  it('keeps the retired identity when only a redacted legacy endpoint identifies the account', () => {
    const providerEnvJson = JSON.stringify({
      endpointSource: { kind: 'cliproxy', providerId: 'antigravity-sub' }, apiKey: 'legacy-only',
    });
    const meta = { runtime: 'builtin', model: 'same-name', providerEnvJson };
    expect(toClientSessionMetadata(meta)).toEqual({
      runtime: 'builtin', model: 'same-name', providerId: 'antigravity-sub', providerEnvJson: '[redacted]',
    });
    for (const override of [
      { runtime: 'antigravity' },
      { providerId: 'other' },
      { providerRoute: { kind: 'provider', providerId: 'other', model: meta.model } },
    ]) {
      expect(toClientSessionMetadata({ ...meta, ...override })).toEqual({
        ...meta, ...override, providerEnvJson: '[redacted]',
      });
    }
    expect(meta).not.toHaveProperty('providerId');
  });

  it('redacts a mixed session list even when persisted route fields have invalid types', () => {
    const retired = JSON.stringify({ endpointSource: { kind: 'cliproxy', providerId: 'antigravity-sub' } });
    const sessions = [
      { id: 'bad-model', providerRoute: { kind: 'provider', providerId: 'deepseek', model: 123 }, providerEnvJson: '{}' },
      { id: 'bad-id', providerRoute: { kind: 'provider', providerId: 42, model: 'old' }, providerEnvJson: retired },
      { id: 'normal', providerId: 'deepseek', providerEnvJson: '{}' },
    ];
    expect(sessions.map(meta => toClientSessionMetadata(meta))).toEqual([
      { ...sessions[0], providerEnvJson: '[redacted]' },
      { ...sessions[1], providerId: 'antigravity-sub', providerEnvJson: '[redacted]' },
      { ...sessions[2], providerEnvJson: '[redacted]' },
    ]);
  });

  it('projects the legacy disk count as turnCount without mutating storage metadata', () => {
    const metadata = {
      id: 'session-1',
      lastTurnPreview: 'answer',
      recentUserQueries: ['question'],
      providerEnvJson: '{"API_KEY":"secret"}',
      stats: {
        messageCount: 3,
        totalInputTokens: 10,
        totalOutputTokens: 2,
      },
    };

    const result = toClientSessionMetadata(metadata);

    expect(result).toEqual({
      id: 'session-1',
      lastTurnPreview: 'answer',
      recentUserQueries: ['question'],
      providerEnvJson: '[redacted]',
      stats: {
        turnCount: 3,
        totalInputTokens: 10,
        totalOutputTokens: 2,
        totalCacheReadTokens: undefined,
        totalCacheCreationTokens: undefined,
      },
    });
    expect(metadata.stats).toHaveProperty('messageCount', 3);
    expect(metadata.providerEnvJson).toContain('secret');
  });
});
