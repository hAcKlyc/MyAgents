import { codexTierAfterModelChange } from './codexSpeed';
import { parseAgentRuntimePreference, resolveAgentRuntimePreference, runtimeTypeForAgentRuntimePreference, type AgentRuntimePreference } from './integrated-runtimes/identity';
import type { AgentConfig } from './types/agent';
import { DEFAULT_MEMORY_AUTO_UPDATE_CONFIG, type MemoryAutoUpdateConfig } from './types/im';
import { buildRuntimeChangePatch, getDefaultRuntimePermissionMode, projectPermissionModeForRuntime, type RuntimeConfig, type RuntimeModelInfo, type RuntimeSource, type RuntimeType } from './types/runtime';
import { providerRequiresClaudeSdk } from './integrated-runtimes/provider-constraints';
import { CODEX_SUBSCRIPTION_PROVIDER_ID } from './config-types';
import { agentDefaultsForRuntimeBackedProvider, createRuntimeBackedProviderIdentity, agentUsesManagedCodexProvider, migrateManagedCodexAgentRuntimeConfig, type RuntimeBackedProviderIdentity } from './providerExecution';

import { reasoningEffortAfterModelChange, type ModelReasoningCapabilities } from './reasoningEffort';
import { resolveAntigravityModelSelection } from './antigravityModelCatalog';

export interface ReasoningEffortSource {
  runtime: RuntimeType;
  runtimeSource?: RuntimeSource;
  providerId?: string;
  model?: string;
}

/** Field intent, resolved only by the config writer against its locked latest record. */
export type AgentConfigMutation = Partial<Omit<AgentConfig, 'id'>> & {
  /** UI edits must not overwrite a scheduler result committed since the last render. */
  memoryAutoUpdatePatch?: Partial<Omit<MemoryAutoUpdateConfig, 'lastBatchAt' | 'lastBatchSessionCount'>>;
  memoryEvolutionEnabled?: boolean;
  /** Only a standalone effort edit in this execution context can update defaults. */
  reasoningEffortSource?: ReasoningEffortSource;
  runtimeConfigPatch?: {
    preference: AgentRuntimePreference;
    fields: Partial<RuntimeConfig>;
    modelCatalog?: readonly RuntimeModelInfo[];
  };
  runtimeBackedProviderSelection?: RuntimeBackedProviderIdentity & { modelCapabilities?: ModelReasoningCapabilities & Pick<RuntimeModelInfo, 'serviceTiers'> };
};

