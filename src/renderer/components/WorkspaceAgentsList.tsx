/**
 * WorkspaceAgentsList - Project-level agent list with enable/disable toggle
 * Shown below commands in the workspace capability list
 */
import {
  HelperIcon,
  LoaderIcon,
  TrashIcon,
  CloseIcon as XIcon,
  LinkIcon,
} from '@/components/icons';
import { useCallback, useEffect, useState, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { CapabilityRow, capabilityRows, CapabilitySectionTitle } from './CapabilityList';

import { track } from '@/analytics';
import { apiGetJson as globalApiGet, apiPostJson as globalApiPost, apiPutJson as globalApiPut, apiDelete as globalApiDelete } from '@/api/apiFetch';
import { useTabApiOptional } from '@/context/TabContext';
import { useToast } from '@/components/Toast';
import ConfirmDialog from '@/components/ConfirmDialog';
import type { AgentItem, AgentWorkspaceConfig } from '../../shared/agentTypes';

interface WorkspaceAgentsListProps {
    agentDir?: string;
    onSelectAgent: (name: string, scope: 'user' | 'project', isNewAgent?: boolean) => void;
    refreshKey?: number;
}

export default function WorkspaceAgentsList({
    agentDir,
    onSelectAgent,
    refreshKey = 0,
}: WorkspaceAgentsListProps) {
    const { t } = useTranslation('settings');
    const toast = useToast();
    const toastRef = useRef(toast);
    toastRef.current = toast;

    const tabState = useTabApiOptional();
    const apiGet = tabState?.apiGet;
    const apiPost = tabState?.apiPost;
    const apiPut = tabState?.apiPut;
    const apiDeleteFn = tabState?.apiDelete;

    const api = useMemo(() => {
        if (apiGet && apiPost && apiPut && apiDeleteFn) {
            return { get: apiGet, post: apiPost, put: apiPut, delete: apiDeleteFn };
        }
        return { get: globalApiGet, post: globalApiPost, put: globalApiPut, delete: globalApiDelete };
    }, [apiGet, apiPost, apiPut, apiDeleteFn]);


    const [loadState, setLoadState] = useState<'initial' | 'refreshing' | 'ready'>('initial');
    const loadRequests = useRef({ id: 0 });
    const [localAgents, setLocalAgents] = useState<AgentItem[]>([]);
    const [saving, setSaving] = useState(false);
    const [allGlobalAgents, setAllGlobalAgents] = useState<AgentItem[]>([]);
    const [wsConfig, setWsConfig] = useState<AgentWorkspaceConfig>({ local: {}, global_refs: {} });
    const [showImportPicker, setShowImportPicker] = useState(false);
    const [deleteTarget, setDeleteTarget] = useState<{ name: string; type: 'local' | 'global_ref' } | null>(null);
    const [deleting, setDeleting] = useState(false);
    const busy = loadState === 'refreshing' || deleting || saving;

    const loadData = useCallback(async () => {
        const requests = loadRequests.current;
        const requestId = ++requests.id;
        setLoadState(state => state === 'initial' ? state : 'refreshing');
        try {
            const agentDirParam = (agentDir) ? `?agentDir=${encodeURIComponent(agentDir)}` : '';
            const agentDirQs = (agentDir) ? `&agentDir=${encodeURIComponent(agentDir)}` : '';

            const [projectRes, userRes, configRes] = await Promise.all([
                api.get<{ success: boolean; agents: AgentItem[] }>(`/api/agents?scope=project${agentDirQs}`),
                api.get<{ success: boolean; agents: AgentItem[] }>('/api/agents?scope=user'),
                api.get<{ success: boolean; config: AgentWorkspaceConfig }>(`/api/agents/workspace-config${agentDirParam}`),
            ]);

            if (requestId !== requests.id) return;

            if (!projectRes.success || !userRes.success || !configRes.success) {
                throw new Error('Workspace agent list unavailable');
            }
            setLocalAgents(projectRes.agents);
            setAllGlobalAgents(userRes.agents);
            setWsConfig(configRes.config);
        } catch {
            if (requestId !== requests.id) return;
            toastRef.current.error(t('agentSettings.workspaceAgents.loadFailed'));
        } finally {
            if (requestId === requests.id) setLoadState('ready');
        }
    }, [api, agentDir, t]);

    useEffect(() => {
        const requests = loadRequests.current;
        loadData();
        return () => { requests.id++; };
    }, [loadData, refreshKey]);

    const isEnabled = useCallback((folderName: string, type: 'local' | 'global') => {
        if (type === 'local') {
            return wsConfig.local[folderName]?.enabled !== false;
        }
        return wsConfig.global_refs[folderName]?.enabled !== false;
    }, [wsConfig]);

    const updateWsConfig = useCallback(async (newConfig: AgentWorkspaceConfig) => {
        setSaving(true);
        try {
            const payload = { config: newConfig, ...(agentDir ? { agentDir } : {}) };
            const result = await api.put<{ success: boolean }>('/api/agents/workspace-config', payload);
            if (!result.success) throw new Error('Workspace agent update rejected');
            setWsConfig(newConfig);
            return true;
        } catch {
            toastRef.current.error(t('agentSettings.workspaceAgents.saveFailed'));
            return false;
        } finally {
            setSaving(false);
        }
    }, [api, agentDir, t]);

    const handleToggle = useCallback(async (folderName: string, type: 'local' | 'global', currentEnabled: boolean) => {
        const newConfig = { ...wsConfig };
        if (type === 'local') {
            newConfig.local = { ...newConfig.local, [folderName]: { enabled: !currentEnabled } };
        } else {
            newConfig.global_refs = { ...newConfig.global_refs, [folderName]: { enabled: !currentEnabled } };
        }
        await updateWsConfig(newConfig);
    }, [wsConfig, updateWsConfig]);

    const handleCreateAgent = useCallback(async () => {
        const tempName = `new-agent-${Date.now()}`;
        try {
            const payload = { name: tempName, scope: 'project' as const, description: '', ...(agentDir ? { agentDir } : {}) };

            const response = await api.post<{ success: boolean; error?: string; folderName?: string }>('/api/agent/create', payload);
            if (response.success && response.folderName) {
                track('agent_add', { scope: 'project' });
                onSelectAgent(response.folderName, 'project', true);
            } else {
                toastRef.current.error(response.error || t('agentSettings.common.createFailed'));
            }
        } catch {
            toastRef.current.error(t('agentSettings.common.createFailed'));
        }
    }, [api, agentDir, onSelectAgent, t]);

    // Import a global agent as a reference
    const handleImportGlobal = useCallback(async (agent: AgentItem) => {
        const newConfig = {
            ...wsConfig,
            global_refs: { ...wsConfig.global_refs, [agent.folderName]: { enabled: true } },
        };
        if (!await updateWsConfig(newConfig)) return;
        setShowImportPicker(false);
        toastRef.current.success(t('agentSettings.workspaceAgents.imported', { name: agent.name }));
    }, [wsConfig, updateWsConfig, t]);

    // Remove a global reference (doesn't delete the global agent)
    const handleRemoveGlobalRef = useCallback(async (folderName: string) => {
        const newRefs = { ...wsConfig.global_refs };
        delete newRefs[folderName];
        const newConfig = { ...wsConfig, global_refs: newRefs };
        if (!await updateWsConfig(newConfig)) return;
        toastRef.current.success(t('agentSettings.workspaceAgents.refRemoved'));
        setDeleteTarget(null);
    }, [wsConfig, updateWsConfig, t]);

    // Delete a local agent (file deletion)
    const handleDeleteLocal = useCallback(async (folderName: string) => {
        setDeleting(true);
        try {
            const agentDirParam = (agentDir) ? `&agentDir=${encodeURIComponent(agentDir)}` : '';
            const response = await api.delete<{ success: boolean; error?: string }>(
                `/api/agent/${encodeURIComponent(folderName)}?scope=project${agentDirParam}`
            );
            if (response.success) {
                // Also remove from workspace config
                const newLocal = { ...wsConfig.local };
                delete newLocal[folderName];
                const newConfig = { ...wsConfig, local: newLocal };
                setLocalAgents(prev => prev.filter(a => a.folderName !== folderName));
                if (await updateWsConfig(newConfig)) toastRef.current.success(t('agentSettings.common.deleteSuccess'));
            } else {
                toastRef.current.error(response.error || t('agentSettings.common.deleteFailed'));
            }
        } catch {
            toastRef.current.error(t('agentSettings.common.deleteFailed'));
        } finally {
            setDeleting(false);
            setDeleteTarget(null);
        }
    }, [api, agentDir, wsConfig, updateWsConfig, t]);

    const globalRefAgents = allGlobalAgents.filter(a => Object.hasOwn(wsConfig.global_refs, a.folderName));
    const availableForImport = allGlobalAgents.filter(a => !Object.hasOwn(wsConfig.global_refs, a.folderName));

    if (loadState === 'initial') {
        return <>
            <div className="flex h-48 items-center justify-center">
                <LoaderIcon className="size-6 animate-spin text-[var(--ink-muted)]" />
            </div>
        </>;
    }

    const rows = [
        ...localAgents.map(agent => ({ agent, source: 'local' as const })),
        ...globalRefAgents.map(agent => ({ agent, source: 'global' as const })),
    ];
    const enabled = rows.filter(({ agent, source }) => isEnabled(agent.folderName, source)).length;
    return (
        <div aria-busy={busy}>
            <CapabilitySectionTitle title={t('agentSettings.panel.capabilities.agent')}
                count={t('agentSettings.skillCommandList.enabledCount', { enabled, total: rows.length })}
                createLabel={t('agentSettings.panel.newAgent')} onCreate={handleCreateAgent} />
            {rows.length === 0 && availableForImport.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--line)] bg-[var(--paper-inset)]/30 py-8 text-center">
                    <HelperIcon className="mx-auto h-10 w-10 text-[var(--ink-muted)]/30" />
                    <p className="mt-2 text-sm text-[var(--ink-muted)]">{t('agentSettings.workspaceAgents.emptyTitle')}</p>
                    <p className="mt-1 text-xs text-[var(--ink-muted)]">
                        {t('agentSettings.workspaceAgents.emptyDescription')}
                    </p>
                </div>
            ) : (
                <>
                    {rows.length > 0 && <div className={capabilityRows}>
                        {rows.map(({ agent, source }) => {
                            const local = source === 'local';
                            const RemoveIcon = local ? TrashIcon : XIcon;
                            const active = isEnabled(agent.folderName, source);
                            return (
                                <CapabilityRow key={source + ':' + agent.folderName} name={agent.name} description={agent.description}
                                    meta={t(local ? 'agentSettings.capabilities.scopeProject' : 'agentSettings.capabilities.scopeUser')}
                                    busy={busy} enabled={active}
                                    onToggle={() => handleToggle(agent.folderName, source, active)}
                                    onOpen={() => onSelectAgent(agent.folderName, local ? 'project' : 'user')}
                                    action={<button type="button" disabled={busy}
                                        title={t(local ? 'agentSettings.common.delete' : 'agentSettings.workspaceAgents.removeRef')}
                                        onClick={() => setDeleteTarget({ name: agent.folderName, type: local ? 'local' : 'global_ref' })}
                                        className="relative shrink-0 rounded-md p-1 text-[var(--ink-muted)] opacity-0 hover:bg-[var(--hover-bg)] group-hover:opacity-100 group-focus-within:opacity-100">
                                        <RemoveIcon className="size-3.5" />
                                    </button>} />
                            );
                        })}
                    </div>}
                    {/* Import Global Agent Section */}
                    {availableForImport.length > 0 && (
                        <div className="mt-4">
                            <div className="flex items-center justify-between mb-2">
                                <h4 className="text-sm font-medium text-[var(--ink-muted)]">{t('agentSettings.workspaceAgents.importGlobalTitle')}</h4>
                                <button
                                    onClick={() => setShowImportPicker(!showImportPicker)}
                                    className="flex items-center gap-1 rounded-lg border border-[var(--line)] px-2.5 py-1 text-xs text-[var(--ink-muted)] hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
                                >
                                    <LinkIcon className="h-3 w-3" />
                                    {showImportPicker ? t('agentSettings.workspaceAgents.collapse') : t('agentSettings.workspaceAgents.import')}
                                </button>
                            </div>
                            {showImportPicker && (
                                <div className="space-y-1.5 rounded-lg border border-dashed border-[var(--line)] bg-[var(--paper-inset)]/30 p-3">
                                    {availableForImport.map(agent => (
                                        <div key={agent.folderName} className="flex items-center justify-between rounded-md px-3 py-2 hover:bg-[var(--paper-elevated)]">
                                            <div className="min-w-0 flex-1">
                                                <span className="text-sm text-[var(--ink)]">{agent.name}</span>
                                                {agent.description && (
                                                    <p className="truncate text-xs text-[var(--ink-muted)]">{agent.description}</p>
                                                )}
                                            </div>
                                            <button
                                                disabled={busy}
                                                onClick={() => handleImportGlobal(agent)}
                                                className="ml-2 shrink-0 rounded-md bg-[var(--button-primary-bg)] px-2 py-1 text-xs font-medium text-[var(--button-primary-text)] hover:bg-[var(--button-primary-bg-hover)]"
                                            >
                                                {t('agentSettings.workspaceAgents.importAction')}
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                    )}
                </>
            )}

            {/* Delete/Remove Confirmation */}
            {deleteTarget && (
                <ConfirmDialog
                    title={deleteTarget.type === 'local' ? t('agentSettings.workspaceAgents.deleteLocalTitle') : t('agentSettings.workspaceAgents.removeRefTitle')}
                    message={
                        deleteTarget.type === 'local'
                            ? t('agentSettings.workspaceAgents.deleteLocalMessage', { name: deleteTarget.name })
                            : t('agentSettings.workspaceAgents.removeRefMessage', { name: deleteTarget.name })
                    }
                    confirmText={deleteTarget.type === 'local' ? t('agentSettings.common.delete') : t('agentSettings.workspaceAgents.remove')}
                    cancelText={t('agentSettings.common.cancel')}
                    confirmVariant="danger"
                    onConfirm={() => {
                        if (deleteTarget.type === 'local') {
                            handleDeleteLocal(deleteTarget.name);
                        } else {
                            handleRemoveGlobalRef(deleteTarget.name);
                        }
                    }}
                    onCancel={() => setDeleteTarget(null)}
                    loading={busy}
                />
            )}
        </div>
    );
}
