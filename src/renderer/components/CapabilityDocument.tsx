import { useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { CopyIcon, EditIcon, FolderOpenIcon, LoaderIcon, TrashIcon, CapabilitiesIcon, TerminalIcon, HelperIcon } from '@/components/icons';
import Markdown from '@/components/Markdown';
import MonacoEditor from '@/components/MonacoEditor';
import { DropdownMenu, type DropdownMenuItem } from '@/components/ui/DropdownMenu';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { useToast } from '@/components/Toast';
import { copyPlainText } from '@/utils/clipboard';

interface CapabilityHeaderProps {
    workspace: boolean;
    title: string;
    path: string;
    renaming?: boolean;
    scope: 'user' | 'project';
    kind: 'skill' | 'command' | 'agent';
    system?: boolean;
    editing: boolean;
    saving: boolean;
    onOpen?: () => void;
    onEdit?: () => void;
    onDelete: () => void;
    onCancel: () => void;
    onSave: () => void;
}

// The original panel still owns the file operations, save lifecycle and confirmation.
export function CapabilityHeader({
    workspace, title, path, renaming, scope, kind, system, editing, saving, onOpen, onEdit, onDelete, onCancel, onSave,
}: CapabilityHeaderProps) {
    const { t } = useTranslation('settings');
    const toast = useToast();
    const [menu, setMenu] = useState(false);
    useCloseLayer(() => {
        if (!menu) return false;
        setMenu(false);
        return true;
    }, menu ? 260 : -1);
    const inherited = workspace && scope === 'user';
    const Icon = kind === 'skill' ? CapabilitiesIcon : kind === 'command' ? TerminalIcon : HelperIcon;
    const editLabel = { skill: 'capabilities.editSkill', command: 'capabilities.editCommand', agent: 'capabilities.editAgent' } as const;
    const fileActions: DropdownMenuItem[] = [];
    if (onOpen) fileActions.push({
        label: t('resourceDetail.common.openLocation'), icon: <FolderOpenIcon className="size-4" />, onClick: onOpen,
    });
    if (path) fileActions.push({
        label: t('capabilities.copyPath'), icon: <CopyIcon className="size-4" />, title: path,
        onClick: async () => {
            try {
                await copyPlainText(path);
                toast.success(t('capabilities.pathCopied'));
            } catch {
                toast.error(t('agentSettings.common.operationFailed'));
            }
        },
    });
    const removeActions: DropdownMenuItem[] = onEdit && !system ? [{
        label: t(inherited ? 'capabilities.globalDelete' : 'resourceDetail.common.delete'),
        icon: <TrashIcon className="size-4" />, danger: true, onClick: onDelete,
    }] : [];
    return <>
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--line-subtle)] pb-3">
            <div className="flex min-w-0 flex-1 basis-36 items-center gap-2" title={path}>
                <Icon className="size-4 shrink-0 text-[var(--accent-warm)]" />
                <h3 className="truncate text-base font-semibold text-[var(--ink)]" title={title}>{title}</h3>
                <span className="shrink-0 rounded-md bg-[var(--paper-inset)] px-2 py-0.5 text-xs text-[var(--ink-muted)]">
                    {t(system ? 'agentSettings.skillCommandList.systemRequired' : scope === 'user' ? 'agentSettings.capabilities.scopeUser' : 'agentSettings.capabilities.scopeProject')}
                </span>
            </div>
            <div className="ml-auto flex h-8 items-center gap-1 text-sm font-medium">
                {editing ? <>
                    <button type="button" disabled={saving} onClick={onCancel} className="h-8 rounded-lg px-3 text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]">
                        {t('resourceDetail.common.cancel')}
                    </button>
                    <button type="button" onClick={onSave} disabled={saving}
                        className="flex h-8 items-center gap-1 rounded-full bg-[var(--button-primary-bg)] px-3 text-[var(--button-primary-text)] hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50">
                        {saving && <LoaderIcon className="size-3.5 animate-spin" />}
                        {t('resourceDetail.common.save')}
                    </button>
                </> : <>
                    <DropdownMenu size="md" title={t('capabilities.more')} open={menu} onOpenChange={setMenu}
                        sections={[{ items: fileActions }, { items: removeActions }]} />
                    {onEdit && <button type="button" onClick={onEdit}
                        className="flex h-8 items-center gap-1 rounded-full bg-[var(--button-dark-bg)] px-3 text-[var(--button-dark-text)] hover:bg-[var(--button-dark-bg-hover)]">
                        <EditIcon className="size-3.5" />{t(inherited ? editLabel[kind] : 'resourceDetail.common.edit')}
                    </button>}
                </>}
            </div>
        </div>
        {editing && inherited && <p className="mt-3 shrink-0 rounded-lg bg-[var(--accent-warm-subtle)] px-3 py-2 text-xs text-[var(--accent-warm)]">{t('capabilities.editNotice')}</p>}
        {renaming && <p className="mt-2 shrink-0 truncate text-xs text-[var(--accent)]" title={path}>{t('resourceDetail.common.willRename')} · {path}</p>}
    </>;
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
        {kind === 'command' && description && <p className="select-text text-sm leading-relaxed whitespace-pre-wrap text-[var(--ink-muted)] [overflow-wrap:anywhere]">{description}</p>}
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