export function resolveAgentConfigMutation(current: AgentConfig, mutation: AgentConfigMutation): Partial<Omit<AgentConfig, 'id'>> {
  const { runtimeConfigPatch, runtimeBackedProviderSelection, reasoningEffortSource: _source,
    memoryAutoUpdatePatch, memoryEvolutionEnabled, ...patch } = mutation;
  if (memoryAutoUpdatePatch) {
    patch.memoryAutoUpdate = { ...DEFAULT_MEMORY_AUTO_UPDATE_CONFIG, ...current.memoryAutoUpdate, ...memoryAutoUpdatePatch };
  }
  if (memoryEvolutionEnabled !== undefined) {
    patch.memoryEvolution = { ...current.memoryEvolution, enabled: memoryEvolutionEnabled };
  }
  const previous = resolveAgentRuntimePreference({ ...current, runtimeSource: current.runtimeConfig?.source });
  if (runtimeConfigPatch
      && (previous?.family !== runtimeConfigPatch.preference.family || previous.id !== runtimeConfigPatch.preference.id)) {
    throw new Error('Agent Runtime changed before its settings were saved');
  }
  const historicalManaged = previous?.family === 'managed-provider'
    && parseAgentRuntimePreference(current.runtimePreference)?.family !== 'managed-provider';
  if (runtimeBackedProviderSelection) {
    const { modelCapabilities } = runtimeBackedProviderSelection;
    const priorEffort = previous?.family === 'managed-provider' ? current.runtimeConfig?.reasoningEffort : undefined;
    Object.assign(patch, agentDefaultsForRuntimeBackedProvider(runtimeBackedProviderSelection, current.runtimeConfig, {
      permissionMode: mutation.permissionMode,
      codexServiceTier: previous?.family === 'managed-provider' && current.runtimeConfig?.codexServiceTier
        ? codexTierAfterModelChange(current.runtimeConfig.codexServiceTier, modelCapabilities)
        : undefined,
      reasoningEffort: mutation.reasoningEffort ?? (modelCapabilities ? reasoningEffortAfterModelChange(priorEffort, modelCapabilities) : undefined),
    }));
    delete patch.reasoningEffort;
  } else if (patch.runtime !== undefined && !Object.hasOwn(patch, 'runtimeConfig')) {
    const source = patch.runtimePreference?.family === 'managed-provider' ? 'managed-provider' : undefined;
    const next = buildRuntimeChangePatch(current.runtimeConfig, patch.runtime, source);
    if (previous?.family === next.runtimePreference.family && previous.id === next.runtimePreference.id) {
      next.runtimeConfig = historicalManaged ? migrateManagedCodexAgentRuntimeConfig(current) : current.runtimeConfig;
    }
    Object.assign(patch, next);
    if (current.providerId === CODEX_SUBSCRIPTION_PROVIDER_ID) {
      if (!patch.providerId || patch.providerId === CODEX_SUBSCRIPTION_PROVIDER_ID) {
        patch.providerId = undefined;
        patch.model = undefined;
      }
      patch.providerEnvJson = undefined;
    }
  } else if (patch.providerId !== undefined && patch.providerId !== CODEX_SUBSCRIPTION_PROVIDER_ID
    && agentUsesManagedCodexProvider(current) && patch.runtime === undefined) {
    const legacyBase = current.runtimePreference?.family === 'integrated'
      ? runtimeTypeForAgentRuntimePreference(current.runtimePreference)
      : current.runtime === 'builtin' || current.runtime === 'dsh' ? current.runtime : undefined;
    if (legacyBase) Object.assign(patch, buildRuntimeChangePatch(current.runtimeConfig, legacyBase));
    else if (current.runtime !== undefined || current.runtimePreference || current.runtimeConfig) {
      const { runtimeConfig } = buildRuntimeChangePatch(current.runtimeConfig, 'builtin');
      Object.assign(patch, { runtime: undefined, runtimePreference: undefined, runtimeConfig });
    }
  }
  if (runtimeConfigPatch) {
    if (historicalManaged && !Object.hasOwn(patch, 'runtimeConfig')) {
      Object.assign(patch, {
        runtime: 'codex', runtimePreference: previous,
        runtimeConfig: migrateManagedCodexAgentRuntimeConfig(current),
        providerId: undefined, model: undefined, providerEnvJson: undefined,
      });
    }
    const base = Object.hasOwn(patch, 'runtimeConfig') ? patch.runtimeConfig : current.runtimeConfig;
    const { fields, modelCatalog } = runtimeConfigPatch;
    patch.runtimeConfig = { ...base, ...fields };
    if (base?.codexServiceTier && Object.hasOwn(fields, 'model') && fields.codexServiceTier === undefined) {
      const target = modelCatalog?.find(item => fields.model ? item.value === fields.model : item.isDefault);
      patch.runtimeConfig.codexServiceTier = codexTierAfterModelChange(base.codexServiceTier, target);
    }
    if (modelCatalog && Object.hasOwn(fields, 'model') && !Object.hasOwn(fields, 'reasoningEffort')) {
      const selected = modelCatalog.find(item => fields.model ? item.value === fields.model : item.isDefault);
      const legacyEffort = runtimeConfigPatch.preference.id === 'antigravity'
        ? resolveAntigravityModelSelection(modelCatalog, base?.model).legacyEffort
        : undefined;
      if (selected?.supportedReasoningEfforts !== undefined || legacyEffort !== undefined) {
        patch.runtimeConfig.reasoningEffort = reasoningEffortAfterModelChange(base?.reasoningEffort ?? legacyEffort, selected);
      }
    }
  }
  // Integrated runtimes store permission in the Product field, outside
  // runtimeConfig. A runtime switch must update both in the same config write.
  if ((patch.runtime === 'builtin' || patch.runtime === 'dsh')
      && !Object.hasOwn(patch, 'permissionMode')) {
    const permissionRuntime = providerRequiresClaudeSdk(patch.providerId ?? current.providerId) ? 'builtin' : patch.runtime;
    const permissionMode = projectPermissionModeForRuntime(current.permissionMode, permissionRuntime)
      ?? getDefaultRuntimePermissionMode(permissionRuntime);
    if (permissionMode !== current.permissionMode) patch.permissionMode = permissionMode;
  }
  return patch;
}

export type AgentModelSelection =
  | { kind: 'product-provider'; providerId: string; model: string }
  | { kind: 'external-cli'; runtime: string; runtimeSource: string; model: string };

/** Resolve IM model intent against the writer's latest Agent, matching desktop dual-write. */
export function mutationForAgentModelSelection(
  current: AgentConfig,
  selection: AgentModelSelection,
  effort?: string,
  modelCatalog?: readonly RuntimeModelInfo[],
): AgentConfigMutation {
  if (selection.kind === 'external-cli') {
    const preference = resolveAgentRuntimePreference({ ...current, runtimeSource: current.runtimeConfig?.source });
    const runtime = preference ? runtimeTypeForAgentRuntimePreference(preference) : current.runtime ?? 'builtin';
    const source = preference?.family === 'managed-provider' ? 'managed-provider' : 'system-cli';
    if (!preference || runtime !== selection.runtime || source !== selection.runtimeSource) {
      throw new Error('当前会话已修改；Agent 默认 Runtime 不同，无法写回此 CLI 模型');
    }
    return { runtimeConfigPatch: {
      preference,
      fields: { model: selection.model, ...(effort !== undefined ? { reasoningEffort: effort } : {}) },
      modelCatalog,
    } };
  }
  if (selection.providerId === CODEX_SUBSCRIPTION_PROVIDER_ID) {
    return { runtimeBackedProviderSelection: createRuntimeBackedProviderIdentity({ providerId: CODEX_SUBSCRIPTION_PROVIDER_ID, model: selection.model }), ...(effort !== undefined ? { reasoningEffort: effort } : {}) };
  }
  return { providerId: selection.providerId, model: selection.model, providerEnvJson: undefined,
    ...(effort !== undefined ? { reasoningEffort: effort } : {}),
  };
}
