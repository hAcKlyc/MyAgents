import { isProjectArchived, isProjectVisibleToUser } from '../../shared/config-types';
import { workspacePathsEqual } from '../../shared/workspacePath';
import { bindLegacyWorkspaceSessions } from '../SessionStore';
import { atomicModifyConfig, atomicModifyProjects, loadConfig, loadProjects, type ProjectSlim } from '../utils/admin-config';
import { broadcastAppConfigChanged } from '../utils/app-config-events';
import { validateWorkspaceForRegistration, WorkspaceAgentRegistrationError } from '../utils/agent-workspace-identity';
import { validateSavedWorkspacePath } from '../utils/session-workspace-directories';

export function unavailableWorkspaceDirectories(projectId: string): string[] {
  const project = loadProjects().find(candidate => candidate.id === projectId);
  return (project?.relatedWorkspacePaths ?? []).filter(path => !validateSavedWorkspacePath(path));
}

function canonicalProjectPath(project: ProjectSlim): string {
  try {
    return validateWorkspaceForRegistration(project.path);
  } catch {
    return project.path;
  }
}

export async function updateWorkspaceDirectories(body: unknown) {
  const { projectId, action, path } = (body ?? {}) as Record<string, unknown>;
  if (typeof projectId !== 'string' || !projectId || typeof path !== 'string' || !path
    || (action !== 'add' && action !== 'promote' && action !== 'remove')) {
    return { status: 400, success: false, code: 'invalid-intent' };
  }

  let changed = false;
  const projects = await atomicModifyProjects(async current => {
    const project = current.find(candidate => candidate.id === projectId);
    if (!project || !isProjectVisibleToUser(project) || isProjectArchived(project)) {
      throw new WorkspaceAgentRegistrationError('project-unavailable', 'Agent workspace is unavailable');
    }

    const related = project.relatedWorkspacePaths ?? [];
    const oldPrimary = project.path;
    if (action === 'add') {
      const directory = validateWorkspaceForRegistration(path, { additionalDirectory: true });
      if (workspacePathsEqual(oldPrimary, directory)
        || related.some(candidate => workspacePathsEqual(candidate, directory))) return current;
      project.relatedWorkspacePaths = [...related, directory];
    } else {
      const selected = related.find(candidate => workspacePathsEqual(candidate, path));
      if (!selected) return current;
      const remaining = related.filter(candidate => !workspacePathsEqual(candidate, path));
      if (action === 'promote') {
        if (!validateSavedWorkspacePath(selected)) {
          throw new WorkspaceAgentRegistrationError('directory-unavailable', 'Selected directory is unavailable');
        }
        const otherProjects = current.filter(candidate => candidate.id !== project.id && candidate.hidden !== true);
        if (otherProjects.some(candidate => workspacePathsEqual(canonicalProjectPath(candidate), selected))) {
          throw new WorkspaceAgentRegistrationError('primary-conflict', 'Another Agent already owns this primary directory');
        }
        const ambiguousHistory = current.some(candidate => candidate.id !== project.id
          && workspacePathsEqual(candidate.path, oldPrimary));
        await bindLegacyWorkspaceSessions(ambiguousHistory ? null : project.id, project.path);
        if (!ambiguousHistory) {
          const references = loadConfig();
          if (workspacePathsEqual(references.defaultWorkspacePath, project.path)
            || workspacePathsEqual(references.floatingBallWorkspaceOverride, project.path)
            || workspacePathsEqual(references.floatingBallSessionWorkspace, project.path)) {
            await atomicModifyConfig(config => {
              if (workspacePathsEqual(config.defaultWorkspacePath, project.path)
                && (!config.defaultWorkspaceProjectId || config.defaultWorkspaceProjectId === project.id)) {
                config.defaultWorkspaceProjectId = project.id;
                config.defaultWorkspacePath = selected;
              }
              if (workspacePathsEqual(config.floatingBallWorkspaceOverride, project.path)
                && (!config.floatingBallWorkspaceOverrideProjectId || config.floatingBallWorkspaceOverrideProjectId === project.id)) {
                config.floatingBallWorkspaceOverrideProjectId = project.id;
                config.floatingBallWorkspaceOverride = selected;
              }
              if (workspacePathsEqual(config.floatingBallSessionWorkspace, project.path)) {
                config.floatingBallSessionProjectId ??= project.id;
              }
              return config;
            });
          }
        }
        remaining.unshift(project.path);
        project.path = selected;
      }
      project.relatedWorkspacePaths = remaining;
    }
    changed = true;
    return current;
  });

  const project = projects.find(candidate => candidate.id === projectId)!;
  if (changed) await broadcastAppConfigChanged({ section: 'projects', action: 'workspace-directories' });
  return { status: 200, success: true, project, changed };
}
