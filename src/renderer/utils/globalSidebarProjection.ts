import type { Tab } from '@/types/tab';
import type { Project } from '@/config/types';
import { isPendingSessionId } from '../../shared/constants';
import { indexUniqueProjectIdsByWorkspacePath, normalizeWorkspacePathIdentity } from '../../shared/workspacePath';

/**
 * Project the active Tab into the workspace context shown by the global shell.
 * Function tabs deliberately return null so they never inherit stale context.
 */
export function resolveGlobalSidebarProjectId(
  activeTab: Tab | undefined,
  projects: readonly Pick<Project, 'id' | 'path'>[],
  sessionProjects: ReadonlyMap<string, string | null>,
  primaryProjectIds: ReadonlyMap<string, string>,
): string | null {
  if (activeTab?.view === 'chat') {
    const { sessionId, agentDir } = activeTab;
    const projectId = sessionId ? sessionProjects.get(sessionId) : undefined;
    if (projectId !== undefined) return projects.some(project => project.id === projectId) ? projectId : null;
    const primaryProjectId = sessionId ? primaryProjectIds.get(sessionId) : undefined;
    if (primaryProjectId !== undefined) return primaryProjectId;
    const launchProjectId = activeTab.launchWorkspaceProjectId;
    if (launchProjectId !== undefined) return projects.some(project => project.id === launchProjectId) ? launchProjectId : null;
    // Published Sessions need the exact metadata projection. Unborn Sessions
    // can still use the launch directory when there is no explicit Project.
    if (!sessionId || isPendingSessionId(sessionId)) {
      return indexUniqueProjectIdsByWorkspacePath(projects).get(normalizeWorkspacePathIdentity(agentDir)) ?? null;
    }
    return null;
  }
  if (activeTab?.view === 'launcher' && activeTab.launcherWorkspacePath) {
    return indexUniqueProjectIdsByWorkspacePath(projects).get(normalizeWorkspacePathIdentity(activeTab.launcherWorkspacePath)) ?? null;
  }
  return null;
}
