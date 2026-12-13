import { useMemo } from 'react';
import { useConfig } from '@/hooks/useConfig';
import { getAgentById } from '@/config/services/agentConfigService';
import { resolveAgentWorkspaceProjections } from '../../../shared/agentWorkspaceIdentity';
import { resolveAgentWorkspaceMode } from '../../../shared/proactiveAgentPolicy';
import { workspacePathsEqual } from '../../../shared/workspacePath';

// The sidebar and all configuration pages must agree on ownership, including
// after a primary directory change. Never fall back to a path for a known ID.
export function useWorkspaceSettingsTarget(path: string, projectId?: string) {
  const { config, projects, patchProject, refreshConfig } = useConfig();
  const project = projects.find(item => projectId ? item.id === projectId : workspacePathsEqual(item.path, path));
  const agent = project?.agentId ? getAgentById(config, project.agentId) : undefined;
  const mode = resolveAgentWorkspaceMode({ purpose: project?.purpose, enabled: agent?.enabled });
  const identityError = useMemo(() => !!agent && resolveAgentWorkspaceProjections(projects, config.agents ?? [])
    .diagnostics.some(item => item.agentIds.includes(agent.id)), [projects, config.agents, agent]);

  return { config, project, agent, mode, identityError, patchProject, refreshConfig };
}
