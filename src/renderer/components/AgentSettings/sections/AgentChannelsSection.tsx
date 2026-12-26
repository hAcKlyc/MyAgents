// Each row opens channel details. Lifecycle actions live in the detail view.
// The picker, wizard and channel details share a single overlay.
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { Fragment, useState, useCallback, useRef, useEffect, useId, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Trans, useTranslation } from 'react-i18next';
import { currentSupportedLocale, formatPastRelativeTime } from '@/i18n/format';
import { TeamAiIcon, CloseIcon, ChevronRightIcon, LinkIcon } from '@/components/icons';
import type { AgentConfig, ChannelType } from '../../../../shared/types/agent';
import type { AgentStatusData, ChannelStatusData } from '@/hooks/useAgentStatuses';
import OverlayBackdrop from '@/components/OverlayBackdrop';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { dismissTopmost } from '@/utils/closeLayer';
import ChannelPlatformSelect from '../channels/ChannelPlatformSelect';
import ChannelWizard from '../channels/ChannelWizard';
import ChannelDetailView from '../channels/ChannelDetailView';
import { ChannelConnectionStatus, ChannelPlatformIcon, getChannelPlatformLabel } from '../channelPlatform';
import ChannelAddButton, { ChannelActionButton } from '../ChannelAddButton';
import { resolveChannelDisplayName } from '@/utils/channelDisplayName';
import { useOverlayOwnerActive } from '@/context/OverlayOwnerActiveContext';
import { matchesPeer, type TeamPeerFilter } from '@/features/team-ai/model';
import { useTeamAiData } from '@/features/team-ai/useTeamAiData';
import type { TeamChannel } from '@/../shared/teamAi';

interface AgentChannelsSectionProps {
  agent: AgentConfig;
  status?: AgentStatusData;
  statusLoading?: boolean;
  showBindings?: boolean;
  onOpenTeamAi?: (filter?: TeamPeerFilter) => void;
  onAgentChanged: () => void;
  /** Settings registry deep link. It opens this exact wizard once and returns
   * cancel/complete/close to the Channels section, never the platform picker. */
  initialAddPlatform?: ChannelType;
  onInitialAddPlatformConsumed?: () => void;
}

function TeamChannelSummary({ channel, name, loaded, onOpen, onRetry }: {
  channel?: TeamChannel;
  name: string;
  loaded: boolean;
  onOpen: (filter: TeamPeerFilter) => void;
  onRetry: () => void;
}) {
  const { t } = useTranslation('app');
  if (!loaded) return <span className="text-xs text-[var(--ink-muted)]">{t('teamAi.loading')}</span>;
  if (!channel || channel.loadError) {
    return <button type="button" className="relative self-start text-xs text-[var(--error)] hover:underline" onClick={onRetry}>
      {t('teamAi.loadFailedRetry')}
    </button>;
  }

  return (
    <span className="-ml-1 flex flex-wrap items-center gap-y-1 text-xs text-[var(--ink-muted)]">
      {(['private', 'group', 'custom', 'pending'] as const).map((kind, index) => {
        const count = channel.peers.filter(peer => matchesPeer(peer, kind)).length;
        if (!count && (kind === 'custom' || kind === 'pending')) return null;
        const pending = kind === 'pending';
        const text = pending ? t('teamAi.filters.pendingCount', { count }) : `${t(`teamAi.filters.${kind}`)} ${count}`;
        const label = t('teamAi.filters.view', { channel: name, category: text });
        return (
          <Fragment key={kind}>
            {index > 0 && !pending && <span aria-hidden="true" className="@max-[30rem]/channels:hidden">·</span>}
            <button
              type="button" aria-label={label} title={label}
              onClick={() => onOpen({ channelId: channel.channelId, kind })}
              className={`relative inline-flex min-h-5 items-center whitespace-nowrap rounded-md hover:underline hover:underline-offset-2 ${pending
                ? 'ml-1 gap-0.5 bg-[var(--warning-bg)] px-1.5 text-[var(--warning)]'
                : 'px-1 hover:text-[var(--accent)]'}`}
            >
              {text}
              {pending && <ChevronRightIcon className="size-3" />}
            </button>
          </Fragment>
        );
      })}
    </span>
  );
}

function getChannelStatus(status: AgentStatusData | undefined, channelId: string): ChannelStatusData | undefined {
  return status?.channels.find(ch => ch.channelId === channelId);
}

function ChannelExample({ type, children }: { type: ChannelType; children?: ReactNode }) {
  return (
    <span className="whitespace-nowrap text-[var(--ink-secondary)]">
      <span aria-hidden="true" className="mr-1 inline-block align-[-0.2em]">
        <ChannelPlatformIcon type={type} className="size-4" />
      </span>
      {children}
    </span>
  );
}

