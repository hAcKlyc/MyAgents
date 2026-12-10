import { createHash } from 'node:crypto';
import { resolveAgentWorkspaceProjections } from '../../shared/agentWorkspaceIdentity';
import { isProjectArchived, isProjectVisibleToUser } from '../../shared/config-types';
import { orderWorkerAgents, normalizeWorkerExecution, type WorkerAgentConfig } from '../../shared/workerAgents';
import { workspacePathsEqual } from '../../shared/workspacePath';
import { getSessionMetadata } from '../SessionStore';
import { getAllEffectiveProviders, loadCurrentConfig, loadProjects } from '../utils/admin-config';

export function workerConfigVersion(worker: WorkerAgentConfig): string {
  return createHash('sha256').update(JSON.stringify(normalizeWorkerExecution(worker))).digest('hex');
}

function readWorkerRegistry() {
  const config = loadCurrentConfig();
  const projects = loadProjects();
  return { config, ...resolveAgentWorkspaceProjections(projects, config.agents ?? []) };
}

export function resolveWorkerWorkspace(
  callerSessionId: string | undefined,
  agentId: string,
  requireCallerWorkspace: boolean,
) {
  if (agentId.startsWith('ma-agent:')) {
    return { ok: false, error: 'Worker Agents are available only on this machine.', code: 'WORKER_LOCAL_ONLY' } as const;
  }
  if (!agentId && !callerSessionId) {
    return { ok: false, error: 'Specify a local workspace with --agent <agentId>.', code: 'ARGUMENT_INVALID' } as const;
  }
  const registry = readWorkerRegistry();
  const caller = callerSessionId ? getSessionMetadata(callerSessionId) : undefined;
  const isActiveWorkspace = (identity: (typeof registry.agentProjections)[number]) =>
    identity.association === 'project-linked' && identity.project
    && isProjectVisibleToUser(identity.project) && !isProjectArchived(identity.project);
  const current = caller && registry.agentProjections.find(identity => isActiveWorkspace(identity)
    && (caller.projectId === undefined
      ? workspacePathsEqual(caller.agentDir, identity.workspacePath)
      : caller.projectId === identity.projectId));
  const targetId = agentId || current?.agentId;
  const diagnostic = registry.diagnostics.find(item => targetId && item.agentIds.includes(targetId));
  if (diagnostic) return { ok: false, error: diagnostic.message, code: diagnostic.code } as const;
  const target = registry.agentProjections.find(identity => identity.agentId === targetId);
  if (!target || !isActiveWorkspace(target)) {
    return { ok: false, error: 'An active, visible local workspace is required.', code: 'WORKER_WORKSPACE_UNAVAILABLE' } as const;
  }
  if (requireCallerWorkspace && callerSessionId && current?.agentId !== target.agentId) {
    return { ok: false, error: 'A Session can start Workers only in its own workspace.', code: 'WORKER_WORKSPACE_MISMATCH' } as const;
  }
  return { ok: true, target, config: registry.config } as const;
}

export function handleAdminSessionWorkers(agentId: unknown, callerSessionId?: string) {
  try {
    const workspace = resolveWorkerWorkspace(callerSessionId, typeof agentId === 'string' ? agentId.trim() : '', false);
    if (!workspace.ok) return { success: false, error: workspace.error, code: workspace.code };
    const { target, config } = workspace;
    const providers = getAllEffectiveProviders(config);
    const workers = orderWorkerAgents(target.agent.workerAgents ?? []).map(worker => ({
      id: worker.id,
      name: worker.name,
      runtime: worker.runtime,
      runtimeSource: worker.runtimeSource,
      providerId: worker.providerId,
      providerName: providers.find(provider => provider.id === worker.providerId)?.name,
      model: worker.model,
      reasoningEffort: worker.reasoningEffort,
      permissionMode: worker.permissionMode,
      description: worker.description,
    }));
    return { success: true, agentId: target.agentId, workers };
  } catch (error) {
    return { success: false, code: 'WORKER_WORKSPACE_UNAVAILABLE', error: String(error) };
  }
}
