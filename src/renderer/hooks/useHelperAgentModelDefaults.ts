import { agentRuntimePreferenceForRuntime } from '@/../shared/integrated-runtimes/identity';
import { useCallback } from 'react';
import { useConfigData } from '@/config/useConfigData';
import { useConfigActions } from '@/config/useConfigActions';
import { patchAgentConfig } from '@/config/services/agentConfigService';
import { ensureSelfAwarenessWorkspace } from '@/config/configService';
import { resolveAgentRuntimeSelection, type RuntimeModelInfo } from '@/../shared/types/runtime';
import { agentUsesManagedCodexProvider, managedCodexAgentModel } from '@/../shared/providerExecution';
import { runtimeChoicePatch, runtimeOption, type RuntimeOption } from '@/components/runtimePresentation';
import type { AgentConfigMutation } from '@/../shared/agentConfigMutation';

export function useHelperAgentModelDefaults() {
  const { config, projects } = useConfigData();
  const { addProject, patchProject, refreshConfig } = useConfigActions();
  const project = projects.find(row => row.internal);
  const agent = config.agents?.find(row => row.id === project?.agentId);
  const managed = agentUsesManagedCodexProvider(agent);
  const runtime = resolveAgentRuntimeSelection(agent, config.defaultIntegratedRuntime);
  const option = runtimeOption(runtime, managed ? 'managed-provider' : undefined);
  const product = runtime === 'builtin' || runtime === 'dsh';

  const save = useCallback(async (patch: AgentConfigMutation) => {
    const target = project?.agentId ? project : await ensureSelfAwarenessWorkspace(projects, addProject, patchProject);
    if (!target?.agentId) throw new Error('Helper workspace is unavailable');
    await patchAgentConfig(target.agentId, patch);
    await refreshConfig();
  }, [addProject, patchProject, project, projects, refreshConfig]);

  return {
    runtimeSelection: {
      option, config,
      onChange: (next: RuntimeOption) => { void save(runtimeChoicePatch(next)).catch(console.error); },
    },
    initialProviderId: product ? agent?.providerId : undefined,
    initialModel: product ? agent?.model : managed && agent ? managedCodexAgentModel(agent) : agent?.runtimeConfig?.model,
    onModelChange: (providerId: string, model: string, modelCatalog?: readonly RuntimeModelInfo[]) => {
      void save(product ? { providerId, model } : { runtimeConfigPatch: {
        preference: agentRuntimePreferenceForRuntime(runtime, managed ? 'managed-provider' : undefined),
        fields: { model: model || undefined }, modelCatalog,
      } }).catch(console.error);
    },
  };
}
