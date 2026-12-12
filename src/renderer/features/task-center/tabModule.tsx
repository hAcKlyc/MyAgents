import { lazy, memo, Suspense } from 'react';

import type { RecordsTab, ListTarget, TaskCenterSearchIntent, TaskCenterTab } from '@/features/task-center/tabContract';
import type { TabPersistenceCodec, TabModuleDefinition } from '@/tab-workspace/contracts';
import { PAGE_FALLBACK } from '@/tab-workspace/PageFallback';
import type { PendingAppRoute } from '@/../shared/appRoute';
import type { RecordingSnapshot, RecordingSourceSelection } from '@/../shared/types/record';

const TaskCenter = lazy(() => import('@/pages/TaskCenter'));

export interface TaskCenterOpenIntent {
  title: string;
  target?: ListTarget;
  searchIntent?: TaskCenterSearchIntent;
  clearSearchIntent?: boolean;
  routeIntent?: PendingAppRoute;
  updateCurrentSession?: boolean;
  currentSessionId?: string | null;
}

export interface TaskCenterRenderBinding {
  activeRecordingSnapshot: RecordingSnapshot | null;
  onStartRecording: (tabId: string, selection: RecordingSourceSelection) => Promise<void>;
  onOpenRecord: (recordId: string, mediaMs?: number, activeRecording?: boolean) => void;
  onSearchIntentConsumed: (tabId: string, generation: number) => void;
  onWorkspaceFilter?: (id: string, path?: string) => void;
  onTargetConsumed?: (tabId: string, generation: number) => void;
  onRouteConsumed: (tabId: string, generation: number) => void;
}

const TaskCenterTabRenderer = memo(function TaskCenterTabRenderer({
  tab,
  isActive,
  isDeferred,
  binding,
}: {
  tab: TaskCenterTab | RecordsTab;
  isActive: boolean;
  isDeferred: boolean;
  binding: TaskCenterRenderBinding;
}) {
  if (isDeferred) return PAGE_FALLBACK;
  return (
    <Suspense fallback={PAGE_FALLBACK}>
      <TaskCenter
        recordsOnly={tab.view === 'records'}
        target={tab.target}
        onWorkspaceFilter={binding.onWorkspaceFilter}
        onTargetConsumed={binding.onTargetConsumed}
        tabId={tab.id}
        isActive={isActive}
        pendingIntent={
          tab.view === 'taskcenter' && tab.searchIntent
            ? {
                autofocusSearch: true,
                nonce: tab.searchIntent.generation,
                consumed: tab.searchIntent.consumed,
              }
            : null
        }
        onSearchIntentConsumed={(generation) => binding.onSearchIntentConsumed(tab.id, generation)}
        currentSessionId={tab.currentSessionId}
        pendingRoute={tab.view === 'taskcenter' ? tab.routeIntent ?? null : null}
        onRouteConsumed={(generation) => binding.onRouteConsumed(tab.id, generation)}
        activeRecordingSnapshot={binding.activeRecordingSnapshot}
        onStartRecording={(selection) => binding.onStartRecording(tab.id, selection)}
        onOpenRecord={binding.onOpenRecord}
      />
    </Suspense>
  );
});

type ListTab = RecordsTab | TaskCenterTab;
type Wire<T extends ListTab> = Pick<T, 'id' | 'view' | 'title'>;

function listCodec<T extends ListTab>(view: T['view'], hydrate: (wire: Wire<T>) => T): TabPersistenceCodec<T, Wire<T>> {
  return {
    serialize: tab => ({ id: tab.id, view, title: tab.title }),
    parse: value => {
      if (!value || typeof value !== 'object') return null;
      const item = value as Record<string, unknown>;
      return item.view === view && typeof item.id === 'string' && item.id && typeof item.title === 'string'
        ? { id: item.id, view, title: item.title } : null;
    },
    hydrate,
    resourceIdentity: () => view,
  };
}

export const recordsTabModule = {
  kind: 'records',
  render: TaskCenterTabRenderer,
  chrome: (_tab, { t }) => ({ title: t('tabs.records'), subtitle: t('tabs.records') }),
  identity: () => 'records',
  open: {
    findExisting: tabs => tabs[0],
    create: (intent, { id }) => ({ id, view: 'records', title: intent.title, target: intent.target, currentSessionId: intent.currentSessionId }),
    reopen: (tab, intent) => ({ ...tab, ...(intent.target && { target: intent.target }), ...(intent.updateCurrentSession && { currentSessionId: intent.currentSessionId }) }),
  },
  initialMount: () => 'deferred-content',
  persistence: listCodec<RecordsTab>('records', wire => wire),
} satisfies TabModuleDefinition<RecordsTab, TaskCenterOpenIntent, TaskCenterRenderBinding, Wire<RecordsTab>>;

export const taskCenterTabModule = {
  kind: 'taskcenter',
  render: TaskCenterTabRenderer,
  chrome: (_tab, { t }) => ({
    title: t('tabs.taskCenter'),
    subtitle: t('tabs.taskCenter'),
  }),
  identity: () => 'taskcenter',
  open: {
    findExisting: (tabs) => tabs[0],
    create: (intent, { id }) => ({
      id,
      view: 'taskcenter',
      title: intent.title,
      ...(intent.target && { target: intent.target }),
      ...(intent.searchIntent ? { searchIntent: intent.searchIntent } : {}),
      ...(intent.routeIntent ? { routeIntent: intent.routeIntent } : {}),
      ...(intent.updateCurrentSession ? { currentSessionId: intent.currentSessionId ?? null } : {}),
    }),
    reopen: (tab, intent) => ({
      ...tab,
      ...(intent.target && { target: intent.target, routeIntent: undefined }),
      ...(intent.routeIntent && { target: undefined }),
      ...(intent.clearSearchIntent
        ? { searchIntent: undefined }
        : intent.searchIntent
          ? { searchIntent: intent.searchIntent }
          : {}),
      ...(intent.routeIntent ? { routeIntent: intent.routeIntent } : {}),
      ...(intent.updateCurrentSession ? { currentSessionId: intent.currentSessionId ?? null } : {}),
    }),
  },
  initialMount: () => 'deferred-content',
  persistence: listCodec<TaskCenterTab>('taskcenter', wire => wire),
} satisfies TabModuleDefinition<TaskCenterTab, TaskCenterOpenIntent, TaskCenterRenderBinding, Wire<TaskCenterTab>>;
