// Agent memory auto-update section (v0.1.43)
import { useState, useCallback, useRef, useEffect, Suspense, lazy } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDownIcon } from '@/components/icons';
import type { AgentConfig } from '../../../../shared/types/agent';
import type { MemoryAutoUpdateConfig } from '../../../../shared/types/im';
import { DEFAULT_MEMORY_AUTO_UPDATE_CONFIG } from '../../../../shared/types/im';
import { teamMemorySettings } from '../../../../shared/proactiveAgentPolicy';
import { patchAgentConfig } from '@/config/services/agentConfigService';
import { useToast } from '@/components/Toast';

const FilePreviewModal = lazy(() => import('../../FilePreviewModal'));

interface AgentMemoryUpdateSectionProps {
  agent: AgentConfig;
  team: boolean;
  workspacePath: string;
  onAgentChanged: () => void | Promise<void>;
}

const INTERVAL_OPTIONS = [24, 48, 72] as const;

export default function AgentMemoryUpdateSection({ agent, team, workspacePath, onAgentChanged }: AgentMemoryUpdateSectionProps) {
  const { t } = useTranslation('settings');
  const config = team ? teamMemorySettings(agent).memoryAutoUpdate : agent.memoryAutoUpdate;

  const toast = useToast();
  const toastRef = useRef(toast);
  useEffect(() => { toastRef.current = toast; }, [toast]);

  const [previewFile, setPreviewFile] = useState<{ workspace: string; content: string } | null>(null);
  const [moreSettingsOpen, setMoreSettingsOpen] = useState(false);
  const [thresholdDraft, setThresholdDraft] = useState<string | null>(null);

  const updateConfig = useCallback(async (patch: Partial<MemoryAutoUpdateConfig>) => {
    try {
      await patchAgentConfig(agent.id, {
        memoryAutoUpdatePatch: patch,
      }, {
        memoryAutoUpdateReconcileFailure: 'throw',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[AgentMemoryUpdateSection] Memory update settings were not fully applied:', error);
      toastRef.current.error(t('agentSettings.memory.taskReconcileFailed', { message }));
    } finally {
      await onAgentChanged();
    }
  }, [agent.id, onAgentChanged, t]);

  const ensureRuleSubstrate = useCallback(async (): Promise<boolean> => {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('cmd_ensure_memory_rule_substrate', {
        agentId: agent.id,
        workspacePath,
      });
      return true;
    } catch (e) {
      console.warn('[AgentMemoryUpdateSection] Memory rule substrate ensure failed:', e);
      toastRef.current.error(t('agentSettings.memory.fileError'));
      return false;
    }
  }, [agent.id, workspacePath, t]);

  // Read or create file via Rust invoke (bypasses Tauri fs plugin scope)
  const ensureFile = useCallback(async (): Promise<{ ok: boolean; content: string }> => {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const result = await invoke<{ content: string; created: boolean }>('cmd_ensure_update_memory_file', {
        agentId: agent.id,
        workspacePath,
      });
      if (result.created) {
        toastRef.current.success(t('agentSettings.memory.createdFile'));
      }
      return { ok: true, content: result.content };
    } catch (e) {
      console.warn('[AgentMemoryUpdateSection] File operation failed:', e);
      toastRef.current.error(t('agentSettings.memory.fileError'));
      return { ok: false, content: '' };
    }
  }, [agent.id, workspacePath, t]);

  const handleToggle = useCallback(async () => {
    const newEnabled = !(config?.enabled ?? false);
    if (newEnabled) {
      const substrate = await ensureRuleSubstrate();
      if (!substrate) return;
    }
    await updateConfig({ enabled: newEnabled });
  }, [config?.enabled, ensureRuleSubstrate, updateConfig]);

  const handleOpenFile = useCallback(async () => {
    const { ok, content } = await ensureFile();
    if (!ok) return;
    setPreviewFile({ workspace: workspacePath, content });
  }, [ensureFile, workspacePath]);

  const enabled = config?.enabled ?? false;
  const intervalHours = config?.intervalHours ?? 24;
  const queryThreshold = config?.queryThreshold ?? DEFAULT_MEMORY_AUTO_UPDATE_CONFIG.queryThreshold;
  const windowStart = config?.updateWindowStart ?? DEFAULT_MEMORY_AUTO_UPDATE_CONFIG.updateWindowStart;
  const windowEnd = config?.updateWindowEnd ?? DEFAULT_MEMORY_AUTO_UPDATE_CONFIG.updateWindowEnd;

  // Last batch info
  const lastBatchAt = config?.lastBatchAt;
  const lastBatchCount = config?.lastBatchSessionCount;
  let lastBatchLabel = '';
  if (lastBatchAt) {
    const dt = new Date(lastBatchAt);
    const diffMs = Date.now() - dt.getTime();
    const diffH = Math.floor(diffMs / 3600000);
    if (diffH < 1) lastBatchLabel = t('agentSettings.memory.lessThanHourAgo');
    else if (diffH < 24) lastBatchLabel = t('agentSettings.memory.hoursAgo', { count: diffH });
    else lastBatchLabel = t('agentSettings.memory.daysAgo', { count: Math.floor(diffH / 24) });
    if (lastBatchCount !== undefined && lastBatchCount !== null) {
      lastBatchLabel += ` · ${t('agentSettings.memory.sessionsUpdated', { count: lastBatchCount })}`;
    }
  }

  return (
    <>
      <div className="space-y-4">
        {/* Header + Toggle */}
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="text-base font-semibold text-[var(--ink)]">{t('agentSettings.memory.title')}</h3>
            <p className="mt-1 text-sm leading-relaxed text-[var(--ink-muted)]">
              {t('agentSettings.memory.descriptionPrefix')}{' '}
              <button
                type="button"
                onClick={handleOpenFile}
                className="rounded bg-[var(--accent-warm-subtle)] px-1 py-0.5 font-mono text-xs text-[var(--accent-warm)] hover:underline cursor-pointer"
              >
                UPDATE_MEMORY.md
              </button>
              {' '}{t(team ? 'agentSettings.memory.teamDescriptionSuffix' : 'agentSettings.memory.descriptionSuffix')}
            </p>
          </div>
          <button
            type="button"
            role="switch" aria-label={t('agentSettings.memory.title')}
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

        {enabled && (
          <div>
            <button
              type="button"
              aria-expanded={moreSettingsOpen}
              onClick={() => setMoreSettingsOpen(open => !open)}
              className="flex items-center gap-2 text-sm font-medium text-[var(--ink)] transition-colors hover:text-[var(--accent)]"
            >
              <ChevronDownIcon className={`h-4 w-4 transition-transform ${moreSettingsOpen ? '' : '-rotate-90'}`} />
              {t('agentSettings.common.moreSettings')}
            </button>

            {moreSettingsOpen && (
              <div className="mt-3 space-y-4 rounded-xl border border-[var(--line)] p-4">
                {/* Interval */}
                <div>
                  <label className="block text-sm font-medium text-[var(--ink)] mb-2">{t('agentSettings.memory.interval')}</label>
                  <div className="flex flex-wrap gap-2">
                    {INTERVAL_OPTIONS.map(hours => (
                      <button
                        key={hours} aria-pressed={intervalHours === hours}
                        type="button"
                        onClick={() => updateConfig({ intervalHours: hours })}
                        className={`rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
                          intervalHours === hours
                            ? 'bg-[var(--accent)] text-[var(--on-accent)]'
                            : 'bg-[var(--paper-inset)] text-[var(--ink-muted)] hover:bg-[var(--paper-hover)]'
                        }`}
                      >
                        {t('agentSettings.memory.intervalHours', { count: hours })}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Update Window */}
                <div>
                  <label className="block text-sm font-medium text-[var(--ink)] mb-2">{t('agentSettings.memory.window')}</label>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="time"
                      aria-label={t('agentSettings.memory.windowStart')}
                      value={windowStart}
                      onChange={e => { if (e.target.value) void updateConfig({ updateWindowStart: e.target.value }); }}
                      className="rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2 py-1.5 text-sm text-[var(--ink)] focus:border-[var(--accent)] focus:outline-none focus:ring-1 focus:ring-[var(--accent)]"
                    />
                    <span className="text-xs text-[var(--ink-muted)]">—</span>
                    <input
                      type="time"
                      aria-label={t('agentSettings.memory.windowEnd')}
                      value={windowEnd}
                      onChange={e => { if (e.target.value) void updateConfig({ updateWindowEnd: e.target.value }); }}
                      className="rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2 py-1.5 text-sm text-[var(--ink)] focus:border-[var(--accent)] focus:outline-none focus:ring-1 focus:ring-[var(--accent)]"
                    />
                    <span className="rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2 py-1.5 text-sm text-[var(--ink)]">
                      {config?.updateWindowTimezone || agent.heartbeat?.activeHours?.timezone || 'Asia/Shanghai'}
                    </span>
                  </div>
                </div>

                {/* Threshold */}
                <div>
                  <label className="block text-sm font-medium text-[var(--ink)] mb-2">{t('agentSettings.memory.threshold')}</label>
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-[var(--ink-muted)]">{t('agentSettings.memory.thresholdPrefix')}</span>
                    <input
                      type="number"
                      aria-label={t('agentSettings.memory.threshold')}
                      min={3}
                      max={50}
                      value={thresholdDraft ?? queryThreshold}
                      onChange={e => setThresholdDraft(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter') e.currentTarget.blur();
                        if (e.key === 'Escape') {
                          e.stopPropagation();
                          setThresholdDraft(null);
                        }
                      }}
                      onBlur={e => {
                        const value = e.currentTarget.valueAsNumber;
                        setThresholdDraft(null);
                        if (Number.isInteger(value) && value >= 3 && value <= 50 && value !== queryThreshold) {
                          void updateConfig({ queryThreshold: value });
                        }
                      }}
                      className="w-14 shrink-0 rounded-md bg-[var(--paper-inset)] px-2 py-1 text-xs text-[var(--ink)] text-center border border-[var(--line)]"
                    />
                    <span className="text-xs text-[var(--ink-muted)]">{t('agentSettings.memory.thresholdSuffix')}</span>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
        {lastBatchLabel && (
          <div className="border-t border-dashed border-[var(--line)] pt-3" aria-live="polite">
            <span className="text-xs text-[var(--ink-muted)]">
              {t('agentSettings.memory.lastUpdated', { time: lastBatchLabel })}
            </span>
          </div>
        )}
      </div>

      {/* FilePreviewModal */}
      {previewFile && previewFile.workspace === workspacePath && (
        <Suspense fallback={null}>
          <FilePreviewModal
            name="UPDATE_MEMORY.md"
            content={previewFile.content}
            size={new TextEncoder().encode(previewFile.content).length}
            path="UPDATE_MEMORY.md"
            workspacePath={previewFile.workspace}
            settingsDocument="existing"
            onClose={() => setPreviewFile(null)}
          />
        </Suspense>
      )}
    </>
  );
}
