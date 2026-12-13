/**
 * CommandDetailPanel - Component for viewing and editing a Command
 * Supports preview/edit mode with save confirmation
 * UI structure matches SkillDetailPanel for consistency
 *
 * Uses Tab-scoped API when in Tab context (WorkspaceConfigPanel),
 * falls back to global API when not in Tab context (GlobalSkillsPanel).
 */
import {
  LoaderIcon,
} from '@/components/icons';
import { useCallback, useEffect, useState, useImperativeHandle, forwardRef, useRef, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { apiGetJson as globalApiGet, apiPutJson as globalApiPut, apiDelete as globalApiDelete, apiPostJson as globalApiPost } from '@/api/apiFetch';
import { useTabApiOptional } from '@/context/TabContext';
import { useWorkspaceFileService } from '@/hooks/useWorkspaceFileService';
import { useToast } from '@/components/Toast';
import ConfirmDialog from '@/components/ConfirmDialog';
import { CapabilityDocument, CapabilityHeader } from './CapabilityDocument';
import type { CommandFrontmatter, CommandDetail } from '../../shared/skillsTypes';

interface CommandDetailPanelProps {
    name: string;
    scope: 'user' | 'project';
    onBack: () => void;
    /** 保存成功回调，autoClose 为 true 时父组件应关闭详情视图 */
    onSaved: (autoClose?: boolean) => void;
    onDeleted: () => void;
    /** 项目目录，用于 scope='project' 时的文件操作 */
    agentDir?: string;
}

export interface CommandDetailPanelRef {
    isEditing: () => boolean;
}

const CommandDetailPanel = forwardRef<CommandDetailPanelRef, CommandDetailPanelProps>(
    function CommandDetailPanel({ name, scope, onBack: _onBack, onSaved, onDeleted, agentDir }, ref) {
        const { t } = useTranslation('settings');
        const toast = useToast();
        // Stabilize toast reference to avoid unnecessary effect re-runs
        const toastRef = useRef(toast);
        toastRef.current = toast;
        const tRef = useRef(t);
        tRef.current = t;

        // Use Tab-scoped API when available (in project workspace context)
        const tabState = useTabApiOptional();

        // Create stable API functions - only depend on the specific functions, not the whole tabState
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

        // Track if we're in tab context (stable boolean)
        const isInTabContext = !!tabState;
        const [loading, setLoading] = useState(true);
        const [saving, setSaving] = useState(false);
        const [command, setCommand] = useState<CommandDetail | null>(null);
        const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
        const [deleting, setDeleting] = useState(false);
        const [isEditing, setIsEditing] = useState(false);

        // Original values for comparison
        const [originalCommandName, setOriginalCommandName] = useState('');
        const [originalDescription, setOriginalDescription] = useState('');
        const [originalBody, setOriginalBody] = useState('');

        // Editable fields
        const [commandName, setCommandName] = useState('');
        const [description, setDescription] = useState('');
        const [body, setBody] = useState('');

        // Input refs for focus control
        const nameInputRef = useRef<HTMLInputElement>(null);
        const descriptionInputRef = useRef<HTMLTextAreaElement>(null);
        // Track which field should receive focus when entering edit mode
        const [focusField, setFocusField] = useState<'name' | 'description' | 'body' | null>(null);

        // Expose isEditing to parent
        useImperativeHandle(ref, () => ({
            isEditing: () => isEditing
        }), [isEditing]);

        // Load command data
        useEffect(() => {
            const loadCommand = async () => {
                setLoading(true);
                try {
                    // When using Tab API, no need to pass agentDir (sidecar already has it)
                    const agentDirParam = (!isInTabContext && scope === 'project' && agentDir) ? `&agentDir=${encodeURIComponent(agentDir)}` : '';
                    const response = await api.get<{ success: boolean; command: CommandDetail; error?: string }>(
                        `/api/command-item/${encodeURIComponent(name)}?scope=${scope}${agentDirParam}`
                    );
                    if (response.success && response.command) {
                        setCommand(response.command);
                        const cmdName = response.command.name || name;
                        const desc = response.command.frontmatter.description || '';
                        const bd = response.command.body || '';
                        setCommandName(cmdName);
                        setOriginalCommandName(cmdName);
                        setDescription(desc);
                        setBody(bd);
                        setOriginalDescription(desc);
                        setOriginalBody(bd);
                    } else {
                        toastRef.current.error(response.error || tRef.current('resourceDetail.common.loadFailed'));
                    }
                } catch {
                    toastRef.current.error(tRef.current('resourceDetail.common.loadFailed'));
                } finally {
                    setLoading(false);
                }
            };
            loadCommand();
        }, [name, scope, agentDir, api, isInTabContext]);

        const handleEdit = useCallback((field?: 'name' | 'description' | 'body') => {
            setFocusField(field || 'name');
            setIsEditing(true);
        }, []);

        // Handle focus when entering edit mode (body is handled by MonacoEditor autoFocus)
        useEffect(() => {
            if (isEditing && focusField && focusField !== 'body') {
                const timer = setTimeout(() => {
                    switch (focusField) {
                        case 'name':
                            nameInputRef.current?.focus();
                            break;
                        case 'description':
                            descriptionInputRef.current?.focus();
                            break;
                    }
                    setFocusField(null);
                }, 0);
                return () => clearTimeout(timer);
            }
        }, [isEditing, focusField]);

        const handleCancel = useCallback(() => {
            setCommandName(originalCommandName);
            setDescription(originalDescription);
            setBody(originalBody);
            setIsEditing(false);
        }, [originalCommandName, originalDescription, originalBody]);

        const handleSave = useCallback(async () => {
            if (!command) return;
            if (!commandName.trim()) {
                toastRef.current.error(t('resourceDetail.command.nameRequired'));
                return;
            }
            setSaving(true);
            try {
                const frontmatter: Partial<CommandFrontmatter> = {
                    name: commandName.trim(),
                    description,
                };

                const currentFileName = command.fileName || name;

                // When using Tab API, no need to pass agentDir (sidecar already has it)
                const payload = isInTabContext
                    ? { scope, frontmatter, body }
                    : { scope, frontmatter, body, ...(scope === 'project' && agentDir ? { agentDir } : {}) };

                const response = await api.put<{ success: boolean; error?: string }>(
                    `/api/command-item/${encodeURIComponent(currentFileName)}`,
                    payload
                );

                if (response.success) {
                    toastRef.current.success(t('resourceDetail.common.saveSuccess'));

                    // Update original values
                    setOriginalCommandName(commandName.trim());
                    setOriginalDescription(description);
                    setOriginalBody(body);
                    setIsEditing(false);
                    onSaved();
                } else {
                    toastRef.current.error(response.error || t('resourceDetail.common.saveFailed'));
                }
            } catch {
                toastRef.current.error(t('resourceDetail.common.saveFailed'));
            } finally {
                setSaving(false);
            }
        }, [command, name, scope, agentDir, commandName, description, body, onSaved, api, isInTabContext, t]);

        const handleDelete = useCallback(async () => {
            if (!command) return;
            setDeleting(true);
            try {
                const currentFileName = command.fileName || name;
                const agentDirParam = (!isInTabContext && scope === 'project' && agentDir) ? `&agentDir=${encodeURIComponent(agentDir)}` : '';
                const response = await api.delete<{ success: boolean; error?: string }>(
                    `/api/command-item/${encodeURIComponent(currentFileName)}?scope=${scope}${agentDirParam}`
                );
                if (response.success) {
                    toastRef.current.success(t('resourceDetail.common.deleteSuccess'));
                    onDeleted();
                } else {
                    toastRef.current.error(response.error || t('resourceDetail.common.deleteFailed'));
                }
            } catch {
                toastRef.current.error(t('resourceDetail.common.deleteFailed'));
            } finally {
                setDeleting(false);
                setShowDeleteConfirm(false);
            }
        }, [command, name, scope, agentDir, onDeleted, api, isInTabContext, t]);

        // Phase D.5: command.path is an absolute path; route through the
        // dedicated `cmd_open_path_external` invoke (validates home/tmp prefix)
        // instead of sidecar `/agent/open-path`.
        // Issue #125 follow-up: forward `agentDir` for project-scope commands
        // so Rust accepts paths under non-system-drive workspaces (e.g.
        // `D:\project\.claude\commands\foo.md`).
        const fileService = useWorkspaceFileService(null);
        const handleOpenInFinder = useCallback(async () => {
            if (!command) return;
            try {
                await fileService.openPathExternal({
                    fullPath: command.path,
                    workspace: scope === 'project' ? agentDir ?? null : null,
                });
            } catch {
                toastRef.current.error(t('resourceDetail.common.openFolderFailed'));
            }
        }, [command, fileService, scope, agentDir, t]);

        if (loading) {
            return (
                <div className="flex h-full items-center justify-center">
                    <LoaderIcon className="h-8 w-8 animate-spin text-[var(--ink-muted)]" />
                </div>
            );
        }

        if (!command) {
            return (
                <div className="flex h-full items-center justify-center">
                    <p className="text-sm text-[var(--ink-muted)]">{t('resourceDetail.command.notFound')}</p>
                </div>
            );
        }

        return (
            <div className={agentDir ? 'flex h-full flex-col px-[clamp(1rem,5.4cqw,2.5rem)]' : 'flex h-full flex-col'}>
                <CapabilityHeader workspace={!!agentDir} title={commandName || name}
                    path={command.path} scope={scope} kind="command" onEdit={() => handleEdit('name')}
                    editing={isEditing} saving={saving} onOpen={handleOpenInFinder}
                    onDelete={() => setShowDeleteConfirm(true)} onCancel={handleCancel} onSave={handleSave} />
                <div className={agentDir ? 'min-h-0 flex-1 overflow-auto overscroll-contain py-5' : 'py-5'}>
                    <div className="mx-auto max-w-4xl space-y-4">
                        <CapabilityDocument kind="command" name={commandName} description={description} body={body}
                            editing={isEditing} focusBody={focusField === 'body'}
                            nameInputRef={nameInputRef} descriptionInputRef={descriptionInputRef}
                            onName={setCommandName} onDescription={setDescription} onBody={setBody} />
                    </div>
                </div>

                {/* Delete Confirmation */}
                {showDeleteConfirm && (
                    <ConfirmDialog
                        title={t('resourceDetail.command.deleteTitle')}
                        message={t(agentDir && scope === 'user' ? 'capabilities.globalDeleteNotice' : 'resourceDetail.command.deleteMessage', { name: commandName })}
                        confirmText={t('resourceDetail.common.delete')}
                        confirmVariant="danger"
                        onConfirm={handleDelete}
                        onCancel={() => setShowDeleteConfirm(false)}
                        loading={deleting}
                    />
                )}
            </div>
        );
    });

export default CommandDetailPanel;
