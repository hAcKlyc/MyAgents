import {
  isRuntimeModelCatalogErrorCode,
  resolveEffectiveRuntime,
  runtimeSourceForRuntimeType,
  type RuntimeConfig,
  type RuntimeModelCatalogErrorCode,
  type RuntimeModelCatalogFailure,
  type RuntimeSource,
  type RuntimeType,
} from '../../shared/types/runtime';
import type { AgentRuntimePreference } from '../../shared/integrated-runtimes/identity';
import { agentUsesManagedCodexProvider } from '../../shared/providerExecution';

type AgentRuntimeDefaults = {
  providerId?: string | null;
  runtime?: RuntimeType | null;
  runtimeConfig?: RuntimeConfig | null;
  runtimePreference?: AgentRuntimePreference | null;
};

export type RuntimeModelCatalogIdentity = {
  runtime: RuntimeType;
  source?: RuntimeSource;
};

export function runtimeModelCatalogPath(
  runtime: RuntimeType,
  source?: RuntimeSource,
  inventoryRevision?: string,
  options?: { refresh?: boolean; allowFallback?: boolean },
): string {
  const params = new URLSearchParams({ type: runtime });
  if (runtime === 'codex') {
    params.set('source', source ?? 'system-cli');
  }
  if (inventoryRevision) params.set('inventoryRevision', inventoryRevision);
  if (options?.refresh) params.set('refresh', '1');
  if (runtime === 'antigravity' && options?.allowFallback) params.set('fallback', '1');
  return `/api/runtime/models?${params.toString()}`;
}

export function parseRuntimeModelCatalogError(
  payload: unknown,
): RuntimeModelCatalogFailure {
  if (!payload || typeof payload !== 'object') return {};
  const record = payload as {
    errorCode?: unknown;
    warningCode?: unknown;
    error?: unknown;
    warning?: unknown;
    message?: unknown;
  };
  const rawCode = record.errorCode ?? record.warningCode;
  const code: RuntimeModelCatalogErrorCode | undefined =
    isRuntimeModelCatalogErrorCode(rawCode) ? rawCode : undefined;
  const rawMessage = record.error ?? record.warning ?? record.message;
  const message =
    typeof rawMessage === 'string' && rawMessage.trim()
      ? rawMessage.trim()
      : undefined;
  return {
    ...(code ? { code } : {}),
    ...(message ? { message } : {}),
  };
}

const SPECIFIC_ERROR_CODES = new Set<RuntimeModelCatalogErrorCode>([
  'auth_required',
  'account_ineligible_location',
  'account_ineligible_verification',
  'account_ineligible',
  'network_error',
  'timeout',
]);

const SPECIFIC_DEGRADED_CODES = new Set<RuntimeModelCatalogErrorCode>([
  'account_ineligible_location',
  'account_ineligible_verification',
  'account_ineligible',
  'network_error',
  'timeout',
]);

export function formatRuntimeModelCatalogNotice(params: {
  failure?: RuntimeModelCatalogFailure | null;
  degraded?: boolean;
  hasSelectedModel?: boolean;
  t: (key: string) => string;
}): string {
  const code = params.failure?.code;
  if (params.degraded) {
    if (code && SPECIFIC_DEGRADED_CODES.has(code)) {
      return params.t(`input.modelCatalogDegraded.${code}`);
    }
    return params.t('input.modelCatalogDegraded.default');
  }
  if (code && SPECIFIC_ERROR_CODES.has(code)) {
    return params.t(`input.modelCatalogErrors.${code}`);
  }
  return params.t(
    params.hasSelectedModel
      ? 'input.modelCatalogFailed'
      : 'input.runtimeModelCatalogFailed',
  );
}

export function resolveRuntimeModelCatalogIdentity(
  runtimeOverride: RuntimeType | undefined,
  runtimeConfig: RuntimeConfig | undefined,
  inheritedIdentity: RuntimeModelCatalogIdentity,
): RuntimeModelCatalogIdentity {
  const runtime = runtimeOverride ?? inheritedIdentity.runtime;
  if (runtime !== 'codex') return { runtime };
  const source = runtimeOverride === undefined
    ? inheritedIdentity.source
    : runtimeConfig?.source;
  return { runtime, source: source ?? 'system-cli' };
}

export function resolveAgentRuntimeModelCatalogIdentity(
  agent: AgentRuntimeDefaults | null | undefined,
  configuredDefaultIntegratedRuntime?: unknown,
): RuntimeModelCatalogIdentity {
  const runtime = resolveEffectiveRuntime(
    agent?.runtime,
    agent?.runtimePreference,
    agent?.runtimeConfig?.source,
    agent?.providerId,
    undefined,
    configuredDefaultIntegratedRuntime,
  );
  if (agentUsesManagedCodexProvider(agent)) {
    return { runtime: 'codex', source: 'managed-provider' };
  }
  const source = runtimeSourceForRuntimeType(runtime, agent?.runtimeConfig?.source);
  return source ? { runtime, source } : { runtime };
}

export function clearRuntimeModelOverride(
  runtimeConfig: RuntimeConfig | undefined,
): RuntimeConfig | undefined {
  if (!runtimeConfig?.model) return runtimeConfig;
  const next = { ...runtimeConfig };
  delete next.model;
  return Object.keys(next).length > 0 ? next : undefined;
}
