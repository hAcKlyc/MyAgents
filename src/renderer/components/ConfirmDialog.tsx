import { useOverlayOwnerActive } from '@/context/OverlayOwnerActiveContext';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { LoaderIcon } from '@/components/icons';
import { useTranslation } from 'react-i18next';

import { useCloseLayer } from '@/hooks/useCloseLayer';
import OverlayBackdrop from '@/components/OverlayBackdrop';

interface ConfirmDialogProps {
    title: string;
    message: React.ReactNode;
    confirmText?: string;
    cancelText?: string;
    confirmLabel?: string; // Deprecated, use confirmText
    cancelLabel?: string;  // Deprecated, use cancelText
    confirmVariant?: 'danger' | 'primary';
    danger?: boolean; // Deprecated, use confirmVariant
    loading?: boolean;
    /**
     * When true, suppress the global Enter-to-confirm shortcut. Use for
     * confirmations triggered automatically as a safety net (e.g. Bug #123's
     * IME-duplication guard) where the user just pressed Enter to send and
     * a reflexive second Enter must NOT silently confirm a danger action.
     * Escape-to-cancel stays on, button clicks still work.
     */
    disableEnterShortcut?: boolean;
    onConfirm: () => void;
    onCancel: () => void;
}

export default function ConfirmDialog({
    title,
    message,
    confirmText,
    cancelText,
    confirmLabel,
    cancelLabel,
    confirmVariant,
    danger = false,
    loading = false,
    disableEnterShortcut = false,
    onConfirm,
    onCancel
}: ConfirmDialogProps) {
    const cancelButton = useRef<HTMLButtonElement>(null);
    const confirmButton = useRef<HTMLButtonElement>(null);
    const ownerActive = useOverlayOwnerActive();
    const { t } = useTranslation('common');
    // Cmd+W dismissal: z-[300] matches the component's CSS z-index
    const isTopmost = useCloseLayer(() => { if (!loading) onCancel(); return true; }, 300, { deferNavigation: true });

    // Support both old and new props
    const finalConfirmText = confirmText || confirmLabel || t('actions.confirm');
    const finalCancelText = cancelText || cancelLabel || t('actions.cancel');
    const isDanger = confirmVariant === 'danger' || danger;

    // Keyboard: Enter to confirm (unless disabled), Escape to cancel
    const handleKeyDown = useCallback((e: KeyboardEvent) => {
        if (e.defaultPrevented || isImeComposingEvent(e) || loading || !isTopmost()) return;
        if (e.key === 'Tab') {
            e.preventDefault();
            e.stopImmediatePropagation();
            const toConfirm = e.target === cancelButton.current || (e.shiftKey && e.target !== confirmButton.current);
            (toConfirm ? confirmButton : cancelButton).current?.focus();
            return;
        }
        if (e.key === 'Enter') {
            // Native button activation respects keyboard focus, especially Cancel.
            const onButton = e.target === cancelButton.current || e.target === confirmButton.current;
            if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) {
                if (onButton) e.preventDefault();
                return;
            }
            if (onButton || disableEnterShortcut) return;
            e.stopImmediatePropagation();
            e.preventDefault();
            onConfirm();
        } else if (e.key === 'Escape') {
            e.stopImmediatePropagation();
            e.preventDefault();
            onCancel();
        }
    }, [loading, disableEnterShortcut, onConfirm, onCancel, isTopmost]);

    useEffect(() => {
        if (!ownerActive) return;
        document.addEventListener('keydown', handleKeyDown);
        return () => document.removeEventListener('keydown', handleKeyDown);
    }, [handleKeyDown, ownerActive]);

    // Portal to body so z-[300] competes at the root stacking context. Without
    // this, any caller whose ancestor creates a stacking context renders this
    // dialog behind sibling FloatingPortal content (Popover/DropdownMenu) at
    // body level — observed 2026-05-08 with SessionHistoryDropdown.
    return createPortal(
        <OverlayBackdrop onClose={loading ? undefined : onCancel} className="z-[300] px-4">
            <div role="alertdialog" aria-modal="true" aria-label={title} className="glass-panel w-full max-w-sm">
                <div className="border-b border-[var(--line)] px-5 py-4">
                    <div className="break-words text-lg font-semibold text-[var(--ink)]">{title}</div>
                </div>
                <div className="px-5 py-4">
                    {/* `whitespace-pre-line` lets callers pass multi-line messages via `\n`
                        (e.g. Runtime-switch dialog's three-line explanation). Single-line
                        callers render identically. */}
                    <p className="whitespace-pre-line text-sm leading-relaxed text-[var(--ink-muted)]">{message}</p>
                </div>
                <div className="flex justify-end gap-2 border-t border-[var(--line)] px-5 py-3">
                    <button
                        type="button"
                        ref={cancelButton}
                        onClick={onCancel}
                        disabled={loading}
                        className="rounded-full bg-[var(--button-secondary-bg)] px-4 py-1.5 text-sm font-semibold text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)] disabled:opacity-50"
                    >
                        {finalCancelText}
                    </button>
                    <button
                        type="button"
                        ref={confirmButton}
                        onClick={onConfirm}
                        disabled={loading}
                        className={`flex items-center gap-1.5 rounded-full px-4 py-1.5 text-sm font-semibold transition-colors disabled:opacity-50 ${isDanger
                            ? 'bg-[var(--error)] text-[var(--on-error)] hover:brightness-110'
                            : 'bg-[var(--button-primary-bg)] text-[var(--button-primary-text)] hover:bg-[var(--button-primary-bg-hover)]'
                            }`}
                    >
                        {loading && <LoaderIcon className="h-3 w-3 animate-spin" />}
                        {finalConfirmText}
                    </button>
                </div>
            </div>
        </OverlayBackdrop>,
        document.body,
    );
}
