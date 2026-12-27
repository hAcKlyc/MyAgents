import { RETIRED_ANTIGRAVITY_SUBSCRIPTION_ID } from '../../shared/config-types';
import { hasRetiredProviderSnapshot } from '../provider-types';
import type { SessionMetadata, SessionStats } from '../types/session';

export type ClientSessionStats = Omit<SessionStats, 'messageCount'> & {
  turnCount: number;
};

export type ClientSessionMetadata<T extends { stats?: SessionStats }> = Omit<T, 'stats'> & {
  stats?: ClientSessionStats;
};

export function redactSessionMetadata<T>(metadata: T): T {
  if (!metadata || typeof metadata !== 'object') return metadata;
  const meta = metadata as T & Partial<SessionMetadata>;
  if (meta.pendingBrowserExecutions !== undefined) {
    const copy = { ...meta };
    delete copy.pendingBrowserExecutions;
    return redactSessionMetadata(copy);
  }
  if (meta.providerEnvJson === undefined) return metadata;
  return {
    ...meta,
    ...(hasRetiredProviderSnapshot(meta) ? { providerId: RETIRED_ANTIGRAVITY_SUBSCRIPTION_ID } : {}),
    providerEnvJson: '[redacted]',
  };
}

/** Keep the legacy storage key on disk while exposing the real turn semantics. */
export function toClientSessionMetadata<T extends Pick<SessionMetadata, 'stats'> & {
  providerEnvJson?: string;
}>(meta: T): ClientSessionMetadata<T> {
  const { stats, ...rest } = redactSessionMetadata(meta);
  return {
    ...rest,
    ...(stats ? {
      stats: {
        turnCount: stats.messageCount,
        totalInputTokens: stats.totalInputTokens,
        totalOutputTokens: stats.totalOutputTokens,
        totalCacheReadTokens: stats.totalCacheReadTokens,
        totalCacheCreationTokens: stats.totalCacheCreationTokens,
      },
    } : {}),
  } as ClientSessionMetadata<T>;
}
