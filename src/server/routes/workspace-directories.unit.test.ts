import { mkdir, mkdtemp, realpath, rm, symlink, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectSlim } from '../utils/admin-config';
import { assertSessionPrimaryDirectory, bindWorkspaceBirth, resolveSessionWorkspaceDirectories, snapshotSessionWorkspace } from '../utils/session-workspace-directories';
import { unavailableWorkspaceDirectories, updateWorkspaceDirectories } from './workspace-directories';

const fixture = vi.hoisted(() => ({
  projects: [] as ProjectSlim[],
  bindHistory: vi.fn(async () => {}),
  broadcast: vi.fn(async () => ({})),
}));

vi.mock('../utils/admin-config', async importOriginal => ({
  ...await importOriginal<typeof import('../utils/admin-config')>(),
  loadProjects: () => structuredClone(fixture.projects),
  loadConfig: () => ({}),
  atomicModifyProjects: async (modify: (projects: ProjectSlim[]) => Promise<ProjectSlim[]>) => {
    fixture.projects = await modify(structuredClone(fixture.projects));
    return structuredClone(fixture.projects);
  },
}));
vi.mock('../SessionStore', () => ({ bindLegacyWorkspaceSessions: fixture.bindHistory }));
vi.mock('../utils/app-config-events', () => ({ broadcastAppConfigChanged: fixture.broadcast }));

describe('Agent workspace directories', () => {
  let root: string;
  let primary: string;
  let related: string;

  beforeEach(async () => {
    const scratch = process.platform === 'darwin' ? '/tmp' : tmpdir();
    root = await realpath(await mkdtemp(join(scratch, 'myagents-workspace-test-')));
    primary = join(root, 'primary');
    related = join(root, 'related');
    await Promise.all([mkdir(primary), mkdir(related)]);
    fixture.projects = [{ id: 'p', agentId: 'a', name: 'Agent', path: primary }];
    vi.clearAllMocks();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it('admits the redirected app data directory used by new and existing helper sessions', async () => {
    const dataDir = join(root, '.myagents');
    vi.stubEnv(process.platform === 'win32' ? 'USERPROFILE' : 'HOME', root);
    await symlink(primary, dataDir, 'junction');
    expect(() => assertSessionPrimaryDirectory(dataDir)).not.toThrow();
    const mino = join(dataDir, 'projects', 'mino');
    await mkdir(mino, { recursive: true });
    expect(() => assertSessionPrimaryDirectory(mino)).not.toThrow();
    await rm(mino, { recursive: true });
    await symlink(related, mino, 'junction');
    expect(() => assertSessionPrimaryDirectory(mino)).toThrow('no longer resolves');

    const unrelatedAlias = join(root, 'another-workspace');
    await symlink(primary, unrelatedAlias, 'junction');
    expect(() => assertSessionPrimaryDirectory(unrelatedAlias)).toThrow('no longer resolves');

    await rm(primary, { recursive: true });
    expect(() => assertSessionPrimaryDirectory(dataDir)).toThrow('primary directory is unavailable');
  });

  it('switches roles with stable identity and keeps the previous Session snapshot', async () => {
    const intent = { projectId: 'p', path: related };
    await expect(updateWorkspaceDirectories({ ...intent, action: 'add' })).resolves.toMatchObject({ changed: true });
    await expect(updateWorkspaceDirectories({ ...intent, action: 'add' })).resolves.toMatchObject({ changed: false });
    const previous = snapshotSessionWorkspace(primary);
    await expect(updateWorkspaceDirectories({ ...intent, action: 'promote' })).resolves.toMatchObject({
      project: { path: related, id: 'p', agentId: 'a', relatedWorkspacePaths: [primary] },
    });
    expect(fixture.bindHistory).toHaveBeenCalledWith('p', primary);
    expect(resolveSessionWorkspaceDirectories(primary, previous).relatedPaths).toEqual([related]);
    expect(snapshotSessionWorkspace(related).relatedWorkspacePaths).toEqual([primary]);

    const marker = join(primary, 'marker');
    await writeFile(marker, 'keep');
    await updateWorkspaceDirectories({ projectId: 'p', path: primary, action: 'remove' });
    expect(await readFile(marker, 'utf8')).toBe('keep');
  });

  it('rejects a conflicting primary before migrating history', async () => {
    fixture.projects.push({ id: 'other', agentId: 'unrelated', name: 'Other', path: related });
    await updateWorkspaceDirectories({ projectId: 'p', path: related, action: 'add' });
    await expect(updateWorkspaceDirectories({ projectId: 'p', path: related, action: 'promote' })).rejects.toMatchObject({ code: 'primary-conflict' });
    expect(fixture.projects[0]?.path).toBe(primary);
    expect(fixture.bindHistory).not.toHaveBeenCalled();
  });

  it('retains an unavailable path while leaving it out of native grants', async () => {
    await updateWorkspaceDirectories({ projectId: 'p', path: related, action: 'add' });
    await rm(related, { recursive: true });
    expect(unavailableWorkspaceDirectories('p')).toEqual([related]);
    expect(resolveSessionWorkspaceDirectories(primary, snapshotSessionWorkspace(primary)))
      .toEqual({ primaryPath: primary, relatedPaths: [], unavailablePaths: [related] });
  });

  it('does not follow a directory replacement to a new location', async () => {
    await updateWorkspaceDirectories({ projectId: 'p', path: related, action: 'add' });
    await rm(related, { recursive: true });
    await symlink(primary, related, 'junction');
    expect(resolveSessionWorkspaceDirectories(primary, snapshotSessionWorkspace(primary)).relatedPaths).toEqual([]);
  });

  it('keeps a changed primary unavailable when promoting a healthy related path', async () => {
    const unrelated = join(root, 'unrelated');
    await mkdir(unrelated);
    await updateWorkspaceDirectories({ projectId: 'p', path: related, action: 'add' });
    await rm(primary, { recursive: true });
    expect(() => assertSessionPrimaryDirectory(primary)).toThrow('primary directory is unavailable');
    await symlink(unrelated, primary, 'junction');
    expect(() => assertSessionPrimaryDirectory(primary)).toThrow('no longer resolves');
    await updateWorkspaceDirectories({ projectId: 'p', path: related, action: 'promote' });
    expect(fixture.projects[0]?.relatedWorkspacePaths).toEqual([primary]);
    expect(unavailableWorkspaceDirectories('p')).toEqual([primary]);
  });

  it('uses the attested directory tuple only for the intended session birth', async () => {
    await updateWorkspaceDirectories({ projectId: 'p', path: related, action: 'add' });
    bindWorkspaceBirth('admitted', { agentDir: primary, ...snapshotSessionWorkspace(primary) });
    await updateWorkspaceDirectories({ projectId: 'p', path: related, action: 'promote' });
    fixture.projects.push({ id: 'new-owner', agentId: 'other', name: 'Other', path: primary });
    expect(snapshotSessionWorkspace(primary, 'admitted')).toEqual({ projectId: 'p', relatedWorkspacePaths: [related] });
    expect(snapshotSessionWorkspace(primary, 'another-session').projectId).toBe('new-owner');
  });
});
