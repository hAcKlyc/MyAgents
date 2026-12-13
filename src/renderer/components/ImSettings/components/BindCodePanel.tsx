import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckIcon, CopyIcon, MessageIcon } from '@/components/icons';
import { copyPlainText } from '@/utils/clipboard';

export default function BindCodePanel({
    bindCode,
    hasWhitelistUsers,
    embedded = false,
    platformName,
}: {
    bindCode: string;
    hasWhitelistUsers: boolean;
    embedded?: boolean;
    platformName?: string;
}) {
    const { t } = useTranslation('settings');
    const [copied, setCopied] = useState(false);
    const copyTimeoutRef = useRef<ReturnType<typeof setTimeout>>(undefined);
    const platformDisplayName = platformName ?? t('agentSettings.imComponents.defaultBindPlatform');

    useEffect(() => {
        return () => { if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current); };
    }, []);

    const handleCopy = useCallback(async () => {
        try {
            await copyPlainText(bindCode);
            setCopied(true);
            if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
            copyTimeoutRef.current = setTimeout(() => setCopied(false), 2000);
        } catch {
            // Clipboard not available
        }
    }, [bindCode]);

    if (embedded) {
        return (
            <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2">
                <div className="min-w-0 flex-1 basis-52">
                    <h4 className="text-sm font-medium text-[var(--ink)]">{t('agentSettings.imComponents.bindCodeTitle')}</h4>
                    <p className="mt-1 text-xs leading-relaxed text-[var(--ink-muted)]">
                        {t('agentSettings.channelDetail.bindCodeHint', { platform: platformDisplayName })}
                    </p>
                </div>
                <button type="button" onClick={handleCopy} title={t('agentSettings.imComponents.copyCode')}
                    className="flex max-w-full items-center gap-3 rounded-lg border border-[var(--line)] px-3 py-1.5 hover:bg-[var(--hover-bg)]">
                    <code className="select-text break-all font-mono text-sm font-semibold tracking-wider text-[var(--ink)]">{bindCode}</code>
                    <span className="sr-only">{t('agentSettings.imComponents.copyCode')}</span>
                    {copied ? <CheckIcon className="size-4 shrink-0 text-[var(--success)]" /> : <CopyIcon className="size-4 shrink-0 text-[var(--ink-muted)]" />}
                </button>
            </div>
        );
    }

    return (
        <div className="rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5">
            <div className="flex items-center gap-2 mb-3">
                <MessageIcon className="h-4 w-4 text-[var(--ink-muted)]" />
                <h3 className="text-sm font-semibold text-[var(--ink)]">
                    {t('agentSettings.imComponents.bindCodeTitle')}
                </h3>
                {!hasWhitelistUsers && (
                    <span className="rounded-full bg-[var(--info-bg)] px-2 py-0.5 text-xs font-medium text-[var(--info)]">
                        {t('agentSettings.imComponents.recommended')}
                    </span>
                )}
            </div>

            <p className="mb-4 text-xs text-[var(--ink-muted)]">
                {t('agentSettings.imComponents.bindCodeDescription', { platform: platformDisplayName })}
            </p>

            {/* Bind code display */}
            <div className="flex items-center gap-3">
                <code className="flex-1 rounded-lg bg-[var(--paper-inset)] px-4 py-3 text-center text-lg font-mono font-bold text-[var(--ink)] tracking-wider">
                    {bindCode}
                </code>
                <button
                    onClick={handleCopy}
                    className="flex-shrink-0 rounded-lg border border-[var(--line)] p-2.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
                    title={t('agentSettings.imComponents.copyCode')}
                >
                    {copied ? <CheckIcon className="h-4 w-4 text-[var(--success)]" /> : <CopyIcon className="h-4 w-4" />}
                </button>
            </div>

            {/* Instructions */}
            <div className="mt-4 space-y-2 text-xs text-[var(--ink-muted)]">
                <div className="flex items-start gap-2">
                    <span className="mt-0.5 flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-full bg-[var(--button-primary-bg)] text-xs font-bold text-[var(--button-primary-text)]">1</span>
                    <span>{t('agentSettings.imComponents.bindCodeStepOpen', { platform: platformDisplayName })}</span>
                </div>
                <div className="flex items-start gap-2">
                    <span className="mt-0.5 flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-full bg-[var(--button-primary-bg)] text-xs font-bold text-[var(--button-primary-text)]">2</span>
                    <span>{t('agentSettings.imComponents.bindCodeStepSend')}</span>
                </div>
                <div className="flex items-start gap-2">
                    <span className="mt-0.5 flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-full bg-[var(--button-primary-bg)] text-xs font-bold text-[var(--button-primary-text)]">3</span>
                    <span>{t('agentSettings.imComponents.bindingStepDone')}</span>
                </div>
            </div>
        </div>
    );
}
