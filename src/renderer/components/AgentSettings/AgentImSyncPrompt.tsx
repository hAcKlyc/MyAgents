import { invoke } from '@tauri-apps/api/core';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import ConfirmDialog from '@/components/ConfirmDialog';
import { agentImSyncOffer, dismissAgentImSyncOffer, markAgentImSyncAttempt, refreshNewerAgentImSyncOffer, subscribeAgentImSync } from '@/config/agentImSyncChanges';
import { getPlatformLabel } from '@/utils/platformLabel';
import type { AgentImSyncResult } from '@/../shared/agentImSync';
import type { ChannelConfig } from '@/../shared/types/agent';

const textAction = 'min-h-8 px-1.5 text-sm enabled:hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] disabled:opacity-50';

export default function AgentImSyncPrompt({ agentId, channels = [] }: {
    agentId: string;
    channels?: readonly Pick<ChannelConfig, 'id' | 'type'>[];
}) {
    const { t } = useTranslation('settings', { keyPrefix: 'agentSettings.imSync' });
    const offer = useSyncExternalStore(subscribeAgentImSync, () => agentImSyncOffer(agentId));
    const [preview, setPreview] = useState<{ offer: typeof offer; result: AgentImSyncResult }>();
    const [completed, setCompleted] = useState<{ offer: typeof offer; result: AgentImSyncResult }>();
    const [failed, setFailed] = useState<typeof offer>();
    const [confirmation, setConfirmation] = useState<AgentImSyncResult>();
    const [busy, setBusy] = useState(false);
    useEffect(() => {
        if (!offer) return;
        let active = true;
        void invoke<AgentImSyncResult>('cmd_sync_agent_im_defaults', { agentId, fields: offer.fields, allowReplacement: false })
            .then(result => { if (active) setPreview({ offer, result }); })
            .catch(() => { if (active) setFailed(offer); });
        return () => { active = false; };
    }, [agentId, offer]);

    const plan = offer && preview?.offer === offer ? preview.result : undefined;
    const result = completed && (!offer || offer === completed.offer) ? completed.result : undefined;
    const error = !!offer && failed === offer;
    if (!result && !plan?.total && !plan?.unreadableChannels && !error) return null;

    const apply = async (approved?: AgentImSyncResult) => {
        if (!offer || busy) return;
        setConfirmation(undefined);
        setBusy(true);
        setFailed(undefined);
        let attempted = false;
        try {
            const current = approved ?? (!result && !error ? plan : undefined)
                ?? await invoke<AgentImSyncResult>('cmd_sync_agent_im_defaults', {
                    agentId, fields: offer.fields, allowReplacement: false,
                });
            if (agentImSyncOffer(agentId) !== offer) return;
            if (current.replacements > 0 && !approved) {
                setPreview({ offer, result: current });
                setConfirmation(current);
                return;
            }
            markAgentImSyncAttempt(offer);
            attempted = true;
            const next = await invoke<AgentImSyncResult>('cmd_sync_agent_im_defaults', {
                agentId, fields: offer.fields, preview: current.preview, allowReplacement: !!approved,
            });
            setCompleted({ offer, result: next });
            if (!next.failed && !next.unreadableChannels) dismissAgentImSyncOffer(agentId, offer);
        } catch {
            setFailed(offer);
        } finally {
            if (attempted) refreshNewerAgentImSyncOffer(agentId, offer);
            setBusy(false);
        }
    };

    const summary = result && [
        result.saved ? t('saved', { count: result.saved }) : '',
        result.deferred ? t('deferred', { count: result.deferred }) : '',
        result.runtimePending ? t('runtimePending', { count: result.runtimePending }) : '',
        result.replaced ? t('replaced', { count: result.replaced }) : '',
        result.failed ? t('failed', { count: result.failed }) : '',
        result.unreadableChannels ? t('unreadable', { count: result.unreadableChannels }) : '',
    ].filter(Boolean).join(' · ');
    const affectedChannels = channels.filter(channel => plan?.channelIds.includes(channel.id));
    const platforms = affectedChannels.length === plan?.channelIds.length
        ? [...new Set(affectedChannels.map(channel => getPlatformLabel(channel.type)))]
        : [];
    const platformList = platforms.map(name => t('platformName', { name })).join(t('platformSeparator'));
    const prompt = platformList
        ? t('promptWithPlatforms', { platforms: platformList, count: plan?.total })
        : t('prompt', { count: plan?.total });

    return (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] pt-3">
            <p role="status" className="text-sm text-[var(--ink-muted)]">
                {busy ? t('working') : error ? t('error') : summary
                    || (plan?.total ? prompt
                        : plan?.unreadableChannels ? t('unreadable', { count: plan.unreadableChannels }) : t('upToDate'))}
            </p>
            {offer && (
                <div className="ml-auto flex shrink-0 gap-3">
                    <button type="button" disabled={busy} onClick={() => void apply()}
                        className={`${textAction} font-medium text-[var(--accent)]`}>
                        {t(result?.failed || result?.unreadableChannels || error ? 'retry' : 'sync')}
                    </button>
                    <button type="button" disabled={busy} onClick={() => {
                        setCompleted(undefined);
                        dismissAgentImSyncOffer(agentId, offer);
                    }} className={`${textAction} text-[var(--ink-muted)]`}>
                        {t('cancel')}
                    </button>
                </div>
            )}
            {confirmation && plan === confirmation && (
                <ConfirmDialog title={t('confirmTitle')} message={t('confirmMessage', { count: plan.replacements })}
                    confirmText={t('sync')} confirmVariant="primary" disableEnterShortcut
                    onConfirm={() => void apply(confirmation)} onCancel={() => setConfirmation(undefined)} />
            )}
        </div>
    );
}
