import { nextAgentNetworkExposureRevision } from "../../../shared/config-types";
import { normalizeProjectMcpSelections } from '../../../shared/mcpSelection';
import { applyBuiltinBrowserExecutionToolToggle, hasBrowserSelectionConflict, introducesBrowserSelectionConflict } from '../../../shared/browserTools';
// Project management — CRUD, touch, sort
import { invoke } from '@tauri-apps/api/core';
import { join, basename } from '@tauri-apps/api/path';

import type { Project } from '../types';
import { atomicModifyConfig } from './appConfigService';
import { notifyConfigChanged, type ConfigChangeNotification } from './configEvents';
import { DEFAULT_SYSTEM_PRESET_WORKSPACE_ID, getSystemPresetProjectMetadataPatch, isProjectActiveForUser, isProjectArchived, isSystemPresetProject } from '../types';
import { freshPrimaryImAutoBindPatch } from '../../../shared/proactiveAgentPolicy';
import { workspacePathsEqual } from '../../../shared/workspacePath';
import {
    isBrowserDevMode,
    isLockBusyError,
    withAgentConfigIntentLock,
    withProjectsLock,
    ensureConfigDir,
    getConfigDir,
    PROJECTS_FILE,
    safeLoadJson,
    loadJsonForUpdate,
} from './configStore';
import {
    mockLoadProjects,
    mockSaveProjects,
    mockAddProject,
} from '@/utils/browserMock';

// ============= Helpers =============

function sortProjectsByLastOpened(projects: Project[]): Project[] {
    normalizeProjectMcpSelections(projects);
    return [...projects].sort((a, b) => {
        const timeA = a.lastOpened ? new Date(a.lastOpened).getTime() : 0;
        const timeB = b.lastOpened ? new Date(b.lastOpened).getTime() : 0;
        return timeB - timeA;
    });
}

function isValidProjectsArray(data: unknown): data is Project[] {
    return Array.isArray(data) && data.every(
        (item) => item && typeof item === 'object' && 'id' in item && 'name' in item && 'path' in item,
    );
}

// ============= Existing-path policy =============

/**
 * How `addProject` treats a path that is already registered.
 * - `reuse` (default): return the existing Project and refresh `lastOpened`.
 * - `reject`: create-only. A visible (non-hidden) match throws
 *   `ProjectAlreadyExistsError` and nothing is written. Hidden (soft-deleted)
 *   Projects still count as absent and are revived by the caller.
 */
export type AddProjectExistingPolicy = 'reuse' | 'reject';

export class ProjectAlreadyExistsError extends Error {
    readonly project: Project;
    readonly archived: boolean;

    constructor(project: Project) {
        super(`Workspace already exists: ${project.path}`);
        this.name = 'ProjectAlreadyExistsError';
        this.project = project;
        this.archived = isProjectArchived(project);
    }
}

/**
 * The registered Project that blocks a create-only add of `path`, if any.
 * Single decision table for both the in-lock check in `addProject` and UI
 * pre-checks, so a pre-check can never disagree with the final verdict.
 */
export function findBlockingProject(projects: readonly Project[], path: string): Project | undefined {
    return projects.find((p) => p.hidden !== true && workspacePathsEqual(p.path, path));
}

// ============= CRUD =============

export async function loadProjects(): Promise<Project[]> {
    if (isBrowserDevMode()) {
        console.log('[configService] Browser mode: loading projects from localStorage');
        const projects = mockLoadProjects();
        return sortProjectsByLastOpened(projects);
    }

    try {
        await ensureConfigDir();
        const dir = await getConfigDir();
        const projectsPath = await join(dir, PROJECTS_FILE);

        const projects = await safeLoadJson<Project[]>(projectsPath, isValidProjectsArray);
        if (projects) {
            return sortProjectsByLastOpened(projects);
        }
        console.log('[configService] No valid projects file found, returning empty array');
        return [];
    } catch (error) {
        console.error('[configService] Failed to load projects:', error);
        return [];
    }
}

