import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { EditIcon, FolderOpenIcon, LoaderIcon, SaveIcon, TrashIcon } from '@/components/icons';
import Markdown from '@/components/Markdown';
import MonacoEditor from '@/components/MonacoEditor';
import { shortenPathForDisplay } from '@/utils/pathDetection';

interface CapabilityHeaderProps {
    workspace: boolean;
    title: string;
    path: string;
    renaming?: boolean;
    userSkill?: boolean;
    editing: boolean;
    saving: boolean;
    onOpen: () => void;
    onEdit?: () => void;
    onDelete: () => void;
    onCancel: () => void;
    onSave: () => void;
}

// The detail panels own their data and edit lifecycle. Only the document
// presentation is shared between a skill and a slash command.
export function CapabilityHeader({
    workspace, title, path, renaming, userSkill, editing, saving, onOpen, onEdit, onDelete, onCancel, onSave,
}: CapabilityHeaderProps) {
    const { t } = useTranslation('settings');
    const locationLabel = t(renaming ? 'resourceDetail.common.openAfterSave' : 'resourceDetail.common.openLocation');
    return (
        <div className={`flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] ${workspace ? 'pb-3' : 'bg-[var(--paper-inset)]/50 px-6 py-2'}`}>
            <div className="min-w-0 flex-1 basis-44">
                <div className="flex items-center gap-2">
                    <h3 className="truncate text-base font-semibold text-[var(--ink)]" title={title}>{title}</h3>
                    {userSkill && <span className="shrink-0 rounded-md bg-[var(--paper-inset)] px-2 py-0.5 text-xs text-[var(--ink-muted)]">
                        {t('agentSettings.capabilities.scopeUser')}
                    </span>}
                </div>
                <div className="flex items-center gap-1">
                    <span dir="rtl" className={`min-w-0 truncate text-left font-mono text-xs ${renaming ? 'text-[var(--accent)]' : 'text-[var(--ink-muted)]'}`} title={path}>
                        <bdi>{shortenPathForDisplay(path)}</bdi>
                    </span>
                    {renaming && <span className="shrink-0 text-xs text-[var(--accent)]">{t('resourceDetail.common.willRename')}</span>}
                    <button type="button" onClick={onOpen} disabled={renaming} title={locationLabel} aria-label={locationLabel}
                        className="shrink-0 rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] disabled:opacity-50">
                        <FolderOpenIcon className="size-3.5" />
                    </button>
                </div>
            </div>
            {editing ? (
                <div className="ml-auto flex items-center gap-1 text-sm font-medium">
                    <button type="button" disabled={saving} onClick={onDelete}
                        aria-label={t('resourceDetail.common.delete')} title={t('resourceDetail.common.delete')}
                        className="rounded-lg p-2 text-[var(--ink-muted)] hover:bg-[var(--error-bg)] hover:text-[var(--error)]">
                        <TrashIcon className="size-4" />
                    </button>
                    <button type="button" disabled={saving} onClick={onCancel} className="rounded-lg px-3 py-1.5 text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]">
                        {t('resourceDetail.common.cancel')}
                    </button>
                    <button type="button" onClick={onSave} disabled={saving}
                        className="flex items-center gap-1 rounded-lg bg-[var(--button-primary-bg)] px-3 py-1.5 text-[var(--button-primary-text)] hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50">
                        {saving ? <LoaderIcon className="size-3.5 animate-spin" /> : <SaveIcon className="size-3.5" />}
                        {t('resourceDetail.common.save')}
                    </button>
                </div>
            ) : onEdit && (
                <button type="button" onClick={onEdit}
                    className="ml-auto flex items-center gap-1 rounded-lg bg-[var(--button-dark-bg)] px-3 py-1.5 text-sm font-medium text-[var(--button-dark-text)] hover:bg-[var(--button-dark-bg-hover)]">
                    <EditIcon className="size-3.5" />{t('resourceDetail.common.edit')}
                </button>
            )}
        </div>
    );
}

interface CapabilityDocumentProps {
    kind: 'skill' | 'command';
    name: string;
    description: string;
    body: string;
    editing: boolean;
    focusBody: boolean;
    nameInputRef: RefObject<HTMLInputElement | null>;
    descriptionInputRef: RefObject<HTMLTextAreaElement | null>;
    onName: (value: string) => void;
    onDescription: (value: string) => void;
    onBody: (value: string) => void;
}

export function CapabilityDocument({
    kind, name, description, body, editing, focusBody, nameInputRef, descriptionInputRef, onName, onDescription, onBody,
}: CapabilityDocumentProps) {
    const { t } = useTranslation('settings');
    if (!editing) return <>
        {description && <p className="select-text text-sm leading-relaxed whitespace-pre-wrap text-[var(--ink-muted)] [overflow-wrap:anywhere]">{description}</p>}
        {body ? (
            <div className="ai-message-content select-text [overflow-wrap:anywhere]">
                <Markdown raw>{body}</Markdown>
            </div>
        ) : <p className="text-sm text-[var(--ink-muted)]">{t(`resourceDetail.${kind}.emptyContent`)}</p>}
    </>;

    const field = 'mt-1.5 block w-full rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm font-normal text-[var(--ink)] outline-none focus:border-[var(--accent-warm)]';
    return <>
        <label className="block text-sm font-medium text-[var(--ink)]">
            {t('resourceDetail.common.name')}
            <input ref={nameInputRef} type="text" value={name} onChange={event => onName(event.target.value)}
                placeholder={t(`resourceDetail.${kind}.namePlaceholder`)} className={field} />
        </label>
        <label className="block text-sm font-medium text-[var(--ink)]">
            {t('resourceDetail.common.description')}
            <textarea ref={descriptionInputRef} value={description} onChange={event => onDescription(event.target.value)}
                rows={2} placeholder={t(`resourceDetail.${kind}.descriptionPlaceholder`)}
                className={`${field} max-h-48 min-h-16 resize-y [field-sizing:content]`} />
        </label>
        <div>
            <p className="mb-1.5 text-sm font-medium text-[var(--ink)]">{t(`resourceDetail.${kind}.instructions`)}</p>
            <div className="h-[clamp(16rem,38dvh,30rem)] overflow-hidden rounded-lg border border-[var(--line)] bg-[var(--paper)]">
                <MonacoEditor value={body} onChange={onBody} language="markdown" autoFocus={focusBody} />
            </div>
        </div>
    </>;
}
