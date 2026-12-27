import { useState, useCallback, useEffect, useId, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useWorkspaceSettingsTarget } from './useWorkspaceSettingsTarget';
import { useToast } from '@/components/Toast';
import ConfirmDialog from '@/components/ConfirmDialog';
import { useAgentStatuses } from '@/hooks/useAgentStatuses';
import { isProjectActiveForUser } from '@/config/types';
import { patchAgentProjectConfig, setProactiveAgentEnabled, reconcilePersistedAgentWorkspaceIdentities } from '@/config/services/agentConfigService';
import WorkspaceDirectories from './WorkspaceDirectories';
import AgentImSyncPrompt from './AgentImSyncPrompt';
import WorkspaceBasicsSection from './WorkspaceBasicsSection';
import AgentChannelsSection from './sections/AgentChannelsSection';
import AgentHeartbeatSection from './sections/AgentHeartbeatSection';
import AgentMemoryUpdateSection from './sections/AgentMemoryUpdateSection';
import AgentMemoryEvolutionSection from './sections/AgentMemoryEvolutionSection';
import PrimaryImBindingsSection from './sections/PrimaryImBindingsSection';
import type { AgentWorkspaceMode } from '../../../shared/proactiveAgentPolicy';
import AgentTasksSection from './sections/AgentTasksSection';
import { CapabilitiesIcon, FolderIcon, TeamAiIcon } from '@/components/icons';
import type { ChannelType } from '../../../shared/types/agent';
import AgentIdentityConflicts from './AgentIdentityConflicts';
import { CUSTOM_EVENTS } from '../../../shared/constants';
import type { TeamAiOpenRequest } from '@/features/team-ai/tabContract';

const workspaceModes = [
  { mode: 'standard', Icon: FolderIcon },
  { mode: 'personal-proactive', Icon: CapabilitiesIcon },
  { mode: 'team-ai', Icon: TeamAiIcon },
] as const;

interface WorkspaceGeneralTabProps {
  onLeaveSettings?: () => void;
  onCreateTask?: (onCreated: (task: import('@/../shared/types/task').Task) => boolean) => void;
  page?: 'general' | 'tasks' | 'memory';
  agentDir: string;
  projectId?: string;
  initialAddChannelPlatform?: ChannelType;
  onInitialAddChannelPlatformConsumed?: () => void;
}

