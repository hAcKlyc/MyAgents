/**
 * SkillsCommandsList - Component for displaying Skills and Commands list
 *
 * Uses Tab-scoped API when in Tab context (WorkspaceConfigPanel),
 * falls back to global API when not in Tab context (GlobalSkillsPanel in Settings).
 */
import {
  FolderOpenIcon,
  LoaderIcon,
  ShieldAlertIcon,
} from '@/components/icons';
import { useCallback, useEffect, useState, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { CapabilityList } from './CapabilityList';

import { apiGetJson as globalApiGet, apiPostJson as globalApiPost } from '@/api/apiFetch';
import { useTabApiOptional } from '@/context/TabContext';
import { useToast } from '@/components/Toast';
import { CreateDialog, NewSkillChooser, InstallFromUrlDialog, type InstallFromUrlResponse } from './SkillDialogs';
import type { SkillItem, CommandItem, SkillsListResponse } from '../../shared/skillsTypes';
import type { SkillIntegrityIssue } from '../../shared/skillIntegrity';
import { CUSTOM_EVENTS } from '../../shared/constants';

interface SkillsCommandsListProps {
    header?: React.ReactNode;
    scope: 'user' | 'project';
    agentDir?: string;
    onSelectSkill: (name: string, scope: 'user' | 'project', isNewSkill?: boolean) => void;
    onSelectCommand: (name: string, scope: 'user' | 'project') => void;
    refreshKey?: number;
}

export default function SkillsCommandsList({
    header,
    scope,
    agentDir,
    onSelectSkill,
    onSelectCommand,
    refreshKey = 0,
}: SkillsCommandsListProps) {
    const { t } = useTranslation('settings');
    const toast = useToast();
    // Stabilize toast reference to avoid unnecessary effect re-runs
    const toastRef = useRef(toast);
    toastRef.current = toast;
    const tRef = useRef(t);
    tRef.current = t;

    // Use Tab-scoped API when available (in project workspace context)
    // Fall back to global API when not in Tab context (Settings page)
    const tabState = useTabApiOptional();

    // Create stable API functions - only depend on the specific functions, not the whole tabState
    // This prevents re-creating the api object when unrelated tabState properties change
    const apiGet = tabState?.apiGet;
    const apiPost = tabState?.apiPost;

    const api = useMemo(() => {
        if (apiGet && apiPost) {
            return { get: apiGet, post: apiPost };
        }
        return { get: globalApiGet, post: globalApiPost };
    }, [apiGet, apiPost]);

    // Track if we're in tab context (stable boolean that won't change)
    const isInTabContext = !!tabState;
    const [loadState, setLoadState] = useState<'initial' | 'refreshing' | 'ready'>('initial');
    const loadRequests = useRef({ id: 0 });
    const refreshing = loadState === 'refreshing';
    const [skills, setSkills] = useState<SkillItem[]>([]);
    const [commands, setCommands] = useState<CommandItem[]>([]);
    const [integrityIssues, setIntegrityIssues] = useState<SkillIntegrityIssue[]>([]);
    const [savingCapabilityIds, setSavingCapabilityIds] = useState<Set<string>>(() => new Set());
    const [showNewSkillDialog, setShowNewSkillDialog] = useState(false);
    const [showInstallFromUrlDialog, setShowInstallFromUrlDialog] = useState(false);
    const [showNewCommandDialog, setShowNewCommandDialog] = useState(false);
    const [newItemName, setNewItemName] = useState('');
    const [newItemDescription, setNewItemDescription] = useState('');
    const [creating, setCreating] = useState(false);
    // Build endpoint with optional agentDir (same pattern as SystemPromptsPanel)
    const buildEndpoint = useCallback((path: string) => {
        if (isInTabContext) return path;
        if (!agentDir) return path;
        const sep = path.includes('?') ? '&' : '?';
        return `${path}${sep}agentDir=${encodeURIComponent(agentDir)}`;
    }, [isInTabContext, agentDir]);

    // Project scope is the effective project view: local plus global
    // candidates after winner resolution and persisted overrides.
    const loadData = useCallback(async () => {
        const requests = loadRequests.current;
        const requestId = ++requests.id;
        setLoadState(state => state === 'initial' ? state : 'refreshing');
        try {
            if (scope === 'project') {
                const response = await api.get<{
                    success: boolean;
                    skills: SkillItem[];
                    commands: CommandItem[];
                    integrityIssues?: SkillIntegrityIssue[];
                }>(buildEndpoint('/api/project-capabilities'));
                if (requestId !== requests.id) return;
                if (response.success) {
                    setSkills(response.skills);
                    setCommands(response.commands);
                    setIntegrityIssues(response.integrityIssues ?? []);
                }
            } else {
                const [skillsRes, commandsRes] = await Promise.all([
                    api.get<SkillsListResponse>(buildEndpoint(`/api/skills?scope=${scope}`)),
                    api.get<{ success: boolean; commands: CommandItem[] }>(buildEndpoint(`/api/command-items?scope=${scope}`)),
                ]);
                if (requestId !== requests.id) return;
                if (skillsRes.success) {
                    setSkills(skillsRes.skills);
                    setIntegrityIssues(skillsRes.integrityIssues ?? []);
                }
                if (commandsRes.success) setCommands(commandsRes.commands);
            }
        } catch {
            if (requestId === requests.id) toastRef.current.error(tRef.current('agentSettings.common.loadFailed'));
        } finally {
            if (requestId === requests.id) setLoadState('ready');
        }
    }, [scope, api, buildEndpoint]);

    const handleProjectCapabilityToggle = useCallback(async (capabilityId: string, enabled: boolean) => {
        if (scope !== 'project' || refreshing || savingCapabilityIds.size > 0) return;
        const previousSkills = skills;
        const previousCommands = commands;
        setSkills(current => current.map(item => item.capabilityId === capabilityId ? { ...item, enabled } : item));
        setCommands(current => current.map(item => item.capabilityId === capabilityId ? { ...item, enabled } : item));
        setSavingCapabilityIds(current => new Set(current).add(capabilityId));
        try {
            const response = await api.post<{
                success: boolean;
                error?: string;
                skills?: SkillItem[];
                commands?: CommandItem[];
                integrityIssues?: SkillIntegrityIssue[];
            }>('/api/project-capability/toggle', {
                capabilityId,
                enabled,
                ...(!isInTabContext && agentDir ? { agentDir } : {}),
            });
            if (!response.success || !response.skills || !response.commands) {
                throw new Error(response.error || tRef.current('agentSettings.common.saveFailed'));
            }
            setSkills(response.skills);
            setCommands(response.commands);
            setIntegrityIssues(response.integrityIssues ?? []);
            window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
        } catch (error) {
            // Roll back synchronously to the last authoritative response. A
            // best-effort refresh follows, but a second network failure must
            // never leave the optimistic value looking committed.
            setSkills(previousSkills);
            setCommands(previousCommands);
            void loadData();
            toastRef.current.error(error instanceof Error ? error.message : tRef.current('agentSettings.common.saveFailed'));
        } finally {
            setSavingCapabilityIds(current => {
                const next = new Set(current);
                next.delete(capabilityId);
                return next;
            });
        }
    }, [agentDir, api, commands, isInTabContext, loadData, refreshing, savingCapabilityIds.size, scope, skills]);

    useEffect(() => {
        const requests = loadRequests.current;
        loadData();
        return () => { requests.id++; };
    }, [loadData, refreshKey]);


    // 快速创建技能并立即进入编辑模式
    const handleQuickCreateSkill = useCallback(async (tempName: string) => {
        try {
            // When using Tab API, no need to pass agentDir (sidecar already has it)
            // When using global API, pass agentDir for project scope
            const payload = isInTabContext
                ? { name: tempName, scope, description: '' }
                : { name: tempName, scope, description: '', ...(scope === 'project' && agentDir ? { agentDir } : {}) };

            const response = await api.post<{ success: boolean; error?: string; folderName?: string }>('/api/skill/create', payload);
            if (response.success) {
                // 创建成功后直接进入详情页(编辑模式由详情页处理)
                // 使用返回的 folderName（sanitized）而非 tempName
                onSelectSkill(response.folderName || tempName, scope, true);
                loadData();
                window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
            } else {
                toastRef.current.error(response.error || tRef.current('agentSettings.common.createFailed'));
            }
        } catch {
            toastRef.current.error(tRef.current('agentSettings.common.createFailed'));
        }
    }, [scope, agentDir, loadData, onSelectSkill, api, isInTabContext]);

    // 上传技能文件
    const handleUploadSkill = useCallback(async (file: File) => {
        try {
            // 读取文件为 base64
            const reader = new FileReader();
            reader.onload = async () => {
                const base64Content = (reader.result as string).split(',')[1]; // 去除 data:xxx;base64, 前缀
                try {
                    const response = await api.post<{
                        success: boolean;
                        folderName?: string;
                        message?: string;
                        error?: string;
                    }>('/api/skill/upload', {
                        filename: file.name,
                        content: base64Content,
                        scope
                    });

                    if (response.success) {
                        toastRef.current.success(response.folderName
                            ? tRef.current('agentSettings.skillCommandList.skillImportSuccessNamed', { name: response.folderName })
                            : tRef.current('agentSettings.skillCommandList.skillImportSuccess'));
                        setShowNewSkillDialog(false);
                        loadData();
                        // 进入新创建的技能详情页
                        if (response.folderName) {
                            onSelectSkill(response.folderName, scope, true);
                        }
                        window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
                    } else {
                        toastRef.current.error(response.error || tRef.current('agentSettings.common.importFailed'));
                    }
                } catch (err) {
                    toastRef.current.error(err instanceof Error ? err.message : tRef.current('agentSettings.common.importFailed'));
                }
            };
            reader.onerror = () => {
                toastRef.current.error(tRef.current('agentSettings.common.readFileFailed'));
            };
            reader.readAsDataURL(file);
        } catch (err) {
            toastRef.current.error(err instanceof Error ? err.message : tRef.current('agentSettings.common.uploadFailed'));
        }
    }, [scope, loadData, onSelectSkill, api]);

    // 从 URL 安装 skill — 走 Tab-scoped API，scope 来自 props，
    // 所以工作区入口会装到 <workspace>/.claude/skills/ 而不是全局 ~/.myagents/skills/
    const handleInstallFromUrl = useCallback(
        async (
            url: string,
            confirmedSelection?: { pluginName?: string; folderNames?: string[]; overwrite?: string[] },
        ): Promise<InstallFromUrlResponse> => {
            return api.post<InstallFromUrlResponse>('/api/skill/install-from-url', {
                url,
                scope,
                confirmedSelection,
            });
        },
        [api, scope],
    );

    // 导入文件夹
    const handleImportFolder = useCallback(async (folderPath: string) => {
        try {
            const response = await api.post<{
                success: boolean;
                folderName?: string;
                message?: string;
                error?: string;
            }>('/api/skill/import-folder', {
                folderPath,
                scope
            });

            if (response.success) {
                toastRef.current.success(response.folderName
                    ? tRef.current('agentSettings.skillCommandList.skillImportSuccessNamed', { name: response.folderName })
                    : tRef.current('agentSettings.skillCommandList.skillImportSuccess'));
                setShowNewSkillDialog(false);
                loadData();
                // 进入新创建的技能详情页
                if (response.folderName) {
                    onSelectSkill(response.folderName, scope, true);
                }
                window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
            } else {
                toastRef.current.error(response.error || tRef.current('agentSettings.common.importFailed'));
            }
        } catch (err) {
            toastRef.current.error(err instanceof Error ? err.message : tRef.current('agentSettings.common.importFailed'));
        }
    }, [scope, loadData, onSelectSkill, api]);

    const handleCreateCommand = useCallback(async () => {
        if (!newItemName.trim()) return;
        setCreating(true);
        try {
            const response = await api.post<{ success: boolean; error?: string }>('/api/command-item/create', {
                name: newItemName.trim(),
                scope,
                description: newItemDescription.trim() || undefined
            });
            if (response.success) {
                toastRef.current.success(tRef.current('agentSettings.skillCommandList.commandCreateSuccess'));
                setShowNewCommandDialog(false);
                setNewItemName('');
                setNewItemDescription('');
                loadData();
                window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
            } else {
                toastRef.current.error(response.error || tRef.current('agentSettings.common.createFailed'));
            }
        } catch {
            toastRef.current.error(tRef.current('agentSettings.common.createFailed'));
        } finally {
            setCreating(false);
        }
    }, [newItemName, newItemDescription, scope, loadData, api]);

    if (loadState === 'initial') {
        return <>
            {header}
            <div className="flex h-48 items-center justify-center">
                <LoaderIcon className="size-6 animate-spin text-[var(--ink-muted)]" />
            </div>
        </>;
    }

    return (
        <div aria-busy={refreshing}>
            <CapabilityList header={header} workspace={scope === 'project'} skills={skills} commands={commands}
                issues={<SkillIntegrityIssuesPanel issues={integrityIssues} />}
                busy={refreshing || savingCapabilityIds.size > 0}
                newSkill={() => setShowNewSkillDialog(true)} newCommand={() => setShowNewCommandDialog(true)}
                openSkill={skill => onSelectSkill(skill.folderName, skill.scope)}
                openCommand={cmd => onSelectCommand(cmd.fileName, cmd.scope)}
                toggleSkill={scope === 'project' ? (skill, enabled) => {
                    if (skill.capabilityId) void handleProjectCapabilityToggle(skill.capabilityId, enabled);
                } : undefined}
                toggleCommand={scope === 'project' ? handleProjectCapabilityToggle : undefined} />

            {/* New Skill Dialog - Choice Mode */}
            {showNewSkillDialog && (
                <NewSkillChooser
                    onWriteSkill={() => {
                        // 直接进入编辑模式创建新技能
                        setShowNewSkillDialog(false);
                        // 创建临时技能并进入编辑模式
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
                />
            )}

            {/* Install from URL Dialog */}
            {showInstallFromUrlDialog && (
                <InstallFromUrlDialog
                    onInstall={handleInstallFromUrl}
                    onCancel={() => setShowInstallFromUrlDialog(false)}
                    onInstalled={(folderNames) => {
                        setShowInstallFromUrlDialog(false);
                        loadData();
                        if (folderNames.length === 1) {
                            toastRef.current.success(tRef.current('agentSettings.skillCommandList.installedSingle', { name: folderNames[0] }));
                            onSelectSkill(folderNames[0], scope, true);
                        } else {
                            toastRef.current.success(tRef.current('agentSettings.skillCommandList.installedMultiple', { count: folderNames.length }));
                        }
                        window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
                    }}
                />
            )}

            {/* New Command Dialog */}
            {showNewCommandDialog && (
                <CreateDialog
                    title={t('agentSettings.skillCommandList.newCommandTitle')}
                    name={newItemName}
                    description={newItemDescription}
                    onNameChange={setNewItemName}
                    onDescriptionChange={setNewItemDescription}
                    onConfirm={handleCreateCommand}
                    onCancel={() => {
                        setShowNewCommandDialog(false);
                        setNewItemName('');
                        setNewItemDescription('');
                    }}
                    loading={creating}
                />
            )}

        </div>
    );
}

export function SkillIntegrityIssuesPanel({ issues }: { issues: readonly SkillIntegrityIssue[] }) {
    const { t } = useTranslation('settings');
    const toast = useToast();
    if (issues.length === 0) return null;

    const reveal = async (path: string) => {
        try {
            const { invoke } = await import('@tauri-apps/api/core');
            await invoke('cmd_open_path_external', { fullPath: path, workspace: null });
        } catch {
            toast.error(t('agentSettings.skillCommandList.integrityRevealFailed'));
        }
    };

    return (
        <div className="mb-4 space-y-2" aria-label={t('agentSettings.skillCommandList.integrityTitle')}>
            {issues.map((issue) => {
                const blocked = issue.severity === 'blocked';
                return (
                    <div
                        key={`${issue.folderName}-${issue.reason}`}
                        className={`flex items-start gap-3 rounded-xl border px-3.5 py-3 ${blocked
                            ? 'border-red-500/25 bg-red-500/5'
                            : 'border-amber-500/25 bg-amber-500/5'}`}
                    >
                        <ShieldAlertIcon className={`mt-0.5 h-4 w-4 shrink-0 ${blocked ? 'text-red-500' : 'text-amber-500'}`} />
                        <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                                <span className="text-sm font-semibold text-[var(--ink)]">{issue.folderName}</span>
                                <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${blocked
                                    ? 'bg-red-500/10 text-red-600 dark:text-red-400'
                                    : 'bg-amber-500/10 text-amber-700 dark:text-amber-400'}`}
                                >
                                    {t(`agentSettings.skillCommandList.integrity${blocked ? 'Blocked' : 'Warning'}`)}
                                </span>
                            </div>
                            <p className="mt-1 text-xs leading-relaxed text-[var(--ink-muted)]">
                                {t(`agentSettings.skillCommandList.integrityReasons.${issue.reason}`)}
                            </p>
                        </div>
                        <button
                            type="button"
                            onClick={() => void reveal(issue.revealPath)}
                            className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                        >
                            <FolderOpenIcon className="h-3.5 w-3.5" />
                            {t('agentSettings.skillCommandList.integrityReveal')}
                        </button>
                    </div>
                );
            })}
        </div>
    );
}
