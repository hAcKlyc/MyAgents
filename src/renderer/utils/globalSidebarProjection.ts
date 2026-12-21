import type { SidebarSessionActivity } from '@/api/tauriClient';
import type { ChatTab, Tab } from '@/types/tab';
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

export interface SidebarActivity {
  sessionId: string | null;
  status: 'running' | 'waitingForUser' | 'stopping' | null;
  hasUnread: boolean;
}

/** Project only live signals. A clock, owner or channel binding says nothing about a turn. */
export function projectSidebarActivity(
  tabs: readonly Tab[],
  background: readonly SidebarSessionActivity[],
  notifications: ReadonlyMap<string, number> | undefined,
  projects: readonly Pick<Project, 'id' | 'path'>[],
  sessionProjects: ReadonlyMap<string, string | null>,
  primaryProjects: ReadonlyMap<string, string>,
  historyProjects: ReadonlyMap<string, string>,
) {
  const bySession = new Map<string, SidebarActivity>();
  const byProject = new Map<string, SidebarActivity[]>();
  const add = (activity: SidebarActivity, projectId?: string | null) => {
    if (!activity.status && !activity.hasUnread) return;
    if (activity.sessionId) bySession.set(activity.sessionId, activity);
    if (!projectId) return;
    const list = byProject.get(projectId) ?? [];
    list.push(activity);
    byProject.set(projectId, list);
  };
  const remaining = new Map(background.map(row => [row.sessionId, row.activity]));
  const statusFor = (sessionId: string | null, tab?: ChatTab): SidebarActivity['status'] => {
    if (tab?.waitingForUser) return 'waitingForUser';
    // A synchronized idle Tab wins over a stale poll. Missing SSE during
    // attachment, reconnection or parking leaves the engine authoritative.
    if (tab?.isGenerating === false && !tab.parking) return null;
    const live = sessionId ? remaining.get(sessionId) : undefined;
    if (live === 'stopping') return 'stopping';
    if (tab?.isGenerating) return 'running';
    return live === 'waiting_user_action' ? 'waitingForUser' : live ?? null;
  };
  const ids = new Set([...remaining.keys(), ...(notifications?.keys() ?? [])]);
  for (const tab of tabs) {
    if (tab.view !== 'chat') continue;
    const sessionId = tab.sessionId;
    if (sessionId) ids.delete(sessionId);
    add({
      sessionId,
      status: statusFor(sessionId, tab),
      hasUnread: !!tab.hasUnread || !!(sessionId && notifications?.get(sessionId)),
    }, resolveGlobalSidebarProjectId(tab, projects, sessionProjects, primaryProjects));
  }
  for (const sessionId of ids) {
    const owner = sessionProjects.has(sessionId) ? sessionProjects.get(sessionId)
      : historyProjects.get(sessionId) ?? primaryProjects.get(sessionId);
    add({
      sessionId,
      status: statusFor(sessionId),
      hasUnread: !!notifications?.get(sessionId),
    }, owner);
  }
  return { bySession, byProject };
}
