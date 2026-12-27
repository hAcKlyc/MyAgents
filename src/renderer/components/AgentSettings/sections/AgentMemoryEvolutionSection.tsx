import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { currentSupportedLocale } from '@/i18n/format';
import type { AgentConfig } from '../../../../shared/types/agent';
import { teamMemorySettings } from '../../../../shared/proactiveAgentPolicy';
import { patchAgentConfig } from '@/config/services/agentConfigService';
import { useToast } from '@/components/Toast';
import { isTauriEnvironment } from '@/utils/browserMock';
import { listenWithCleanup } from '@/utils/tauriListen';
import {
  formatMemoryEvolutionRunTime,
  type MemoryEvolutionLastRun,
} from './memoryEvolutionStatus';

const jobs = ['gardener', 'molt'] as const;
type EvolutionStatus = Record<typeof jobs[number], MemoryEvolutionLastRun | null>;

interface AgentMemoryEvolutionSectionProps {
  agent: AgentConfig;
  team: boolean;
  workspacePath: string;
  onAgentChanged: () => void | Promise<void>;
}

export default function AgentMemoryEvolutionSection({
  agent,
  team,
  workspacePath,
  onAgentChanged,
}: AgentMemoryEvolutionSectionProps) {
  const { t } = useTranslation('settings');
  const toast = useToast();
  const toastRef = useRef(toast);
  const [runs, setRuns] = useState<EvolutionStatus | null>(null);

  useEffect(() => {
    toastRef.current = toast;
  }, [toast]);

  useEffect(() => {
    setRuns(null);
    if (!isTauriEnvironment()) return;

    const abortController = new AbortController();
    let generation = 0;
    const refreshLastRun = async () => {
      const request = ++generation;
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const status = await invoke<EvolutionStatus>('cmd_get_memory_evolution_status', {
          agentId: agent.id,
          workspacePath,
        });
        if (!abortController.signal.aborted && request === generation) setRuns(status);
      } catch (e) {
        console.warn('[AgentMemoryEvolutionSection] Memory evolution status read failed:', e);
      }
    };
    void refreshLastRun();
    void listenWithCleanup('cron:execution-complete', () => {
      void refreshLastRun();
    }, abortController.signal);
    return () => abortController.abort();
  }, [agent.id, workspacePath]);

  const ensureRuleSubstrate = useCallback(async (): Promise<boolean> => {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('cmd_ensure_memory_rule_substrate', {
        agentId: agent.id,
        workspacePath,
      });
      return true;
    } catch (e) {
      console.warn('[AgentMemoryEvolutionSection] Memory rule substrate ensure failed:', e);
      toastRef.current.error(t('agentSettings.memory.fileError'));
      return false;
    }
  }, [agent.id, workspacePath, t]);

  const enabled = team ? teamMemorySettings(agent).memoryEvolution.enabled : agent.memoryEvolution?.enabled ?? false;
  const handleToggle = useCallback(async () => {
    const nextEnabled = !enabled;
    if (nextEnabled) {
      const ok = await ensureRuleSubstrate();
      if (!ok) return;
    }
    try {
      // Rust reconciles managed tasks after the intent commits. Re-read that
      // authority even if task setup failed after the config write.
      await patchAgentConfig(agent.id, { memoryEvolutionEnabled: nextEnabled }, {
        memoryAutoUpdateReconcileFailure: 'throw',
      });
    } catch (e) {
      console.warn('[AgentMemoryEvolutionSection] Configure managed tasks failed:', e);
      toastRef.current.error(t('agentSettings.memoryEvolution.taskError'));
    } finally {
      await onAgentChanged();
    }
  }, [agent.id, enabled, ensureRuleSubstrate, onAgentChanged, t]);

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <h3 className="text-base font-semibold text-[var(--ink)]">
            {t('agentSettings.memoryEvolution.title')}
          </h3>
          <p className="mt-1 text-sm leading-relaxed text-[var(--ink-muted)]">
            {t(team ? 'agentSettings.memoryEvolution.teamDescription' : 'agentSettings.memoryEvolution.description')}
          </p>
        </div>
        <button
          type="button"
          role="switch" aria-label={t('agentSettings.memoryEvolution.title')}
          aria-checked={enabled}
          onClick={handleToggle}
          className={`relative h-6 w-11 shrink-0 cursor-pointer rounded-full transition-colors ${
            enabled ? 'bg-[var(--accent)]' : 'bg-[var(--line-strong)]'
          }`}
        >
          <span
            className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-[var(--toggle-thumb)] shadow transition-transform ${
              enabled ? 'translate-x-5' : 'translate-x-0'
            }`}
          />
        </button>
      </div>
      <dl className="space-y-2 border-t border-dashed border-[var(--line)] pt-3" aria-live="polite">
        {jobs.map(job => {
          const run = runs?.[job];
          const time = run ? formatMemoryEvolutionRunTime(run.executedAt, Date.now(), currentSupportedLocale()) : '';
          return (
            <div key={job} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <dt className="text-sm text-[var(--ink-secondary)]">
                {t(job === 'gardener' ? 'agentSettings.memoryEvolution.gardener' : 'agentSettings.memoryEvolution.molt')}
              </dt>
              <dd className={`text-xs ${run?.success === false ? 'text-[var(--danger)]' : 'text-[var(--ink-muted)]'}`}>
                {run && time
                  ? t(run.success ? 'agentSettings.memoryEvolution.lastRunSuccess' : 'agentSettings.memoryEvolution.lastRunFailure', { time })
                  : runs && t('agentSettings.memoryEvolution.noRuns')}
              </dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
}
