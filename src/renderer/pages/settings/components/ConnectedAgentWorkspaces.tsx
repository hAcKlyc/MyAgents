import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { resolveAgentWorkspaceProjections } from '@/../shared/agentWorkspaceIdentity';
import type { AgentConfig } from '@/../shared/types/agent';
import { ChannelPlatformIcon, getChannelPlatformLabel } from '@/components/AgentSettings/channelPlatform';
import { getBotWorkspaceCandidates } from '@/components/ImSettings/botWorkspaceSelection';
import { findPromotedByPlatform } from '@/components/ImSettings/promotedPlugins';
import { ChevronRightIcon, TeamAiIcon } from '@/components/icons';
import WorkspaceIcon from '@/components/launcher/WorkspaceIcon';
import { workspaceDisplayName } from '@/components/launcher/WorkspaceSelector';
import type { Project } from '@/config/types';

interface ConnectedAgentWorkspacesProps {
  projects: readonly Project[];
  agents: readonly AgentConfig[];
  defaultWorkspacePath?: string;
  onOpenWorkspace: (project: Project) => void;
}

export function ConnectedAgentWorkspaces({
  projects, agents, defaultWorkspacePath, onOpenWorkspace,
}: ConnectedAgentWorkspacesProps) {
  const { t } = useTranslation(['settings', 'app']);
  const workspaces = useMemo(() => {
    // Resolve against every claim first. Agent settings only edits the exact Project.agentId.
    const { agentProjections } = resolveAgentWorkspaceProjections(projects, agents);
    const channelsByProject = new Map(agentProjections
      .filter(({ association }) => association === 'project-linked')
      .map(({ projectId, agent }) => [projectId, agent.channels]));

    return getBotWorkspaceCandidates(projects, defaultWorkspacePath).flatMap(project => {
      const channels = channelsByProject.get(project.id);
      if (!channels?.length) return [];
      // Stopped accounts still belong here. Native and plugin variants can share one brand.
      const byBrand = new Map(channels.map(({ type }) => [findPromotedByPlatform(type)?.channelBrand ?? type, type]));
      const platforms = Array.from(byBrand.values(), type => ({ type, label: getChannelPlatformLabel(type) }));
      return [{ project, platforms }];
    });
  }, [projects, agents, defaultWorkspacePath]);

  if (!workspaces.length) return null;

  return (
    <section className="@container mb-7">
      <h2 className="text-base leading-6 font-semibold text-[var(--ink)]">
        {t('agentSettings.botRegistry.connectedWorkspaces')}
      </h2>
      <div className="mt-3 grid grid-cols-1 gap-2 @[469px]:grid-cols-2 @[469px]:gap-3 @[669px]:grid-cols-3 @[669px]:gap-4">
        {workspaces.map(({ project, platforms }) => {
          const name = workspaceDisplayName(project);
          const action = t('agentSettings.botRegistry.openAgentSettings', { name });
          const isTeam = project.purpose === 'team-ai';
          const description = platforms.map(({ label }) => label);
          if (isTeam) description.unshift(t('app:tabs.teamAi'));
          return (
            <button
              key={project.id}
              type="button"
              aria-label={action}
              aria-description={description.join(' · ')}
              title={action}
              onClick={() => onOpenWorkspace(project)}
              className="flex min-w-0 items-center gap-3 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-3 text-left text-sm text-[var(--ink)] transition-colors hover:border-[color-mix(in_srgb,var(--accent)_55%,var(--line))] hover:bg-[var(--accent-warm-subtle)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] @[469px]:p-3.5 @[669px]:p-4"
            >
              <span className="relative shrink-0">
                <WorkspaceIcon icon={project.icon} size={34} className="@max-[469px]:size-6.5" />
                {isTeam && (
                  <TeamAiIcon
                    aria-hidden="true"
                    className="absolute -right-0.5 -bottom-0.5 size-3.5 rounded-full bg-[var(--paper-elevated)] text-[var(--accent-warm)]"
                    strokeWidth={2.8}
                  />
                )}
              </span>
              <span className="grid min-w-0 flex-1 gap-1.5 @[316px]:@max-[469px]:flex @[316px]:@max-[469px]:items-center @[316px]:@max-[469px]:justify-between @[316px]:@max-[469px]:gap-3.5">
                <span className="truncate font-medium">{name}</span>
                <span className="flex flex-wrap items-center gap-1.5 @[316px]:@max-[469px]:max-w-1/2">
                  {platforms.map(({ type, label }) => (
                    <span key={type} title={label}>
                      <ChannelPlatformIcon type={type} className="size-4.5" />
                    </span>
                  ))}
                </span>
              </span>
              <ChevronRightIcon aria-hidden="true" className="size-3.5 shrink-0 text-[var(--ink-subtle)]" />
            </button>
          );
        })}
      </div>
    </section>
  );
}