/** Only catalog facts invalidate the App projection; opening/reordering a workspace
 * must not cause network traffic. IDs and lifecycle come from persisted Projects. */
function projectCatalog(projects: Project[]): string {
    return JSON.stringify(projects.map(project => ({
        id: project.id, agentId: project.agentId, purpose: project.purpose ?? null, name: project.name, path: project.path, icon: project.icon ?? null,
        hidden: project.hidden === true, internal: project.internal === true,
        archived: isProjectArchived(project), exposureRevision: project.agentNetworkExposureRevision ?? 0,
    })).sort((a, b) => a.id.localeCompare(b.id)));
}

export function projectCatalogChanged(before: Project[], after: Project[]): boolean {
    return projectCatalog(before) !== projectCatalog(after);
}

/** Open within withProjectsLock. Snapshot the catalog before callers mutate the list. */
export async function openProjectsForUpdate() {
    const file = isBrowserDevMode()
        ? { value: mockLoadProjects(), save: mockSaveProjects }
        : await loadJsonForUpdate(PROJECTS_FILE, isValidProjectsArray);
    const projects = sortProjectsByLastOpened(file.value ?? []);
    const before = projectCatalog(projects);
    async function saveProjects(next: Project[], options: { notification: ConfigChangeNotification } = { notification: 'immediate' }) {
        normalizeProjectMcpSelections(next);
        await file.save(next);
        if (options.notification === 'immediate' && before !== projectCatalog(next)) notifyConfigChanged('saveProjects');
    }
    return { projects, saveProjects };
}

export async function addProject(
    path: string,
    options: { notification: ConfigChangeNotification; onExisting?: AddProjectExistingPolicy } = { notification: 'immediate' },
): Promise<Project> {
    console.log('[configService] addProject called with path:', path);

    if (isBrowserDevMode()) {
        console.log('[configService] Browser mode: using mock addProject');
        const before = mockLoadProjects();
        const blocking = options.onExisting === 'reject' ? findBlockingProject(before, path) : undefined;
        if (blocking) throw new ProjectAlreadyExistsError(blocking);
        const result = mockAddProject(path);
        if (options.notification === 'immediate' && projectCatalogChanged(before, mockLoadProjects())) notifyConfigChanged('addProject');
        return result;
    }

    return withProjectsLock(async () => {
        const { projects, saveProjects } = await openProjectsForUpdate();
        let savedPath = path;
        if (options.onExisting === 'reject') {
            const selected = findBlockingProject(projects, path);
            if (selected) throw new ProjectAlreadyExistsError(selected);
            savedPath = await invoke<string>('cmd_workspace_resolve_primary_path', { path });
            const canonical = findBlockingProject(projects, savedPath);
            if (canonical) throw new ProjectAlreadyExistsError(canonical);
        }

        // #320: dedup by canonical workspace identity, not raw `===`, so a path
        // arriving in a different separator/case form doesn't create a duplicate
        // project pointing at the same directory.
        const existing = projects.find((p) => workspacePathsEqual(p.path, path) || workspacePathsEqual(p.path, savedPath));
        if (existing) {
            console.log('[configService] Project already exists, updating lastOpened');
            existing.lastOpened = new Date().toISOString();
            if (existing.name && (existing.name.includes('/') || existing.name.includes('\\'))) {
                const parts = existing.name.replace(/\\/g, '/').split('/').filter(Boolean);
                existing.name = parts[parts.length - 1] || existing.name;
                console.log('[configService] Fixed project name from path to:', existing.name);
            }
            await saveProjects(projects, options);
            return existing;
        }

        let name: string;
        try {
            name = await basename(path);
            if (!name || name.trim().length === 0) {
                throw new Error('Empty basename result');
            }
        } catch (err) {
            console.warn('[configService] basename() failed, using fallback:', err);
            const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
            name = parts[parts.length - 1] || 'Unknown';
        }

        const newProject: Project = {
            id: crypto.randomUUID(),
            name,
            path: savedPath,
            lastOpened: new Date().toISOString(),
            providerId: null,
            permissionMode: null,
        };

        console.log('[configService] Creating new project:', newProject);
        projects.push(newProject);
        await saveProjects(projects, options);
        return newProject;
    });
}

