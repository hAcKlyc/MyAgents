/**
 * GlobalAgentsPanel - User-level Sub-Agent management for Settings page
 * Follows the same pattern as GlobalSkillsPanel
 */
import {
  HelperIcon,
  LoaderIcon,
} from '@/components/icons';
import { useCallback, useEffect, useState, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { capabilityRows, CapabilitySectionTitle } from './CapabilityList';

import { track } from '@/analytics';
import { apiGetJson, apiPostJson } from '@/api/apiFetch';
import { useToast } from '@/components/Toast';
import { AgentCard } from './AgentCards';
import type { AgentItem } from '../../shared/agentTypes';
import OverlayBackdrop from '@/components/OverlayBackdrop';

export default function GlobalAgentsPanel({ onOpen, revision }: {
    onOpen: (kind: 'agent', name: string, isNew?: boolean) => void;
    revision: number;
}) {
    const { t } = useTranslation('settings');
    const toast = useToast();
    const toastRef = useRef(toast);
    toastRef.current = toast;

    const [loading, setLoading] = useState(true);
    const [agents, setAgents] = useState<AgentItem[]>([]);
    const [refreshKey, setRefreshKey] = useState(0);


    const [canSyncFromClaude, setCanSyncFromClaude] = useState(false);
    const [syncableCount, setSyncableCount] = useState(0);
    const [syncConflicts, setSyncConflicts] = useState<string[]>([]);
    const [showSyncConflictDialog, setShowSyncConflictDialog] = useState(false);

    const isMountedRef = useRef(true);
    useEffect(() => {
        isMountedRef.current = true;
        return () => { isMountedRef.current = false; };
    }, []);

    const loadData = useCallback(async () => {
        setLoading(true);
        try {
            const [agentsRes, syncCheckRes] = await Promise.all([
                apiGetJson<{ success: boolean; agents: AgentItem[] }>('/api/agents?scope=user'),
                apiGetJson<{ canSync: boolean; count: number; folders: string[]; conflictFolders?: string[] }>('/api/agent/sync-check')
            ]);

            if (!isMountedRef.current) return;

            if (agentsRes.success) setAgents(agentsRes.agents);
            setCanSyncFromClaude(syncCheckRes?.canSync ?? false);
            setSyncableCount(syncCheckRes?.count ?? 0);
            setSyncConflicts(syncCheckRes?.conflictFolders ?? []);
        } catch {
            if (!isMountedRef.current) return;
            toastRef.current.error(t('agentSettings.common.loadFailed'));
        } finally {
            if (isMountedRef.current) setLoading(false);
        }
    }, [t]);

    useEffect(() => {
        loadData();
    }, [loadData, refreshKey, revision]);

    const handleQuickCreateAgent = useCallback(async (tempName: string) => {
        try {
            const response = await apiPostJson<{ success: boolean; error?: string; folderName?: string }>('/api/agent/create', {
                name: tempName,
                scope: 'user',
                description: ''
            });
            if (response.success) {
                track('agent_add', { scope: 'user' });
                onOpen('agent', response.folderName || tempName, true);
                setRefreshKey(k => k + 1);
            } else {
                toastRef.current.error(response.error || t('agentSettings.common.createFailed'));
            }
        } catch {
            toastRef.current.error(t('agentSettings.common.createFailed'));
        }
    }, [onOpen, t]);

    const doSync = useCallback(async (mode: 'skip' | 'overwrite') => {
        try {
            const response = await apiPostJson<{
                success: boolean;
                synced: number;
                failed: number;
                skipped: number;
                overwritten: number;
                errors?: string[];
            }>('/api/agent/sync-from-claude', { mode });

            if (response.success) {
                const parts: string[] = [];
                if (response.synced > 0) parts.push(t('agentSettings.globalAgents.syncAdded', { count: response.synced }));
                if (response.overwritten > 0) parts.push(t('agentSettings.globalAgents.syncOverwritten', { count: response.overwritten }));
                if (response.skipped > 0) parts.push(t('agentSettings.globalAgents.syncSkipped', { count: response.skipped }));
                if (response.failed > 0) parts.push(t('agentSettings.globalAgents.syncFailedCount', { count: response.failed }));

                if (response.failed > 0) {
                    toastRef.current.warning(parts.join(t('agentSettings.globalAgents.syncSeparator')));
                } else if (parts.length > 0) {
                    toastRef.current.success(parts.join(t('agentSettings.globalAgents.syncSeparator')));
                } else {
                    toastRef.current.info(t('agentSettings.globalAgents.noSyncableAgents'));
                }
                setRefreshKey(k => k + 1);
            } else {
                toastRef.current.error(t('agentSettings.globalAgents.syncFailed'));
            }
        } catch {
            toastRef.current.error(t('agentSettings.globalAgents.syncFailed'));
        }
        setShowSyncConflictDialog(false);
    }, [t]);

    const handleSyncFromClaude = useCallback(async () => {
        if (syncConflicts.length > 0) {
            // Has conflicts - show dialog to let user choose
            setShowSyncConflictDialog(true);
        } else {
            // No conflicts - just sync directly
            await doSync('skip');
        }
    }, [syncConflicts, doSync]);

    if (loading && !agents.length) {
        return (
            <div className="flex h-64 items-center justify-center">
                <LoaderIcon className="h-8 w-8 animate-spin text-[var(--ink-muted)]" />
            </div>
        );
    }

    // List View
    return (
        <div className="space-y-8">
            {/* Agents Section */}
            <div>
                <CapabilitySectionTitle title={t('agentSettings.panel.capabilities.agent')} count={agents.length}
                    createLabel={t('agentSettings.panel.newAgent')} onCreate={() => handleQuickCreateAgent(`new-agent-${Date.now()}`)}>
                    {canSyncFromClaude && (
                        <button
                            onClick={handleSyncFromClaude}
                            className="flex items-center gap-1 rounded-lg border border-[var(--line)] px-3 py-1.5 text-sm text-[var(--ink-muted)] hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
                        >
                            {t('agentSettings.globalAgents.syncFromClaude', { count: syncableCount })}
                        </button>
                    )}
                </CapabilitySectionTitle>
                {agents.length > 0 ? (
                    <div className={capabilityRows}>
                        {agents.map(agent => (
                            <AgentCard
                                key={agent.folderName}
                                agent={agent}
                                onClick={() => onOpen('agent', agent.folderName)}
                            />
                        ))}
                    </div>
                ) : (
                    <div className="rounded-xl border border-dashed border-[var(--line)] bg-[var(--paper-inset)]/30 py-8 text-center">
                        <HelperIcon className="mx-auto h-10 w-10 text-[var(--ink-muted)]/30" />
                        <p className="mt-2 text-sm text-[var(--ink-muted)]">{t('agentSettings.globalAgents.emptyTitle')}</p>
                        <p className="mt-1 text-xs text-[var(--ink-muted)]">
                            {t('agentSettings.globalAgents.emptyDescription')}
                        </p>
                    </div>
                )}
            </div>

            {/* Sync conflict dialog */}
            {showSyncConflictDialog && (
                <OverlayBackdrop portal className="z-[100]">
                    <div className="w-[420px] rounded-xl border border-[var(--line)] bg-[var(--paper)] p-6 shadow-xl">
                        <h3 className="text-base font-semibold text-[var(--ink)]">{t('agentSettings.globalAgents.conflictTitle')}</h3>
                        <p className="mt-2 text-sm text-[var(--ink-muted)]">
                            {t('agentSettings.globalAgents.conflictMessage', { count: syncConflicts.length })}
                        </p>
                        <div className="mt-3 max-h-32 overflow-y-auto rounded-lg bg-[var(--paper-inset)] p-2">
                            {syncConflicts.map(name => (
                                <div key={name} className="px-2 py-1 text-xs text-[var(--ink-muted)]">{name}</div>
                            ))}
                        </div>
                        <div className="mt-4 flex justify-end gap-2">
                            <button
                                onClick={() => setShowSyncConflictDialog(false)}
                                className="rounded-lg border border-[var(--line)] px-3 py-1.5 text-sm text-[var(--ink-muted)] hover:bg-[var(--paper-inset)]"
                            >
                                {t('agentSettings.common.cancel')}
                            </button>
                            <button
                                onClick={() => doSync('skip')}
                                className="rounded-lg border border-[var(--line)] px-3 py-1.5 text-sm text-[var(--ink)] hover:bg-[var(--paper-inset)]"
                            >
                                {t('agentSettings.globalAgents.skipExisting')}
                            </button>
                            <button
                                onClick={() => doSync('overwrite')}
                                className="rounded-lg bg-[var(--button-primary-bg)] px-3 py-1.5 text-sm font-medium text-[var(--button-primary-text)] hover:bg-[var(--button-primary-bg-hover)]"
                            >
                                {t('agentSettings.globalAgents.overwriteAll')}
                            </button>
                        </div>
                    </div>
                </OverlayBackdrop>
            )}

            <p className="text-center text-xs text-[var(--ink-muted)]">
                {t('agentSettings.globalAgents.storageHint')}
            </p>
        </div>
    );
}
