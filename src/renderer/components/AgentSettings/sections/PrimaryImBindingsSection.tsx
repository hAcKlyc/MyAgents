import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { listPrimaryImCandidates, updatePrimaryImBindings, type PrimaryImCandidate } from '@/api/primarySessionClient';
import { PlusIcon, CloseIcon } from '@/components/icons';
import { Popover } from '@/components/ui/Popover';
import type { AgentConfig, PrimaryImBinding } from '../../../../shared/types/agent';
import { ChannelPlatformIcon } from '../channelPlatform';

function matchesPeer(a: PrimaryImBinding, b: PrimaryImBinding): boolean {
  return a.channelId === b.channelId && a.sessionKey === b.sessionKey;
}

export default function PrimaryImBindingsSection({
  agent,
  onAgentChanged,
}: {
  agent: AgentConfig;
  onAgentChanged: () => Promise<void>;
}) {
  const { t } = useTranslation('settings');
  const anchor = useRef<HTMLButtonElement>(null);
  const [candidates, setCandidates] = useState<PrimaryImCandidate[]>([]);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const bindings = agent.primarySessionImBindings ?? [];

  useEffect(() => {
    let active = true;
    void listPrimaryImCandidates(agent.id).then(rows => {
      if (active) {
        setCandidates(rows);
        setError(false);
      }
    }).catch(() => {
      if (active) setError(true);
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [agent.id, agent.primarySessionImBindings, agent.channels, open]);

  async function save(next: PrimaryImBinding[]) {
    setSaving(true);
    setError(false);
    setOpen(false);
    try {
      await updatePrimaryImBindings(agent.id, next);
      await onAgentChanged();
      anchor.current?.focus({ preventScroll: true });
    } catch {
      setError(true);
      await onAgentChanged().catch(() => {});
    } finally {
      setSaving(false);
    }
  }

  const candidateRows = candidates.filter(candidate => !bindings.some(binding => matchesPeer(binding, candidate)));
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-4">
        <h4 className="text-sm font-semibold text-[var(--ink)]">{t('agentSettings.primaryBindings.title')}</h4>
        <button
          ref={anchor}
          type="button"
          aria-expanded={open}
          className="flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-[var(--line)] px-2.5 text-xs text-[var(--ink)] hover:bg-[var(--paper-inset)] focus-visible:outline-2 focus-visible:outline-[var(--accent)] disabled:opacity-50"
          disabled={saving}
          onClick={() => {
            if (!open) setLoading(true);
            setOpen(!open);
          }}
        >
          <PlusIcon className="h-3.5 w-3.5" />
          {t('agentSettings.primaryBindings.add')}
        </button>
      </div>
      {bindings.length === 0 && <p className="text-xs text-[var(--ink-muted)]">{t('agentSettings.primaryBindings.empty')}</p>}
      {bindings.map(binding => {
        const candidate = candidates.find(peer => matchesPeer(binding, peer));
        const channel = agent.channels.find(item => item.id === binding.channelId);
        const name = candidate?.displayName ?? binding.sourceId ?? binding.sessionKey;
        return (
          <div key={JSON.stringify([binding.channelId, binding.sessionKey])} className="flex h-10 items-center gap-2 rounded-md bg-[var(--paper-inset)] px-2.5">
            {channel && <ChannelPlatformIcon type={channel.type} className="h-4 w-4 shrink-0" />}
            <span className="min-w-0 flex-1 truncate text-sm text-[var(--ink)]">{name}</span>
            <span className="max-w-[36%] truncate text-xs text-[var(--ink-muted)]">{candidate?.channelName ?? channel?.name}</span>
            <button
              type="button"
              aria-label={t('agentSettings.primaryBindings.remove', { name })}
              className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-[var(--ink-muted)] hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--accent)] disabled:opacity-50"
              disabled={saving}
              onClick={() => void save(bindings.filter(peer => !matchesPeer(peer, binding)))}
            >
              <CloseIcon className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
      {error && <p role="alert" className="text-xs text-[var(--error)]">{t('agentSettings.primaryBindings.failed')}</p>}
      <Popover open={open} onClose={() => setOpen(false)} anchorRef={anchor} placement="bottom-end" className="w-64 p-1">
        {loading && <p role="status" className="px-3 py-2 text-xs text-[var(--ink-muted)]">{t('agentSettings.primaryBindings.loading')}</p>}
        {!loading && !error && candidateRows.length === 0 && (
          <p className="px-3 py-2 text-xs text-[var(--ink-muted)]">{t('agentSettings.primaryBindings.noCandidates')}</p>
        )}
        {!loading && candidateRows.map(candidate => (
          <button
            key={JSON.stringify([candidate.channelId, candidate.sessionKey])}
            type="button"
            disabled={saving}
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left hover:bg-[var(--paper-inset)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
            onClick={() => void save([...bindings, {
              channelId: candidate.channelId, sessionKey: candidate.sessionKey, sourceId: candidate.sourceId,
            }])}
          >
            <ChannelPlatformIcon type={candidate.platform} className="h-4 w-4 shrink-0" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm text-[var(--ink)]">{candidate.displayName}</span>
              <span className="block truncate text-xs text-[var(--ink-muted)]">{candidate.channelName}</span>
            </span>
          </button>
        ))}
      </Popover>
    </div>
  );
}
