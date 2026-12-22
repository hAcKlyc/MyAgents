import type { OpenPublishedSession, PreparedDesktopSession } from '@/context/desktopSessionTransition';
import type { PrimaryRuntimeSelection } from '@/api/primarySessionClient';
import { lazy, memo, Suspense } from 'react';

import { useTranslation } from 'react-i18next';
import ChatBootOverlay from '@/components/ChatBootOverlay';
import TabProvider from '@/context/TabProvider';
import type { AdoptMigratedSessionOptions } from '@/context/TabContext';
import type { Project } from '@/config/types';
import type {
  ChatTab,
  FilePreviewIntent,
  InitialMessage,
  LaunchSessionBirthHint,
  SidecarConfigDisposition,
} from '@/features/chat/tabContract';
import type { TabModuleDefinition } from '@/tab-workspace/contracts';
import type { MainWindowPresentation } from '@/utils/mainWindowPresentation';
import type { HistoryEntrySource } from '@/analytics';
import type { RuntimeBackedProviderIdentity } from '@/../shared/providerExecution';
import { chatTabPersistenceCodec, type PersistedChatTab } from '@/features/chat/tabPersistence';

const Chat = lazy(() => import('@/pages/Chat'));

function getWorkspaceName(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.at(-1) ?? path;
}

export interface ChatOpenIntent {
  agentDir: string;
  sessionId: string;
  title: string;
  sidecarConfigDisposition: SidecarConfigDisposition;
  initialMessage?: InitialMessage;
  pendingFilePreview?: FilePreviewIntent;
}

export interface ChatRenderBinding {
  startupError?: (tabId: string) => string | null;
  onParkingIdle?: (tabId: string, idle: boolean) => void;
  onTabWakeSettled?: (tabId: string, sessionId: string, restored: boolean) => void;
  onRetryWake?: (tabId: string) => Promise<boolean>;
  onRetryStartup?: (tabId: string) => Promise<void>;
  registerFileEditSubmitter?: (tabId: string, submit: () => Promise<boolean>) => () => void;
  windowPresentation: MainWindowPresentation;
  onOpenHistorySession: (
    tabId: string,
    sessionId: string,
    title: string,
    historyEntrySource?: HistoryEntrySource,
  ) => Promise<void>;
  onOpenWorkerSession?: (sessionId: string, projectId: string) => Promise<boolean>;
  onOpenHistoryTag?: (tag: string) => void;
  onPrepareNewSession: (tabId: string, sourceSessionId: string, project: Project | undefined, primary: boolean, selection?: PrimaryRuntimeSelection) => Promise<PreparedDesktopSession>;
  onNewSession: (tabId: string, ...args: Parameters<OpenPublishedSession>) => Promise<boolean>;
  onLaunchRuntimeBackedProviderSession: (
    project: Project,
    sessionBirthHint: LaunchSessionBirthHint & {
      providerExecutionIdentity: RuntimeBackedProviderIdentity;
    },
    title: string,
  ) => Promise<string | null>;
  onUpdateGenerating: (tabId: string, isGenerating: boolean | undefined, waitingForUser: boolean) => void;
  onUpdateTitle: (tabId: string, title: string) => void;
  onUpdateUnread: (tabId: string, hasUnread: boolean) => void;
  onRenameSession: (tabId: string, newTitle: string) => void;
  checkForkTabCapacity: () => boolean;
  onForkSession: (
    tabId: string,
    newSessionId: string,
    agentDir: string,
    title: string,
    initialMessage?: string,
    context?: import("../../../shared/agentMentions").QueryMentionContext,
  ) => Promise<boolean>;
  onUpdateSessionId: (tabId: string, newSessionId: string, options?: AdoptMigratedSessionOptions) => Promise<boolean>;
  claimSessionOpeningTransition: (sessionId: string, ownerId: string) => (() => void) | null;
  onClearInitialMessage: (tabId: string, expected?: InitialMessage) => boolean;
  onSidecarConfigAdopted: (tabId: string) => void;
  onFilePreviewIntentConsumed: (tabId: string, intentId: string) => void;
  sessionNotificationBadgeCounts?: ReadonlyMap<string, number>;
}

