import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { normalizeWorkspacePathIdentity, workspacePathsEqual } from '../../shared/workspacePath';
import { isProjectArchived, isProjectVisibleToUser } from '../../shared/config-types';
import type { SessionMetadata } from '../types/session';
import { loadProjects } from './admin-config';
import { stripWindowsVerbatimPrefix, validateWorkspaceForRegistration } from './agent-workspace-identity';
import { getHomeDirOrNull } from './platform';

export type SessionWorkspaceSnapshot = Pick<SessionMetadata, 'projectId' | 'relatedWorkspacePaths'>;
export type SessionWorkspaceBirth = SessionWorkspaceSnapshot & { agentDir: string };
let initialBirth: { sessionId: string; snapshot: SessionWorkspaceBirth } | undefined;

/** The lifecycle owner binds the exact Project row to the pending Product Session. */
export function bindWorkspaceBirth(sessionId: string, snapshot: SessionWorkspaceBirth): void {
  initialBirth = { sessionId, snapshot };
}

export function resolveWorkspaceBirthForReset(
  currentPrimary: string,
  projectId: SessionWorkspaceSnapshot['projectId'],
): SessionWorkspaceBirth | undefined {
  if (projectId === undefined) return undefined;
  if (projectId === null) return { agentDir: currentPrimary, projectId: null };
  const birth = resolveWorkspaceBirthForProject(projectId);
  if (!birth || !workspacePathsEqual(birth.agentDir, currentPrimary)) {
    throw new Error('Agent primary directory changed. Open a new conversation again.');
  }
  return birth;
}

export function resolveWorkspaceBirthForProject(projectId: string): SessionWorkspaceBirth | undefined {
  const project = loadProjects().find(candidate => candidate.id === projectId
    && isProjectVisibleToUser(candidate) && !isProjectArchived(candidate));
  return project && { agentDir: project.path, projectId, relatedWorkspacePaths: project.relatedWorkspacePaths };
}

export function sessionBelongsToWorkspace(
  session: Pick<SessionMetadata, 'projectId' | 'agentDir' | 'origin'>,
  projectId: string | undefined,
  primaryPath: string,
): boolean {
  if (session.origin?.kind === 'registered-agent') return false;
  return session.projectId === undefined
    ? workspacePathsEqual(session.agentDir, primaryPath)
    : session.projectId !== null && session.projectId === projectId;
}

/** A local Session birth reads both fields from the same atomic Projects snapshot. */
export function snapshotSessionWorkspace(primaryPath: string, sessionId?: string): SessionWorkspaceSnapshot {
  if (initialBirth && initialBirth.sessionId === sessionId
    && workspacePathsEqual(initialBirth.snapshot.agentDir, primaryPath)) {
    const { projectId, relatedWorkspacePaths } = initialBirth.snapshot;
    return { projectId, relatedWorkspacePaths };
  }
  const matches = loadProjects().filter(project => project.hidden !== true
    && workspacePathsEqual(project.path, primaryPath));
  if (matches.length !== 1) return {};
  const [project] = matches;
  return {
    projectId: project.id,
    relatedWorkspacePaths: Array.isArray(project.relatedWorkspacePaths)
      ? project.relatedWorkspacePaths.filter(path => typeof path === 'string') : undefined,
  };
}

/** Additional roots start canonical and may no longer resolve to the same location. */
export function validateSavedWorkspacePath(path: string): string | undefined {
  try {
    const canonical = validateWorkspaceForRegistration(path, { additionalDirectory: true });
    return matchesSavedDirectory(canonical, path) ? canonical : undefined;
  } catch {
    return undefined;
  }
}

export class SessionPrimaryDirectoryError extends Error {}

function physicalDirectory(path: string): string {
  const canonical = realpathSync.native(path);
  if (!statSync(canonical).isDirectory()) throw new Error('Not a directory');
  return process.platform === 'win32' ? stripWindowsVerbatimPrefix(canonical) : canonical;
}

/** Compare a resolved directory with the saved spelling without admitting a redirection. */
function matchesSavedDirectory(canonical: string, saved: string): boolean {
  if (workspacePathsEqual(canonical, saved)) return true;
  if (process.platform !== 'darwin') return false;
  let expected = normalizeWorkspacePathIdentity(saved);
  if (resolve(expected) !== expected) return false;
  // Ask the volume about each differing path component. This works for its
  // Unicode aliases and keeps links and distinct case-sensitive roots separate.
  try {
    let actual = canonical;
    while (expected !== actual) {
      if (expected === '/' || actual === '/') return false;
      const savedEntry = lstatSync(expected, { bigint: true });
      const actualEntry = lstatSync(actual, { bigint: true });
      if (!savedEntry.isDirectory() || savedEntry.dev !== actualEntry.dev || savedEntry.ino !== actualEntry.ino) return false;
      expected = dirname(expected);
      actual = dirname(actual);
    }
    return true;
  } catch {
    return false;
  }
}

export function assertSessionPrimaryDirectory(primaryPath: string): void {
  const saved = process.platform === 'win32' ? stripWindowsVerbatimPrefix(primaryPath) : primaryPath;
  let canonical: string;
  try {
    canonical = physicalDirectory(primaryPath);
  } catch {
    throw new SessionPrimaryDirectoryError(`Workspace primary directory is unavailable: ${primaryPath}`);
  }
  // Historical macOS Sessions could record system path aliases.
  const persisted = process.platform === 'darwin'
    ? saved.replace(/^\/(tmp|var)(?=\/|$)/, '/private/$1')
    : saved;
  if (matchesSavedDirectory(canonical, persisted)) return;
  // The helper and older app-managed projects record paths within the app's
  // data directory. Accept its redirection, while verifying managed projects
  // still resolve to the same relative location beneath it.
  const home = getHomeDirOrNull();
  if (home) {
    const appDataDir = resolve(home, '.myagents');
    if (workspacePathsEqual(saved, appDataDir)) return;
    const savedParent = dirname(saved);
    if (workspacePathsEqual(dirname(savedParent), appDataDir)) {
      try {
        const physicalData = physicalDirectory(appDataDir);
        if (matchesSavedDirectory(canonical, resolve(physicalData, 'projects', basename(saved)))
          && matchesSavedDirectory(canonical, resolve(physicalData, basename(savedParent), basename(saved)))) return;
      } catch {
        // The app data directory is unavailable. Keep the saved root blocked.
      }
    }
  }
  throw new SessionPrimaryDirectoryError(`Workspace primary directory no longer resolves to its saved location: ${primaryPath}`);
}

export function resolveSessionWorkspaceDirectories(primaryPath: string, snapshot: SessionWorkspaceSnapshot) {
  const configuredPaths = Array.isArray(snapshot.relatedWorkspacePaths) ? snapshot.relatedWorkspacePaths : [];
  const relatedPaths: string[] = [];
  const unavailablePaths: string[] = [];
  for (const path of configuredPaths) {
    const valid = validateSavedWorkspacePath(path);
    if (valid === undefined) unavailablePaths.push(path);
    else if (!matchesSavedDirectory(valid, primaryPath)
      && !relatedPaths.some(related => workspacePathsEqual(related, valid))) relatedPaths.push(valid);
  }
  return { primaryPath, relatedPaths, unavailablePaths };
}

export function sameWorkspaceDirectories(first: readonly string[], second: readonly string[]): boolean {
  return first.length === second.length && first.every((path, index) => workspacePathsEqual(path, second[index]));
}
