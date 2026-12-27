import { describe, expect, it } from 'vitest';

import type { Project } from '../types';
import {
  getSystemPresetProjectMetadataPatch,
  isProjectVisibleToUser,
  isProjectActiveForUser,
  isSystemPresetProject,
} from '../types';
import { projectCatalogChanged, applyProjectArchiveIntent, applyProjectPatch, applySystemPresetHideIntent, applyProjectUnarchiveIntent } from './projectService';

function project(overrides: Partial<Project> = {}): Project {
  return {
    id: 'project-1',
    name: 'workspace',
    path: '/tmp/workspace',
    providerId: null,
    permissionMode: null,
    ...overrides,
  };
}

describe('system preset workspace helpers', () => {
  it('identifies system preset projects by lifecycle metadata, not template source alone', () => {
    expect(isSystemPresetProject(project({
      workspaceType: 'system-preset',
      systemPresetId: 'mino',
    }))).toBe(true);

    expect(isSystemPresetProject(project({
      templateId: 'mino',
      templateSource: 'builtin',
    }))).toBe(false);
  });

  it('excludes internal and hidden projects from user-facing workspace lists', () => {
    expect(isProjectVisibleToUser(project())).toBe(true);
    expect(isProjectVisibleToUser(project({ internal: true }))).toBe(false);
    expect(isProjectVisibleToUser(project({ hidden: true }))).toBe(false);
    expect(isProjectActiveForUser(project())).toBe(true);
    expect(isProjectActiveForUser(project({ archivedAt: '2026-07-03T00:00:00.000Z' }))).toBe(false);
  });

  it('repairs only missing system preset metadata without overwriting user-facing customizations', () => {
    const patch = getSystemPresetProjectMetadataPatch(project({
      displayName: 'My Mino',
      icon: 'star',
      path: '/Users/me/.myagents/projects/mino',
    }), 'mino');

    expect(patch).toMatchObject({
      workspaceType: 'system-preset',
      systemPresetId: 'mino',
      templateId: 'mino',
      templateSource: 'builtin',
    });
    expect(patch.displayName).toBeUndefined();
    expect(patch.icon).toBeUndefined();
    expect(patch.hidden).toBeUndefined();
  });
});

describe('applySystemPresetHideIntent', () => {
  it('reserves hiding for system preset workspaces', () => {
    const ordinary = project({ id: 'ordinary' });
    const other = project({ id: 'other', path: '/tmp/other' });

    const result = applySystemPresetHideIntent([ordinary, other], ordinary.id, '2026-06-11T00:00:00.000Z');

    expect(result).toBeNull();
  });

  it('soft-deletes system preset workspaces', () => {
    const mino = project({
      id: 'mino-project',
      path: '/Users/me/.myagents/projects/mino',
      workspaceType: 'system-preset',
      systemPresetId: 'mino',
    });
    const other = project({ id: 'other', path: '/tmp/other' });

    const result = applySystemPresetHideIntent([mino, other], mino.id, '2026-06-11T00:00:00.000Z');

    expect(result?.projects).toHaveLength(2);
    expect(result?.project).toMatchObject({
      id: 'mino-project',
      hidden: true,
      hiddenAt: '2026-06-11T00:00:00.000Z',
    });
    expect(result?.projects[0]).toEqual(result?.project);
    expect(result?.projects[1]).toEqual(other);
  });
});

describe('applyProjectPatch', () => {
  it('applies a tool click to a standalone Project without reintroducing a Session browser conflict', () => {
    const current = project({ mcpEnabledServers: ['myagents-browser', 'other'] });
    const patched = applyProjectPatch(current, { mcpServerToggle: { serverId: 'files', enabled: true } });
    expect(patched.mcpEnabledServers).toEqual(['myagents-browser', 'other', 'files']);
    expect(patched).not.toHaveProperty('mcpServerToggle');
    const pair = ['myagents-browser', 'playwright'];
    const click = { mcpEnabledServers: ['playwright', 'files'], mcpServerToggle: { serverId: 'files', enabled: true } };
    expect(applyProjectPatch(project({ mcpEnabledServers: pair }), click).mcpEnabledServers).toEqual([...pair, 'files']);
    expect(applyProjectPatch(current, click).mcpEnabledServers).toEqual(click.mcpEnabledServers);
    expect(() => applyProjectPatch(current, { mcpEnabledServers: ['myagents-browser', 'playwright'] })).toThrow('Select either');
  });

  it('removes undefined fields so unpinning clears pinnedAt on save', () => {
    const patched = applyProjectPatch(
      project({ pinnedAt: '2026-06-19T10:00:00.000Z' }),
      { pinnedAt: undefined },
    );

    expect(patched).not.toHaveProperty('pinnedAt');
  });
});

