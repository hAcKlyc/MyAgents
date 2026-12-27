import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_CONFIG, type AppConfig, type Project } from '../types';
import { teamMemorySettings } from '../../../shared/proactiveAgentPolicy';

const state = vi.hoisted(() => ({
  projects: [] as Project[],
  writes: 0,
  failProjectSave: false,
  config: {} as AppConfig,
  timeline: [] as string[],
  resolvePrimary: vi.fn(async (_name: string, { path }: { path: string }) => path),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: state.resolvePrimary }));

vi.mock('./configStore', () => ({
  isBrowserDevMode: () => false,
  withAgentConfigIntentLock: async <T>(fn: () => Promise<T>) => {
    try { return await fn(); } finally { state.timeline.push('release-intent'); }
  },
  withProjectsLock: async <T>(fn: () => Promise<T>) => {
    try { return await fn(); } finally { state.timeline.push('release-projects'); }
  },
  ensureConfigDir: async () => undefined,
  getConfigDir: async () => '/cfg',
  PROJECTS_FILE: 'projects.json',
  safeLoadJson: async () => structuredClone(state.projects),
  loadJsonForUpdate: async () => ({
    value: structuredClone(state.projects),
    save: async (data: Project[]) => {
      state.timeline.push('write-projects');
      if (state.failProjectSave) throw new Error('Project save failed');
      state.writes += 1;
      state.projects = structuredClone(data);
    },
  }),
}));

vi.mock('./appConfigService', () => ({
  atomicModifyConfig: async (modify: (config: AppConfig) => AppConfig) => {
    state.config = modify(state.config);
    state.timeline.push('write-config');
  },
}));

vi.mock('./configEvents', () => ({ notifyConfigChanged: vi.fn() }));

vi.mock('@/utils/browserMock', () => ({
  mockLoadProjects: vi.fn(() => []),
  mockSaveProjects: vi.fn(),
  mockAddProject: vi.fn(),
}));

vi.mock('@tauri-apps/api/path', () => ({
  join: async (...parts: string[]) => parts.join('/'),
  basename: async (path: string) => path.split('/').filter(Boolean).pop() ?? '',
}));

import { addProject, hideSystemPresetProject, patchProject, findBlockingProject, ProjectAlreadyExistsError } from './projectService';

function project(overrides: Partial<Project> & Pick<Project, 'id' | 'path'>): Project {
  return {
    name: overrides.path.split('/').pop() ?? 'p',
    lastOpened: '2026-01-01T00:00:00.000Z',
    providerId: null,
    permissionMode: null,
    ...overrides,
  };
}

describe('addProject create-only policy', () => {
  beforeEach(() => {
    state.projects = [];
    state.writes = 0;
    state.resolvePrimary.mockClear();
  });

  it('stores the physical target of a newly selected directory and deduplicates its aliases', async () => {
    state.resolvePrimary.mockResolvedValueOnce('/actual/workspace');
    const options = { notification: 'deferred', onExisting: 'reject' } as const;
    const result = await addProject('/link/selected', options);
    expect(result).toMatchObject({ path: '/actual/workspace', name: 'selected' });
    expect(state.resolvePrimary).toHaveBeenCalledWith('cmd_workspace_resolve_primary_path', { path: '/link/selected' });

    state.resolvePrimary.mockResolvedValueOnce('/actual/workspace');
    await expect(addProject('/another/link', options)).rejects.toMatchObject({ project: { id: result.id } });
    expect(state.writes).toBe(1);
  });

  it('rejects an active workspace without touching any field', async () => {
    const existing = project({ id: 'a', path: '/work/app', displayName: 'Old', icon: 'fox' });
    state.projects = [existing];

    const error = await addProject('/work/app', { notification: 'deferred', onExisting: 'reject' }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ProjectAlreadyExistsError);
    expect((error as ProjectAlreadyExistsError).archived).toBe(false);
    expect((error as ProjectAlreadyExistsError).project.id).toBe('a');
    expect(state.writes).toBe(0);
    expect(state.projects).toEqual([existing]);
  });

  it('rejects an archived workspace and reports it as archived', async () => {
    state.projects = [project({ id: 'a', path: '/work/app', archivedAt: '2026-02-01T00:00:00.000Z' })];

    const error = await addProject('/work/app', { notification: 'deferred', onExisting: 'reject' }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ProjectAlreadyExistsError);
    expect((error as ProjectAlreadyExistsError).archived).toBe(true);
    expect(state.writes).toBe(0);
  });

  it('treats a hidden (soft-deleted) workspace as absent', async () => {
    state.projects = [project({ id: 'a', path: '/work/app', hidden: true })];

    const result = await addProject('/work/app', { notification: 'deferred', onExisting: 'reject' });

    expect(result.id).toBe('a');
    expect(state.writes).toBe(1);
  });

  it('keeps the default reuse behavior for other callers', async () => {
    state.projects = [project({ id: 'a', path: '/work/app' })];

    const result = await addProject('/work/app', { notification: 'deferred' });

    expect(result.id).toBe('a');
    expect(state.writes).toBe(1);
    expect(state.projects[0].lastOpened).not.toBe('2026-01-01T00:00:00.000Z');
  });

  it('creates a new workspace when the path is free', async () => {
    const result = await addProject('/work/new', { notification: 'deferred', onExisting: 'reject' });

    expect(result.path).toBe('/work/new');
    expect(state.projects.map((p) => p.path)).toEqual(['/work/new']);
  });
});