export default function WorkspaceGeneralTab({
  page = 'general',
  onCreateTask, onLeaveSettings,
  agentDir,
  projectId,
  initialAddChannelPlatform,
  onInitialAddChannelPlatformConsumed,
}: WorkspaceGeneralTabProps) {
  const { t } = useTranslation('settings');
  const { project, agent, mode, identityError, patchProject, refreshConfig } = useWorkspaceSettingsTarget(agentDir, projectId);
  const modeGroup = useId();
  const [pendingMode, setPendingMode] = useState<Exclude<AgentWorkspaceMode, 'team-ai'> | null>(null);
  const { statuses, loading, refresh: refreshStatuses } = useAgentStatuses(page === 'general' && !!agent);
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
      if (project.purpose === 'team-ai') {
        // Leaving a team changes ownership, not the user's heartbeat or
        // memory choices. Project the new mode once both records are saved.
        const owner = agent ?? (await reconcilePersistedAgentWorkspaceIdentities())
          .agentProjections.find(item => item.projectId === project.id)?.agent;
        if (!owner) throw new Error(`Missing team Agent for Project '${project.id}'.`);
        await patchAgentProjectConfig(owner.id, { enabled }, project.id,
          { purpose: undefined, ...(enabled && !project.isAgent ? { isAgent: true } : {}) },
          { memoryAutoUpdateReconcileFailure: 'throw' });
      } else if (!agent && enabled) {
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
  if (identityError && agent) return <div className="h-full overflow-auto px-8 py-6"><AgentIdentityConflicts agentId={agent.id} /></div>;

  if (!project) {
    return (
      <div className="flex items-center justify-center py-12">
        <span className="text-sm text-[var(--ink-subtle)]">{t('agentSettings.general.missingWorkspace')}</span>
      </div>
    );
  }

  const inset = 'h-full overflow-auto px-[clamp(1rem,5.4cqw,2.5rem)] pb-8';
  if (page === 'tasks') return (
    <div className={inset}>
      <AgentTasksSection workspaceId={project.id} onLeaveSettings={onLeaveSettings} key={project.path} workspacePath={project.path} onCreateTask={onCreateTask} />
    </div>
  );

  if (page === 'memory') return agent && mode !== 'standard' ? (
    <div className={inset}>
      <div key={agent.id} className="space-y-5 divide-y divide-[var(--line)] [&>div]:pb-5">
        {mode === 'team-ai' && <p className="text-sm text-[var(--ink-muted)]">{t('agentSettings.heartbeat.teamDescription')}</p>}
        <AgentHeartbeatSection agent={agent} workspacePath={project.path} onAgentChanged={handleAgentChanged} />
        <AgentMemoryUpdateSection agent={agent} team={mode === 'team-ai'} workspacePath={project.path} onAgentChanged={handleAgentChanged} />
        <AgentMemoryEvolutionSection agent={agent} team={mode === 'team-ai'} workspacePath={project.path} onAgentChanged={handleAgentChanged} />
      </div>
    </div>
  ) : null;

  return (
    <div className={inset}>
      <div className="space-y-6 [@media(max-height:760px)]:space-y-4">
        <section>
          <fieldset disabled={toggling} className="min-w-0">
            <legend className="text-base font-semibold text-[var(--ink)]">{t('agentSettings.general.modeTitle')}</legend>
            <div className={`mt-3 grid gap-3 ${mode === 'team-ai' ? '@min-[36rem]:grid-cols-3' : '@min-[31rem]:grid-cols-2'}`}>
              {workspaceModes
                .filter(({ mode: item }) => item !== 'team-ai' || project.purpose === 'team-ai')
                .map(({ mode: item, Icon }) => (
                  <label key={item} className="relative min-w-0">
                    <input type="radio" className="peer sr-only" name={modeGroup} checked={mode === item}
                      aria-label={t(`agentSettings.general.modes.${item}`)} aria-describedby={`${modeGroup}-${item}`}
                      onChange={() => { if (item !== 'team-ai' && item !== mode) setPendingMode(item); }} />
                    <span className="flex h-full cursor-pointer flex-col justify-center gap-1 rounded-xl border border-[var(--line)] px-4 py-3 hover:border-[var(--line-strong)] peer-checked:border-[var(--accent-warm)] peer-checked:bg-[var(--accent-warm-subtle)] peer-focus-visible:outline-2 peer-focus-visible:outline-[var(--accent)] peer-disabled:cursor-wait peer-disabled:opacity-50 [@media(max-height:760px)]:py-2">
                      <span className="flex items-center gap-2 text-sm font-semibold text-[var(--ink)]">
                        <Icon className={`size-4 shrink-0 ${mode === item ? 'text-[var(--accent-warm)]' : 'text-[var(--ink-muted)]'}`} />
                        {t(`agentSettings.general.modes.${item}`)}
                        <span className={`ml-auto size-4 shrink-0 rounded-full ${mode === item ? 'border-5 border-[var(--accent-warm)] bg-[var(--paper-elevated)]' : 'border border-[var(--line-strong)]'}`} />
                      </span>
                      <span id={`${modeGroup}-${item}`} className="text-xs text-pretty text-[var(--ink-muted)]">
                        {t(`agentSettings.general.modeDescriptions.${item}`)}
                      </span>
                    </span>
                  </label>
                ))}
            </div>
          </fieldset>
          <WorkspaceDirectories project={project} agentDir={agentDir} />
        </section>
        <WorkspaceBasicsSection project={project} agent={agent} />
        {agent && (
          <section key={agent.id} className="space-y-4">
            <AgentChannelsSection agent={agent} status={status} statusLoading={loading} showBindings={mode === 'personal-proactive'} onAgentChanged={handleAgentChanged}
              onOpenTeamAi={mode === 'team-ai' && isProjectActiveForUser(project) ? filter => {
                const detail: TeamAiOpenRequest = { projectId: project.id, filter };
                window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_TEAM_AI, { detail }));
                if (detail.opened) onLeaveSettings?.();
              } : undefined}
              initialAddPlatform={initialAddChannelPlatform} onInitialAddPlatformConsumed={onInitialAddChannelPlatformConsumed} />
            {mode === 'personal-proactive' && (
              <PrimaryImBindingsSection agent={agent} onAgentChanged={handleAgentChanged} />
            )}
            <AgentImSyncPrompt agentId={agent.id} channels={agent.channels} />
          </section>
        )}
      </div>
      {pendingMode && (
        <ConfirmDialog
          title={mode === 'team-ai' ? t('agentSettings.general.leaveTeamTitle')
            : t('agentSettings.general.switchMode', { mode: t(`agentSettings.general.modes.${pendingMode}`) })}
          message={mode === 'team-ai'
            ? [t('agentSettings.general.leaveTeamMessage'), t(pendingMode === 'personal-proactive'
              ? 'agentSettings.general.leaveTeamForAssistant' : 'agentSettings.general.leaveTeamForProject')].join(' ')
            : t(pendingMode === 'personal-proactive' ? 'agentSettings.general.enableAssistant' : 'agentSettings.general.disableAssistant')}
          confirmVariant="primary"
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
