import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import ConfirmDialog from '@/components/ConfirmDialog';
import { useToast } from '@/components/Toast';
import { useConfig } from '@/hooks/useConfig';
import { removeAgentWorkspace } from '@/config/services/agentConfigService';
import { readLegacyAgentWorkspacePath } from '../../../shared/legacyAgentWorkspace';
import { unlinkedAgentRecords } from '../../../shared/agentWorkspaceIdentity';

export default function UnlinkedAgents() {
  const { t } = useTranslation('settings');
  const { config, projects, refreshConfig } = useConfig();
  const toast = useToast();
  const [target, setTarget] = useState<{ id: string; name: string } | null>(null);
  const [removing, setRemoving] = useState(false);
  const unlinked = unlinkedAgentRecords(projects, config.agents ?? []);

  async function remove() {
    if (!target || removing) return;
    setRemoving(true);
    try {
      await removeAgentWorkspace(target.id, null);
      setTarget(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('agentSettings.unlinked.removeFailed'));
    } finally {
      await refreshConfig().finally(() => setRemoving(false));
    }
  }

  if (!unlinked.length && !target) return null;
  return <section className="mb-6 space-y-3" aria-label={t('agentSettings.unlinked.title')}>
    <h3 className="text-sm font-semibold text-[var(--ink)]">{t('agentSettings.unlinked.title')}</h3>
    <ul className="divide-y divide-[var(--line)]">
      {unlinked.map(agent => <li key={agent.id} className="flex items-center gap-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm">{agent.name}</div>
          {readLegacyAgentWorkspacePath(agent) && <div className="break-all text-xs text-[var(--ink-muted)]">{readLegacyAgentWorkspacePath(agent)}</div>}
          <div className="break-all text-xs text-[var(--ink-muted)]">{agent.id}</div>
        </div>
        <button type="button" className="shrink-0 rounded-lg px-3 py-1.5 text-sm text-[var(--error)] hover:bg-[var(--paper-inset)]"
          onClick={() => setTarget({ id: agent.id, name: agent.name })}>
          {t('agentSettings.unlinked.remove')}
        </button>
      </li>)}
    </ul>
    {target && <ConfirmDialog
      title={t('agentSettings.unlinked.remove')}
      message={t('agentSettings.unlinked.confirm', { name: target.name })}
      confirmText={t('agentSettings.unlinked.remove')}
      confirmVariant="danger"
      loading={removing}
      onConfirm={remove}
      onCancel={() => setTarget(null)}
    />}
  </section>;
}