export async function updateProject(project: Project): Promise<void> {
    const change = await withAgentConfigIntentLock(() => writeProjectChange(project.id, () => project));
    if (change.reconcileMode && change.project?.agentId) await reconcileProjectAgentMode(change.project.agentId, change.reconcileMode);
}

export type ProjectPatch = Partial<Omit<Project, 'id'>> & {
    /** Apply the clicked tool to this owner's locked defaults, never to the Session's list. */
    mcpServerToggle?: { serverId: string; enabled: boolean };
};

export function applyProjectPatch(project: Project, { mcpServerToggle, ...updates }: ProjectPatch): Project {
    if (mcpServerToggle && (!updates.mcpEnabledServers || hasBrowserSelectionConflict(project.mcpEnabledServers ?? []))) {
        updates.mcpEnabledServers = applyBuiltinBrowserExecutionToolToggle(
            project.mcpEnabledServers ?? [], mcpServerToggle.serverId, mcpServerToggle.enabled, true,
        );
    }
    // Linked Projects mirror the Agent's already validated selection.
    if (!project.agentId && updates.mcpEnabledServers && introducesBrowserSelectionConflict(project.mcpEnabledServers, updates.mcpEnabledServers)) {
        throw new Error('Select either playwright or myagents-browser for this workspace.');
    }
    const next: Project = { ...project, ...updates };
    for (const key of Object.keys(updates) as Array<keyof Omit<Project, 'id'>>) {
        if (updates[key] === undefined) {
            delete (next as Partial<Record<keyof Omit<Project, 'id'>, unknown>>)[key];
        }
    }
    return next;
}

export function applyProjectArchiveIntent(
    projects: Project[],
    projectId: string,
    options: {
        archivedAtIso?: string;
        agentEnabledBeforeArchive?: boolean;
    } = {},
): { project: Project; projects: Project[] } | null {
    const index = projects.findIndex((p) => p.id === projectId);
    if (index < 0) return null;

    const project = projects[index];
    const existingArchived = isProjectArchived(project);
    const archivedProject = applyProjectPatch(project, {
        agentNetworkExposureRevision: nextAgentNetworkExposureRevision(project,existingArchived),
        archivedAt: existingArchived
            ? project.archivedAt
            : options.archivedAtIso ?? new Date().toISOString(),
        archivedAgentEnabledBeforeArchive: existingArchived
            ? project.archivedAgentEnabledBeforeArchive ?? options.agentEnabledBeforeArchive ?? false
            : options.agentEnabledBeforeArchive ?? false,
        pinnedAt: undefined,
    });
    const nextProjects = [...projects];
    nextProjects[index] = archivedProject;
    return { project: archivedProject, projects: nextProjects };
}

export function applyProjectUnarchiveIntent(
    projects: Project[],
    projectId: string,
): { project: Project; projects: Project[] } | null {
    const index = projects.findIndex((p) => p.id === projectId);
    if (index < 0) return null;

    const project = applyProjectPatch(projects[index], {
        archivedAt: undefined,
        archivedAgentEnabledBeforeArchive: undefined,
    });
    const nextProjects = [...projects];
    nextProjects[index] = project;
    return { project, projects: nextProjects };
}

export type ProjectAgentReconciliation = 'primary' | 'heartbeat';

export async function reconcileProjectAgentMode(agentId: string, scope: ProjectAgentReconciliation = 'primary'): Promise<void> {
    if (isBrowserDevMode()) return;
    // Visibility alone must not re-evaluate persistent IM bindings or templates.
    if (scope === 'heartbeat') return invoke('cmd_reconcile_agent_heartbeat', { agentId });
    await invoke('cmd_update_agent_config', { agentId, patch: { reconcilePrimaryMode: true } });
}

