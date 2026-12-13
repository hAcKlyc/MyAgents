/**
 * GlobalSkillsPanel - User-level Skills & Commands management for Settings page
 * Refactored to reuse SkillDetailPanel and CommandDetailPanel for consistent UX
 */
import {
  LoaderIcon,
} from '@/components/icons';
import { useCallback, useEffect, useState, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import ConfirmDialog from './ConfirmDialog';

import { apiGetJson, apiPostJson } from '@/api/apiFetch';
import { useToast } from '@/components/Toast';
import { CreateDialog, NewSkillChooser, InstallFromUrlDialog, type InstallFromUrlResponse } from './SkillDialogs';
import { CapabilityList } from './CapabilityList';
import { SkillIntegrityIssuesPanel } from './SkillsCommandsList';
import type { SkillItem, CommandItem, SkillsListResponse } from '../../shared/skillsTypes';
import type { SkillIntegrityIssue } from '../../shared/skillIntegrity';
import { CUSTOM_EVENTS } from '../../shared/constants';

export default function GlobalSkillsPanel({ onOpen, revision }: {
    onOpen: (kind: 'skill' | 'command', name: string, isNew?: boolean) => void;
    revision: number;
}) {
    const { t } = useTranslation('settings');
    const toast = useToast();
    // Stabilize toast reference to avoid unnecessary effect re-runs
    const toastRef = useRef(toast);
    toastRef.current = toast;
    const tRef = useRef(t);
    tRef.current = t;

    const [loading, setLoading] = useState(true);
    const [skills, setSkills] = useState<SkillItem[]>([]);
    const [commands, setCommands] = useState<CommandItem[]>([]);
    const [integrityIssues, setIntegrityIssues] = useState<SkillIntegrityIssue[]>([]);
    const [refreshKey, setRefreshKey] = useState(0);


    // Dialog states
    const [showNewSkillDialog, setShowNewSkillDialog] = useState(false);
    const [showInstallFromUrlDialog, setShowInstallFromUrlDialog] = useState(false);
    const [showNewCommandDialog, setShowNewCommandDialog] = useState(false);
    const [newItemName, setNewItemName] = useState('');
    const [newItemDescription, setNewItemDescription] = useState('');
    const [creating, setCreating] = useState(false);

    // Sync from Claude Code state
    const [canSyncFromClaude, setCanSyncFromClaude] = useState(false);
    const [syncableCount, setSyncableCount] = useState(0);
    const [syncableFolders, setSyncableFolders] = useState<string[]>([]);

    // Track mounted state to prevent setState after unmount
    const isMountedRef = useRef(true);
    useEffect(() => {
        isMountedRef.current = true;
        return () => { isMountedRef.current = false; };
    }, []);

    const loadData = useCallback(async () => {
        setLoading(true);
        try {
            const [skillsRes, commandsRes, syncCheckRes] = await Promise.all([
                apiGetJson<SkillsListResponse>('/api/skills?scope=user'),
                apiGetJson<{ success: boolean; commands: CommandItem[] }>('/api/command-items?scope=user'),
                apiGetJson<{ canSync: boolean; count: number; folders: string[] }>('/api/skill/sync-check')
            ]);

            // Guard against setState after unmount
            if (!isMountedRef.current) return;

            if (skillsRes.success) {
                setSkills(skillsRes.skills);
                setIntegrityIssues(skillsRes.integrityIssues ?? []);
            }
            if (commandsRes.success) setCommands(commandsRes.commands);

            // Update sync state (with defensive checks for API errors)
            setCanSyncFromClaude(syncCheckRes?.canSync ?? false);
            setSyncableCount(syncCheckRes?.count ?? 0);
            setSyncableFolders(syncCheckRes?.folders ?? []);
        } catch {
            if (!isMountedRef.current) return;
            toastRef.current.error(tRef.current('agentSettings.common.loadFailed'));
        } finally {
            if (isMountedRef.current) setLoading(false);
        }
    }, []);

    useEffect(() => {
        loadData();
    }, [loadData, refreshKey, revision]);

    const handleQuickCreateSkill = useCallback(async (tempName: string) => {
        try {
            const response = await apiPostJson<{ success: boolean; error?: string; folderName?: string }>('/api/skill/create', {
                name: tempName,
                scope: 'user',
                description: ''
            });
            if (response.success) {
                // 使用返回的 folderName（sanitized）而非 tempName
                onOpen('skill', response.folderName || tempName, true);
                setRefreshKey(k => k + 1);
                window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
            } else {
                toastRef.current.error(response.error || tRef.current('agentSettings.common.createFailed'));
            }
        } catch {
            toastRef.current.error(tRef.current('agentSettings.common.createFailed'));
        }
    }, [onOpen]);

    // 从 Claude Code 同步技能
    const handleSyncFromClaude = useCallback(async () => {
        try {
            const response = await apiPostJson<{
                success: boolean;
                synced: number;
                failed: number;
                errors?: string[];
                error?: string;
            }>('/api/skill/sync-from-claude', { expectedFolders: syncableFolders, folders: syncableFolders });

            if (response.success) {
                if (response.failed > 0) {
                    toastRef.current.warning(tRef.current('agentSettings.skillCommandList.syncPartial', { synced: response.synced, failed: response.failed }));
                } else if (response.synced > 0) {
                    toastRef.current.success(tRef.current('agentSettings.skillCommandList.syncSuccess', { count: response.synced }));
                } else {
                    toastRef.current.info(tRef.current('agentSettings.skillCommandList.noSyncableSkills'));
                }
                setShowNewSkillDialog(false);
                setRefreshKey(k => k + 1);
                if (response.synced > 0) {
                    window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
                }
            } else if (response.synced > 0) {
                toastRef.current.warning(tRef.current('agentSettings.skillCommandList.syncPartial', { synced: response.synced, failed: response.failed }));
                setShowNewSkillDialog(false);
                setRefreshKey(k => k + 1);
                window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
            } else {
                toastRef.current.error(response.error || tRef.current('agentSettings.skillCommandList.syncFailed'));
            }
        } catch {
            toastRef.current.error(tRef.current('agentSettings.skillCommandList.syncFailed'));
        }
    }, [syncableFolders]);

    // 上传技能文件
    const handleUploadSkill = useCallback(async (file: File) => {
        try {
            const reader = new FileReader();
            reader.onload = async () => {
                const base64Content = (reader.result as string).split(',')[1];
                try {
                    const response = await apiPostJson<{
                        success: boolean;
                        folderName?: string;
                        message?: string;
                        error?: string;
                    }>('/api/skill/upload', {
                        filename: file.name,
                        content: base64Content,
                        scope: 'user'
                    });

                    if (response.success) {
                        toastRef.current.success(response.folderName
                            ? tRef.current('agentSettings.skillCommandList.skillImportSuccessNamed', { name: response.folderName })
                            : tRef.current('agentSettings.skillCommandList.skillImportSuccess'));
                        setShowNewSkillDialog(false);
                        setRefreshKey(k => k + 1);
                        window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
                        if (response.folderName) {
                            onOpen('skill', response.folderName);
                        }
                    } else {
                        toastRef.current.error(response.error || tRef.current('agentSettings.common.importFailed'));
                    }
                } catch (err) {
                    toastRef.current.error(err instanceof Error ? err.message : tRef.current('agentSettings.common.importFailed'));
                }
            };
            reader.onerror = () => toastRef.current.error(tRef.current('agentSettings.common.readFileFailed'));
            reader.readAsDataURL(file);
        } catch (err) {
            toastRef.current.error(err instanceof Error ? err.message : tRef.current('agentSettings.common.uploadFailed'));
        }
    }, [onOpen]);

    // 从 URL 安装 skill — probe + optional confirm，内部无状态，由 Dialog 负责两次请求
    const handleInstallFromUrl = useCallback(
        async (
            url: string,
            confirmedSelection?: { pluginName?: string; folderNames?: string[]; overwrite?: string[] },
        ): Promise<InstallFromUrlResponse> => {
            return apiPostJson<InstallFromUrlResponse>('/api/skill/install-from-url', {
                url,
                scope: 'user',
                confirmedSelection,
            });
        },
        [],
    );

    // 导入文件夹
    const handleImportFolder = useCallback(async (folderPath: string) => {
        try {
            const response = await apiPostJson<{
                success: boolean;
                folderName?: string;
                message?: string;
                error?: string;
            }>('/api/skill/import-folder', {
                folderPath,
                scope: 'user'
            });

            if (response.success) {
                toastRef.current.success(response.folderName
                    ? tRef.current('agentSettings.skillCommandList.skillImportSuccessNamed', { name: response.folderName })
                    : tRef.current('agentSettings.skillCommandList.skillImportSuccess'));
                setShowNewSkillDialog(false);
                setRefreshKey(k => k + 1);
                window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
                if (response.folderName) {
                    onOpen('skill', response.folderName);
                }
            } else {
                toastRef.current.error(response.error || tRef.current('agentSettings.common.importFailed'));
            }
        } catch (err) {
            toastRef.current.error(err instanceof Error ? err.message : tRef.current('agentSettings.common.importFailed'));
        }
    }, [onOpen]);

    const handleCreateCommand = useCallback(async () => {
        if (!newItemName.trim()) return;
        setCreating(true);
        try {
            const response = await apiPostJson<{ success: boolean; error?: string }>('/api/command-item/create', {
                name: newItemName.trim(),
                scope: 'user',
                description: newItemDescription.trim() || undefined
            });
            if (response.success) {
                toastRef.current.success(tRef.current('agentSettings.skillCommandList.commandCreateSuccess'));
                setShowNewCommandDialog(false);
                setNewItemName('');
                setNewItemDescription('');
                setRefreshKey(k => k + 1);
                window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
            } else {
                toastRef.current.error(response.error || tRef.current('agentSettings.common.createFailed'));
            }
        } catch {
            toastRef.current.error(tRef.current('agentSettings.common.createFailed'));
        } finally {
            setCreating(false);
        }
    }, [newItemName, newItemDescription]);

    const [disableTarget, setDisableTarget] = useState<SkillItem | null>(null);

    // Toggle skill enable/disable state
    const handleToggleEnabled = useCallback(async (folderName: string, enabled: boolean) => {
        try {
            const res = await apiPostJson<{ success: boolean; error?: string }>('/api/skill/toggle-enable', { folderName, enabled });
            if (res.success) {
                // Update local state for responsive UI
                setSkills(prev => prev.map(s =>
                    s.folderName === folderName ? { ...s, enabled } : s
                ));
                window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
            } else {
                toastRef.current.error(res.error || tRef.current('agentSettings.common.operationFailed'));
            }
        } catch {
            toastRef.current.error(tRef.current('agentSettings.common.operationFailed'));
        }
    }, []);

    if (loading && !skills.length && !commands.length) {
        return (
            <div className="flex h-64 items-center justify-center">
                <LoaderIcon className="h-8 w-8 animate-spin text-[var(--ink-muted)]" />
            </div>
        );
    }

    // List View
    return (
        <div className="space-y-8">
            <CapabilityList workspace={false} skills={skills} commands={commands}
                issues={<SkillIntegrityIssuesPanel issues={integrityIssues} />}
                newSkill={() => setShowNewSkillDialog(true)} newCommand={() => setShowNewCommandDialog(true)}
                openSkill={skill => onOpen('skill', skill.folderName)}
                openCommand={cmd => onOpen('command', cmd.fileName)}
                toggleSkill={(skill, enabled) => {
                    if (enabled) void handleToggleEnabled(skill.folderName, true);
                    else setDisableTarget(skill);
                }} />
            {disableTarget && <ConfirmDialog title={t('capabilities.disableTitle')}
                message={t('capabilities.disableNotice', { name: disableTarget.name })}
                confirmText={t('capabilities.disable')} onCancel={() => setDisableTarget(null)}
                onConfirm={() => {
                    void handleToggleEnabled(disableTarget.folderName, false);
                    setDisableTarget(null);
                }} />}

            {/* Dialogs */}
            {showNewSkillDialog && (
                <NewSkillChooser
                    onWriteSkill={() => {
                        setShowNewSkillDialog(false);
                        const tempName = `new-skill-${Date.now()}`;
                        handleQuickCreateSkill(tempName);
                    }}
                    onUploadSkill={handleUploadSkill}
                    onImportFolder={handleImportFolder}
                    onInstallFromUrl={() => {
                        setShowNewSkillDialog(false);
                        setShowInstallFromUrlDialog(true);
                    }}
                    onCancel={() => setShowNewSkillDialog(false)}
                    syncConfig={canSyncFromClaude ? {
                        onSync: handleSyncFromClaude,
                        canSync: canSyncFromClaude,
                        syncableCount: syncableCount,
                        syncableFolders
                    } : undefined}
                />
            )}
            {showInstallFromUrlDialog && (
                <InstallFromUrlDialog
                    onInstall={handleInstallFromUrl}
                    onCancel={() => setShowInstallFromUrlDialog(false)}
                    onInstalled={(folderNames) => {
                        setShowInstallFromUrlDialog(false);
                        setRefreshKey(k => k + 1);
                        window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
                        if (folderNames.length === 1) {
                            toastRef.current.success(tRef.current('agentSettings.skillCommandList.installedSingle', { name: folderNames[0] }));
                            onOpen('skill', folderNames[0]);
                        } else {
                            toastRef.current.success(tRef.current('agentSettings.skillCommandList.installedMultiple', { count: folderNames.length }));
                        }
                    }}
                />
            )}
            {showNewCommandDialog && (
                <CreateDialog
                    title={t('agentSettings.skillCommandList.newCommandTitle')}
                    name={newItemName}
                    description={newItemDescription}
                    onNameChange={setNewItemName}
                    onDescriptionChange={setNewItemDescription}
                    onConfirm={handleCreateCommand}
                    onCancel={() => { setShowNewCommandDialog(false); setNewItemName(''); setNewItemDescription(''); }}
                    loading={creating}
                />
            )}

            <p className="text-center text-xs text-[var(--ink-muted)]">
                {t('agentSettings.skillCommandList.userStorageHint')}
            </p>
        </div>
    );
}
