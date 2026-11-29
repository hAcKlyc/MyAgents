import type { AgentConfig } from '../../shared/types/agent';
import { buildRuntimeChangePatch, type RuntimeSource } from '../../shared/types/runtime';
import { CODEX_SUBSCRIPTION_PROVIDER_ID } from '../../shared/config-types';
import {
  agentDefaultsForRuntimeBackedProvider,
  type RuntimeBackedProviderIdentity,
} from '../../shared/providerExecution';

export type AgentSyncSessionSnapshot = {
  model?: string;
  reasoningEffort?: string;
  permissionMode?: string;
  mcpEnabledServers?: string[];
  enabledOfficialToolIds?: import('../../shared/official-tools').OfficialToolId[];
  providerId?: string;
  runtimeSource?: RuntimeSource;
  providerExecutionIdentity?: RuntimeBackedProviderIdentity;
};

export function buildAgentPatchFromSessionSnapshot(
  session: AgentSyncSessionSnapshot,
  currentAgent?: Pick<AgentConfig, 'providerId' | 'runtimeConfig'> | null,
): Partial<Omit<AgentConfig, 'id'>> {
  const runtimeBackedIdentity = session.providerExecutionIdentity ?? (session.runtimeSource === 'managed-provider'
    ? { runtimeSource: session.runtimeSource, model: session.model }
    : undefined);
  if (runtimeBackedIdentity) {
    return {
      ...agentDefaultsForRuntimeBackedProvider(
        runtimeBackedIdentity,
        currentAgent?.runtimeConfig,
        {
          ...(session.permissionMode !== undefined ? { permissionMode: session.permissionMode } : {}),
          ...(session.reasoningEffort !== undefined ? { reasoningEffort: session.reasoningEffort } : {}),
        },
      ),
      mcpEnabledServers: session.mcpEnabledServers,
      enabledOfficialToolIds: session.enabledOfficialToolIds,
    };
  }

  const patch: Partial<Omit<AgentConfig, 'id'>> = {
    model: session.model,
    permissionMode: session.permissionMode,
    mcpEnabledServers: session.mcpEnabledServers,
    enabledOfficialToolIds: session.enabledOfficialToolIds,
    providerId: session.providerId,
  };
  const currentAgentUsesManagedCodexProvider =
    currentAgent?.providerId === CODEX_SUBSCRIPTION_PROVIDER_ID
    || currentAgent?.runtimeConfig?.source === 'managed-provider';
  if (currentAgentUsesManagedCodexProvider) {
    // This action syncs Provider/session defaults, not Runtime preference.
    // Clear only the managed legacy carrier and preserve any dormant
    // authoritative Integrated/External preference on the Agent.
    const { runtimeConfig } = buildRuntimeChangePatch(currentAgent?.runtimeConfig, 'builtin');
    Object.assign(patch, { runtime: 'builtin', runtimeConfig });
  }
  return patch;
}
