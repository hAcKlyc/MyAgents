import { isConcreteProviderRoute, type ProviderRoute } from '../shared/providerRoute';
import { isRetiredProviderId, type ManagedProviderCredential, type ModelAliases } from '../shared/config-types';

/**
 * Runtime-neutral provider environment consumed across the Server provider domain.
 * Credential values remain process-local and are never part of a public wire type.
 */
export type ProviderEnv = {
  /** Provider registry id. Metadata only: not forwarded as an SDK env var. */
  providerId?: string;
  /** Provider display name. Analytics metadata only: not forwarded as an SDK env var. */
  providerName?: string;
  baseUrl?: string;
  apiKey?: string;
  authType?: 'auth_token' | 'api_key' | 'both' | 'auth_token_clear_api_key';
  apiProtocol?: 'anthropic' | 'openai';
  maxOutputTokens?: number;
  maxOutputTokensParamName?: 'max_tokens' | 'max_completion_tokens' | 'max_output_tokens';
  upstreamFormat?: 'chat_completions' | 'responses';
  /** Model aliases used when SDK sub-agents select a built-in model family. */
  modelAliases?: ModelAliases;
  /** Non-secret owner reference. Bearers are resolved by the Bridge per request. */
  credentialSource?: ManagedProviderCredential;
};

/** Old snapshots can contain only an endpointSource. Never send them via native Claude auth. */
export function isRetiredProviderEnv(env: { providerId?: string } | undefined): boolean {
  if (!env || typeof env !== 'object') return false;
  return isRetiredProviderId(env.providerId) || ('endpointSource' in env && !!env.endpointSource);
}

// A saved route or explicit selection supersedes stale credential snapshots.
// Resolve before redaction so a client cannot infer a different account by model.
export function hasRetiredProviderSnapshot(meta?: {
  runtime?: string;
  providerRoute?: ProviderRoute;
  providerId?: string;
  providerEnvJson?: string;
} | null): boolean {
  if (!meta || (meta.runtime && meta.runtime !== 'builtin' && meta.runtime !== 'dsh')) return false;
  if (isConcreteProviderRoute(meta.providerRoute)) return isRetiredProviderId(meta.providerRoute.providerId);
  if (meta.providerId) return isRetiredProviderId(meta.providerId);
  if (typeof meta.providerEnvJson !== 'string') return false;
  try {
    return isRetiredProviderEnv(JSON.parse(meta.providerEnvJson));
  } catch {
    return false;
  }
}

export const RETIRED_PROVIDER_MESSAGE = 'Antigravity 订阅已下线，请选择其他模型供应商。';

export function assertProviderEnvAvailable(env: ProviderEnv | undefined, providerId?: string): void {
  if (isRetiredProviderId(providerId) || isRetiredProviderEnv(env)) {
    throw new Error(RETIRED_PROVIDER_MESSAGE);
  }
}
