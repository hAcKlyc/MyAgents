import { createManagedCodexBinding, parseAgentRuntimePreference, resolveAgentRuntimePreference } from './integrated-runtimes/identity';
import type { Provider, ProviderExecution } from './config-types';
import { CODEX_SUBSCRIPTION_PROVIDER_ID, SUBSCRIPTION_PROVIDER_ID } from './config-types';
import {
  canResumeAcrossProviderBoundary,
  getProviderHistoryIdentity,
  type ProviderHistoryEnv,
  type ProviderHistoryPolicy,
} from './providerHistory';
import {
  createConcreteProviderRoute,
  type ProviderRoute,
} from './providerRoute';
import {
  projectPermissionModeForRuntime,
  RUNTIME_CONFIG_PER_RUNTIME_FIELDS,
  type RuntimeConfig,
} from './types/runtime';

export { getProviderExecutionConstraint } from './integrated-runtimes/provider-constraints';
export type {
  ApiFamily,
  DshApiFamily,
  ProviderExecutionConstraint,
} from './integrated-runtimes/provider-constraints';

// Managed Codex owns the history even when it chooses the model itself.
export const MANAGED_CODEX_EXECUTION_BOUNDARY = {
  kind: 'runtime-backed-provider',
  providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
  runtime: 'codex',
  runtimeSource: 'managed-provider',
} as const;

// Only a concrete selection can be persisted as a model identity.
export type RuntimeBackedProviderIdentity = typeof MANAGED_CODEX_EXECUTION_BOUNDARY & { model: string };

export type ProviderExecutionIntent =
  | { kind: 'builtin-provider'; route: ProviderRoute }
  | RuntimeBackedProviderIdentity;

export type ProviderExecutionBoundary = ProviderExecutionIntent | typeof MANAGED_CODEX_EXECUTION_BOUNDARY;

export type ProviderExecutionHistoryFamily =
  | 'builtin:anthropic'
  | 'builtin:third-party'
  | `builtin:isolated:${string}`
  | `runtime-backed:${typeof CODEX_SUBSCRIPTION_PROVIDER_ID}`;

type ProviderExecutionShape = Pick<Provider, 'id' | 'execution'>;

