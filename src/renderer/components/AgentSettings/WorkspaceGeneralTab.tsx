// WorkspaceGeneralTab — the "通用" tab in WorkspaceConfigPanel
// Flat layout: section titles + dividers, no outer card borders

import { useState, useCallback, useEffect, useId, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useConfig } from '@/hooks/useConfig';
import { useToast } from '@/components/Toast';
import ConfirmDialog from '@/components/ConfirmDialog';
import { useAgentStatuses } from '@/hooks/useAgentStatuses';
import { getAgentById, setProactiveAgentEnabled, reconcilePersistedAgentWorkspaceIdentities } from '@/config/services/agentConfigService';
import { workspacePathsEqual } from '../../../shared/workspacePath';
import WorkspaceBasicsSection from './WorkspaceBasicsSection';
import AgentChannelsSection from './sections/AgentChannelsSection';
import AgentHeartbeatSection from './sections/AgentHeartbeatSection';
import AgentMemoryUpdateSection from './sections/AgentMemoryUpdateSection';
import AgentMemoryEvolutionSection from './sections/AgentMemoryEvolutionSection';
import PrimaryImBindingsSection from './sections/PrimaryImBindingsSection';
import { resolveAgentWorkspaceMode, type AgentWorkspaceMode } from '../../../shared/proactiveAgentPolicy';
import AgentTasksSection from './sections/AgentTasksSection';
import { CapabilitiesIcon, FolderIcon, HeartPulseIcon, SlidersIcon, TeamIcon } from '@/components/icons';
import type { ChannelType } from '../../../shared/types/agent';
import AgentIdentityConflicts from './AgentIdentityConflicts';
import { resolveAgentWorkspaceProjections } from '../../../shared/agentWorkspaceIdentity';

const workspaceModes = [
  { mode: 'standard', Icon: FolderIcon },
  { mode: 'personal-proactive', Icon: CapabilitiesIcon },
  { mode: 'team-ai', Icon: TeamIcon },
] as const;

interface WorkspaceGeneralTabProps {
  agentDir: string;
  projectId?: string;
  initialAddChannelPlatform?: ChannelType;
  onInitialAddChannelPlatformConsumed?: () => void;
}

