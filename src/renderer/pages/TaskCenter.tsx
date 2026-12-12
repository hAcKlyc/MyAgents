import type { ListTarget } from '@/features/task-center/tabContract';
import { lazy, Suspense, useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { OverlayOwnerActiveContext } from '@/context/OverlayOwnerActiveContext';
import { ThoughtPanel } from '@/components/task-center/ThoughtPanel';
import { TaskListPanel } from '@/components/task-center/TaskListPanel';
import RecordingSourceDialog from '@/components/task-center/RecordingSourceDialog';
import { taskCenterAvailable } from '@/api/taskCenter';
import { speechModelPackStatus } from '@/api/recording';
import { track } from '@/analytics';
import { CUSTOM_EVENTS } from '@/../shared/constants';
import { useConfig } from '@/hooks/useConfig';
import type { Thought } from '@/../shared/types/thought';
import type { TaskCreateRequest } from '@/../shared/taskDiscussion';
import type { PendingAppRoute } from '@/../shared/appRoute';
import type {
  RecordSummary,
  RecordingSnapshot,
  RecordingSourceSelection,
} from '@/../shared/types/record';

const WorkspaceConfigPanel = lazy(() => import('@/components/WorkspaceConfigPanel'));

interface Props {
  recordsOnly?: boolean;
  tabId?: string;
  target?: ListTarget;
  onWorkspaceFilter?: (id: string, path?: string) => void;
  onTargetConsumed?: (tabId: string, generation: number) => void;
  isActive?: boolean;
  /** Canonical Session id of the Chat tab from which Task Center was opened. */
  currentSessionId?: string | null;
  /** Most recent OPEN_TASK_CENTER event payload. Forwarded to `TaskListPanel`
   *  so navigation with `{ autofocusSearch: true }` can open the task-list
   *  search input without the user touching the UI a second time. `nonce`
   *  forces the consumer's effect to re-fire when the same intent is sent
   *  back-to-back (e.g. user clicking the Launcher search icon twice). */
  pendingIntent?: {
    autofocusSearch?: boolean;
    nonce: number;
    consumed?: boolean;
  } | null;
  onSearchIntentConsumed?: (generation: number) => void;
  pendingRoute?: PendingAppRoute | null;
  onRouteConsumed?: (generation: number) => void;
  onOpenRecord?: (
    recordId: string,
    mediaMs?: number,
    activeRecording?: boolean,
  ) => void;
  activeRecordingSnapshot?: RecordingSnapshot | null;
  onStartRecording?: (selection: RecordingSourceSelection) => Promise<void>;
}

export default function TaskCenter({
  isActive, recordsOnly, target, onWorkspaceFilter, onTargetConsumed, tabId,
  pendingIntent,
  onSearchIntentConsumed,
  currentSessionId,
  pendingRoute,
  onRouteConsumed,
  onOpenRecord,
  activeRecordingSnapshot,
  onStartRecording,
}: Props) {
  const [settings, setSettings] = useState<{ path: string; id: string } | null>(null);
  if (settings && (target || pendingRoute)) setSettings(null);
  const { t } = useTranslation('task');
  const { config, updateConfig } = useConfig();
  const [recordingRequestBusy, setRecordingRequestBusy] = useState(false);
  const [recordingSourceDialog, setRecordingSourceDialog] = useState<{
    initialSelection: RecordingSourceSelection;
    modelPackUsable?: boolean;
    error?: string;
  } | null>(null);

  const handleOpenSpeechSettings = useCallback(() => {
    setRecordingSourceDialog(null);
    window.dispatchEvent(
      new CustomEvent(CUSTOM_EVENTS.OPEN_SETTINGS, {
        detail: {
          section: 'mcp',
          officialToolId: 'speech-recognition',
        },
      }),
    );
  }, []);

  const handleRequestRecording = useCallback(async () => {
    if (!onStartRecording) return;
    const initialSelection = config.recordingSourceSelection ?? {
      microphone: true,
      system: true,
    };
    setRecordingRequestBusy(true);
    if (config.recordingSourceSelection) {
      try {
        await onStartRecording(initialSelection);
      } catch (error) {
        setRecordingSourceDialog({
          initialSelection,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        setRecordingRequestBusy(false);
      }
      return;
    }
    let modelPackUsable: boolean | undefined;
    try {
      modelPackUsable = (await speechModelPackStatus()).usable;
    } catch {
      // Resource status is advisory for start; capture remains available.
    }
    setRecordingSourceDialog({ initialSelection, modelPackUsable });
    setRecordingRequestBusy(false);
  }, [config.recordingSourceSelection, onStartRecording]);

  const handleRecordingSourceConfirm = useCallback(
    async (selection: RecordingSourceSelection) => {
      if (!onStartRecording || !recordingSourceDialog) return;
      setRecordingRequestBusy(true);
      try {
        await updateConfig({ recordingSourceSelection: selection });
        await onStartRecording(selection);
        setRecordingSourceDialog(null);
      } catch (error) {
        setRecordingSourceDialog({
          ...recordingSourceDialog,
          initialSelection: selection,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        setRecordingRequestBusy(false);
      }
    },
    [onStartRecording, recordingSourceDialog, updateConfig],
  );

  // Child panels react to `isActive` transitions on their own (via refreshKey
  // derived from it below). We do NOT setState in an effect here — the lint
  // rule `react-hooks/set-state-in-effect` flags that. `isActive` itself is
  // passed down as the refresh signal.
  //
  // Tabs stay mounted with `content-visibility: hidden` when inactive, so
  // panels need to know "I just became active again" to reload. Passing
  // `isActive` straight through accomplishes that without a derived counter.

  const handleDispatch = useCallback(
    (t: Thought) => {
      const request: TaskCreateRequest = {
        initialMode: 'manual',
        source: 'thought',
        currentSessionId: currentSessionId ?? null,
        thought: { id: t.id, content: t.content, tags: t.tags },
      };
      window.dispatchEvent(
        new CustomEvent(CUSTOM_EVENTS.OPEN_TASK_CREATE, { detail: request }),
      );
    },
    [currentSessionId],
  );

  const handleDiscuss = useCallback((t: Thought, workspaceId: string) => {
    track('task_align_discuss', {});
    // Hand off to App.tsx which owns tab creation. The workspace was picked
    // explicitly via the card's workspace popover, so we carry its id through
    // the event; App.tsx uses it instead of running a smart-default guess.
    window.dispatchEvent(
      new CustomEvent(CUSTOM_EVENTS.OPEN_AI_DISCUSSION, {
        detail: {
          sourceRecordId: t.id,
          sourceRecordKind: 'text',
          content: t.content,
          workspaceId,
        },
      }),
    );
  }, []);

  const handleDiscussAudio = useCallback(
    (record: RecordSummary, workspaceId: string) => {
      track('task_align_discuss', {});
      window.dispatchEvent(
        new CustomEvent(CUSTOM_EVENTS.OPEN_AI_DISCUSSION, {
          detail: {
            sourceRecordId: record.id,
            sourceRecordKind: 'audio',
            workspaceId,
          },
        }),
      );
    },
    [],
  );

  const handleCreateTask = useCallback((defaultWorkspacePath?: string) => {
    const request: TaskCreateRequest = {
      initialMode: 'smart',
      source: 'task-center', defaultWorkspacePath,
      currentSessionId: currentSessionId ?? null,
    };
    window.dispatchEvent(
      new CustomEvent(CUSTOM_EVENTS.OPEN_TASK_CREATE, { detail: request }),
    );
  }, [currentSessionId]);

  if (!taskCenterAvailable()) {
    return (
      <div className="flex h-full items-center justify-center bg-[var(--paper)] px-8 text-center">
        <div className="max-w-md text-sm leading-relaxed text-[var(--ink-muted)]">
          <p className="font-medium text-[var(--ink-secondary)]">
            {t('center.title')}
          </p>
          <p className="mt-2">{t('center.desktopOnly')}</p>
          <p className="mt-2 text-[var(--ink-muted)]/70">
            {t('center.desktopUnavailable')}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col bg-[var(--paper)]">
      {recordingSourceDialog && (
        <RecordingSourceDialog
          mode="start"
          initialSelection={recordingSourceDialog.initialSelection}
          modelPackUsable={recordingSourceDialog.modelPackUsable}
          error={recordingSourceDialog.error}
          busy={recordingRequestBusy}
          onConfirm={handleRecordingSourceConfirm}
          onCancel={() => setRecordingSourceDialog(null)}
          onOpenSpeechSettings={handleOpenSpeechSettings}
        />
      )}
      <OverlayOwnerActiveContext.Provider value={isActive !== false}>
        {recordsOnly ? (
          <div className="mx-auto flex min-h-0 w-full max-w-[908px] flex-1 flex-col px-8 pt-6">
          <ThoughtPanel
            onDispatchThought={handleDispatch}
            onDiscussThought={handleDiscuss}
            onDiscussAudioRecord={handleDiscussAudio}
            refreshKey={isActive ? '1' : '0'}
            target={target} onTargetConsumed={onTargetConsumed} tabId={tabId}
            autoFocusInput={!!isActive && !pendingIntent?.autofocusSearch}
            onOpenRecord={onOpenRecord}
            activeRecordingSnapshot={activeRecordingSnapshot}
            onStartRecording={
              onStartRecording ? handleRequestRecording : undefined
            }
            recordingBusy={recordingRequestBusy}
          />
          </div>
        ) : (
          <div className="mx-auto flex min-h-0 w-full max-w-[1192px] flex-1 flex-col px-8 pt-6">
            <TaskListPanel
              onWorkspaceFilter={onWorkspaceFilter}
              target={target} onTargetConsumed={onTargetConsumed} tabId={tabId}
              refreshKey={isActive ? '1' : '0'}
              pendingIntent={pendingIntent ?? null}
              onSearchIntentConsumed={onSearchIntentConsumed}
              pendingRoute={pendingRoute ?? null}
              onRouteConsumed={onRouteConsumed}
              onCreateTask={handleCreateTask}
              onWorkspace={(path, id) => setSettings({ path, id })}
            />
          </div>
        )}
        {settings && <Suspense fallback={null}>
          <WorkspaceConfigPanel agentDir={settings.path} projectId={settings.id} initialTab="tasks" onClose={() => setSettings(null)} />
        </Suspense>}
      </OverlayOwnerActiveContext.Provider>
    </div>
  );
}
