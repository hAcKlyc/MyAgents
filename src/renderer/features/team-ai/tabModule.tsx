import { lazy, memo, Suspense } from 'react';
import { TeamAiIcon } from '@/components/icons';
import type { TabModuleDefinition } from '@/tab-workspace/contracts';
import type { TabWorkspaceState } from '@/tab-workspace/workspaceState';
import type { Tab } from '@/types/tab';
import { PAGE_FALLBACK } from '@/tab-workspace/PageFallback';
import type { TeamAiTab } from './tabContract';
import type { TeamPeerFilter } from './model';
import type { Project } from '@/config/types';
import type { SessionMetadata } from '@/api/sessionClient';
const TeamAi = lazy(() => import('@/pages/TeamAi'));

// Retargeting remounts the keyed page. A background dialog can still own
// unsaved edits. The active page's own Settings is the caller, so allow it.
export function canRetargetTeamAi({ tabs, activeTabId }: TabWorkspaceState<Tab>, canClose: (tab: TeamAiTab) => boolean) {
  const target = tabs.find(tab => tab.view === 'teamai');
  return !target || target.id === activeTabId || canClose(target);
}

export interface TeamAiBinding {
  onCreate: () => void;
  onOpenPrimarySession?: (project: Project) => void;
  onOpenSession: (session: SessionMetadata, project: Project) => unknown;
  onSelectProject: (tabId: string, projectId: string, filter?: TeamPeerFilter) => void;
}
const Renderer = memo(function TeamAiRenderer({ tab, isActive, isDeferred, binding }: {
  tab: TeamAiTab; isActive: boolean; isDeferred: boolean; binding: TeamAiBinding;
}) {
  if (isDeferred) return PAGE_FALLBACK;
  return (
    <Suspense fallback={PAGE_FALLBACK}>
      <TeamAi key={tab.projectId} isActive={isActive} {...binding}
        projectId={tab.projectId} filter={tab.filter}
        onSelectProject={(projectId, filter) => binding.onSelectProject(tab.id, projectId, filter)} />
    </Suspense>
  );
});
export const teamAiTabModule = {
  kind: 'teamai', render: Renderer,
  chrome: (_tab, { t }) => ({ title: t('tabs.teamAi'), subtitle: t('tabs.teamAi'), icon: TeamAiIcon }),
  identity: () => 'teamai',
  open: {
    findExisting: tabs => tabs[0],
    create: ({ title, projectId, filter }, { id }) => ({ id, view: 'teamai', title, projectId, filter }),
    reopen: (tab, intent) => ({ ...tab, projectId: intent.projectId ?? tab.projectId, filter: intent.filter }),
  },
  initialMount: () => 'deferred-content',
} satisfies TabModuleDefinition<TeamAiTab, Pick<TeamAiTab, 'title' | 'projectId' | 'filter'>, TeamAiBinding>;
