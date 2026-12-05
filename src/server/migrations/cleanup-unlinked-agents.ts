import { unlinkedAgentRecords } from '../../shared/agentWorkspaceIdentity';
import { readLegacyAgentWorkspacePath } from '../../shared/legacyAgentWorkspace';
import type { SidecarComposition } from '../sidecar-composition';
import { assertNoRecoverableAgentWorkspace, atomicModifyConfig, atomicModifyProjects, loadConfig, withAgentConfigIntentLock } from '../utils/admin-config';
import { broadcastAppConfigChanged } from '../utils/app-config-events';

const requireExisting = { requireExisting: true };

/** Run only for a native desktop Global Sidecar in the affected release. */
export async function cleanupUnlinkedAgentsAtStartup(
  composition: SidecarComposition,
  appVersion: string | null,
  internalToken: string | undefined,
): Promise<void> {
  if (appVersion !== '0.5.19' || composition.mode !== 'production'
    || composition.role !== 'global' || !internalToken?.trim()) return;
  if (loadConfig().unlinkedAgentCleanup0519 === true) return;

  let removed = false;
  await withAgentConfigIntentLock(() => atomicModifyProjects(async projects => {
    await atomicModifyConfig(config => {
      if (config.unlinkedAgentCleanup0519 === true) return config;
      if (config.unlinkedAgentCleanup0519 !== undefined) {
        throw new Error('The one-time Agent cleanup marker is invalid.');
      }
      const agents = config.agents ?? [];
      assertNoRecoverableAgentWorkspace(agents, projects);
      const orphans = new Set(unlinkedAgentRecords(projects, agents)
        .filter(agent => agent.id.trim() && readLegacyAgentWorkspacePath(agent) === undefined)
        .map(agent => agent.id));
      removed = orphans.size > 0;
      // A pathless record has no executable workspace identity. Only edit
      // the catalogue; the same commit records that the scan has finished.
      return {
        ...config,
        ...(removed ? { agents: agents.filter(agent => !orphans.has(agent.id)) } : {}),
        unlinkedAgentCleanup0519: true,
      };
    }, { ...requireExisting, preserveRecoveryFiles: true });
    return projects;
  }, requireExisting));

  if (removed) await broadcastAppConfigChanged({ section: 'agent', action: 'cleanup-unlinked' });
}