describe('findBlockingProject', () => {
  it('matches canonical path identity and ignores hidden projects', () => {
    const active = project({ id: 'a', path: '/work/app' });
    const hidden = project({ id: 'b', path: '/work/old', hidden: true });

    expect(findBlockingProject([active, hidden], '/work/app/')).toBe(active);
    expect(findBlockingProject([active, hidden], '/work/old')).toBeUndefined();
  });
});

describe('persisted workspace purpose', () => {
  beforeEach(() => {
    state.failProjectSave = false;
    state.projects = [project({ id: 'p', agentId: 'agent', path: '/work/app', purpose: 'team-ai' })];
    state.config = { ...DEFAULT_CONFIG, agents: [{
      id: 'agent', name: 'Agent', enabled: true, permissionMode: 'auto', channels: [],
      lastActivePrivateTarget: { channelId: 'bot', sessionKey: 'known', lastActiveAt: '2026-12-01T00:00:00Z' },
    }] };
    state.timeline = [];
    state.resolvePrimary.mockReset().mockImplementation(async () => {
      state.timeline.push('reconcile');
      return '';
    });
  });

  it('projects preset hiding and restoration after the projects lock without changing Agent defaults', async () => {
    state.projects[0] = { ...state.projects[0], workspaceType: 'system-preset', systemPresetId: 'mino', purpose: undefined };
    const agent = structuredClone(state.config.agents![0]);
    await hideSystemPresetProject('p');
    expect(state.projects[0].hidden).toBe(true);
    await patchProject('p', { hidden: false, hiddenAt: undefined });
    expect(state.timeline).toEqual([
      'write-projects', 'release-projects', 'reconcile',
      'write-projects', 'release-projects', 'reconcile',
    ]);
    expect(state.config.agents![0]).toEqual(agent);
    expect(state.resolvePrimary.mock.calls).toEqual([
      ['cmd_reconcile_agent_heartbeat', { agentId: 'agent' }],
      ['cmd_reconcile_agent_heartbeat', { agentId: 'agent' }],
    ]);
  });

  it('arms a newly personal Agent before exposing the mode and reconciles after releasing both locks', async () => {
    await patchProject('p', { purpose: undefined });
    expect(state.config.agents![0]).toMatchObject({
      primaryImAutoBindState: 'armed',
      lastActivePrivateTarget: { channelId: 'bot', sessionKey: 'known', lastActiveAt: '2026-12-01T00:00:00Z' },
    });
    expect(state.config.agents![0].primarySessionImBindings).toBeUndefined();
    expect(state.projects[0].purpose).toBeUndefined();
    expect(state.resolvePrimary).toHaveBeenCalledWith('cmd_update_agent_config', { agentId: 'agent', patch: { reconcilePrimaryMode: true } });
    expect(state.timeline).toEqual(['write-config', 'write-projects', 'release-projects', 'release-intent', 'reconcile']);
  });

  it('preserves explicit bindings and a consumed opportunity across Team AI membership changes', async () => {
    const bound = { channelId: 'bot', sessionKey: 'chosen', sourceId: 'chosen' };
    Object.assign(state.config.agents![0], { primaryImAutoBindState: 'consumed', primarySessionImBindings: [bound] });
    await patchProject('p', { purpose: undefined });
    await patchProject('p', { purpose: 'team-ai' });
    expect(state.config.agents![0]).toMatchObject({ primaryImAutoBindState: 'consumed', primarySessionImBindings: [bound] });
    expect(state.resolvePrimary).toHaveBeenCalledTimes(2);
  });

  it.each([{ archivedAt: '2026-12-26' }, { agentId: 'replacement' }, { hidden: true }])(
    'rejects a stale Team confirmation under the project lock after %o', async change => {
      const current = project({ id: 'p', agentId: 'agent', path: '/work/app', ...change });
      state.projects = [current];
      await expect(patchProject('p', { purpose: 'team-ai' }, {
        notification: 'immediate', expected: { agentId: 'agent', purpose: current.purpose },
      })).rejects.toThrow('Workspace changed');
      expect(state.projects).toEqual([current]);
    },
  );

  it('leaves personal settings untouched if joining fails before the purpose commits', async () => {
    state.projects[0].purpose = undefined;
    const personal = structuredClone(state.config.agents![0]);
    state.failProjectSave = true;
    await expect(patchProject('p', { purpose: 'team-ai' })).rejects.toThrow('Project save failed');
    expect(state.projects[0].purpose).toBeUndefined();
    expect(state.config.agents![0]).toEqual(personal);
    expect(state.resolvePrimary).not.toHaveBeenCalled();
  });

  it('recomputes a previous team heartbeat on entry without changing personal memory settings', async () => {
    state.projects[0].purpose = undefined;
    const update = {
      enabled: false, intervalHours: 72 as const, queryThreshold: 15,
      updateWindowStart: '22:00', updateWindowEnd: '05:00', lastBatchSessionCount: 7,
    };
    Object.assign(state.config.agents![0], { enabled: false, memoryAutoUpdate: update, teamHeartbeatIndependent: true });
    await patchProject('p', { purpose: 'team-ai' });
    expect(state.config.agents![0]).toMatchObject({
      enabled: false, teamHeartbeatIndependent: false, memoryAutoUpdate: update,
    });
    expect(state.config.agents![0].memoryEvolution).toBeUndefined();
    expect(teamMemorySettings(state.config.agents![0]).memoryEvolution.enabled).toBe(true);
    expect(state.config.agents![0].primaryImAutoBindState).toBeUndefined();
    expect(state.timeline).toEqual(['write-config', 'write-projects', 'release-projects', 'release-intent', 'reconcile']);
  });

  it('defaults memory updates on entry without resetting an explicit evolution opt-out', async () => {
    state.projects[0].purpose = undefined;
    state.config.agents![0].memoryEvolution = { enabled: false, lastMoltStatus: 'completed' };
    await patchProject('p', { purpose: 'team-ai' });
    expect(state.config.agents![0].memoryAutoUpdate).toBeUndefined();
    expect(teamMemorySettings(state.config.agents![0])).toMatchObject({
      memoryAutoUpdate: { enabled: true, intervalHours: 24, queryThreshold: 3, updateWindowStart: '21:00', updateWindowEnd: '09:00' },
      memoryEvolution: { enabled: false, lastMoltStatus: 'completed' },
    });
  });

  it('retries a failed projection of an already persisted purpose without arming twice', async () => {
    state.resolvePrimary.mockRejectedValueOnce(new Error('Runner unavailable'));
    await expect(patchProject('p', { purpose: undefined })).rejects.toThrow('Runner unavailable');
    expect(state.projects[0].purpose).toBeUndefined();
    await patchProject('p', { purpose: undefined });
    expect(state.timeline.filter(event => event === 'write-config')).toHaveLength(1);
    expect(state.resolvePrimary).toHaveBeenCalledTimes(2);
  });
});