// Overlay state machine
/** Where a Channel overlay starts: the platform picker, a platform's wizard, or one Channel's detail. */
export type ChannelOverlayEntry =
  | { view: 'add'; platform?: ChannelType }
  | { view: 'detail'; channelId: string };

const CHANNEL_OVERLAY_Z_INDEX = 210;

function ChannelOverlayPanel({
  children,
  onClose,
}: {
  children: ReactNode;
  onClose: () => void;
}) {
  const { t } = useTranslation('settings');
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement;
    dialog.current?.focus({ preventScroll: true });
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  useCloseLayer(() => {
    onClose();
    return true;
  }, CHANNEL_OVERLAY_Z_INDEX);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposingEvent(event)) return;
      if (event.key !== 'Escape' || !dismissTopmost()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, []);

  return createPortal(
    <OverlayBackdrop onClose={onClose} className="z-[210]">
      <div
        ref={dialog} role="dialog" tabIndex={-1} aria-modal="true" aria-label={t('agentSettings.channels.title')}
        className="@container relative flex max-h-[90dvh] w-[min(94vw,47rem)] flex-col overflow-hidden rounded-2xl bg-[var(--paper-elevated)] shadow-2xl outline-none"
      >
        <button
          type="button" aria-label={t('agentSettings.channels.close')} onClick={onClose}
          className="absolute right-4 top-5 z-10 rounded-lg bg-[var(--paper-elevated)] p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
        >
          <CloseIcon className="h-5 w-5" />
        </button>
        <div className="min-h-0 overflow-y-auto overscroll-contain px-[clamp(1rem,5.4cqw,2.5rem)] pb-8">
          <div className="mx-auto max-w-2xl">
            {children}
          </div>
        </div>
      </div>
    </OverlayBackdrop>,
    document.body,
  );
}

