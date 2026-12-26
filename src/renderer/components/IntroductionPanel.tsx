/**
 * IntroductionPanel — Manages INTRODUCTION.md for workspace welcome content.
 * Read errors never offer creation. A null save baseline means create only.
 *
 * Pattern follows SystemPromptsPanel (preview/edit toggle, isEditing guard, MonacoEditor).
 */
import {
  SaveIcon,
  EditIcon,
  CloseIcon,
  LoaderIcon,
  TrashIcon,
} from '@/components/icons';
import { useCallback, useEffect, useState, useImperativeHandle, forwardRef, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useWorkspaceFileService } from '@/hooks/useWorkspaceFileService';

import { FileIcon } from '@/components/file-icon';
import { useToast } from '@/components/Toast';
import Markdown from '@/components/Markdown';
import MonacoEditor from '@/components/MonacoEditor';
import ConfirmDialog from '@/components/ConfirmDialog';

interface IntroductionPanelProps {
  agentDir: string;
}

export interface IntroductionPanelRef {
  isEditing: () => boolean;
}

const FILENAME = 'INTRODUCTION.md';
// Seed file content is workspace data, not UI chrome; keep the existing preset as-is.
const DEFAULT_INTRODUCTION_TEMPLATE = '# Agent 名称\n\n在这里编写使用指南，用户打开新对话时将看到此内容。\n';

