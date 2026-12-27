import { beforeEach, describe, expect, it, vi } from 'vitest';

const disk = vi.hoisted(() => ({
    files: new Map<string, string>(),
    hidden: '',
    failOnce: '',
    reads: [] as string[],
    failRename: false,
}));

vi.mock('@tauri-apps/plugin-fs', () => ({
    mkdir: vi.fn(), remove: async (path: string) => {
        disk.files.delete(path);
        disk.files.delete(path + '/owner');
    }, stat: vi.fn(), readDir: async () => [],
    exists: async (path: string) => (disk.hidden !== path && disk.files.has(path)) || !path.includes('.json'),
    readTextFile: async (path: string) => {
        disk.reads.push(path);
        if (disk.failOnce === path) {
            disk.failOnce = '';
            throw new Error('EIO');
        }
        if (!disk.files.has(path)) throw new Error('找不到指定文件 (os error 2)');
        return disk.files.get(path);
    },
    writeTextFile: async (path: string, content: string) => disk.files.set(path, content),
    copyFile: async (from: string, to: string) => disk.files.set(to, disk.files.get(from)!),
    rename: async (from: string, to: string) => {
        if (disk.failRename) throw new Error('rename failed');
        disk.files.set(to, disk.files.get(from)!);
        disk.files.delete(from);
    },
}));
vi.mock('@tauri-apps/api/path', () => ({
    homeDir: async () => '/fake',
    join: async (...parts: string[]) => parts.join('/'),
    dirname: async () => '/fake/.myagents',
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => '/workspace' }));
vi.mock('@/utils/browserMock', () => ({ isBrowserDevMode: () => false }));
vi.mock('@/utils/debug', () => ({ isDebugMode: () => false }));
vi.mock('./configEvents', () => ({ notifyConfigChanged: vi.fn() }));

import { atomicModifyConfig, ensureManagedCodexProviderDevGateDefault, loadAppConfig } from './appConfigService';
import { reconcilePersistedAgentWorkspaceIdentities } from './agentConfigService';
import { addProject } from './projectService';
import { rebuildAndPersistAvailableProviders } from './providerService';
import { removeUserTemplate } from './templateService';

const config = '/fake/.myagents/config.json';
const projects = '/fake/.myagents/projects.json';
const templates = '/fake/.myagents/templates.json';
const raw = { showDevTools: false, externalCliAccess: { sentinel: 1 }, futureField: 'retain' };
const change = () => atomicModifyConfig(c => ({ ...c, showDevTools: true }));