export default function AgentChannelsSection({
  agent,
  status,
  statusLoading,
  showBindings = false,
  onOpenTeamAi,
  onAgentChanged,
  initialAddPlatform,
  onInitialAddPlatformConsumed,
}: AgentChannelsSectionProps) {
  const { t } = useTranslation('settings');
  const [overlay, setOverlay] = useState<ChannelOverlayEntry | null>(() => (
    initialAddPlatform ? { view: 'add', platform: initialAddPlatform } : null
  ));

  useEffect(() => {
    if (initialAddPlatform) onInitialAddPlatformConsumed?.();
  }, [initialAddPlatform, onInitialAddPlatformConsumed]);

  const closeOverlay = useCallback(() => {
    setOverlay(null);
    onAgentChanged();
  }, [onAgentChanged]);

  const channels = agent.channels ?? [];
  const ownerActive = useOverlayOwnerActive();
  const team = useTeamAiData(onOpenTeamAi && channels.length ? agent.id : undefined, null, ownerActive && !overlay);
  const rowId = useId();
  const openPicker = () => setOverlay({ view: 'add' });
  const online = channels.filter(channel => getChannelStatus(status, channel.id)?.status === 'online').length;
  return (
    <>
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 text-base font-semibold text-[var(--ink)]">
            {t('agentSettings.channels.title')}
            {channels.length > 0 && status && (
              <span className="text-xs font-normal text-[var(--ink-muted)]">
                {t('agentSettings.channels.onlineCount', { online, total: channels.length })}
              </span>
            )}
          </h3>
          <div className="flex flex-wrap items-center gap-2">
            {onOpenTeamAi && (
              <ChannelActionButton icon={<TeamAiIcon className="size-4 text-[var(--accent-warm)]" />} onClick={() => onOpenTeamAi()}>
                {t('app:teamAi.openPanel')}
              </ChannelActionButton>
            )}
            <ChannelAddButton onClick={openPicker} aria-haspopup="dialog">
              {t('agentSettings.channels.add')}
            </ChannelAddButton>
          </div>
        </div>
        <div className="@container/channels divide-y divide-[var(--line-subtle)] overflow-hidden rounded-xl border border-[var(--line)]">
          {!channels.length && (
            <button
              type="button"
              aria-haspopup="dialog"
              onClick={openPicker}
              className="group block min-h-[4.25rem] w-full rounded-xl px-4 py-4 text-center text-sm leading-6 text-balance text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--accent)]"
            >
              <Trans
                ns="settings"
                i18nKey="agentSettings.channels.empty"
                components={{
                  action: <span className="whitespace-nowrap font-medium text-[var(--accent-warm)] group-hover:underline" />,
                  wecom: <ChannelExample type="openclaw:wecom" />,
                  feishu: <ChannelExample type="openclaw:feishu" />,
                  telegram: <ChannelExample type="telegram" />,
                }}
              />
            </button>
          )}
          {channels.map((channel, index) => {
            const chStatus = getChannelStatus(status, channel.id);
            const platform = getChannelPlatformLabel(channel.type);
            const displayName = resolveChannelDisplayName(channel, chStatus, platform);
            const bound = showBindings && agent.primarySessionImBindings?.some(binding => binding.channelId === channel.id);
            const last = chStatus?.lastMessageAt ? Date.parse(chStatus.lastMessageAt) : NaN;
            const id = `${rowId}-${index}`;
            return (
              <div
                key={channel.id}
                className="relative flex min-h-16 w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 hover:bg-[var(--hover-bg)]"
              >
                <span aria-hidden="true" className="shrink-0"><ChannelPlatformIcon type={channel.type} className="size-7" /></span>
                <span className={`flex min-w-0 flex-1 flex-col gap-0.5 ${onOpenTeamAi ? '@max-[36rem]/channels:contents' : ''}`}>
                  {/* Stretch the detail hit area behind the independent summary links. */}
                  <button
                    type="button" aria-haspopup="dialog" aria-labelledby={`${id}-name ${id}-status`}
                    onClick={() => setOverlay({ view: 'detail', channelId: channel.id })}
                    className="min-w-0 flex-1 transform-none! text-left after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-[var(--accent)]"
                  >
                    <span id={`${id}-name`}>
                      <span className="block truncate text-sm font-semibold text-[var(--ink)]" title={displayName}>
                        {platform}
                        {displayName !== platform && <span className="font-normal text-[var(--ink-secondary)]"> · {displayName}</span>}
                      </span>
                      {showBindings && (
                        <span className="mt-0.5 flex items-center gap-1 text-xs text-[var(--ink-muted)]">
                          {bound && <LinkIcon aria-hidden="true" className="size-3.5 shrink-0" />}
                          {bound ? t('agentSettings.channels.bound') : t('agentSettings.channels.independent')}
                        </span>
                      )}
                    </span>
                  </button>
                  {onOpenTeamAi && (
                    <span className="@max-[36rem]/channels:order-last @max-[36rem]/channels:basis-full @max-[36rem]/channels:pl-10 @max-[30rem]/channels:pl-0">
                      <TeamChannelSummary
                        channel={team.error ? undefined : team.channels.find(item => item.channelId === channel.id)}
                        name={displayName} loaded={team.loaded} onOpen={onOpenTeamAi} onRetry={team.refresh}
                      />
                    </span>
                  )}
                </span>
                <span id={`${id}-status`} className="flex max-w-[45%] flex-col items-end gap-0.5 text-right">
                  <ChannelConnectionStatus status={chStatus?.status} enabled={channel.enabled} loading={statusLoading} />
                  {Number.isFinite(last) && (
                    <span className="text-xs text-[var(--ink-muted)]">
                      {t('agentSettings.channels.last', { time: formatPastRelativeTime(last, currentSupportedLocale()) })}
                    </span>
                  )}
                </span>
                <ChevronRightIcon aria-hidden="true" className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
              </div>
            );
          })}
        </div>
      </div>

      {/* === Unified Overlay Panel === */}
      {overlay && <ChannelOverlay agent={agent} entry={overlay} onClose={closeOverlay} onChanged={onAgentChanged} />}
    </>
  );
}

/**
 * The Channel page on its own: platform picker → wizard, or one Channel's detail.
 * Settings opens it over the Channels card; Team AI opens it directly, so closing it
 * returns to wherever it was opened from. A wizard entered directly (with a platform)
 * closes on cancel; one reached from the picker goes back to the picker.
 */
export function ChannelOverlay({ agent, entry, onClose, onChanged }: {
  agent: AgentConfig;
  entry: ChannelOverlayEntry;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [view, setView] = useState<ChannelOverlayEntry>(entry);
  const startedInWizard = entry.view === 'add' && !!entry.platform;
  return (
    <ChannelOverlayPanel key={view.view === 'add' && view.platform ? 'wizard' : view.view} onClose={onClose}>
      {view.view === 'add' && !view.platform && (
        <ChannelPlatformSelect onSelect={platform => setView({ view: 'add', platform })} onCancel={onClose} />
      )}
      {view.view === 'add' && view.platform && (
        <ChannelWizard
          agent={agent}
          platform={view.platform}
          onComplete={() => onClose()}
          onCancel={() => (startedInWizard ? onClose() : setView({ view: 'add' }))}
        />
      )}
      {view.view === 'detail' && (
        <ChannelDetailView agent={agent} channelId={view.channelId} onBack={onClose} onChanged={onChanged} />
      )}
    </ChannelOverlayPanel>
  );
}
