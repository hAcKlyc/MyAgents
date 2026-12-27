import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ALLOWED_IMAGE_MIME_TYPES, USER_IMAGE_ATTACHMENT_MAX_BYTES } from '../../shared/fileTypes';
import { track } from '@/analytics';
import { HelperModelPicker, type HelperModelPickerProps, resolveHelperSelection, type HelperRuntimeSelection } from '@/components/HelperModelPicker';
import ImagePreview from '@/components/ImagePreview';
import OverlayBackdrop from '@/components/OverlayBackdrop';
import SessionHistoryDropdown from '@/components/SessionHistoryDropdown';
import Tip from '@/components/Tip';
import { ArrowUpRightIcon, AttachIcon, CloseIcon, HelperIcon, HistoryIcon, LoaderIcon, SendIcon } from '@/components/icons';
import { ensureSelfAwarenessWorkspace } from '@/config/configService';
import type { Provider, ProviderVerifyStatus } from '@/config/types';
import { useConfigActions } from '@/config/useConfigActions';
import { useConfigData } from '@/config/useConfigData';
import { useOverlayOwnerActive } from '@/context/OverlayOwnerActiveContext';
import { useChatComposerKeydown } from '@/hooks/useChatComposerKeydown';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { useImageAttachments, type UseImageAttachmentsResult } from '@/hooks/useImageAttachments';
import { useBlockBulkClose } from '@/tab-workspace/bulkClose';
import { sendKeyHint } from '@/utils/chatSendKey';
import { dispatchHelperRequest } from '@/utils/dispatchHelperRequest';
import { isImeComposingEvent } from '@/utils/imeKeyboard';

interface SettingsHelperInboxProps {
    visible?: boolean;
    providers: Provider[];
    apiKeys: Record<string, string>;
    providerVerifyStatus: Record<string, ProviderVerifyStatus>;
    appVersion: string;
    runtimeSelection?: HelperRuntimeSelection;
    initialProviderId?: string;
    initialModel?: string;
    onModelChange?: HelperModelPickerProps['onChange'];
}

const IMAGE_LIMIT = 5;
const iconButton = 'compact-action text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]';

