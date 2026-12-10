import { invoke } from '@tauri-apps/api/core';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import ConfirmDialog from '@/components/ConfirmDialog';
import { agentImSyncOffer, beginAgentImSyncApply, dismissAgentImSyncOffer, finishAgentImSyncApply, isAgentImSyncApplying, subscribeAgentImSync } from '@/config/agentImSyncChanges';
import { getPlatformLabel } from '@/utils/platformLabel';
import type { AgentImSyncResult } from '@/../shared/agentImSync';
import type { ChannelConfig } from '@/../shared/types/agent';

const textAction = 'min-h-8 px-1.5 text-sm enabled:hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] disabled:opacity-50';

type Offer = NonNullable<ReturnType<typeof agentImSyncOffer>>;
type Feedback = { offer: Offer } & (
    | { kind: 'preview' | 'completed'; result: AgentImSyncResult }
    | { kind: 'error' }
);

export default function AgentImSyncPrompt({ agentId, channels = [] }: {
    agentId: string;
    channels?: readonly Pick<ChannelConfig, 'id' | 'type'>[];
}) {
    const { t } = useTranslation('settings', { keyPrefix: 'agentSettings.imSync' });
    const offer = useSyncExternalStore(subscribeAgentImSync, () => agentImSyncOffer(agentId));
    const applying = useSyncExternalStore(subscribeAgentImSync, () => isAgentImSyncApplying(agentId));
    const [feedback, setFeedback] = useState<Feedback>();
    const [confirmation, setConfirmation] = useState<AgentImSyncResult>();
    const [busy, setBusy] = useState(false);
    const working = busy || applying;
    useEffect(() => {
        if (!offer) return;
        let active = true;
        const stillCurrent = () => active && agentImSyncOffer(agentId) === offer;
        void invoke<AgentImSyncResult>('cmd_sync_agent_im_defaults', { agentId, fields: offer.fields, allowReplacement: false })
            .then(result => {
                if (!stillCurrent()) return;
                if (!result.total && !result.unreadableChannels && !isAgentImSyncApplying(agentId)) {
                    setFeedback(undefined);
                    dismissAgentImSyncOffer(agentId, offer);
                } else {
                    setFeedback({ offer, kind: 'preview', result });
                }
            })
            .catch(() => { if (stillCurrent()) setFeedback({ offer, kind: 'error' }); });
        return () => { active = false; };
    }, [agentId, offer]);

    const currentFeedback = offer && feedback?.offer === offer ? feedback : undefined;
    const refreshing = !!offer && !currentFeedback;
    const sameBatch = !!offer && feedback?.offer.batch === offer.batch;
    const visibleFeedback = sameBatch || (!offer && feedback?.kind === 'completed') ? feedback : undefined;
    const visiblePlan = visibleFeedback?.kind === 'preview' ? visibleFeedback.result : undefined;
    const plan = currentFeedback?.kind === 'preview' ? currentFeedback.result : undefined;
    const result = visibleFeedback?.kind === 'completed' ? visibleFeedback.result : undefined;
    const error = visibleFeedback?.kind === 'error';
    if (!working && !result && !visiblePlan?.total && !visiblePlan?.unreadableChannels && !error) return null;

    const apply = async (approved?: AgentImSyncResult) => {
        if (!offer || !currentFeedback || busy || isAgentImSyncApplying(agentId)) return;
        setConfirmation(undefined);
        setBusy(true);
        let attempted = false;
        try {
            const current = approved ?? plan
                ?? await invoke<AgentImSyncResult>('cmd_sync_agent_im_defaults', {
                    agentId, fields: offer.fields, allowReplacement: false,
                });
            if (agentImSyncOffer(agentId) !== offer) return;
            if (current.replacements > 0 && !approved) {
                setFeedback({ offer, kind: 'preview', result: current });
                setConfirmation(current);
                return;
            }
            if (!beginAgentImSyncApply(agentId, offer)) return;
            attempted = true;
            const next = await invoke<AgentImSyncResult>('cmd_sync_agent_im_defaults', {
                agentId, fields: offer.fields, preview: current.preview, allowReplacement: !!approved,
            });
            if (agentImSyncOffer(agentId) === offer) {
                setFeedback({ offer, kind: 'completed', result: next });
                if (!next.failed && !next.unreadableChannels) dismissAgentImSyncOffer(agentId, offer);
            }
        } catch {
            if (agentImSyncOffer(agentId) === offer) setFeedback({ offer, kind: 'error' });
        } finally {
            if (attempted) finishAgentImSyncApply(agentId, offer);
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
    const affectedChannels = channels.filter(channel => visiblePlan?.channelIds.includes(channel.id));
    const platforms = affectedChannels.length === visiblePlan?.channelIds.length
        ? [...new Set(affectedChannels.map(channel => getPlatformLabel(channel.type)))]
        : [];
    const platformList = platforms.map(name => t('platformName', { name })).join(t('platformSeparator'));
    const primaryOnly = visiblePlan?.total === 1 && visiblePlan.includesPrimarySession;
    const prompt = t(primaryOnly
        ? platformList ? 'promptPrimaryWithPlatforms' : 'promptPrimary'
        : platformList ? 'promptWithPlatforms' : 'prompt', { platforms: platformList, count: visiblePlan?.total });

    return (
        <div aria-busy={working || refreshing} className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] pt-3">
            <p role="status" className="text-sm text-[var(--ink-muted)]">
                {working ? t('working') : error ? t('error') : summary
                    || (visiblePlan?.total ? prompt
                        : visiblePlan?.unreadableChannels ? t('unreadable', { count: visiblePlan.unreadableChannels }) : t('upToDate'))}
            </p>
            {offer && (
                <div className="ml-auto flex shrink-0 gap-3">
                    <button type="button" disabled={working || refreshing} onClick={() => void apply()}
                        className={`${textAction} font-medium text-[var(--accent)]`}>
                        {t(result?.failed || result?.unreadableChannels || error ? 'retry' : 'sync')}
                    </button>
                    <button type="button" disabled={working} onClick={() => {
                        setFeedback(undefined);
                        dismissAgentImSyncOffer(agentId, offer);
                    }} className={`${textAction} text-[var(--ink-muted)]`}>
                        {t('cancel')}
                    </button>
                </div>
            )}
            {!working && confirmation && plan === confirmation && (
                <ConfirmDialog title={t('confirmTitle')} message={t('confirmMessage', { count: plan.replacements })}
                    confirmText={t('sync')} confirmVariant="primary" disableEnterShortcut
                    onConfirm={() => void apply(confirmation)} onCancel={() => setConfirmation(undefined)} />
            )}
        </div>
    );
}