describe('project archive intents', () => {
  it('archives a project, remembers proactive state, and clears pinnedAt', () => {
    const result = applyProjectArchiveIntent(
      [project({ pinnedAt: '2026-06-19T10:00:00.000Z' })],
      'project-1',
      {
        archivedAtIso: '2026-07-03T00:00:00.000Z',
        agentEnabledBeforeArchive: true,
      },
    );

    expect(result?.project).toMatchObject({
      id: 'project-1',
      archivedAt: '2026-07-03T00:00:00.000Z',
      archivedAgentEnabledBeforeArchive: true,
    });
    expect(result?.project).not.toHaveProperty('pinnedAt');
  });

  it('keeps original restore metadata when archiving an already archived project', () => {
    const result = applyProjectArchiveIntent(
      [project({
        archivedAt: '2026-07-02T00:00:00.000Z',
        archivedAgentEnabledBeforeArchive: true,
      })],
      'project-1',
      {
        archivedAtIso: '2026-07-03T00:00:00.000Z',
        agentEnabledBeforeArchive: false,
      },
    );

    expect(result?.project).toMatchObject({
      archivedAt: '2026-07-02T00:00:00.000Z',
      archivedAgentEnabledBeforeArchive: true,
    });
  });

  it('retains an exposure reset through an offline archive/unarchive interval', () => {
    const original=project({agentNetworkExposureRevision:4});
    const archived=applyProjectArchiveIntent([original],original.id)!;
    const repeated=applyProjectArchiveIntent(archived.projects,original.id)!;
    const restored=applyProjectUnarchiveIntent(repeated.projects,original.id)!;
    expect(restored.project.agentNetworkExposureRevision).toBe(5);
    expect(restored.project.archivedAt).toBeUndefined();
    expect(applyProjectPatch(restored.project,{name:'Renamed'}).agentNetworkExposureRevision).toBe(5);
  });

  it('unarchives a project and clears archive metadata', () => {
    const result = applyProjectUnarchiveIntent(
      [project({
        archivedAt: '2026-07-03T00:00:00.000Z',
        archivedAgentEnabledBeforeArchive: true,
      })],
      'project-1',
    );

    expect(result?.project).not.toHaveProperty('archivedAt');
    expect(result?.project).not.toHaveProperty('archivedAgentEnabledBeforeArchive');
  });
});


describe('persisted Project catalog invalidation', () => {
  it('covers birth, removal, legacy identity linking and lifecycle changes', () => {
    const existing = project();
    expect(projectCatalogChanged([], [existing])).toBe(true);
    expect(projectCatalogChanged([existing], [])).toBe(true);
    for (const patch of [{ agentId: 'agent-1' }, { hidden: true }, { internal: true },
      { archivedAt: '2026-10-02T00:00:00Z' }, { agentNetworkExposureRevision: 1 },
      { purpose: 'team-ai' as const }, { icon: 'lightning' }, { name: 'Renamed' }, { path: '/tmp/relocated' }]) {
      expect(projectCatalogChanged([existing], [{ ...existing, ...patch }])).toBe(true);
    }
  });
  it('does not wake the network for recency, order or unrelated runtime preferences', () => {
    const first = project(), second = project({ id: 'project-2' });
    expect(projectCatalogChanged([first, second], [second, { ...first,
      lastOpened: '2026-10-02T00:00:00Z', providerId: 'new-provider', pinnedAt: '2026-10-02T00:00:00Z' }])).toBe(false);
    expect(projectCatalogChanged([first], [{ ...first, hidden: false, internal: false, agentNetworkExposureRevision: 0 }])).toBe(false);
  });
});