// The draft lives with the Settings tab. Closing the composer or visiting another
// section must not discard text, files, or the helper's current model selection.
export default function SettingsHelperInbox({ visible = true, appVersion, ...modelProps }: SettingsHelperInboxProps) {
    const { t } = useTranslation('settings');
    const [view, setView] = useState<'bar' | 'composer' | 'history'>('bar');
    const [text, setText] = useState('');
    const attachments = useImageAttachments({ maxImages: IMAGE_LIMIT });
    const { images, clear, dragHandlers, isDragging } = attachments;
    const hasContent = text.trim().length > 0 || images.length > 0;
    useBlockBulkClose(hasContent || attachments.reading);
    const composeButton = useRef<HTMLButtonElement>(null);
    const historyButton = useRef<HTMLButtonElement>(null);
    const { projects } = useConfigData();
    const { addProject, patchProject } = useConfigActions();
    const helperAgentDir = projects.find(project => project.internal)?.path;
    const historyEnsuring = useRef(false);
    const sending = useRef(false);
    const [isSending, setIsSending] = useState(false);
    const mounted = useRef(false);
    useEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
    }, []);

    const collapse = useCallback(() => {
        setView('bar');
        composeButton.current?.focus({ preventScroll: true });
    }, []);

    const openHistory = async () => {
        if (view === 'history') {
            setView('bar');
            return;
        }
        historyButton.current?.focus({ preventScroll: true });
        setView('history');
        // Only create the internal workspace on demand. The dropdown reads its
        // path from ConfigProvider and opens only if history is still requested.
        if (helperAgentDir || historyEnsuring.current) return;
        historyEnsuring.current = true;
        try {
            const project = await ensureSelfAwarenessWorkspace(projects, addProject, patchProject);
            if (!project) throw new Error('Helper workspace unavailable');
        } catch (error) {
            console.warn('[SettingsHelperInbox] Failed to open history', error);
            if (mounted.current) setView(current => current === 'history' ? 'bar' : current);
        } finally {
            historyEnsuring.current = false;
        }
    };

    if (!visible) return null;

    const { runtimeSelection, providers, apiKeys, providerVerifyStatus, initialProviderId, initialModel } = modelProps;
    const option = runtimeSelection?.option ?? 'builtin';
    const native = option !== 'builtin' && option !== 'dsh';
    const picked = resolveHelperSelection(option, providers, apiKeys, providerVerifyStatus, initialProviderId, initialModel);
    const hasValidModel = native || !!picked.providerId && !!picked.model;
    const canSend = hasContent && hasValidModel && !isSending && !attachments.reading;

    const send = () => {
        if (!canSend || sending.current) return;
        sending.current = true;
        setIsSending(true);
        track('bug_report_submit', { has_screenshot: images.length > 0 });
        dispatchHelperRequest({
            description: text,
            providerId: picked.providerId || undefined,
            model: picked.model || undefined,
            ...(runtimeSelection ? { runtime: option === 'managed-codex' ? 'codex' : option,
                runtimeSource: option === 'managed-codex' ? 'managed-provider' as const : native ? 'system-cli' as const : undefined } : {}),
            appVersion,
            images,
            assistantEntry: 'settings',
            onLaunchResult: (launched) => {
                if (!mounted.current) return;
                sending.current = false;
                setIsSending(false);
                if (!launched) return;
                setText('');
                clear();
                setView('bar');
            },
        });
    };

    const summary = hasContent
        ? t('helper.draft', { content: text.trim() || t('helper.draftImages', { count: images.length }) })
        : t('helper.intro');
    const dragging = isDragging && view !== 'composer';

    return (
        <>
            <div
                className={`@container flex items-center rounded-lg border pr-2.5 transition-colors ${dragging ? 'border-[var(--accent)] bg-[var(--accent-warm-subtle)]' : 'border-[var(--line)] bg-[var(--paper-elevated)] hover:border-[var(--line-strong)]'}`}
                {...(isSending ? {} : dragHandlers)}
                onDrop={event => {
                    event.preventDefault();
                    if (isSending) return;
                    dragHandlers.onDrop(event);
                    if (Array.from(event.dataTransfer.files).some(file => ALLOWED_IMAGE_MIME_TYPES.includes(file.type))) {
                        setView('composer');
                    }
                }}
            >
                <button
                    type="button"
                    ref={composeButton}
                    aria-label={t(hasContent ? 'helper.resumeLabel' : 'helper.askLabel')}
                    aria-haspopup="dialog"
                    onClick={() => setView('composer')}
                    className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-3.5 py-2.75 text-left text-sm whitespace-nowrap text-[var(--ink)]"
                >
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-[var(--accent-warm-subtle)] text-[var(--accent)]">
                        <HelperIcon className="size-4.5" />
                    </span>
                    <span className="font-semibold">{t('helper.title')}</span>
                    <span className="truncate text-[var(--ink-muted)] @max-[400px]:hidden">{dragging ? t('helper.dropImages') : summary}</span>
                    <span className="ml-auto flex items-center gap-1 font-medium text-[var(--accent)]">
                        {hasContent ? t('helper.resume') : t('helper.ask')}
                        <ArrowUpRightIcon className="size-3.5" />
                    </span>
                </button>
                <span className="mr-1 h-4 w-px bg-[var(--line)]" />
                <button
                    type="button"
                    ref={historyButton}
                    onMouseDown={e => e.stopPropagation()}
                    onClick={openHistory}
                    aria-expanded={view === 'history'}
                    className={`${iconButton} gap-1.5 px-2.5 text-sm font-medium ${view === 'history' ? 'bg-[var(--paper-inset)]' : ''}`}
                >
                    <HistoryIcon className="size-4" />
                    {t('helper.history')}
                </button>
            </div>
            {helperAgentDir && (
                <SessionHistoryDropdown
                    agentDir={helperAgentDir}
                    currentSessionId={null}
                    onSelectSession={resumeSessionId => {
                        setView('bar');
                        dispatchHelperRequest({ description: '', appVersion, resumeSessionId });
                    }}
                    isOpen={view === 'history'}
                    onClose={() => setView('bar')}
                    triggerRef={historyButton}
                />
            )}
            {view === 'composer' && (
                <HelperComposer
                    text={text}
                    onTextChange={setText}
                    attachments={attachments}
                    picker={{
                        runtimeSelection, providers, apiKeys, verifyStatus: providerVerifyStatus,
                        value: picked, onChange: modelProps.onModelChange,
                    }}
                    hasValidModel={hasValidModel}
                    canSend={canSend}
                    isSending={isSending}
                    onSend={send}
                    onClose={collapse}
                    onHistory={openHistory}
                />
            )}
        </>
    );
}

