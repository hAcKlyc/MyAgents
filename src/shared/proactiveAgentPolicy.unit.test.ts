import { describe, expect, it } from 'vitest';
import { buildProactiveAgentTogglePatch, resolveAgentWorkspaceMode } from './proactiveAgentPolicy';

describe('buildProactiveAgentTogglePatch', () => {
  it('creates all child configs and enables them together', () => {
    expect(buildProactiveAgentTogglePatch({ enabled: false }, true)).toMatchObject({
      enabled: true,
      primaryImAutoBindState: 'armed',
      heartbeat: { enabled: true, intervalMinutes: 240 },
      memoryAutoUpdate: { enabled: true, intervalHours: 24 },
      memoryEvolution: { enabled: true },
    });
  });

  it('preserves upgrade eligibility on an idempotent enable and never rearms a consumed binding', () => {
    expect(buildProactiveAgentTogglePatch({ enabled: true }, true)).not.toHaveProperty('primaryImAutoBindState');
    expect(buildProactiveAgentTogglePatch({ enabled: false, primaryImAutoBindState: 'consumed' }, true))
      .not.toHaveProperty('primaryImAutoBindState');
  });

  it('disables every child without losing customized fields or run history', () => {
    const patch = buildProactiveAgentTogglePatch({
      enabled: true,
      heartbeat: {
        enabled: true,
        intervalMinutes: 48,
        activeHours: { start: '07:00', end: '23:00', timezone: 'Europe/Paris' },
        ackMaxChars: 512,
      },
      memoryAutoUpdate: {
        enabled: true,
        intervalHours: 72,
        queryThreshold: 9,
        updateWindowStart: '20:00',
        updateWindowEnd: '08:00',
        lastBatchAt: '2026-08-14T00:00:00Z',
        lastBatchSessionCount: 7,
      },
      memoryEvolution: {
        enabled: false,
        lastGardenerAt: '2026-08-14T01:00:00Z',
        lastGardenerStatus: 'completed',
      },
    }, false);

    expect(patch).toEqual({
      enabled: false,
      heartbeat: {
        enabled: false,
        intervalMinutes: 48,
        activeHours: { start: '07:00', end: '23:00', timezone: 'Europe/Paris' },
        ackMaxChars: 512,
      },
      memoryAutoUpdate: {
        enabled: false,
        intervalHours: 72,
        queryThreshold: 9,
        updateWindowStart: '20:00',
        updateWindowEnd: '08:00',
        updateWindowTimezone: undefined,
        lastBatchAt: '2026-08-14T00:00:00Z',
        lastBatchSessionCount: 7,
      },
      memoryEvolution: {
        enabled: false,
        lastGardenerAt: '2026-08-14T01:00:00Z',
        lastGardenerStatus: 'completed',
      },
    });
  });
});

describe('resolveAgentWorkspaceMode', () => {
  it.each([
    [{}, 'standard'],
    [{ enabled: false }, 'standard'],
    [{ enabled: true }, 'personal-proactive'],
    [{ purpose: 'team-ai' }, 'team-ai'],
    [{ purpose: 'team-ai', enabled: false }, 'team-ai'],
    [{ purpose: 'team-ai', enabled: true }, 'team-ai'],
  ] as const)('resolves %j as %s', (input, expected) => {
    expect(resolveAgentWorkspaceMode(input)).toBe(expected);
  });
});