const IntroductionPanel = forwardRef<IntroductionPanelRef, IntroductionPanelProps>(
  function IntroductionPanel({ agentDir }, ref) {
    const { t } = useTranslation('settings');
    const toast = useToast();
    const toastRef = useRef(toast);
    useEffect(() => { toastRef.current = toast; }, [toast]);
    const tRef = useRef(t);
    tRef.current = t;

    const isMountedRef = useRef(true);
    useEffect(() => {
      isMountedRef.current = true;
      return () => { isMountedRef.current = false; };
    }, []);

    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const { readSettingsFile, saveSettingsFile, deleteIntroduction } = useWorkspaceFileService(agentDir);
    const [content, setContent] = useState<string | null>(null);
    const [readFailed, setReadFailed] = useState(false);
    const [saveFailed, setSaveFailed] = useState(false);
    const [editContent, setEditContent] = useState('');
    const [isEditing, setIsEditing] = useState(false);
    const exists = content !== null;
    const [deleteConfirm, setDeleteConfirm] = useState(false);

    useImperativeHandle(ref, () => ({
      isEditing: () => isEditing,
    }), [isEditing]);

    const loadContent = useCallback(async () => {
      setLoading(true);
      try {
        const result = await readSettingsFile(FILENAME);
        if (!isMountedRef.current) return;
        setContent(result);
        setReadFailed(false);
        setSaveFailed(false);
        setIsEditing(false);
      } catch {
        if (!isMountedRef.current) return;
        setReadFailed(true);
      } finally {
        if (isMountedRef.current) setLoading(false);
      }
    }, [readSettingsFile]);

    // Initial load
    useEffect(() => { loadContent(); }, [loadContent]);

    // Edit mode handlers
    const handleEdit = useCallback(() => {
      setEditContent(content ?? '');
      setIsEditing(true);
    }, [content]);

    const handleCancel = () => {
      if (saveFailed) void loadContent();
      else setIsEditing(false);
    };

    // Save
    const handleSave = useCallback(async () => {
      setSaving(true);
      try {
        await saveSettingsFile({ path: FILENAME, content: editContent, expectedContent: content });
        if (!isMountedRef.current) return;
        setContent(editContent);
        setReadFailed(false);
        setSaveFailed(false);
        setIsEditing(false);
        toastRef.current.success(tRef.current('agentSettings.introduction.saveSuccess'));
      } catch (err) {
        if (!isMountedRef.current) return;
        setSaveFailed(true);
        toastRef.current.error(tRef.current(String(err).includes('File changed externally')
          ? 'agentSettings.common.documentChanged' : 'agentSettings.common.saveFailed'));
      } finally {
        if (isMountedRef.current) setSaving(false);
      }
    }, [content, editContent, saveSettingsFile]);

    // Create (with default template)
    const handleCreate = useCallback(async () => {
      setEditContent(DEFAULT_INTRODUCTION_TEMPLATE);
      setIsEditing(true);
    }, []);

    // Delete
    const handleDelete = useCallback(async () => {
      try {
        if (content !== null) await deleteIntroduction(content);
        if (!isMountedRef.current) return;
        setContent(null);
        setEditContent('');
        setSaveFailed(false);
        setReadFailed(false);
        setIsEditing(false);
        setDeleteConfirm(false);
        toastRef.current.success(tRef.current('agentSettings.introduction.deleteSuccess'));
      } catch (err) {
        if (!isMountedRef.current) return;
        if (String(err).includes('File changed externally')) {
          if (isEditing) setSaveFailed(true);
          else void loadContent();
          toastRef.current.error(tRef.current('agentSettings.common.documentChanged'));
        } else {
          toastRef.current.error(tRef.current('agentSettings.common.deleteFailed'));
        }
        setDeleteConfirm(false);
      }
    }, [deleteIntroduction, content, isEditing, loadContent]);

    return (
      <div className="flex h-full flex-col px-[clamp(1rem,5.4cqw,2.5rem)] pb-6">
        {/* Action Bar */}
        {!loading && (exists || isEditing) && (
          <div className="mb-5 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] pb-3">
            <div className="flex items-center gap-2">
              <FileIcon name={FILENAME} size="regular" />
              <span className="text-sm font-semibold text-[var(--ink)]">{FILENAME}</span>
            </div>
            <div className="flex items-center gap-2">
              {isEditing ? (
                <>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => setDeleteConfirm(true)}
                    className="flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-sm font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--error)]/10 hover:text-[var(--error)]"
                  >
                    <TrashIcon className="h-3.5 w-3.5" />
                    {t('agentSettings.common.delete')}
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={handleCancel}
                    className="flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-sm font-medium text-[var(--ink-muted)] hover:bg-[var(--paper-inset)]"
                  >
                    <CloseIcon className="h-3.5 w-3.5" />
                    {t(saveFailed ? 'agentSettings.common.discardAndReload' : 'agentSettings.common.cancel')}
                  </button>
                  <button
                    type="button"
                    onClick={handleSave}
                    disabled={saving}
                    className="flex items-center gap-1 rounded-lg bg-[var(--button-primary-bg)] px-2.5 py-1.5 text-sm font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50"
                  >
                    {saving ? <LoaderIcon className="h-3.5 w-3.5 animate-spin" /> : <SaveIcon className="h-3.5 w-3.5" />}
                    {t('agentSettings.common.save')}
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => setDeleteConfirm(true)}
                    className="flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-sm font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--error)]/10 hover:text-[var(--error)]"
                  >
                    <TrashIcon className="h-3.5 w-3.5" />
                    {t('agentSettings.common.delete')}
                  </button>
                  <button
                    type="button"
                    onClick={handleEdit}
                    className="flex items-center gap-1 rounded-lg bg-[var(--button-dark-bg)] px-2.5 py-1.5 text-sm font-medium text-[var(--button-dark-text)] transition-colors hover:bg-[var(--button-dark-bg-hover)]"
                  >
                    <EditIcon className="h-3.5 w-3.5" />
                    {t('agentSettings.common.edit')}
                  </button>
                </>
              )}
            </div>
          </div>
        )}

        {readFailed && !loading && (
          <div role="alert" className="flex items-center justify-center gap-3 py-4 text-sm">
            {t('agentSettings.common.documentReadFailed', { name: FILENAME })}
            {!isEditing && <button type="button" className="text-[var(--accent)]" onClick={loadContent}>
              {t('agentSettings.common.retryRead')}
            </button>}
          </div>
        )}
        {/* Content Area */}
        <div className="min-h-0 flex-1 overflow-auto">
          {loading ? (
            <div className="flex h-full items-center justify-center">
              <LoaderIcon className="h-8 w-8 animate-spin text-[var(--ink-muted)]" />
            </div>
          ) : readFailed && !isEditing ? null : !exists && !isEditing ? (
            // Mirrors the SystemPromptsPanel CLAUDE.md empty state — single "手动创建"
            // card here since INTRODUCTION.md has no AI-generation or template paths.
            <div className="flex min-h-full flex-col items-center justify-center gap-6 py-6">
              <div className="text-center">
                <p className="text-lg font-semibold text-[var(--ink)]">
                  {t('agentSettings.introduction.emptyTitle')}
                </p>
                <p className="mt-1.5 text-sm text-[var(--ink-muted)]">
                  {t('agentSettings.introduction.emptyDescription')}
                </p>
              </div>
              <div className="flex w-full max-w-xl flex-col gap-3">
                <button
                  type="button"
                  onClick={handleCreate}
                  className="group flex cursor-pointer flex-col gap-1.5 rounded-xl border border-[var(--line)] px-4 py-3.5 text-left hover:bg-[var(--hover-bg)]"
                >
                  <div className="flex items-center gap-2">
                    <EditIcon className="h-4 w-4 shrink-0 text-amber-500" />
                    <h4 className="text-base font-semibold text-[var(--ink)]">{t('agentSettings.introduction.manualTitle')}</h4>
                  </div>
                  <p className="text-sm leading-relaxed text-[var(--ink-muted)]">
                    {t('agentSettings.introduction.manualDescription')}
                  </p>
                </button>
              </div>
            </div>
          ) : isEditing ? (
            <div className="h-full bg-[var(--paper)]">
              <MonacoEditor
                value={editContent}
                readOnly={saving}
                onChange={setEditContent}
                language="markdown"
              />
            </div>
          ) : (
            <div className="h-full overflow-auto">
              {content?.trim() ? (
                <div className="introduction-content">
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
        {deleteConfirm && (
          <ConfirmDialog
            title={t('agentSettings.introduction.deleteTitle')}
            message={t('agentSettings.introduction.deleteMessage', { filename: FILENAME })}
            confirmText={t('agentSettings.common.delete')}
            confirmVariant="danger"
            onConfirm={handleDelete}
            onCancel={() => setDeleteConfirm(false)}
          />
        )}
      </div>
    );
  },
);

export default IntroductionPanel;