type ProjectWriteOptions = {
    notification: ConfigChangeNotification;
    expected?: Pick<Project, 'agentId' | 'purpose'>;
};

type ProjectChange = { project: Project | null; reconcileMode?: ProjectAgentReconciliation };

async function writeProjectChange(
    projectId: string,
    modify: (current: Project) => Project,
    options: ProjectWriteOptions = { notification: 'immediate' },
    purposeIntent = false,
): Promise<ProjectChange> {
    return withProjectsLock(async () => {
        const { projects, saveProjects } = await openProjectsForUpdate();
        const index = projects.findIndex(p => p.id === projectId);
        const previous = projects[index];
        const { expected } = options;
        if (expected && (!previous || !isProjectActiveForUser(previous)
            || previous.agentId !== expected.agentId || previous.purpose !== expected.purpose)) {
            throw new Error('Workspace changed. Refresh and try again.');
        }
        if (!previous) return { project: null };
        const project = modify(previous);
        const modeChanged = previous.purpose !== project.purpose;
        if (modeChanged && project.purpose === 'team-ai' && project.agentId) {
            // Only invalidate a previous team's dormant gate. After the purpose
            // commits Rust captures the effective heartbeat on entry. Team
            // memory defaults already follow purpose on both read paths.
            await atomicModifyConfig(config => ({
                ...config,
                agents: config.agents?.map(agent => agent.id === project.agentId && agent.teamHeartbeatIndependent
                    ? { ...agent, teamHeartbeatIndependent: false }
                    : agent),
            }), { notification: 'deferred' });
        }
        if (modeChanged && previous.purpose === 'team-ai' && project.agentId) {
            // Commit the dormant entry state while Team AI still owns routing. A crash
            // between files then cannot make a newly personal Agent look like an upgrade.
            await atomicModifyConfig(config => ({
                ...config,
                agents: config.agents?.map(agent => agent.id === project.agentId && agent.enabled
                    ? { ...agent, ...freshPrimaryImAutoBindPatch(agent) }
                    : agent),
            }), { notification: 'deferred' });
        }
        projects[index] = project;
        await saveProjects(projects, options);
        const visibilityChanged = (previous.hidden === true) !== (project.hidden === true);
        return { project, reconcileMode: modeChanged || purposeIntent ? 'primary' : visibilityChanged ? 'heartbeat' : undefined };
    });
}

/** For compound writes the caller owns the intent lock and projects the final
 * mode after releasing it, including when Agent identity is established later. */
export function patchProjectInIntent(
    projectId: string,
    updates: ProjectPatch,
    options: ProjectWriteOptions,
): Promise<ProjectChange> {
    return writeProjectChange(projectId, project => applyProjectPatch(project, updates), options, 'purpose' in updates);
}

export async function patchProject(
    projectId: string,
    updates: ProjectPatch,
    options: ProjectWriteOptions = { notification: 'immediate' },
): Promise<Project | null> {
    const write = () => patchProjectInIntent(projectId, updates, options);
    const change = 'purpose' in updates ? await withAgentConfigIntentLock(write) : await write();
    if (change.reconcileMode && change.project?.agentId) await reconcileProjectAgentMode(change.project.agentId, change.reconcileMode);
    return change.project;
}

export async function archiveProject(
    projectId: string,
    options: { archivedAtIso?: string; agentEnabledBeforeArchive?: boolean } = {},
): Promise<Project | null> {
    return withProjectsLock(async () => {
        const { projects, saveProjects } = await openProjectsForUpdate();
        const result = applyProjectArchiveIntent(projects, projectId, {
            archivedAtIso: options.archivedAtIso,
            agentEnabledBeforeArchive: options.agentEnabledBeforeArchive,
        });
        if (!result) return null;
        await saveProjects(result.projects);
        return result.project;
    });
}

export async function unarchiveProject(projectId: string): Promise<Project | null> {
    return withProjectsLock(async () => {
        const { projects, saveProjects } = await openProjectsForUpdate();
        const result = applyProjectUnarchiveIntent(projects, projectId);
        if (!result) return null;
        await saveProjects(result.projects);
        return result.project;
    });
}