const ChatTabRenderer = memo(function ChatTabRenderer({
  tab,
  isActive,
  isDeferred,
  binding,
}: {
  tab: ChatTab;
  isActive: boolean;
  isDeferred: boolean;
  binding: ChatRenderBinding;
}) {
  const { t } = useTranslation('chat');
  return (
    <TabProvider
      tabId={tab.id}
      agentDir={tab.agentDir}
      sessionId={tab.sessionId}
      sessionTitle={tab.title}
      sidecarConfigDisposition={tab.sidecarConfigDisposition}
      isActive={isActive}
      surfaceAvailable={binding.windowPresentation.surfaceAvailable}
      parking={tab.parking}
      onParkingIdle={binding.onParkingIdle}
      onTabWakeSettled={binding.onTabWakeSettled}
      onGeneratingChange={(isGenerating, waitingForUser) => binding.onUpdateGenerating(tab.id, isGenerating, waitingForUser)}
      onTitleChange={(title) => binding.onUpdateTitle(tab.id, title)}
      onUnreadChange={(hasUnread) => binding.onUpdateUnread(tab.id, hasUnread)}
      onSessionIdChange={(newSessionId, options) => binding.onUpdateSessionId(tab.id, newSessionId, options)}
      claimSessionOpeningTransition={(sessionId) => binding.claimSessionOpeningTransition(sessionId, tab.id)}
    >
      {tab.parking?.failed && isActive && (
        <div role="alert" className="absolute inset-x-0 top-2 z-20 mx-auto flex w-fit items-center gap-3 rounded-md bg-[var(--paper)] px-3 py-2 shadow">
          {t('shell.boot.restoreFailed')}
          <button className="text-[var(--accent)]" onClick={() => void binding.onRetryWake?.(tab.id)}>{t('shell.boot.retry')}</button>
        </div>
      )}
      {isDeferred ? (
        <ChatBootOverlay />
      ) : (
        <Suspense fallback={<ChatBootOverlay />}>
          <Chat
            registerFileEditSubmitter={binding.registerFileEditSubmitter}
            windowPresentation={binding.windowPresentation}
            onOpenSession={(sessionId, title, source) => binding.onOpenHistorySession(tab.id, sessionId, title, source)}
            onOpenSessionInNewTab={(sessionId, title) =>
              binding.onOpenHistorySession(tab.id, sessionId, title, 'chat_dropdown_new_tab')
            }
            onOpenWorkerSession={binding.onOpenWorkerSession}
            onPrepareNewSession={(...args) => binding.onPrepareNewSession(tab.id, ...args)}
            onNewSession={(...args) => binding.onNewSession(tab.id, ...args)}
            onLaunchRuntimeBackedProviderSession={binding.onLaunchRuntimeBackedProviderSession}
            startupError={binding.startupError?.(tab.id)}
            onRetryStartup={async () => { await binding.onRetryStartup?.(tab.id); }}
            discussionId={tab.discussionId}
            initialMessage={tab.initialMessage}
            onInitialMessageConsumed={expected => binding.onClearInitialMessage(tab.id, expected)}
            sidecarConfigDisposition={tab.sidecarConfigDisposition}
            onSidecarConfigAdopted={() => binding.onSidecarConfigAdopted(tab.id)}
            pendingFilePreview={tab.pendingFilePreview}
            onFilePreviewIntentConsumed={(intentId) => binding.onFilePreviewIntentConsumed(tab.id, intentId)}
            sessionTitle={tab.title}
            onRenameSession={(title) => binding.onRenameSession(tab.id, title)}
            checkForkTabCapacity={binding.checkForkTabCapacity}
            onForkSession={(sessionId, agentDir, title, initialMessage, context) =>
              binding.onForkSession(tab.id, sessionId, agentDir, title, initialMessage, context)
            }
            sessionNotificationBadgeCounts={binding.sessionNotificationBadgeCounts}
            onOpenHistoryTag={binding.onOpenHistoryTag}
          />
        </Suspense>
      )}
    </TabProvider>
  );
});

export const chatTabModule = {
  kind: 'chat',
  render: ChatTabRenderer,
  chrome: (tab) => {
    const workspace = getWorkspaceName(tab.agentDir);
    const hasSessionTitle = !!tab.title && tab.title !== 'New Tab' && tab.title !== 'New Chat';
    return {
      title: hasSessionTitle ? tab.title : workspace || tab.title,
      subtitle: workspace,
      contextualSubtitle: hasSessionTitle,
      isGenerating: tab.isGenerating,
      hasUnread: tab.hasUnread,
    };
  },
  identity: (tab) => `${tab.sessionId ?? ''}\n${tab.agentDir}`,
  open: {
    findExisting: (tabs, intent) => tabs.find((tab) => tab.sessionId !== null && tab.sessionId === intent.sessionId),
    create: (intent, { id }) => ({
      id,
      view: 'chat',
      title: intent.title,
      agentDir: intent.agentDir,
      sessionId: intent.sessionId,
      sidecarConfigDisposition: intent.sidecarConfigDisposition,
      ...(intent.initialMessage ? { initialMessage: intent.initialMessage } : {}),
      ...(intent.pendingFilePreview ? { pendingFilePreview: intent.pendingFilePreview } : {}),
    }),
    reopen: (tab, intent) => ({
      ...tab,
      ...(intent.pendingFilePreview ? { pendingFilePreview: intent.pendingFilePreview } : {}),
    }),
  },
  initialMount: ({ source }) => (source === 'restore' ? 'deferred-content' : 'immediate'),
  persistence: chatTabPersistenceCodec,
} satisfies TabModuleDefinition<ChatTab, ChatOpenIntent, ChatRenderBinding, PersistedChatTab>;
