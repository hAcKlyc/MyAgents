/**
 * SystemPromptsPanel - Manages CLAUDE.md + .claude/rules/*.md files
 * Replaces ClaudeMdEditor with multi-file support for system prompt rules.
 *
 * Uses Tab-scoped API when in Tab context, falls back to global API otherwise.
 */
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import {
  SaveIcon,
  EditIcon,
  CloseIcon,
  FilePlusIcon,
  FolderOpenIcon,
  TextSelectIcon,
  AlertIcon,
  LoaderIcon,
  TrashIcon,
  CapabilitiesIcon,
  FolderArchiveIcon,
} from '@/components/icons';
import { useCallback, useEffect, useEffectEvent, useState, useImperativeHandle, forwardRef, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { apiGetJson as globalApiGet, apiPostJson as globalApiPost, apiPutJson as globalApiPut, apiDelete as globalApiDelete } from '@/api/apiFetch';
import { FileIcon } from '@/components/file-icon';
import { useTabApiOptional } from '@/context/TabContext';
import { useWorkspaceFileService } from '@/hooks/useWorkspaceFileService';
import { useToast } from '@/components/Toast';
import Markdown from '@/components/Markdown';
import MonacoEditor from '@/components/MonacoEditor';
import ConfirmDialog from '@/components/ConfirmDialog';
import TemplateApplyDialog from '@/components/TemplateApplyDialog';

interface SystemPromptsPanelProps {
    fileSlot?: HTMLElement | null;
    onFileSelected?: () => void;
    agentDir: string;
    /** Optional callback for the empty-state "智能生成 (/init)" card. Sends `/init` to the
     *  current Tab's chat session. Caller is expected to also close the settings overlay
     *  so the user can see the AI generation. If omitted, the card is hidden. */
    onRequestInit?: () => void;
}

export interface SystemPromptsPanelRef {
    isEditing: () => boolean;
}

/** Which file is selected */
type FileId = { type: 'claude-md' } | { type: 'rule'; filename: string };

interface RuleContentResponse {
    success: boolean;
    exists: boolean;
    content: string;
    error?: string;
}

const SystemPromptsPanel = forwardRef<SystemPromptsPanelRef, SystemPromptsPanelProps>(
    function SystemPromptsPanel({ agentDir, onRequestInit, fileSlot, onFileSelected }, ref) {
        const { t } = useTranslation('settings');
        const toast = useToast();
        // Stabilize toast reference to avoid unnecessary effect re-runs (project convention)
        const toastRef = useRef(toast);
        useEffect(() => { toastRef.current = toast; }, [toast]);
        const tRef = useRef(t);
        tRef.current = t;

        // Tab-scoped API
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

        const isInTabContext = !!tabState;

        // Phase E (PRD 0.2.7): CLAUDE.md goes through Rust workspace_files
        // (`cmd_workspace_read_claude_md` / `cmd_workspace_write_claude_md`).
        // The legacy `/api/claude-md` endpoints are removed in this phase.
        // `.claude/rules/*` keeps using sidecar HTTP for now — those have
        // separate `/api/rules` handlers not in the migration scope.
        const fileService = useWorkspaceFileService(agentDir || null);
        const fileServiceRef = useRef(fileService);
        useEffect(() => { fileServiceRef.current = fileService; }, [fileService]);

        // Async safety: isMountedRef guard (project convention)
        const isMountedRef = useRef(false);
        useEffect(() => {
            isMountedRef.current = true;
            return () => { isMountedRef.current = false; };
        }, []);

        // State
        const [loading, setLoading] = useState(true);
        const [saving, setSaving] = useState(false);
        const [activeFile, setActiveFile] = useState<FileId>({ type: 'claude-md' });
        const [ruleFiles, setRuleFiles] = useState<string[]>([]);
        const [content, setContent] = useState('');
        const [editContent, setEditContent] = useState('');
        const [isEditing, setIsEditing] = useState(false);
        const [exists, setExists] = useState(false);
        const [error, setError] = useState<string | null>(null);

        // Inline new-file input
        const [isCreating, setIsCreating] = useState(false);
        const [newFileName, setNewFileName] = useState('');
        const newFileInputRef = useRef<HTMLInputElement>(null);

        // Inline rename
        const [renamingFile, setRenamingFile] = useState<string | null>(null);
        const [renameValue, setRenameValue] = useState('');
        const renameInputRef = useRef<HTMLInputElement>(null);

        // Delete confirmation
        const [deleteTarget, setDeleteTarget] = useState<string | null>(null);

        // Empty-state "从模板库添加" dialog
        const [templateDialogOpen, setTemplateDialogOpen] = useState(false);

        // Guard against repeated submits while the file list refreshes
        const submittingRef = useRef(false);

        // Expose isEditing to parent
        useImperativeHandle(ref, () => ({
            isEditing: () => isEditing || isCreating || !!renamingFile
        }), [isEditing, isCreating, renamingFile]);

        // Helper to build endpoint with optional agentDir
        const buildEndpoint = useCallback((path: string, extraParams?: string) => {
            if (isInTabContext) return path + (extraParams ? `?${extraParams}` : '');
            const sep = path.includes('?') ? '&' : '?';
            return `${path}${sep}agentDir=${encodeURIComponent(agentDir)}${extraParams ? `&${extraParams}` : ''}`;
        }, [isInTabContext, agentDir]);

        // Load rule file list
        const loadRuleFiles = useCallback(async () => {
            try {
                const res = await api.get<{ success: boolean; files: string[] }>(buildEndpoint('/api/rules'));
                if (isMountedRef.current && res.success) {
                    setRuleFiles(res.files);
                }
            } catch {
                // silent - rules dir may not exist yet
            }
        }, [api, buildEndpoint]);

        // Load file content for the active file
        // Uses a request counter to discard stale responses from overlapping calls
        const loadRequestIdRef = useRef(0);
        const loadFileContent = useCallback(async (file: FileId) => {
            const requestId = ++loadRequestIdRef.current;
            setLoading(true);
            setError(null);
            try {
                if (file.type === 'claude-md') {
                    // Phase E (PRD 0.2.7): CLAUDE.md read goes through Rust
                    // workspace_files (`cmd_workspace_read_claude_md`) instead
                    // of sidecar `/api/claude-md`. The Rust cmd resolves with
                    // `{ exists, path, content }` (or rejects on real error);
                    // missing file → `exists: false, content: ''`.
                    const res = await fileServiceRef.current.readClaudeMd();
                    if (!isMountedRef.current || requestId !== loadRequestIdRef.current) return;
                    setContent(res.content);
                    setEditContent(res.content);
                    setExists(res.exists);
                } else {
                    const endpoint = buildEndpoint(`/api/rules/${encodeURIComponent(file.filename)}`);
                    const res = await api.get<RuleContentResponse>(endpoint);
                    if (!isMountedRef.current || requestId !== loadRequestIdRef.current) return;
                    if (res.success) {
                        setContent(res.content);
                        setEditContent(res.content);
                        setExists(res.exists);
                    } else {
                        setError(res.error || tRef.current('agentSettings.common.readFileFailed'));
                    }
                }
            } catch (err) {
                if (!isMountedRef.current || requestId !== loadRequestIdRef.current) return;
                setError(err instanceof Error ? err.message : tRef.current('agentSettings.common.readFileFailed'));
            } finally {
                if (isMountedRef.current && requestId === loadRequestIdRef.current) {
                    setLoading(false);
                }
            }
        }, [api, buildEndpoint]);

        // WorkspaceConfigPanel keys this editor by workspace identity.
        const loadInitialFiles = useEffectEvent(() => {
            loadRuleFiles();
            loadFileContent({ type: 'claude-md' });
        });
        useEffect(() => { loadInitialFiles(); }, []);

        // Switch file
        const handleSwitchFile = useCallback((file: FileId) => {
            if (!error && (file.type === 'claude-md'
                ? activeFile.type === 'claude-md'
                : activeFile.type === 'rule' && activeFile.filename === file.filename)) return;
            if (isEditing) {
                toastRef.current.warning(tRef.current('agentSettings.panel.unsavedWarning'));
                return;
            }
            setActiveFile(file);
            loadFileContent(file);
        }, [activeFile, error, isEditing, loadFileContent]);

        // Edit mode
        const handleEdit = useCallback(() => {
            setEditContent(content);
            setIsEditing(true);
        }, [content]);

        const handleCancel = useCallback(() => {
            setEditContent(content);
            setIsEditing(false);
        }, [content]);

        // Save
        const handleSave = useCallback(async () => {
            setSaving(true);
            try {
                if (activeFile.type === 'claude-md') {
                    // Phase E (PRD 0.2.7): write via Rust workspace_files —
                    // `cmd_workspace_write_claude_md` does atomic tmp+rename
                    // + symlink-escape gate.
                    try {
                        await fileServiceRef.current.writeClaudeMd({ content: editContent });
                        if (!isMountedRef.current) return;
                        setContent(editContent);
                        setExists(true);
                        setIsEditing(false);
                        toastRef.current.success(tRef.current('agentSettings.systemPrompts.claudeSaveSuccess'));
                    } catch (err) {
                        if (!isMountedRef.current) return;
                        toastRef.current.error(err instanceof Error ? err.message : tRef.current('agentSettings.common.saveFailed'));
                    }
                } else {
                    const endpoint = buildEndpoint(`/api/rules/${encodeURIComponent(activeFile.filename)}`);
                    const res = await api.put<{ success: boolean; error?: string }>(endpoint, { content: editContent });
                    if (!isMountedRef.current) return;
                    if (res.success) {
                        setContent(editContent);
                        setExists(true);
                        setIsEditing(false);
                        toastRef.current.success(tRef.current('agentSettings.systemPrompts.ruleSaveSuccess', { filename: activeFile.filename }));
                    } else {
                        toastRef.current.error(res.error || tRef.current('agentSettings.common.saveFailed'));
                    }
                }
            } catch (err) {
                if (!isMountedRef.current) return;
                toastRef.current.error(err instanceof Error ? err.message : tRef.current('agentSettings.common.saveFailed'));
            } finally {
                if (isMountedRef.current) setSaving(false);
            }
        }, [activeFile, editContent, api, buildEndpoint]);

        // Create new rule file (with double-submit guard)
        const handleCreateSubmit = useCallback(async () => {
            if (submittingRef.current) return;
            const name = newFileName.trim();
            if (!name) {
                setIsCreating(false);
                setNewFileName('');
                return;
            }
            submittingRef.current = true;
            const filename = name.endsWith('.md') ? name : `${name}.md`;
            try {
                const endpoint = buildEndpoint('/api/rules');
                const res = await api.post<{ success: boolean; filename?: string; error?: string }>(endpoint, { name: filename });
                if (!isMountedRef.current) return;
                if (res.success) {
                    await loadRuleFiles();
                    if (!isMountedRef.current) return;
                    setIsCreating(false);
                    setNewFileName('');
                    // Switch to new file
                    const actualFilename = res.filename || filename;
                    setActiveFile({ type: 'rule', filename: actualFilename });
                    loadFileContent({ type: 'rule', filename: actualFilename });
                } else {
                    toastRef.current.error(res.error || tRef.current('agentSettings.common.createFailed'));
                }
            } catch {
                if (isMountedRef.current) toastRef.current.error(tRef.current('agentSettings.common.createFailed'));
            } finally {
                submittingRef.current = false;
            }
        }, [newFileName, api, buildEndpoint, loadRuleFiles, loadFileContent]);

        // Rename rule file (with double-submit guard)
        const handleRenameSubmit = useCallback(async () => {
            if (submittingRef.current) return;
            if (!renamingFile) return;
            const newName = renameValue.trim();
            if (!newName) {
                setRenamingFile(null);
                return;
            }
            const newFilename = newName.endsWith('.md') ? newName : `${newName}.md`;
            if (newFilename === renamingFile) {
                setRenamingFile(null);
                return;
            }
            submittingRef.current = true;
            try {
                const endpoint = buildEndpoint(`/api/rules/${encodeURIComponent(renamingFile)}/rename`);
                const res = await api.put<{ success: boolean; filename?: string; error?: string }>(endpoint, { newName: newFilename });
                if (!isMountedRef.current) return;
                if (res.success) {
                    const actualFilename = res.filename || newFilename;
                    await loadRuleFiles();
                    if (!isMountedRef.current) return;
                    setRenamingFile(null);
                    // If renaming the active file, update active
                    if (activeFile.type === 'rule' && activeFile.filename === renamingFile) {
                        setActiveFile({ type: 'rule', filename: actualFilename });
                    }
                } else {
                    toastRef.current.error(res.error || tRef.current('agentSettings.common.renameFailed'));
                }
            } catch {
                if (isMountedRef.current) toastRef.current.error(tRef.current('agentSettings.common.renameFailed'));
            } finally {
                submittingRef.current = false;
            }
        }, [renamingFile, renameValue, api, buildEndpoint, loadRuleFiles, activeFile]);

        // Delete rule file
        const handleDeleteConfirm = useCallback(async () => {
            if (!deleteTarget) return;
            try {
                const endpoint = buildEndpoint(`/api/rules/${encodeURIComponent(deleteTarget)}`);
                const res = await api.delete<{ success: boolean; error?: string }>(endpoint);
                if (!isMountedRef.current) return;
                if (res.success) {
                    toastRef.current.success(tRef.current('agentSettings.systemPrompts.fileDeleted'));
                    await loadRuleFiles();
                    if (!isMountedRef.current) return;
                    setDeleteTarget(null);
                    setIsEditing(false);
                    // If deleted the active file, switch to CLAUDE.md
                    if (activeFile.type === 'rule' && activeFile.filename === deleteTarget) {
                        setActiveFile({ type: 'claude-md' });
                        loadFileContent({ type: 'claude-md' });
                    }
                } else {
                    toastRef.current.error(res.error || tRef.current('agentSettings.common.deleteFailed'));
                }
            } catch {
                if (isMountedRef.current) toastRef.current.error(tRef.current('agentSettings.common.deleteFailed'));
            }
        }, [deleteTarget, api, buildEndpoint, loadRuleFiles, activeFile, loadFileContent]);

        // Focus inputs when shown
        useEffect(() => {
            if (isCreating) newFileInputRef.current?.focus();
        }, [isCreating]);
        useEffect(() => {
            if (renamingFile) renameInputRef.current?.focus();
        }, [renamingFile]);

        const activeFilename = activeFile.type === 'claude-md' ? 'CLAUDE.md' : activeFile.filename;
        const isClaudeMd = activeFile.type === 'claude-md';

        // Keep file selection, pending edits and request ordering in one editor.
        // Only its navigation is placed in the settings sidebar.
        const fileButton = (file: FileId) => {
            const filename = file.type === 'claude-md' ? 'CLAUDE.md' : file.filename;
            const active = file.type === 'claude-md' ? isClaudeMd : activeFile.type === 'rule' && activeFile.filename === file.filename;
            return (
                <button type="button" key={filename} title={filename} aria-current={active ? 'true' : undefined}
                    className="flex min-h-8 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] aria-[current=true]:bg-[var(--paper-elevated)] aria-[current=true]:font-semibold aria-[current=true]:text-[var(--accent-warm)]"
                    onClick={() => {
                        onFileSelected?.();
                        if (isCreating || renamingFile) toastRef.current.warning(t('agentSettings.panel.unsavedWarning'));
                        else handleSwitchFile(file);
                    }}
                    onDoubleClick={() => {
                        if (file.type === 'rule' && !isEditing && !isCreating && !renamingFile) {
                            setRenamingFile(filename);
                            setRenameValue(filename.replace(/\.md$/, ''));
                        }
                    }}>
                    <FileIcon name={filename} />
                    <span className="truncate">{filename}</span>
                </button>
            );
        };
        const files = (
            <div className="py-1 pl-5">
                {fileButton({ type: 'claude-md' })}
                {ruleFiles.length > 0 && (
                    <div role="group" aria-label="rules">
                        <div className="flex items-center gap-2 px-2 py-1.5 text-sm text-[var(--ink-muted)]">
                            <FolderOpenIcon className="size-4" />rules
                        </div>
                        <div className="ml-4 border-l border-[var(--line-strong)] pl-1.5">
                            {ruleFiles.map(filename => fileButton({ type: 'rule', filename }))}
                        </div>
                    </div>
                )}
            </div>
        );
        const cancelNaming = () => {
            if (submittingRef.current) return;
            setIsCreating(false);
            setRenamingFile(null);
            setNewFileName('');
        };
        const actionClass = 'rounded-lg p-2 text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]';

        return (
            <div className="flex h-full flex-col px-[clamp(1rem,5.4cqw,2.5rem)] pb-6">
                {fileSlot ? createPortal(files, fileSlot) : fileSlot === undefined && files}
                <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] pb-3">
                    {isCreating || renamingFile ? (
                        <form className="flex w-full items-center gap-2 text-sm"
                            onSubmit={event => {
                                event.preventDefault();
                                if (isCreating) void handleCreateSubmit();
                                else void handleRenameSubmit();
                            }}>
                            <input ref={isCreating ? newFileInputRef : renameInputRef} type="text"
                                aria-label={t('agentSettings.systemPrompts.newRulePlaceholder')}
                                placeholder={t('agentSettings.systemPrompts.newRulePlaceholder')}
                                value={isCreating ? newFileName : renameValue}
                                onChange={e => (isCreating ? setNewFileName : setRenameValue)(e.target.value)}
                                onKeyDown={e => {
                                    if (isImeComposingEvent(e)) return;
                                    if (e.key === 'Escape') {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        cancelNaming();
                                    }
                                }}
                                className="min-w-0 flex-1 rounded-lg border border-[var(--line)] px-2 py-1.5" />
                            <span className="text-[var(--ink-muted)]">.md</span>
                            <button type="button" className={actionClass} onClick={cancelNaming}>{t('agentSettings.common.cancel')}</button>
                            <button type="submit" className="rounded-lg bg-[var(--button-primary-bg)] px-3 py-1.5 text-[var(--button-primary-text)]">
                                {isCreating ? t('agentSettings.common.create') : t('agentSettings.common.save')}
                            </button>
                        </form>
                    ) : <>
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                            <FileIcon name={activeFilename} size="regular" />
                            <span className="truncate text-sm font-semibold text-[var(--ink)]" title={activeFilename}>{activeFilename}</span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1">
                            {!isEditing && <>
                                <button type="button" className={actionClass}
                                    title={t('agentSettings.systemPrompts.addRule')} aria-label={t('agentSettings.systemPrompts.addRule')}
                                    onClick={() => setIsCreating(true)}>
                                    <FilePlusIcon className="size-4" />
                                </button>
                                {!isClaudeMd && <>
                                    <button type="button" className={actionClass}
                                        aria-label={t('agentSettings.systemPrompts.renameRule')} title={t('agentSettings.systemPrompts.renameRule')}
                                        onClick={() => {
                                            setRenamingFile(activeFilename);
                                            setRenameValue(activeFilename.replace(/\.md$/, ''));
                                        }}>
                                        <TextSelectIcon className="size-4" />
                                    </button>
                                    <button type="button" className={actionClass}
                                        aria-label={t('agentSettings.common.delete')} title={t('agentSettings.common.delete')}
                                        onClick={() => setDeleteTarget(activeFilename)}>
                                        <TrashIcon className="size-4" />
                                    </button>
                                </>}
                            </>}
                            {isEditing ? (
                                <>
                                    {/* Delete button — only for rule files, shown in edit mode */}
                                    {!isClaudeMd && (
                                        <button
                                            type="button"
                                            onClick={() => setDeleteTarget(activeFile.type === 'rule' ? activeFile.filename : null)}
                                            className="flex items-center gap-1 rounded-lg px-2.5 py-1 text-sm font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--error)]/10 hover:text-[var(--error)]"
                                        >
                                            <TrashIcon className="h-3.5 w-3.5" />
                                            {t('agentSettings.common.delete')}
                                        </button>
                                    )}
                                    <button
                                        type="button"
                                        onClick={handleCancel}
                                        className="flex items-center gap-1 rounded-lg px-2.5 py-1 text-sm font-medium text-[var(--ink-muted)] hover:bg-[var(--paper-inset)]"
                                    >
                                        <CloseIcon className="h-3.5 w-3.5" />
                                        {t('agentSettings.common.cancel')}
                                    </button>
                                    <button
                                        type="button"
                                        onClick={handleSave}
                                        disabled={saving}
                                        className="flex items-center gap-1 rounded-lg bg-[var(--button-primary-bg)] px-2.5 py-1 text-sm font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50"
                                    >
                                        {saving ? <LoaderIcon className="h-3.5 w-3.5 animate-spin" /> : <SaveIcon className="h-3.5 w-3.5" />}
                                        {t('agentSettings.common.save')}
                                    </button>
                                </>
                            ) : !loading && exists && !error && (
                                <button
                                    type="button"
                                    onClick={handleEdit}
                                    className="flex items-center gap-1 rounded-lg bg-[var(--button-dark-bg)] px-2.5 py-1 text-sm font-medium text-[var(--button-dark-text)] transition-colors hover:bg-[var(--button-dark-bg-hover)]"
                                >
                                    <EditIcon className="h-3.5 w-3.5" />
                                    {t('agentSettings.common.edit')}
                                </button>
                            )}
                        </div>
                    </>}
                </div>

                {/* Content Area */}
                <div className="min-h-0 flex-1 overflow-auto">
                    {loading ? (
                        <div className="flex h-full items-center justify-center">
                            <LoaderIcon className="h-8 w-8 animate-spin text-[var(--ink-muted)]" />
                        </div>
                    ) : error ? (
                        <div role="alert" className="flex items-center gap-2 py-6 text-sm text-[var(--error)]">
                            <AlertIcon className="size-5" />{error}
                        </div>
                    ) : !exists && !isEditing ? (
                        isClaudeMd ? (
                            <div className="flex min-h-full flex-col items-center justify-center gap-6 py-6">
                                <div className="text-center">
                                    <p className="text-lg font-semibold text-[var(--ink)]">
                                        {t('agentSettings.systemPrompts.emptyTitle')}
                                    </p>
                                    <p className="mt-1.5 text-sm text-[var(--ink-muted)]">
                                        {t('agentSettings.systemPrompts.emptyDescription')}
                                    </p>
                                </div>
                                <div className="flex w-full max-w-xl flex-col gap-3">
                                    {onRequestInit && (
                                        <button
                                            type="button"
                                            onClick={onRequestInit}
                                            className="group flex cursor-pointer flex-col gap-1.5 rounded-xl border border-[var(--line)] px-4 py-3.5 text-left hover:bg-[var(--hover-bg)]"
                                        >
                                            <div className="flex items-center gap-2">
                                                <CapabilitiesIcon className="h-4 w-4 shrink-0 text-amber-500" />
                                                <h4 className="text-base font-semibold text-[var(--ink)]">{t('agentSettings.systemPrompts.generateTitle')}</h4>
                                                <span className="rounded-full bg-[var(--accent-warm-subtle)] px-2 py-0.5 text-xs font-medium text-[var(--accent)]">{t('agentSettings.systemPrompts.recommended')}</span>
                                            </div>
                                            <p className="text-sm leading-relaxed text-[var(--ink-muted)]">
                                                {t('agentSettings.systemPrompts.generateDescriptionPrefix')}
                                                <code className="rounded bg-[var(--paper-inset)] px-1 text-xs">/init</code>
                                                {t('agentSettings.systemPrompts.generateDescriptionSuffix')}
                                            </p>
                                        </button>
                                    )}
                                    <button
                                        type="button"
                                        onClick={() => setTemplateDialogOpen(true)}
                                        className="group flex cursor-pointer flex-col gap-1.5 rounded-xl border border-[var(--line)] px-4 py-3.5 text-left hover:bg-[var(--hover-bg)]"
                                    >
                                        <div className="flex items-center gap-2">
                                            <FolderArchiveIcon className="h-4 w-4 shrink-0 text-amber-500" />
                                            <h4 className="text-base font-semibold text-[var(--ink)]">{t('agentSettings.systemPrompts.templateTitle')}</h4>
                                        </div>
                                        <p className="text-sm leading-relaxed text-[var(--ink-muted)]">
                                            {t('agentSettings.systemPrompts.templateDescription')}
                                        </p>
                                    </button>
                                    <button
                                        type="button"
                                        onClick={handleEdit}
                                        className="group flex cursor-pointer flex-col gap-1.5 rounded-xl border border-[var(--line)] px-4 py-3.5 text-left hover:bg-[var(--hover-bg)]"
                                    >
                                        <div className="flex items-center gap-2">
                                            <EditIcon className="h-4 w-4 shrink-0 text-amber-500" />
                                            <h4 className="text-base font-semibold text-[var(--ink)]">{t('agentSettings.systemPrompts.manualTitle')}</h4>
                                        </div>
                                        <p className="text-sm leading-relaxed text-[var(--ink-muted)]">
                                            {t('agentSettings.systemPrompts.manualDescription')}
                                        </p>
                                    </button>
                                </div>
                            </div>
                        ) : (
                            // Rule file empty state — single create button (no /init or template options)
                            <div className="flex min-h-full flex-col items-center justify-center gap-4 py-6">
                                <FileIcon name={activeFilename} size="display" />
                                <div className="text-center">
                                    <p className="text-sm font-medium text-[var(--ink-muted)]">
                                        {t('agentSettings.systemPrompts.ruleMissingTitle', { filename: activeFilename })}
                                    </p>
                                    <p className="mt-1 text-xs text-[var(--ink-muted)]">
                                        {t('agentSettings.systemPrompts.ruleMissingDescription')}
                                    </p>
                                </div>
                                <button
                                    type="button"
                                    onClick={handleEdit}
                                    className="mt-2 flex items-center gap-1.5 rounded-lg bg-[var(--button-primary-bg)] px-4 py-2 text-sm font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)]"
                                >
                                    <EditIcon className="h-4 w-4" />
                                    {t('agentSettings.systemPrompts.createFile', { filename: activeFilename })}
                                </button>
                            </div>
                        )
                    ) : isEditing ? (
                        <div className="h-full bg-[var(--paper)]">
                            <MonacoEditor
                                value={editContent}
                                onChange={setEditContent}
                                language="markdown"
                            />
                        </div>
                    ) : (
                        <div key={activeFilename} className="h-full overflow-auto pt-5">
                            {content ? (
                                // ai-message-content = 聊天正文同一 prose 上下文（16px/1.7），
                                // 替代 typography plugin 的 prose（其自带字阶与产品字阶冲突，
                                // PRD 0.2.34 Part 2 F4）。Markdown 组件自带全部元素样式。
                                <div className="ai-message-content">
                                    <Markdown raw>{content}</Markdown>
                                </div>
                            ) : (
                                <span className="text-sm text-[var(--ink-muted)]/60">
                                    {t('agentSettings.common.emptyContent')}
                                </span>
                            )}
                        </div>
                    )}
                </div>

                {/* Delete Confirmation */}
                {deleteTarget && (
                    <ConfirmDialog
                        title={t('agentSettings.systemPrompts.deleteTitle')}
                        message={t('agentSettings.systemPrompts.deleteMessage', { filename: deleteTarget })}
                        confirmText={t('agentSettings.common.delete')}
                        confirmVariant="danger"
                        onConfirm={handleDeleteConfirm}
                        onCancel={() => setDeleteTarget(null)}
                    />
                )}

                {/* Template apply dialog (CLAUDE.md empty state → "从模板库添加") */}
                {templateDialogOpen && (
                    <TemplateApplyDialog
                        agentDir={agentDir}
                        onClose={() => setTemplateDialogOpen(false)}
                        onApplied={() => {
                            // Force-switch to CLAUDE.md before reloading: today the dialog can
                            // only be opened from the CLAUDE.md empty state, but `loadFileContent`
                            // writes into the shared `content`/`editContent` state that's keyed
                            // off `activeFile`. If a future entry point opens the dialog while a
                            // rule tab is active, an unguarded reload would silently overwrite
                            // the rule's content with CLAUDE.md text. Setting activeFile first
                            // makes the load self-consistent.
                            setActiveFile({ type: 'claude-md' });
                            void loadFileContent({ type: 'claude-md' });
                            void loadRuleFiles();
                            toastRef.current.success(tRef.current('agentSettings.systemPrompts.templateApplied'));
                        }}
                    />
                )}
            </div>
        );
    });

export default SystemPromptsPanel;