export function applySystemPresetHideIntent(
    projects: Project[],
    projectId: string,
    hiddenAt = new Date().toISOString(),
): { project: Project; projects: Project[] } | null {
    const index = projects.findIndex(project => project.id === projectId);
    const project = projects[index];
    if (!project || !isSystemPresetProject(project)) return null;

    const hiddenProject = { ...project, hidden: true, hiddenAt };
    const nextProjects = [...projects];
    nextProjects[index] = hiddenProject;
    return { project: hiddenProject, projects: nextProjects };
}

/** Preserve the built-in registration so startup can distinguish a user hide
 * from missing preset registration. Ordinary Agent removal goes through Admin API. */
export async function hideSystemPresetProject(projectId: string): Promise<Project | null> {
    const hidden = await withProjectsLock(async () => {
        const { projects, saveProjects } = await openProjectsForUpdate();
        const result = applySystemPresetHideIntent(projects, projectId);
        if (!result) return null;
        await saveProjects(result.projects);
        return result.project;
    });
    if (hidden?.agentId) await reconcileProjectAgentMode(hidden.agentId, 'heartbeat');
    return hidden;
}

export async function touchProject(projectId: string): Promise<Project | null> {
    return withProjectsLock(async () => {
        const { projects, saveProjects } = await openProjectsForUpdate();
        const index = projects.findIndex((p) => p.id === projectId);
        if (index < 0) {
            console.warn('[configService] touchProject: project not found:', projectId);
            return null;
        }

        const updatedProject = {
            ...projects[index],
            lastOpened: new Date().toISOString(),
        };
        projects[index] = updatedProject;
        await saveProjects(projects);
        console.log('[configService] Project touched:', projectId);
        return updatedProject;
    });
}

// ============= Bundled Workspace =============

let _bundledWorkspaceChecked = false;

export async function ensureBundledWorkspace(): Promise<boolean> {
    if (_bundledWorkspaceChecked) return false;
    _bundledWorkspaceChecked = true;

    if (isBrowserDevMode()) return false;

    try {
        const result = await invoke<{ path: string; is_new: boolean }>('cmd_initialize_bundled_workspace');
        const projects = await loadProjects();
        const found = projects.find(p => workspacePathsEqual(p.path, result.path));

        if (found) {
            const metadataPatch = getSystemPresetProjectMetadataPatch(found, DEFAULT_SYSTEM_PRESET_WORKSPACE_ID);
            if (Object.keys(metadataPatch).length > 0) {
                try {
                    await patchProject(found.id, metadataPatch);
                } catch (e) {
                    if (isLockBusyError(e)) throw e;
                    console.warn('[configService] Failed to repair bundled workspace metadata:', e);
                }
            }
            return result.is_new;
        }

        const project = await addProject(result.path);
        // Set Mino icon and display name for the bundled workspace
        try {
            const metadataPatch = getSystemPresetProjectMetadataPatch(project, DEFAULT_SYSTEM_PRESET_WORKSPACE_ID);
            await patchProject(project.id, metadataPatch);
        } catch (e) {
            if (isLockBusyError(e)) throw e;
            console.warn('[configService] Failed to set bundled workspace icon:', e);
        }

        if (result.is_new && !project.hidden) {
            await atomicModifyConfig(config => config.defaultWorkspacePath
                ? config
                : { ...config, defaultWorkspacePath: result.path }, { notification: 'deferred' });
            console.log('[configService] Bundled workspace initialized:', result.path);
            return result.is_new;
        }

        console.log(result.is_new
            ? '[configService] Bundled workspace initialized without default selection:'
            : '[configService] Bundled workspace recovered into projects:', result.path);
        return true;
    } catch (err) {
        if (isLockBusyError(err)) {
            _bundledWorkspaceChecked = false;
            throw err;
        }
        console.warn('[configService] ensureBundledWorkspace failed:', err);
        return false;
    }
}
