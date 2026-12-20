import type { ProviderExecutionIntent } from '../../shared/providerExecution';
import { isRuntimeBackedProviderId, projectManagedCodexPermissionToRuntime } from '../../shared/providerExecution';
import {
  coerceRuntimeBirthReasoningEffort,
} from '../../shared/runtimeBirthFields';
import {
  type RuntimeSource,
  type RuntimeType,
} from '../../shared/types/runtime';
import type { OfficialToolId } from '../../shared/official-tools';

export type ProviderSwitchSessionBirth = {
  runtime: RuntimeType;
  opts: {
    runtimeSource?: RuntimeSource;
    providerExecutionIdentity?: Extract<ProviderExecutionIntent, { kind: 'runtime-backed-provider' }>;
    providerId?: string;
    model?: string | null;
    permissionMode?: string;
    reasoningEffort?: string;
    codexServiceTier?: string;
    mcpEnabledServers?: string[];
    enabledPluginIds?: string[];
    enabledOfficialToolIds?: OfficialToolId[];
  };
};

export { resolveProviderSwitchIntegratedRuntime } from '../../shared/runtimeProviderProjection';

export function buildProviderSwitchSessionBirth(args: {
  providerId: string;
  model: string;
  permissionMode: string;
  reasoningEffort: string;
  mcpEnabledServers: string[];
  enabledPluginIds: string[];
  enabledOfficialToolIds?: OfficialToolId[];
  targetIntegratedRuntime: 'builtin' | 'dsh';
}): ProviderSwitchSessionBirth {
  if (isRuntimeBackedProviderId(args.providerId)) {
    throw new Error('Select MyAgents (Codex) from the Runtime menu to start a managed session.');
  }
  const common = {
    permissionMode: args.permissionMode,
    reasoningEffort: args.reasoningEffort,
    mcpEnabledServers: args.mcpEnabledServers,
    enabledPluginIds: args.enabledPluginIds,
    ...(args.enabledOfficialToolIds !== undefined ? { enabledOfficialToolIds: args.enabledOfficialToolIds } : {}),
  };

  return {
    runtime: args.targetIntegratedRuntime,
    opts: {
      ...common,
      providerId: args.providerId,
      model: args.model,
    },
  };
}

export function buildRuntimeBackedInitialSessionBirth(args: {
  identity?: Extract<ProviderExecutionIntent, { kind: 'runtime-backed-provider' }>;
  model?: string | null;
  permissionMode?: string;
  reasoningEffort?: string;
  codexServiceTier?: string;
  mcpEnabledServers?: string[];
  enabledPluginIds?: string[];
  enabledOfficialToolIds?: OfficialToolId[];
}): ProviderSwitchSessionBirth {
  const permissionMode =
    args.permissionMode !== undefined
      ? projectManagedCodexPermissionToRuntime(args.permissionMode)
      : undefined;
  const reasoningEffort =
    args.reasoningEffort !== undefined
      ? coerceRuntimeBirthReasoningEffort(args.reasoningEffort, 'codex')
      : undefined;
  const model = args.identity?.model ?? args.model;
  return {
    runtime: 'codex',
    opts: {
      runtimeSource: 'managed-provider',
      providerId: 'codex-sub',
      ...(args.identity ? { providerExecutionIdentity: args.identity } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      ...(args.codexServiceTier !== undefined ? { codexServiceTier: args.codexServiceTier } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(args.mcpEnabledServers !== undefined ? { mcpEnabledServers: args.mcpEnabledServers } : {}),
      ...(args.enabledPluginIds !== undefined ? { enabledPluginIds: args.enabledPluginIds } : {}),
      ...(args.enabledOfficialToolIds !== undefined ? { enabledOfficialToolIds: args.enabledOfficialToolIds } : {}),
    },
  };
}
