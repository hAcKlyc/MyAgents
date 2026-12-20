import { isRetiredProviderId, type Provider } from '../../../shared/config-types';
import { getProviderExecutionConstraint } from '../../../shared/integrated-runtimes/provider-constraints';
import { resolveProviderForModel } from '../../../shared/provider-model-routing';
import { isConcreteProviderRoute } from '../../../shared/providerRoute';
import { RETIRED_PROVIDER_MESSAGE } from '../../provider-types';
import { getSessionMetadata } from '../../SessionStore';
import type { SessionStartOptions } from '../../runtimes/types';
import { findEffectiveProvider, resolveProviderEnv, resolveWorkspaceConfig, type AdminAppConfig } from '../../utils/admin-config';

class DshSessionConfigurationError extends Error {}
type DshSessionRoute = Pick<SessionStartOptions, 'sessionId' | 'workspacePath' | 'providerRoute'>;

/** Synchronous route and credential checks shared by native startup and Task admission.
 * OAuth refresh and other network-dependent work belong to native startup. */
export function resolveDshSessionProvider(
  options: DshSessionRoute,
  config: AdminAppConfig,
  requestedOverride?: string,
) {
  const metadata = getSessionMetadata(options.sessionId);
  const route = isConcreteProviderRoute(metadata?.providerRoute) ? metadata.providerRoute
    : !metadata && isConcreteProviderRoute(options.providerRoute) ? options.providerRoute
      : resolveWorkspaceConfig(options.workspacePath, metadata, { includeMcp: false }).providerRoute;
  if (!isConcreteProviderRoute(route)) throw new DshSessionConfigurationError('DSH Session has no concrete Provider authority');
  if (isRetiredProviderId(route.providerId)) throw new DshSessionConfigurationError(RETIRED_PROVIDER_MESSAGE);
  const provider = findEffectiveProvider(route.providerId, config) as Provider | null;
  if (!provider || provider.enabled === false) throw new DshSessionConfigurationError(`DSH Provider ${route.providerId} is unavailable or disabled`);
  const modelId = requestedOverride || route.model;
  if (!provider.models.some(item => item.model === modelId)) throw new DshSessionConfigurationError(`DSH model ${provider.id}/${modelId} is unavailable`);

  let selected;
  let constraint;
  try {
    selected = resolveProviderForModel(provider, modelId);
    constraint = getProviderExecutionConstraint(selected);
  } catch (error) {
    throw new DshSessionConfigurationError(error instanceof Error ? error.message : String(error));
  }
  if (constraint.kind !== 'portable') throw new DshSessionConfigurationError(`DSH Provider ${provider.id} belongs to another Runtime`);
  const credential = resolveProviderEnv(provider.id, config, modelId);
  if (!credential || (constraint.credentialKind === 'api-key' && !credential.apiKey?.trim())) {
    throw new DshSessionConfigurationError(`DSH Provider ${provider.id} has no Host-owned credential`);
  }
  return { provider: selected, modelId, credential, constraint };
}

/** Return only errors the scheduler can prove permanent before starting DSH. */
export function getDshTaskConfigurationError(options: DshSessionRoute, config: AdminAppConfig): string | undefined {
  try {
    const { provider, constraint } = resolveDshSessionProvider(options, config);
    if (constraint.credentialKind === 'host-managed-oauth') {
      // Rust removes verification on logout or quarantine. A network or rate-limit
      // outcome preserves the grant and can succeed on the next dispatch.
      const verification = config.providerVerifyStatus?.[provider.id];
      if (!verification || (verification.status === 'invalid'
        && (verification.invalidReason === 'auth_required' || verification.invalidReason === 'entitlement_required'))) {
        return `DSH Provider ${provider.id} requires an active subscription login`;
      }
    }
  } catch (error) {
    if (error instanceof DshSessionConfigurationError) return error.message;
    throw error;
  }
}