describe('locked config mutations', () => {
    beforeEach(() => {
        disk.files.clear();
        disk.hidden = '';
        disk.reads = [];
        disk.failOnce = '';
        disk.failRename = false;
    });

    it.each([
        [config, change, raw, {}],
        [config, ensureManagedCodexProviderDevGateDefault, raw, {}],
        [config, rebuildAndPersistAvailableProviders, { ...raw, availableProvidersJson: '[{"id":"current"}]' }, {}],
        [projects, () => addProject('/workspace'), [{ id: 'old', name: 'Old', path: '/old' }], []],
        [templates, () => removeUserTemplate('other'), [{ id: 'old', name: 'Old' }], []],
    ] as const)('aborts on I/O errors even with a valid older backup of %s', async (path, modify, main, older) => {
        disk.files.set(path, JSON.stringify(main));
        disk.files.set(path + '.bak', JSON.stringify(older));
        disk.failOnce = path;
        const original = new Map(disk.files);
        await expect(modify()).rejects.toThrow('EIO');
        expect(disk.files).toEqual(original);
    });

    it.each([false, true])('never repairs Project.agentId from a failed config read (older backup: %s)', async hasBackup => {
        const project = { id: 'p', name: 'Workspace', path: '/workspace' };
        const withAgent = (id: string) => JSON.stringify({ agents: [{ id, workspacePath: project.path }] });
        disk.files.set(projects, JSON.stringify([project]));
        disk.files.set(config, withAgent('current'));
        if (hasBackup) disk.files.set(config + '.bak', withAgent('old'));
        const original = new Map(disk.files);

        disk.failOnce = config;
        await expect(reconcilePersistedAgentWorkspaceIdentities()).rejects.toThrow('EIO');
        expect(disk.files).toEqual(original);

        const retried = await reconcilePersistedAgentWorkspaceIdentities();
        expect(retried.createdAgents).toEqual([]);
        expect(JSON.parse(disk.files.get(projects)!)).toEqual([{ ...project, agentId: 'current' }]);
        expect(disk.files.get(config)).toBe(original.get(config));
    });

    it.each(['', '.bak', '.tmp'])('does not trust a negative metadata probe for config.json%s', async suffix => {
        disk.hidden = config + suffix;
        disk.files.set(disk.hidden, JSON.stringify(raw));
        if (!suffix) disk.files.set(config + '.bak', '{}');
        await change();
        expect(JSON.parse(disk.files.get(config)!)).toMatchObject({ ...raw, showDevTools: true });
    });

    it('persists the creation choice once, independently of the developer UI or later changes', async () => {
        disk.files.set(config, JSON.stringify({ ...raw, newAgentIntegratedRuntime: 'dsh' }));
        const first = { id: 'a', name: 'A', path: '/a', agentId: 'one', providerId: 'anthropic-api' };
        disk.files.set(projects, JSON.stringify([first]));
        await reconcilePersistedAgentWorkspaceIdentities();
        await atomicModifyConfig(c => ({ ...c, newAgentIntegratedRuntime: 'claude-agent-sdk' }));
        disk.files.set(projects, JSON.stringify([first, { id: 'b', name: 'B', path: '/b', agentId: 'two' }]));
        await reconcilePersistedAgentWorkspaceIdentities();
        expect(JSON.parse(disk.files.get(config)!)).toMatchObject({
            showDevTools: false,
            agents: [
                { id: 'one', runtime: 'dsh', runtimePreference: { family: 'integrated', id: 'dsh' } },
                { id: 'two', runtime: 'builtin', runtimePreference: { family: 'integrated', id: 'claude-agent-sdk' } },
            ],
        });
    });

    it('derives the public projection and private fields from a single read', async () => {
        disk.files.set(config, JSON.stringify(raw));
        const result = await change();
        expect(disk.reads.filter(path => path === config)).toHaveLength(1);
        expect(result).not.toHaveProperty('externalCliAccess');
        expect(await loadAppConfig()).not.toHaveProperty('externalCliAccess');
        expect(JSON.parse(disk.files.get(config)!)).toMatchObject({ ...raw, showDevTools: true });
    });

    it('preserves legacy opt-outs when a view reads before a locked write', async () => {
        disk.files.set(config, JSON.stringify({ ...raw, cronNotifications: false }));
        expect((await loadAppConfig()).osNotifications).toBe(false);
        await change();
        expect(JSON.parse(disk.files.get(config)!)).toMatchObject({ osNotifications: false });
    });

    it.each(['.bak', '.tmp'])('leaves a valid %s intact through failed and successful recovery', async suffix => {
        disk.files.set(config, '{');
        disk.files.set(config + suffix, JSON.stringify(raw));
        disk.failRename = true;
        await expect(change()).rejects.toThrow('rename failed');
        expect(disk.files.get(config + suffix)).toBe(JSON.stringify(raw));
        disk.failRename = false;
        await change();
        expect(disk.files.get(config + suffix)).toBe(JSON.stringify(raw));
        expect(JSON.parse(disk.files.get(config)!)).toMatchObject({ ...raw, showDevTools: true });
    });

    it('allows first use but never treats invalid data as first use', async () => {
        await ensureManagedCodexProviderDevGateDefault();
        expect(JSON.parse(disk.files.get(config)!)).toHaveProperty('managedCodexProviderDevGate', true);
        disk.files.set(config, '[]');
        await expect(change()).rejects.toThrow();
        expect(disk.files.get(config)).toBe('[]');
    });
});