interface HelperComposerProps {
    text: string;
    onTextChange: (text: string) => void;
    attachments: UseImageAttachmentsResult;
    picker: HelperModelPickerProps;
    hasValidModel: boolean;
    canSend: boolean;
    isSending: boolean;
    onSend: () => void;
    onClose: () => void;
    onHistory: () => void;
}

function HelperComposer({
    text, onTextChange, attachments, picker, hasValidModel, canSend, isSending, onSend, onClose, onHistory,
}: HelperComposerProps) {
    const { t } = useTranslation('settings');
    const ownerActive = useOverlayOwnerActive();
    const input = useRef<HTMLTextAreaElement>(null);
    const fileInput = useRef<HTMLInputElement>(null);
    const menuOpen = useRef(false);
    const [preview, setPreview] = useState<string>();
    const { images, addFiles, removeAt, pasteHandler, dragHandlers, isDragging } = attachments;
    const previewImage = images.find(image => image.id === preview);
    const { sendShortcut, ...keyHandlers } = useChatComposerKeydown(onSend);
    const { shortcut } = sendKeyHint(sendShortcut, navigator.platform.toLowerCase().includes('mac'));
    const submitTip = !text.trim() && !images.length
        ? t('helper.emptyTip') : !hasValidModel ? t('helper.configureModelTip') : t('helper.send');

    useCloseLayer(() => { onClose(); return true; }, 180);
    useEffect(() => {
        if (!ownerActive || previewImage) return;
        input.current?.focus({ preventScroll: true });
        const handleEscape = (event: KeyboardEvent) => {
            if (event.key !== 'Escape' || event.defaultPrevented || menuOpen.current || isImeComposingEvent(event)) return;
            onClose();
        };
        document.addEventListener('keydown', handleEscape);
        return () => document.removeEventListener('keydown', handleEscape);
    }, [ownerActive, previewImage, onClose]);

    const imageHint = t('helper.attachmentHint', { limit: IMAGE_LIMIT, size: USER_IMAGE_ATTACHMENT_MAX_BYTES / 1024 / 1024 });
    return (
        <>
            <OverlayBackdrop portal onClose={onClose} className="z-[180] px-4">
                <div
                    role="dialog"
                    aria-modal="true"
                    aria-label={t('helper.title')}
                    inert={!!previewImage}
                    className={`glass-panel max-h-[90dvh] w-full max-w-[630px] overflow-y-auto overscroll-contain px-5 ${isDragging ? 'ring-2 ring-[var(--accent)]' : ''}`}
                    {...(isSending ? {} : dragHandlers)}
                    onKeyDown={event => {
                        if (event.key !== 'Tab' || menuOpen.current || previewImage) return;
                        const controls = event.currentTarget.querySelectorAll<HTMLElement>('button:enabled:not([inert] *), textarea:not([inert] *)');
                        const first = controls[0];
                        const last = controls[controls.length - 1];
                        if (event.target === (event.shiftKey ? first : last)) {
                            event.preventDefault();
                            (event.shiftKey ? last : first)?.focus();
                        }
                    }}
                >
                    <header className="flex items-center gap-1 pt-4">
                        <h2 className="mr-auto flex items-center gap-2 text-base font-semibold text-[var(--ink)]">
                            <HelperIcon className="size-5 text-[var(--accent)]" />
                            {t('helper.title')}
                        </h2>
                        <Tip label={t('helper.history')}>
                            <button type="button" aria-label={t('helper.history')} className={iconButton} onClick={onHistory} disabled={isSending}>
                                <HistoryIcon className="size-4" />
                            </button>
                        </Tip>
                        <Tip label={t('helper.collapse')} shortcut="Esc">
                            <button type="button" aria-label={t('helper.collapse')} onClick={onClose} className={iconButton}>
                                <CloseIcon className="size-4" />
                            </button>
                        </Tip>
                    </header>
                    <div className="py-4" inert={isSending}>
                        <textarea
                            ref={input}
                            value={text}
                            onChange={event => onTextChange(event.target.value)}
                            {...keyHandlers}
                            onPaste={pasteHandler}
                            aria-label={t('helper.ask')}
                            placeholder={t('helper.placeholder')}
                            rows={4}
                            className="block w-full resize-none overflow-y-auto border-0 bg-transparent text-base text-[var(--ink)] caret-[var(--accent-warm)] placeholder:text-[var(--ink-muted)] focus:outline-none"
                        />
                        {images.length > 0 && (
                            <div className="mt-3 flex flex-wrap gap-3">
                                {images.map((image, index) => (
                                    <div key={image.id} className="relative">
                                        <button type="button" onClick={() => setPreview(image.id)} className="block rounded-md">
                                            <img src={image.preview} alt={image.file.name || t('helper.attachmentAlt')} className="size-16 rounded-md object-cover" />
                                        </button>
                                        <button
                                            type="button"
                                            aria-label={t('helper.removeImage', { index: index + 1 })}
                                            onClick={() => removeAt(image.id)}
                                            className="absolute -top-1.5 -right-1.5 flex size-5 items-center justify-center rounded-full bg-[var(--ink)]/70 text-[var(--paper)] hover:bg-[var(--ink)]"
                                        >
                                            <CloseIcon className="size-3" />
                                        </button>
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                    <div className="flex items-center gap-2 border-t border-[var(--line-subtle)] py-3">
                        <input
                            ref={fileInput}
                            disabled={isSending}
                            type="file"
                            accept={ALLOWED_IMAGE_MIME_TYPES.join(',')}
                            multiple
                            hidden
                            onChange={event => {
                                addFiles(Array.from(event.target.files ?? []));
                                event.target.value = '';
                            }}
                        />
                        <Tip label={t('helper.addImage')} shortcut={imageHint}>
                            <button type="button" aria-label={t('helper.addImage')} className={iconButton} onClick={() => fileInput.current?.click()} disabled={isSending}>
                                <AttachIcon className="size-4.5" />
                            </button>
                        </Tip>
                        <div className="mr-auto flex min-w-0 flex-wrap items-center gap-1 [&>button]:max-w-full" inert={isSending}>
                            <HelperModelPicker
                                {...picker}
                                placement="top-start"
                                onOpenChange={open => { menuOpen.current = open; }}
                                onNavigateToProviders={onClose}
                                onNavigateToRuntimeSettings={onClose}
                            />
                        </div>
                        <Tip label={submitTip} shortcut={canSend ? shortcut : undefined} position="top" align="end">
                            <button
                                type="button"
                                disabled={!canSend}
                                onClick={onSend}
                                className="flex items-center gap-1.5 rounded-lg bg-[var(--button-primary-bg)] px-3.5 py-1.5 text-sm font-medium whitespace-nowrap text-[var(--button-primary-text)] hover:bg-[var(--button-primary-bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                            >
                                {isSending ? <LoaderIcon className="size-3.5 animate-spin" /> : <SendIcon className="size-3.5" />}
                                {t('helper.send')}
                            </button>
                        </Tip>
                    </div>
                </div>
            </OverlayBackdrop>
            {ownerActive && previewImage && (
                <ImagePreview src={previewImage.preview} name={previewImage.file.name} onClose={() => setPreview(undefined)} />
            )}
        </>
    );
}