export default function WorkspaceGeneralTab({
  agentDir,
  projectId,
  initialAddChannelPlatform,
  onInitialAddChannelPlatformConsumed,
}: WorkspaceGeneralTabProps) {
  const { t } = useTranslation('settings');
  const { config, projects, patchProject, refreshConfig } = useConfig();
  const project = projects.find(p => projectId ? p.id === projectId : workspacePathsEqual(p.path, agentDir));
  const agent = project?.agentId ? getAgentById(config, project.agentId) : undefined;
  const mode = resolveAgentWorkspaceMode({ purpose: project?.purpose, enabled: agent?.enabled });
  const modeGroup = useId();
  const modeDescriptionId = mode !== 'team-ai' ? `${modeGroup}-description` : undefined;
  const [pendingMode, setPendingMode] = useState<Exclude<AgentWorkspaceMode, 'team-ai'> | null>(null);
  const { statuses, refresh: refreshStatuses } = useAgentStatuses(!!agent);
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const isMountedRef = useRef(true);
  const [toggling, setToggling] = useState(false);

  useEffect(() => {
    isMountedRef.current = true;
    return () => { isMountedRef.current = false; };
  }, []);

  const handleAgentChanged = useCallback(async () => {
    await refreshConfig();
    await refreshStatuses();
  }, [refreshConfig, refreshStatuses]);

  const changeMode = useCallback(async (next: Exclude<AgentWorkspaceMode, 'team-ai'>) => {
    if (!project || toggling) return;
    setToggling(true);
    try {
      const enabled = next === 'personal-proactive';
      if (!agent && enabled) {
        const identity = await reconcilePersistedAgentWorkspaceIdentities();
        const created = identity.agentProjections.find(item => item.projectId === project.id)?.agent;
        if (!created) throw new Error(`Could not create Agent for Project '${project.id}'.`);
        await setProactiveAgentEnabled(created.id, true);
        await patchProject(project.id, { isAgent: true });
      } else if (agent) {
        if (agent.enabled !== enabled) await setProactiveAgentEnabled(agent.id, enabled);
        if (enabled && !project.isAgent) {
          await patchProject(project.id, { isAgent: true });
        }
      }
      if (project.purpose === 'team-ai') await patchProject(project.id, { purpose: undefined });
      await refreshConfig();
      if (isMountedRef.current) await refreshStatuses();
    } catch (e) {
      console.error('[WorkspaceGeneralTab] Change workspace mode failed:', e);
      // The disk write may have committed before a runtime/managed-task
      // projection failed. Re-read authority before rendering the failure.
      try {
        await refreshConfig();
        if (isMountedRef.current) await refreshStatuses();
      } catch (refreshError) {
        console.error('[WorkspaceGeneralTab] Failed to refresh proactive state:', refreshError);
      }
      toastRef.current.error(t('agentSettings.general.operationFailed'));
    } finally {
      if (isMountedRef.current) setToggling(false);
    }
  }, [project, agent, toggling, patchProject, refreshConfig, refreshStatuses, t]);

  const status = agent ? statuses[agent.id] : undefined;
  const identityError = agent && resolveAgentWorkspaceProjections(projects, config.agents ?? []).diagnostics
    .some(item => item.agentIds.includes(agent.id));

  if (identityError) return <div className="overflow-auto px-8 py-6"><AgentIdentityConflicts agentId={agent.id} /></div>;

  if (!project) {
    return (
      <div className="flex items-center justify-center py-12">
        <span className="text-sm text-[var(--ink-subtle)]">{t('agentSettings.general.missingWorkspace')}</span>
      </div>
    );
  }

  return (
    <div className="h-full overflow-auto px-8 py-6">
      <div className="mx-auto max-w-2xl space-y-6 pb-8">
        {/* Card 1: Basic settings */}
        <div className="rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5">
          <h3 className="flex items-center gap-2 text-base font-medium text-[var(--ink)]">
            <SlidersIcon className="h-[18px] w-[18px] text-[var(--ink-muted)]" />
            {t('agentSettings.general.basicsTitle')}
          </h3>
          <div className="mt-4">
            <WorkspaceBasicsSection project={project} agent={agent} agentDir={agentDir} />
          </div>
        </div>

        {/* Card 2: Channels — independent from Proactive Agent mode */}
        <div className="rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5">
          {agent && (
            <AgentChannelsSection
              agent={agent}
              status={status}
              onAgentChanged={handleAgentChanged}
              initialAddPlatform={initialAddChannelPlatform}
              onInitialAddPlatformConsumed={onInitialAddChannelPlatformConsumed}
            />
          )}
        </div>

        {/* Card 3: Proactive Agent mode */}
        <div className="rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5">
          <fieldset disabled={toggling} aria-describedby={modeDescriptionId} className="min-w-0">
            <legend className="flex items-center gap-2 text-base font-medium text-[var(--ink)]">
              <HeartPulseIcon className="h-[18px] w-[18px] text-[var(--heartbeat)]" />
              {t('agentSettings.general.modeTitle')}
            </legend>
            <div className="mt-3 inline-flex max-w-full flex-wrap gap-0.5 rounded-[var(--radius-md)] bg-[var(--paper-inset)] p-[3px]">
              {workspaceModes
                .filter(({ mode: item }) => item !== 'team-ai' || project.purpose === 'team-ai')
                .map(({ mode: item, Icon }) => (
                  <label key={item} className="relative">
                    <input
                      className="peer sr-only"
                      type="radio"
                      name={modeGroup}
                      checked={mode === item}
                      onChange={() => {
                        if (item === 'team-ai' || item === mode) return;
                        if (mode === 'team-ai') setPendingMode(item);
                        else void changeMode(item);
                      }}
                    />
                    <span className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] px-2.5 py-1 text-sm text-[var(--ink-muted)] motion-safe:transition-colors hover:text-[var(--ink)] peer-checked:bg-[var(--paper-elevated)] peer-checked:font-semibold peer-checked:text-[var(--ink)] peer-checked:shadow-xs peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--accent)] peer-disabled:cursor-wait peer-disabled:opacity-50">
                      <Icon className={`h-3.5 w-3.5 shrink-0 ${mode === item ? 'text-[var(--accent)]' : ''}`} />
                      {t(`agentSettings.general.modes.${item}`)}
                    </span>
                  </label>
                ))}
            </div>
          </fieldset>

          {modeDescriptionId && (
            <div className="mt-3 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-4 py-3">
              <p className="text-sm font-medium text-[var(--ink)]">{t(`agentSettings.general.modes.${mode}`)}</p>
              <p id={modeDescriptionId} className="mt-1.5 text-sm leading-relaxed text-[var(--ink-muted)]">
                {t(`agentSettings.general.modeDescriptions.${mode}`)}
              </p>
            </div>
          )}

          {mode === 'personal-proactive' && agent && (
            <div className="mt-6 border-t border-[var(--line)] pt-5">
              <PrimaryImBindingsSection key={agent.id} agent={agent} onAgentChanged={handleAgentChanged} />
            </div>
          )}

          {agent?.enabled && (
            <>
              <div className="mt-6 border-t border-[var(--line)] pt-5">
                <AgentHeartbeatSection agent={agent} workspacePath={project.path} onAgentChanged={handleAgentChanged} />
              </div>

              <div className="mt-6 border-t border-[var(--line)] pt-5">
                <AgentMemoryUpdateSection agent={agent} workspacePath={project.path} onAgentChanged={handleAgentChanged} />
              </div>

              <div className="mt-6 border-t border-[var(--line)] pt-5">
                <AgentMemoryEvolutionSection
                  agent={agent}
                  workspaceId={project.id}
                  workspacePath={project.path}
                  onAgentChanged={handleAgentChanged}
                />
              </div>
            </>
          )}
        </div>

        {/* Card 4: Tasks — independent from Proactive Agent mode */}
        <div className="rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5">
          <AgentTasksSection workspacePath={project.path} />
        </div>
      </div>
      {pendingMode && (
        <ConfirmDialog
          title={t('agentSettings.general.leaveTeamTitle')}
          message={t('agentSettings.general.leaveTeamMessage')}
          onConfirm={() => {
            const target = pendingMode;
            setPendingMode(null);
            void changeMode(target);
          }}
          onCancel={() => setPendingMode(null)}
        />
      )}
    </div>
  );
}