function nonEmpty(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

type ManagedCodexAgentIdentity = {
  providerId?: string | null;
  runtime?: string | null;
  runtimePreference?: unknown;
  model?: string | null;
  permissionMode?: string | null;
  runtimeConfig?: { source?: string | null; model?: string | null; permissionMode?: string | null } | null;
};

/** Read both current managed preferences and legal historical carrier records. */
export function agentUsesManagedCodexProvider(
  agent: ManagedCodexAgentIdentity | null | undefined,
): boolean {
  if (!agent) return false;
  return resolveAgentRuntimePreference({
    runtimePreference: agent.runtimePreference,
    runtime: agent.runtime,
    runtimeSource: agent.runtimeConfig?.source,
    providerId: agent.providerId,
  })?.family === 'managed-provider';
}

/** Read pre-migration carrier records without treating a dormant provider model as a Codex model. */
export function managedCodexAgentModel(agent: ManagedCodexAgentIdentity | undefined | null): string | undefined {
  if (!agent) return undefined;
  if (parseAgentRuntimePreference(agent.runtimePreference)?.family === 'managed-provider') return nonEmpty(agent.runtimeConfig?.model);
  const legacyModel = agent.providerId === CODEX_SUBSCRIPTION_PROVIDER_ID ? nonEmpty(agent.model) : undefined;
  return agent.runtime === 'codex' && agent.runtimeConfig?.source === 'managed-provider'
    ? nonEmpty(agent.runtimeConfig.model) ?? legacyModel
    : legacyModel;
}

/** Only historical carrier records used the Product permission vocabulary. */
export function managedCodexAgentPermission(agent: ManagedCodexAgentIdentity | null | undefined): string | undefined {
  if (!agent) return undefined;
  if (parseAgentRuntimePreference(agent.runtimePreference)?.family === 'managed-provider') {
    return projectManagedCodexPermissionToRuntime(agent.runtimeConfig?.permissionMode);
  }
  const historical = agent.runtime === 'codex' && agent.runtimeConfig?.source === 'managed-provider';
  return projectManagedCodexPermissionToRuntime(historical
    ? nonEmpty(agent.runtimeConfig?.permissionMode) ?? agent.permissionMode : agent.permissionMode);
}

/** Project a historical carrier onto the fields owned by Managed Codex. */
export function migrateManagedCodexAgentRuntimeConfig(
  agent: ManagedCodexAgentIdentity & { runtimeConfig?: RuntimeConfig },
): RuntimeConfig {
  const model = managedCodexAgentModel(agent);
  const permissionMode = managedCodexAgentPermission(agent);
  const { reasoningEffort, envPolicy } = agent.runtimeConfig ?? {};
  return {
    source: 'managed-provider',
    ...(model ? { model } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(envPolicy ? { envPolicy } : {}),
  };
}

/** A managed thread can let Codex choose its model; only concrete models have a model identity. */
export function managedCodexSessionIdentity(model?: string | null) {
  const concreteModel = nonEmpty(model);
  const { runtime, runtimeSource, providerId } = MANAGED_CODEX_EXECUTION_BOUNDARY;
  return {
    runtime,
    runtimeSource,
    runtimeBinding: createManagedCodexBinding(),
    providerId,
    model: concreteModel,
    providerExecutionIdentity: concreteModel
      ? createRuntimeBackedProviderIdentity({ providerId, model: concreteModel })
      : undefined,
  };
}

export function isRuntimeBackedProvider(
  provider: ProviderExecutionShape | null | undefined,
): boolean {
  return provider?.execution?.kind === 'runtime-backed'
    || provider?.id === CODEX_SUBSCRIPTION_PROVIDER_ID;
}

export function isRuntimeBackedProviderId(
  providerId: string | null | undefined,
): providerId is typeof CODEX_SUBSCRIPTION_PROVIDER_ID {
  return providerId === CODEX_SUBSCRIPTION_PROVIDER_ID;
}

export function isBuiltinExecutionProvider(
  provider: ProviderExecutionShape | null | undefined,
): boolean {
  return Boolean(provider) && !isRuntimeBackedProvider(provider);
}

export function assertBuiltinExecutionProvider(
  provider: ProviderExecutionShape,
): void {
  if (!isBuiltinExecutionProvider(provider)) {
    throw new Error(`Provider ${provider.id} is runtime-backed and cannot be materialized as ProviderEnv`);
  }
}

function assertManagedCodexExecution(provider: ProviderExecutionShape): asserts provider is ProviderExecutionShape & {
  execution: Extract<ProviderExecution, { kind: 'runtime-backed' }>;
} {
  if (
    provider.id !== CODEX_SUBSCRIPTION_PROVIDER_ID
    || provider.execution?.kind !== 'runtime-backed'
    || provider.execution.runtime !== 'codex'
    || provider.execution.source !== 'managed-provider'
  ) {
    throw new Error(`Unsupported runtime-backed provider: ${provider.id}`);
  }
}

export function createRuntimeBackedProviderIdentity(args: {
  providerId: typeof CODEX_SUBSCRIPTION_PROVIDER_ID;
  model: string;
}): RuntimeBackedProviderIdentity {
  const model = nonEmpty(args.model);
  if (!model) {
    throw new Error('Runtime-backed provider identity requires a model');
  }
  return { ...MANAGED_CODEX_EXECUTION_BOUNDARY, model };
}

/** Agent defaults may still use the historical product aliases. New selections use native Codex modes. */
export function projectManagedCodexPermissionToRuntime(
  permissionMode: string | null | undefined,
): string | undefined {
  switch (permissionMode?.trim()) {
    case 'auto': return 'auto-edit';
    case 'plan': return 'suggest';
    case 'fullAgency': return 'no-restrictions';
    default: return projectPermissionModeForRuntime(permissionMode, 'codex');
  }
}

export function runtimeBackedProviderPermissionMode(
  identity: RuntimeBackedProviderIdentity,
  permissionMode: string | null | undefined,
): string | undefined {
  if (identity.providerId === CODEX_SUBSCRIPTION_PROVIDER_ID) {
    return projectManagedCodexPermissionToRuntime(permissionMode);
  }
  return nonEmpty(permissionMode);
}

/**
 * Runtime snapshots are execution-level payloads (session/task birth). They
 * intentionally include source/model so the sidecar can spawn managed Codex.
 */
export function runtimeConfigForRuntimeBackedProvider(
  identity: { runtimeSource: 'managed-provider'; model?: string },
  current?: RuntimeConfig,
): RuntimeConfig {
  const next: RuntimeConfig = { ...(current ?? {}) };
  for (const key of RUNTIME_CONFIG_PER_RUNTIME_FIELDS) {
    delete next[key];
  }
  return {
    ...next,
    source: identity.runtimeSource,
    ...(identity.model ? { model: identity.model } : {}),
  };
}

/** Persist the managed execution choice while keeping ordinary provider defaults dormant. */
export function agentDefaultsForRuntimeBackedProvider(
  identity: { runtimeSource: 'managed-provider'; model?: string },
  current?: RuntimeConfig,
  overrides?: Pick<RuntimeConfig, 'permissionMode' | 'reasoningEffort' | 'codexServiceTier'>,
) {
  const sameSource = current?.source === 'managed-provider';
  const permissionMode = projectManagedCodexPermissionToRuntime(overrides?.permissionMode ?? (sameSource ? current.permissionMode : undefined));
  const codexServiceTier = overrides?.codexServiceTier ?? (sameSource && current.model === identity.model ? current.codexServiceTier : undefined);
  const reasoningEffort = overrides?.reasoningEffort ?? (sameSource ? current.reasoningEffort : undefined);
  return {
    runtime: 'codex' as const,
    runtimePreference: { family: 'managed-provider', id: 'managed-codex' } as const,
    runtimeConfig: {
      ...runtimeConfigForRuntimeBackedProvider(identity, current),
      ...(codexServiceTier ? { codexServiceTier } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    },
  };
}

export function toProviderExecutionIntent(
  provider: Pick<Provider, 'id' | 'execution'>,
  model: string,
): ProviderExecutionIntent {
  if (isRuntimeBackedProvider(provider)) {
    assertManagedCodexExecution(provider);
    return createRuntimeBackedProviderIdentity({
      providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
      model,
    });
  }

  assertBuiltinExecutionProvider(provider);
  return {
    kind: 'builtin-provider',
    route: createConcreteProviderRoute(provider.id, model),
  };
}

export function providerExecutionIntentProviderId(
  intent: ProviderExecutionIntent | null | undefined,
): string | undefined {
  if (!intent) return undefined;
  if (intent.kind === 'runtime-backed-provider') return intent.providerId;
  return intent.route.kind === 'provider' || intent.route.kind === 'subscription'
    ? intent.route.providerId
    : undefined;
}

function builtinFamilyFromHistory(
  providerEnv: ProviderHistoryEnv | undefined,
  policy: ProviderHistoryPolicy | undefined,
): ProviderExecutionHistoryFamily {
  const identity = getProviderHistoryIdentity(providerEnv, policy);
  if (identity === 'anthropic') return 'builtin:anthropic';
  if (identity === 'third-party') return 'builtin:third-party';
  if (identity.startsWith('isolated:')) {
    return `builtin:${identity}` as `builtin:isolated:${string}`;
  }
  return `builtin:isolated:${identity}`;
}

export function getProviderExecutionHistoryFamily(args: {
  intent?: ProviderExecutionBoundary;
  providerHistoryEnv?: ProviderHistoryEnv;
  policy?: ProviderHistoryPolicy;
}): ProviderExecutionHistoryFamily {
  if (args.intent?.kind === 'runtime-backed-provider') {
    return `runtime-backed:${args.intent.providerId}`;
  }
  return builtinFamilyFromHistory(args.providerHistoryEnv, args.policy);
}

export function canReuseSessionAcrossProviderExecutionBoundary(args: {
  currentIntent?: ProviderExecutionBoundary;
  nextIntent?: ProviderExecutionIntent;
  currentProviderEnv?: ProviderHistoryEnv;
  nextProviderEnv?: ProviderHistoryEnv;
  legacyCurrentProviderUnknown?: boolean;
  policy?: ProviderHistoryPolicy;
}): boolean {
  const currentIntent = args.currentIntent;
  const nextIntent = args.nextIntent;
  const currentIsRuntimeBacked = currentIntent?.kind === 'runtime-backed-provider';
  const nextIsRuntimeBacked = nextIntent?.kind === 'runtime-backed-provider';

  if (currentIsRuntimeBacked || nextIsRuntimeBacked) {
    if (!currentIsRuntimeBacked || !nextIsRuntimeBacked) return false;
    return currentIntent.providerId === nextIntent.providerId
      && currentIntent.runtime === nextIntent.runtime
      && currentIntent.runtimeSource === nextIntent.runtimeSource;
  }

  if (args.legacyCurrentProviderUnknown && !args.currentProviderEnv) {
    return true;
  }

  return canResumeAcrossProviderBoundary(
    args.currentProviderEnv,
    args.nextProviderEnv,
    args.policy,
  );
}

export function isAnthropicSubscriptionProviderIntent(
  intent: ProviderExecutionIntent | null | undefined,
): boolean {
  return intent?.kind === 'builtin-provider'
    && intent.route.kind === 'subscription'
    && intent.route.providerId === SUBSCRIPTION_PROVIDER_ID;
}
