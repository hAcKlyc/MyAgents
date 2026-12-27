import type { PreparedDesktopSession } from '@/context/desktopSessionTransition';
import { transitionDesktopSession } from '@/context/desktopSessionTransition';
import { useTrayEvents } from '@/hooks/useTrayEvents';
import { getUserSchedulerLifecycleSnapshot } from '@/api/tauriClient';
import { TASK_ALIGNMENT_SKILL_REQUIREMENT } from "../shared/systemSkills";
import { composeQueryReminder } from "../shared/agentMentions";
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Profiler, useContext, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CODEX_SUBSCRIPTION_PROVIDER_ID } from '../shared/config-types';
import { CUSTOM_EVENTS } from '../shared/constants';
import { MAX_TABS } from '@/types/tab';
import { dispatchHelperRequest } from '@/utils/dispatchHelperRequest';
import { getSessions, type SessionMetadata } from '@/api/sessionClient';
import type { InitialMessage } from '@/features/chat/tabContract';
import { ensureSelfAwarenessWorkspace } from '@/config/configService';
import { SessionDeletionContext } from '@/context/SessionDeletionContext';
import { useBlockBulkClose } from '@/tab-workspace/bulkClose';
import { useTabStateOptional } from '@/context/TabContext';

const tauriCoreMocks = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>(
    async () => undefined,
  ),
}));

vi.mock('@tauri-apps/api/core', () => tauriCoreMocks);

const mocks = vi.hoisted(() => {
  const project = {
    id: 'helper-project',
    path: '/Users/me/.myagents',
    displayName: 'MA Helper',
    agentId: 'helper-agent',
    purpose: undefined as 'team-ai' | undefined,
  };
  const agent = {
    id: 'helper-agent',
    name: 'MA Helper',
    enabled: true,
    primarySessionId: undefined as string | undefined,
    workspacePath: project.path,
    providerId: undefined as string | undefined,
    model: undefined as string | undefined,
    runtime: 'builtin',
    runtimePreference: undefined as { family: string; id: string } | undefined,
    permissionMode: 'auto',
    reasoningEffort: undefined as string | undefined,
    runtimeConfig: undefined as { source?: string; permissionMode?: string; reasoningEffort?: string } | undefined,
  };
  const provider = {
    id: 'provider-1',
    name: 'Provider',
    type: 'openai-compatible',
    baseUrl: 'https://example.com',
    primaryModel: 'mimo-v2.5-pro',
    models: [{ id: 'mimo-v2.5-pro', name: 'mimo-v2.5-pro' }],
  };

  return {
    project,
    spaceDevGate: undefined as boolean | undefined,
    spaceBuildAvailable: true,
    configLoading: false,
    agent,
    provider,
    resolveBuiltinSelection: vi.fn((): { provider: typeof provider; model: string } | undefined => ({
      provider,
      model: 'mimo-v2.5-pro',
    })),
    patchAgentConfig: vi.fn(async (_agent: string, _patch: unknown) => undefined),
    createSession: vi.fn(async () => ({
      id: 'prepared-managed-session',
      agentDir: project.path,
      title: 'Prepared',
      createdAt: '2026-06-27T00:00:00.000Z',
      lastActiveAt: '2026-06-27T00:00:00.000Z',
    })),
    deleteSession: vi.fn(async () => ({ deleted: true as const })),
    updateSession: vi.fn<(
      sessionId: string,
      updates: { title?: string; titleSource?: 'user' | 'auto' },
    ) => Promise<SessionMetadata | undefined>>(async () => undefined),
    deleteTargetSessionId: null as string | null,
    deleteResults: [] as Array<{ deleted: boolean; reason?: string }>,
    startGlobalSidecar: vi.fn(async () => undefined),
    initGlobalSidecarReadyPromise: vi.fn(),
    markGlobalSidecarReady: vi.fn(),
    getGlobalServerUrl: vi.fn(async () => 'http://127.0.0.1:31415'),
    ensureSessionSidecar: vi.fn(async () => ({ port: 31417, isNew: true })),
    activateSession: vi.fn(async () => undefined),
    reconcileSessionTabActivation: vi.fn(async (_sessionId: string, _tabId: string) => true),
    upgradeSessionId: vi.fn(async () => true),
    getSessionActivation: vi.fn(async () => null as {
      tab_id: string | null;
      task_id: string | null;
      port?: number;
      workspace_path?: string;
      is_cron_task?: boolean;
    } | null),
    updateSessionTab: vi.fn(async () => undefined),
    cancelBackgroundCompletion: vi.fn(async () => undefined),
    releaseTabSession: vi.fn(async () => false),
    getSessionPort: vi.fn(async () => null),
    hasSessionSidecar: vi.fn(async () => true),
    getSessionGeneration: vi.fn(async (_id: string) => 1 as number | null),
    startBackgroundCompletion: vi.fn(async () => ({ started: false, sessionId: 'session' })),
    startBackgroundCompletionStrict: vi.fn(async () => ({ started: false, sessionId: 'session' })),
    querySessionHasPersistentOwners: vi.fn(async () => false),
    canRestoreSession: vi.fn(async (..._args: unknown[]) => true),
    recordGet: vi.fn(async (recordId: string) => ({
      id: recordId,
      kind: 'audio' as const,
      title: 'Recovered Record',
      tags: [],
      createdAt: 1,
      updatedAt: 2,
      archived: false,
      convertedTaskIds: [],
      revision: 1,
    }) as {
      id: string;
      kind: 'audio';
      title: string;
      tags: string[];
      createdAt: number;
      updatedAt: number;
      archived: boolean;
      convertedTaskIds: string[];
      revision: number;
    } | null),
    recordingStart: vi.fn(async () => ({
      snapshot: {
        recordId: 'active-record',
        revision: 1,
        generation: 1,
        captureStatus: 'recording' as const,
        startedAtWallTime: 1_700_000_000_000,
        mediaDurationMs: 0,
        pausedWallMs: 0,
        sources: [],
        sourceActivity: [],
        warnings: [],
      },
      attachedToExisting: false,
    })),
    durableTabs: null as null | {
      version: 1;
      tabs: Array<
        | {
            view: 'chat';
            id: string;
            agentDir: string;
            sessionId: string;
            title: string;
            discussionId?: string;
          }
        | {
            view: 'record';
            id: string;
            recordId: string;
            title: string;
          }
      >;
      activeTabId: string | null;
    },
    readyVersion: null as string | null,
    restoreSessionAction: undefined as (() => void) | undefined,
    setAppActiveCorrelation: vi.fn(),
    setAppActiveTabId: vi.fn(),
    useRealTabProvider: false,
    tauriEnvironment: false,
    listeners: new Map<string, (event: { payload: unknown }) => void | Promise<void>>(),
    sessionSidecarFetch: vi.fn(),
    track: vi.fn(),
    chatProps: [] as Array<Record<string, unknown>>,
    tabProviderProps: [] as Array<Record<string, unknown>>,
    launcherProps: [] as Array<Record<string, unknown>>,
    sidebarProps: [] as Array<Record<string, unknown>>,
    tabbarProps: [] as Array<Record<string, unknown>>,
    settingsProps: [] as Array<Record<string, unknown>>,
    spaceProps: [] as Array<Record<string, unknown>>,
    taskCenterProps: [] as Array<Record<string, unknown>>,
    toast: {
      error: vi.fn(),
      success: vi.fn(),
      warning: vi.fn(),
      info: vi.fn(),
    },
    selfAwarenessProject: project as typeof project | null,
  };
});
vi.mock('@/analytics', () => ({
  initAnalytics: vi.fn(async () => undefined),
  track: mocks.track,
  setAnalyticsContext: vi.fn(),
  clearAnalyticsContext: vi.fn(),
  setPendingSurface: vi.fn(),
  clearPendingSurface: vi.fn(),
  setPendingSessionBirth: vi.fn(),
  clearPendingSessionBirth: vi.fn(),
  consumePendingSessionBirth: vi.fn(),
  peekPendingSessionBirth: vi.fn(),
  birthContextForSurface: vi.fn((surface: string) => ({
    surface,
    entryIntent: surface === 'new_chat_button' ? 'new_chat' : 'unknown',
    hasInitialMessage: surface !== 'new_chat_button',
  })),
  hashAgentName: vi.fn(async () => 'agent-hash'),
  hashAgentNameSync: vi.fn(() => 'agent-hash'),
}));

vi.mock('@/api/tauriClient', () => ({
  stopTabSidecar: vi.fn(async () => undefined),
  setAppActiveCorrelation: mocks.setAppActiveCorrelation,
  startGlobalSidecar: mocks.startGlobalSidecar,
  initGlobalSidecarReadyPromise: mocks.initGlobalSidecarReadyPromise,
  markGlobalSidecarReady: mocks.markGlobalSidecarReady,
  getGlobalServerUrl: mocks.getGlobalServerUrl,
  getSessionActivation: mocks.getSessionActivation,
  updateSessionTab: mocks.updateSessionTab,
  ensureSessionSidecar: mocks.ensureSessionSidecar,
  releaseTabSession: mocks.releaseTabSession,
  activateSession: mocks.activateSession,
  reconcileSessionTabActivation: mocks.reconcileSessionTabActivation,
  upgradeSessionId: mocks.upgradeSessionId,
  getSessionPort: mocks.getSessionPort,
  getTabServerUrl: vi.fn(async () => 'http://127.0.0.1:31417'),
  sessionSidecarFetch: mocks.sessionSidecarFetch,
  isTauri: () => false,
  resetTabServerUrlCache: vi.fn(),
  setActiveCorrelation: vi.fn(),
  hasSessionSidecar: mocks.hasSessionSidecar,
  getSessionGeneration: mocks.getSessionGeneration,
  stopSseProxy: vi.fn(async () => undefined),
  startBackgroundCompletion: mocks.startBackgroundCompletion,
  startBackgroundCompletionStrict: mocks.startBackgroundCompletionStrict,
  cancelBackgroundCompletion: mocks.cancelBackgroundCompletion,
  updateGlobalServerUrl: vi.fn(),
  canRestoreSessions: (targets: [string, string][]) => Promise.all(targets.map(args => mocks.canRestoreSession(...args))),
  getUserSchedulerLifecycleSnapshot: vi.fn(async () => ({ runningTaskCount: 0, deleteProtectedSessionIds: [] })),
  querySessionHasPersistentOwners: mocks.querySessionHasPersistentOwners,
  sessionHasPersistentOwners: vi.fn(async () => false),
}));

vi.mock('@/api/SseConnection', () => ({
  createSseConnection: () => {
    let statusHandler: ((status: 'connected' | 'disconnected' | 'reconnecting' | 'failed') => void) | null = null;
    return {
      setEventHandler: vi.fn(),
      setStatusHandler: vi.fn((handler: typeof statusHandler) => {
        statusHandler = handler;
      }),
      connect: vi.fn(async () => {
        statusHandler?.('connected');
      }),
      disconnect: vi.fn(async () => undefined),
      isActive: vi.fn(() => true),
      getConnectionGeneration: vi.fn(() => 1),
    };
  },
}));

vi.mock('@/api/apiFetch', () => ({
  apiGetJson: vi.fn(async (path: string) => {
    const id = /^\/sessions\/([^?]+)/.exec(path)?.[1];
    return { success: true, session: id ? { id, title: 'Metadata', agentDir: '/published-workspace', projectId: 'published-project' } : undefined };
  }),
}));

vi.mock('@/api/cronTaskClient', () => ({
  getAllCronTasks: vi.fn(async () => []),
  getTabCronTask: vi.fn(async () => null),
  updateCronTaskTab: vi.fn(async () => undefined),
}));

vi.mock('@/api/sessionClient', () => ({
  createSession: mocks.createSession,
  deleteSession: mocks.deleteSession,
  getSessions: vi.fn(async (_dir?: string, ids?: readonly string[]) =>
    (ids ?? []).filter(id => ['published', 'shared-primary', 'replacement', 'rotated-runtime-session'].includes(id)).map(id => ({
      id, title: 'Metadata', agentDir: '/published-workspace', projectId: 'published-project',
    }))),
  updateSession: mocks.updateSession,
}));

vi.mock('@/api/taskCenter', () => ({
  recordGet: mocks.recordGet,
}));

vi.mock('@/api/recording', () => ({
  recordingSnapshot: vi.fn(async () => null),
  recordingStart: mocks.recordingStart,
  recordingStop: vi.fn(async (snapshot: unknown) => snapshot),
}));

vi.mock('@/components/ChatBootOverlay', () => ({
  default: () => <div data-testid="chat-boot-overlay" />,
}));

vi.mock('@/components/ConfirmDialog', () => ({
  default: ({ onCancel }: { onCancel: () => void }) => <button data-testid="confirm-dialog" onClick={onCancel} />,
}));

vi.mock('@/components/BugReportOverlay', () => ({
  default: () => <div data-testid="bug-report-overlay" />,
}));

vi.mock('@/components/CustomTitleBar', () => ({
  default: ({
    children,
    restoreCount = 0,
    restoreBusy,
    onRestoreSession,
    onRestartAndUpdate,
    updateInstalling,
  }: {
    children: React.ReactNode;
    restoreCount?: number;
    restoreBusy?: boolean;
    onRestoreSession?: () => void;
    onRestartAndUpdate?: () => void;
    updateInstalling?: boolean;
  }) => {
    mocks.restoreSessionAction = onRestoreSession;
    return (
    <div data-testid="titlebar">
      {mocks.readyVersion && <button data-testid="update" disabled={updateInstalling} onClick={onRestartAndUpdate} />}
      {restoreCount > 0 && (
        <button data-testid="restore-session" disabled={restoreBusy} onClick={onRestoreSession}>{restoreCount}</button>
      )}
      {children}
    </div>
    );
  },
}));

vi.mock('@/components/global-sidebar/GlobalSidebar', () => ({
  default: function MockGlobalSidebar(props: Record<string, unknown>) {
    mocks.sidebarProps.push(props);
    const deleteSession = useContext(SessionDeletionContext);
    return (
      <aside data-testid="global-sidebar">
        <button
          data-testid="app-delete-session"
          onClick={() => {
            if (!mocks.deleteTargetSessionId || !deleteSession) return;
            void deleteSession(mocks.deleteTargetSessionId).then((result) => {
              mocks.deleteResults.push(result);
            });
          }}
        />
      </aside>
    );
  },
}));

vi.mock('@/components/LinkContextMenuProvider', () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/components/TabBar', () => ({
  default: (props: { tabs: Array<{ id: string; title: string; sessionId?: string | null; view?: string; recordId?: string; sidecarConfigDisposition?: string }>; activeTabId: string | null; onSelectTab: (tabId: string) => void; onCloseTab: (tabId: string) => Promise<void>; onNewTab: () => void }) => {
    mocks.tabbarProps.push(props);
    return <div data-testid="tabbar-active">{props.tabs.find(t => t.id === props.activeTabId)?.title ?? 'missing'}</div>;
  },
}));

vi.mock('@/context/TabProvider', async () => {
  const actual = await vi.importActual<typeof import('@/context/TabProvider')>('@/context/TabProvider');
  const RealTabProvider = actual.default;
  return {
    default: function TestTabProvider(props: React.ComponentProps<typeof RealTabProvider>) {
      mocks.tabProviderProps.push(props as unknown as Record<string, unknown>);
      if (mocks.useRealTabProvider) {
        return <RealTabProvider {...props} />;
      }
      return <div data-testid="tab-provider" data-tab-id={props.tabId}>{props.children}</div>;
    },
  };
});

vi.mock('@/pages/Chat', () => {
  function MockChat(props: Record<string, unknown>) {
    const [streamChunks, setStreamChunks] = useState(0);
    const [draft, setDraft] = useState('');
    useBlockBulkClose(!!draft);
    const tabState = useTabStateOptional();
    mocks.chatProps.push(props);
    const historyText = tabState?.historyMessages
      .map((message) => typeof message.content === 'string' ? message.content : JSON.stringify(message.content))
      .join('\n');
    return (
      <>
        <input aria-label="Mock chat draft" value={draft} onChange={event => setDraft(event.target.value)} />
        <button data-testid="chat-page" onClick={() => setStreamChunks((count) => count + 1)}>
          {historyText || streamChunks}
        </button>
      </>
    );
  }
  return { default: MockChat };
});

vi.mock('@/pages/Launcher', () => ({
  default: (props: Record<string, unknown>) => {
    mocks.launcherProps.push(props);
    return <div data-testid="launcher-page" />;
  },
}));

vi.mock('@/pages/Settings', () => ({
  default: (props: Record<string, unknown>) => {
    mocks.settingsProps.push(props);
    return <div data-testid="settings-page">
      {props.mode === 'capabilities' && <button type="button" onClick={props.onOpenToolMarket as () => void}>open tool market</button>}
    </div>;
  },
}));

vi.mock('@/pages/Space', () => ({
  default: (props: Record<string, unknown>) => {
    mocks.spaceProps.push(props);
    return <div data-testid="space-page" />;
  },
}));

vi.mock('@/pages/TaskCenter', () => ({
  default: (props: Record<string, unknown>) => {
    mocks.taskCenterProps.push(props);
    return <div data-testid="taskcenter-page" />;
  },
}));

vi.mock('@/pages/RecordDetail', () => ({
  default: ({ recordId }: { recordId: string }) => (
    <div data-testid="record-detail-page">{recordId}</div>
  ),
}));

vi.mock('@/components/Toast', () => ({
  useToastOptional: () => mocks.toast,
  useToast: () => mocks.toast,
}));

vi.mock('@/hooks/useUpdater', () => ({
  useUpdater: () => ({
    updateReady: !!mocks.readyVersion,
    updateVersion: mocks.readyVersion,
    updateChecking: false,
    updateDownloading: false,
    updateInstalling: false,
    updatePreparing: false,
    pendingUpdateOnStartup: null,
    dismissPendingUpdate: vi.fn(),
    checkForUpdate: vi.fn(async () => 'up-to-date'),
    restartAndUpdate: vi.fn(),
  }),
}));

vi.mock('@/hooks/useTrayEvents', () => ({
  useTrayEvents: vi.fn(),
}));

vi.mock('@/hooks/useHelperAgentModelDefaults', () => ({
  useHelperAgentModelDefaults: () => ({
    providerId: mocks.provider.id,
    model: 'mimo-v2.5-pro',
    setDefaults: vi.fn(),
  }),
}));

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: {
      projects: [mocks.project],
      agents: [mocks.agent],
      managedCodexProviderDevGate: true,
      managedCodexRuntimeInstall: { status: 'installed', usable: true },
      managedCodexAuth: { status: 'valid', authMethod: 'chatgpt' },
      defaultPermissionMode: 'auto',
      teamSpaceEnabled: false, // Legacy Lab opt-out must not hide the released entry.
      teamSpaceDevGate: mocks.spaceDevGate,
    },
    isLoading: mocks.configLoading,
    error: null,
    projects: [mocks.project],
    providers: [mocks.provider],
    apiKeys: { [mocks.provider.id]: 'key' },
    providerVerifyStatus: { [mocks.provider.id]: { status: 'valid' } },
    addProject: vi.fn(async () => mocks.project),
    updateProject: vi.fn(async () => undefined),
    patchProject: vi.fn(async () => undefined),
    removeProject: vi.fn(async () => undefined),
    touchProject: vi.fn(async () => undefined),
    addCustomProvider: vi.fn(async () => undefined),
    updateCustomProvider: vi.fn(async () => undefined),
    deleteCustomProvider: vi.fn(async () => undefined),
    refreshProviders: vi.fn(async () => undefined),
    savePresetCustomModels: vi.fn(async () => undefined),
    removePresetCustomModel: vi.fn(async () => undefined),
    savePrimaryModel: vi.fn(async () => undefined),
    saveProviderModelAliases: vi.fn(async () => undefined),
    saveApiKey: vi.fn(async () => undefined),
    deleteApiKey: vi.fn(async () => undefined),
    saveProviderVerifyStatus: vi.fn(async () => undefined),
    updateConfig: vi.fn(async () => undefined),
    patchProxySettings: vi.fn(async () => undefined),
    refreshConfig: vi.fn(async () => undefined),
    reload: vi.fn(async () => undefined),
    refreshProviderData: vi.fn(async () => undefined),
  }),
}));

vi.mock('@/config/useConfigData', () => ({
  useConfigData: () => ({ config: {  } }),
}));

vi.mock('@/config/services/appConfigService', () => ({
  atomicModifyConfig: vi.fn(async (
    modifier: (config: Record<string, unknown>) => Record<string, unknown>,
  ) => modifier({})),
  notifyConfigChanged: vi.fn(),
}));

vi.mock('@/hooks/useTabSwipeGesture', () => ({
  useTabSwipeGesture: vi.fn(),
}));

vi.mock('@/hooks/useSpaceBuildCapability', () => ({
  useSpaceBuildCapability: () => ({ isLoading: false, available: mocks.spaceBuildAvailable, reason: null }),
}));

vi.mock('@/utils/browserMock', () => ({
  isBrowserDevMode: () => false,
  isTauriEnvironment: () => mocks.tauriEnvironment,
}));

vi.mock('@/utils/frontendLogger', () => ({
  forceFlushLogs: vi.fn(async () => undefined),
  setLogServerReady: vi.fn(),
  clearLogServerUrl: vi.fn(),
  setAppActiveTabId: mocks.setAppActiveTabId,
  subscribeFrontendLogs: () => () => undefined,
  setCurrentTabId: vi.fn(),
}));

vi.mock('@/utils/tabPersistenceDurable', () => ({
  persistOpenTabsDurable: vi.fn(async () => undefined),
  loadAndClearOpenTabsDurable: vi.fn(async () => mocks.durableTabs),
  clearOpenTabsDurable: vi.fn(async () => undefined),
}));

vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: vi.fn(async (
    eventName: string,
    handler: (event: { payload: unknown }) => void | Promise<void>,
  ) => {
    mocks.listeners.set(eventName, handler);
    return { isRegistered: () => true, unlisten: () => { if (mocks.listeners.get(eventName) === handler) mocks.listeners.delete(eventName); } };
  }),
}));

vi.mock('@/config/configService', () => ({
  ensureSelfAwarenessWorkspace: vi.fn(async () => mocks.selfAwarenessProject),
  resolveBuiltinSelection: mocks.resolveBuiltinSelection,
  pairBuiltinSelection: vi.fn((_provider, model) => ({ providerId: mocks.provider.id, model })),
  isProviderAvailable: vi.fn(() => true),
}));

vi.mock('@/config/services/agentConfigService', () => ({
  saveOrdinarySessionRuntimeDefault: vi.fn(async (source: string, _project: string, _agent: string, patch: unknown) => {
    if (mocks.agent.primarySessionId === source) throw new Error('Primary Session changed');
    if (mocks.project.purpose !== 'team-ai') await mocks.patchAgentConfig(mocks.agent.id, patch);
  }),
  getProjectAgent: vi.fn(() => mocks.agent),
  getAgentById: vi.fn((_, id) => id === 'other' ? { ...mocks.agent, id } : mocks.agent),
  supportsPrimarySession: vi.fn(() => false),
  primaryNotificationChecked: vi.fn(() => false),
}));

vi.mock('@/api/sessionHandoverClient', () => ({
  newDesktopSession: (args: Record<string, unknown>) => tauriCoreMocks.invoke('cmd_new_desktop_session', args),
}));

import App from './App';

describe('App helper launch', () => {
  afterEach(() => {
    mocks.readyVersion = null;
  mocks.configLoading = false;
  mocks.spaceDevGate = undefined;
  mocks.spaceBuildAvailable = true;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    localStorage.clear();
    mocks.chatProps.length = 0;
    mocks.tabProviderProps.length = 0;
    mocks.launcherProps.length = 0;
    mocks.sidebarProps.length = 0;
    mocks.tabbarProps.length = 0;
    mocks.settingsProps.length = 0;
    mocks.spaceProps.length = 0;
    mocks.taskCenterProps.length = 0;
    mocks.selfAwarenessProject = mocks.project;
    mocks.deleteTargetSessionId = null;
    mocks.deleteResults.length = 0;
    mocks.durableTabs = null;
    mocks.useRealTabProvider = false;
    mocks.tauriEnvironment = false;
    mocks.listeners.clear();
    tauriCoreMocks.invoke.mockImplementation(async () => undefined);
    mocks.sessionSidecarFetch.mockReset();
    mocks.project.purpose = undefined;
    mocks.agent.primarySessionId = undefined;
    mocks.agent.runtime = 'builtin';
    mocks.agent.runtimePreference = undefined;
    mocks.agent.providerId = undefined;
    mocks.agent.model = undefined;
    mocks.agent.permissionMode = 'auto';
    mocks.agent.reasoningEffort = undefined;
    mocks.agent.runtimeConfig = undefined;
    mocks.hasSessionSidecar.mockResolvedValue(true);
    mocks.getSessionGeneration.mockResolvedValue(1);
    mocks.ensureSessionSidecar.mockResolvedValue({ port: 31417, isNew: true });
    mocks.activateSession.mockResolvedValue(undefined);
    mocks.reconcileSessionTabActivation.mockResolvedValue(true);
    mocks.upgradeSessionId.mockResolvedValue(true);
    mocks.getSessionActivation.mockResolvedValue(null);
    mocks.updateSessionTab.mockResolvedValue(undefined);
    mocks.updateSession.mockReset();
    mocks.updateSession.mockResolvedValue(undefined);
    mocks.cancelBackgroundCompletion.mockResolvedValue(undefined);
    mocks.querySessionHasPersistentOwners.mockResolvedValue(false);
    mocks.canRestoreSession.mockResolvedValue(true);
    mocks.recordGet.mockResolvedValue({
      id: 'restored-record',
      kind: 'audio',
      title: 'Recovered Record',
      tags: [],
      createdAt: 1,
      updatedAt: 2,
      archived: false,
      convertedTaskIds: [],
      revision: 1,
    });
    mocks.recordingStart.mockResolvedValue({
      snapshot: {
        recordId: 'active-record',
        revision: 1,
        generation: 1,
        captureStatus: 'recording',
        startedAtWallTime: 1_700_000_000_000,
        mediaDurationMs: 0,
        pausedWallMs: 0,
        sources: [],
        sourceActivity: [],
        warnings: [],
      },
      attachedToExisting: false,
    });
    mocks.resolveBuiltinSelection.mockReturnValue({ provider: mocks.provider, model: 'mimo-v2.5-pro' });
  });

  function managedCodexProvider() {
    return {
      ...mocks.provider,
      id: CODEX_SUBSCRIPTION_PROVIDER_ID,
      name: 'Codex Subscription',
      type: 'subscription',
      baseUrl: '',
      execution: { kind: 'runtime-backed' as const, runtime: 'codex' as const, source: 'managed-provider' as const },
      primaryModel: 'gpt-5.5',
      models: [{ id: 'gpt-5.5', name: 'GPT-5.5' }],
    };
  }

  function latestLauncherProps() {
    const props = mocks.launcherProps.at(-1);
    if (!props) throw new Error('Launcher props were not captured');
    return props as {
      onInteraction?: () => void;
      onLaunchProject: (
        project: typeof mocks.project,
        initialMessage?: unknown,
        analyticsContext?: unknown,
        sessionBirthHint?: unknown,
      ) => Promise<boolean>;
    };
  }

  function latestChatProps() {
    const props = mocks.chatProps.at(-1);
    if (!props) throw new Error('Chat props were not captured');
    return props as {
      checkForkTabCapacity: () => boolean;
      initialMessage?: InitialMessage;
      onInitialMessageConsumed: (expected?: InitialMessage) => boolean;
      onNewSession: (sourceSessionId: string, target: PreparedDesktopSession) => Promise<boolean>;
      onPrepareNewSession: (sourceId: string, project: typeof mocks.project & { purpose?: 'team-ai' }, primary: boolean,
        selection?: Record<string, unknown>) => Promise<PreparedDesktopSession>;
      onLaunchRuntimeBackedProviderSession: (
        project: typeof mocks.project,
        sessionBirthHint: {
          providerExecutionIdentity: {
            kind: 'runtime-backed-provider';
            providerId: string;
            runtime: 'codex';
            runtimeSource: 'managed-provider';
            model: string;
          };
          permissionMode?: string;
          reasoningEffort?: string;
          mcpEnabledServers?: string[];
          enabledPluginIds?: string[];
          origin?: { kind: 'desktop'; surface: 'session_fork' };
        },
        title: string,
      ) => Promise<string | null>;
    };
  }

  function latestSidebarProps() {
    const props = mocks.sidebarProps.at(-1);
    if (!props) throw new Error('GlobalSidebar props were not captured');
    return props as {
      onNewTab: () => void;
      onOpenCapabilities: () => void;
      onOpenSettings: () => void;
      onReplayGuide: () => void;
      onOpenRecords: () => void;
      onOpenTaskCenter: () => void;
      onOpenSpace: () => void;
      teamSpaceAvailable: boolean;
      onOpenPrimarySession: (project: typeof mocks.project) => Promise<void>;
      onOpenWorkspace: (
        project: typeof mocks.project,
        initialMessage?: unknown,
        entryIntent?: 'open_workspace' | 'workspace_init',
      ) => Promise<boolean>;
      onOpenSession: (session: { id: string; agentDir: string; title: string }, project: typeof mocks.project) => Promise<boolean>;
      onRenameSession: (sessionId: string, newTitle: string) => Promise<SessionMetadata | null>;
    };
  }

  it('offers onboarding only to the untouched boot launcher and does not replay on new tabs', async () => {
    mocks.tauriEnvironment = true;
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    try {
      render(<App rendererAttachment={{ rendererId: 'first', replacement: false, freshProfile: true, previousTabOwners: [] }} />);
      await waitFor(() => expect(mocks.launcherProps.at(-1)?.guideRequest).toBeDefined());
      const request = mocks.launcherProps.at(-1)?.guideRequest as { onVisible(): void; close(): void };
      act(() => { request.onVisible(); request.close(); });
      expect(mocks.launcherProps.at(-1)?.guideRequest).toBeUndefined();
      act(() => latestTabbarProps().onNewTab());
      await waitFor(() => expect(latestTabbarProps().tabs).toHaveLength(2));
      expect(mocks.launcherProps.at(-1)?.guideRequest).toBeUndefined();
    } finally {
      focus.mockRestore();
    }
  });

  it('replays from help and targets providers on the existing settings tab', async () => {
    render(<App />);
    await act(async () => latestSidebarProps().onOpenSettings());
    const [launcher, settings] = latestTabbarProps().tabs;
    act(() => latestSidebarProps().onReplayGuide());
    await waitFor(() => expect(mocks.launcherProps.at(-1)?.guideRequest).toBeDefined());
    expect(latestTabbarProps().activeTabId).toBe(launcher.id);
    const open = mocks.launcherProps.at(-1)?.openGuideSettings as (section: string) => Promise<boolean>;
    await act(async () => { expect(await open('providers')).toBe(true); });
    expect(latestTabbarProps().tabs).toHaveLength(2);
    expect(latestTabbarProps().activeTabId).toBe(settings.id);
    await waitFor(() => expect(mocks.settingsProps.at(-1)?.initialSection).toBe('providers'));
  });

  it('keeps restart consent separate from a simultaneous tray exit and unlocks after cancel', async () => {
    mocks.readyVersion = '0.6.2';
    render(<App />);
    await screen.findByTestId('launcher-page');
    const restart = screen.getByTestId('update');
    for (let attempt = 0; attempt < 2; attempt++) {
      vi.mocked(getUserSchedulerLifecycleSnapshot).mockResolvedValueOnce({ runningTaskCount: 1, deleteProtectedSessionIds: [] });
      fireEvent.click(restart);
      const cancel = await screen.findByTestId('confirm-dialog');
      expect(restart).toBeDisabled();
      const tray = vi.mocked(useTrayEvents).mock.calls.at(-1)![0];
      await act(async () => { expect(await tray.onExitRequested!()).toBe(false); });
      fireEvent.click(cancel);
      await waitFor(() => expect(restart).toBeEnabled());
    }
  });

  it('creates a distinct conversation while a pending source continues in the background', async () => {
    render(<App />);
    await screen.findByTestId('launcher-page');
    await act(async () => {
      await latestLauncherProps().onLaunchProject(mocks.project);
    });
    await waitFor(() => expect(mocks.chatProps.length).toBeGreaterThan(0));
    const source = latestTabbarProps().tabs.find(tab => tab.view === 'chat')!;
    expect(source.sessionId).toMatch(/^pending-/);
    mocks.ensureSessionSidecar.mockClear();
    await act(async () => {
      expect(await latestChatProps().onNewSession(source.sessionId!, { newSessionId: 'ordinary-replacement', workspacePath: mocks.project.path })).toBe(true);
    });
    const target = latestTabbarProps().tabs.find(tab => tab.id === source.id)!;
    expect(target.sessionId).not.toBe(source.sessionId);
    expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith(
      target.sessionId, mocks.project.path, 'tab', source.id,
    );
  });

  it('opens an already published primary in the original Tab and leaves source release to its target SSE', async () => {
    render(<App />);
    await screen.findByTestId('launcher-page');
    await act(async () => { await latestLauncherProps().onLaunchProject(mocks.project); });
    const source = latestTabbarProps().tabs.find(tab => tab.view === 'chat')!;
    await act(async () => {
      expect(await latestChatProps().onNewSession(source.sessionId!, { newSessionId: 'published' })).toBe(true);
    });
    expect(latestTabbarProps().tabs.find(tab => tab.id === source.id)?.sessionId).toBe('published');
    expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith('published', '/published-workspace', 'tab', source.id);
    expect(mocks.releaseTabSession).not.toHaveBeenCalledWith(source.sessionId, source.id);
  });

  it.each(['ordinary', 'team-ai', 'primary'] as const)('replaces the same Runtime Tab and respects the %s default owner', async mode => {
    render(<App />);
    await screen.findByTestId('launcher-page');
    await act(async () => { await latestLauncherProps().onLaunchProject(mocks.project); });
    const source = latestTabbarProps().tabs.find(tab => tab.view === 'chat')!;
    const selection = { runtime: 'codex', runtimeSource: 'system-cli' };
    if (mode === 'primary') mocks.agent.primarySessionId = source.sessionId!;
    if (mode === 'team-ai') mocks.project.purpose = 'team-ai';
    tauriCoreMocks.invoke.mockImplementation(async cmd => cmd === 'cmd_new_desktop_session'
      ? mode === 'primary'
        ? { kind: 'primary', sessionId: 'rotated-runtime-session' }
        : { kind: 'ordinary', workspaceProjectId: mocks.project.id }
      : undefined);
    let handoff: InitialMessage | undefined;
    await act(async () => {
      const chat = latestChatProps();
      const target = await chat.onPrepareNewSession(source.sessionId!, mocks.project, mode === 'primary', selection);
      if (mode !== 'team-ai') {
        handoff = {
          text: `Read the previous session with myagents session get "${source.sessionId}" --limit 20.`,
          targetSessionId: target.newSessionId,
        };
      }
      expect(await chat.onNewSession(source.sessionId!, { ...target, initialMessage: handoff })).toBe(true);
    });
    expect(latestTabbarProps().tabs).toEqual([
      expect.objectContaining({ id: source.id, sessionId: mode === 'primary' ? 'rotated-runtime-session' : 'prepared-managed-session' }),
    ]);
    expect(latestChatProps().initialMessage).toBe(handoff);
    if (handoff) {
      const chat = latestChatProps();
      const query = handoff;
      await act(async () => {
        expect(chat.onInitialMessageConsumed({ ...query })).toBe(false);
        expect(chat.onInitialMessageConsumed(query)).toBe(true);
        expect(chat.onInitialMessageConsumed(query)).toBe(false);
      });
      expect(latestChatProps().initialMessage).toBeUndefined();
    }
    expect(tauriCoreMocks.invoke).toHaveBeenCalledWith('cmd_new_desktop_session', {
      oldSessionId: source.sessionId, tabId: source.id,
      newChat: { expectedPrimary: mode === 'primary', runtimeSelection: selection },
    });
    if (mode === 'ordinary') {
      expect(mocks.patchAgentConfig).toHaveBeenCalledWith(mocks.agent.id, { runtime: 'codex' });
      expect(mocks.createSession.mock.invocationCallOrder.at(-1)!).toBeLessThan(mocks.patchAgentConfig.mock.invocationCallOrder[0]);
    } else {
      expect(mocks.patchAgentConfig).not.toHaveBeenCalled();
    }
  });

  it('leaves the source and default intact when an ordinary replacement cannot be published', async () => {
    render(<App />);
    await screen.findByTestId('launcher-page');
    await act(async () => { await latestLauncherProps().onLaunchProject(mocks.project); });
    const source = latestTabbarProps().tabs.find(tab => tab.view === 'chat')!;
    tauriCoreMocks.invoke.mockImplementation(async cmd => cmd === 'cmd_new_desktop_session'
      ? { kind: 'ordinary', workspaceProjectId: mocks.project.id }
      : undefined);
    mocks.createSession.mockRejectedValueOnce(new Error('Birth rejected'));
    await act(async () => {
      await expect(latestChatProps().onPrepareNewSession(source.sessionId!, mocks.project, false,
        { runtime: 'codex', runtimeSource: 'system-cli' })).rejects.toThrow('Birth rejected');
    });
    expect(latestTabbarProps().tabs).toEqual([expect.objectContaining({ id: source.id, sessionId: source.sessionId })]);
    expect(mocks.patchAgentConfig).not.toHaveBeenCalled();
  });

  it('discards an ordinary replacement before saving defaults if its Sidecar cannot attach', async () => {
    render(<App />);
    await screen.findByTestId('launcher-page');
    await act(async () => { await latestLauncherProps().onLaunchProject(mocks.project); });
    const source = latestTabbarProps().tabs.find(tab => tab.view === 'chat')!;
    const chat = latestChatProps();
    tauriCoreMocks.invoke.mockImplementation(async cmd => cmd === 'cmd_new_desktop_session'
      ? { kind: 'ordinary', workspaceProjectId: mocks.project.id }
      : undefined);
    mocks.ensureSessionSidecar.mockRejectedValueOnce(new Error('Target startup failed'));
    await act(async () => {
      expect(await transitionDesktopSession(
        source.sessionId!,
        sourceId => chat.onPrepareNewSession(sourceId, mocks.project, false,
          { runtime: 'codex', runtimeSource: 'system-cli' }),
        chat.onNewSession,
        vi.fn(),
      )).toBe(false);
    });
    expect(latestTabbarProps().tabs).toEqual([expect.objectContaining({ id: source.id, sessionId: source.sessionId })]);
    expect(mocks.patchAgentConfig).not.toHaveBeenCalled();
    expect(mocks.deleteSession).toHaveBeenCalledWith('prepared-managed-session');
  });

  it('saves the accepted Managed Codex model with the ordinary Runtime default', async () => {
    render(<App />);
    await screen.findByTestId('launcher-page');
    await act(async () => { await latestLauncherProps().onLaunchProject(mocks.project); });
    const source = latestTabbarProps().tabs.find(tab => tab.view === 'chat')!;
    const chat = latestChatProps();
    tauriCoreMocks.invoke.mockImplementation(async cmd => cmd === 'cmd_new_desktop_session'
      ? { kind: 'ordinary', workspaceProjectId: mocks.project.id }
      : undefined);
    const identity = {
      kind: 'runtime-backed-provider', providerId: 'codex-sub',
      runtime: 'codex', runtimeSource: 'managed-provider', model: 'gpt-5.5',
    } as const;
    const metadata = {
      id: 'prepared-managed-session', agentDir: mocks.project.path, title: 'Prepared',
      createdAt: '2026-06-27T00:00:00.000Z', lastActiveAt: '2026-06-27T00:00:00.000Z',
      providerExecutionIdentity: identity,
    };
    mocks.createSession.mockResolvedValueOnce(metadata);
    await act(async () => {
      const replacement = await chat.onPrepareNewSession(source.sessionId!, mocks.project, false, identity);
      expect(await chat.onNewSession(source.sessionId!, replacement)).toBe(true);
    });
    expect(mocks.patchAgentConfig).toHaveBeenCalledWith(mocks.agent.id, { runtimeBackedProviderSelection: identity });
  });

  it('lazily opens the published primary and focuses its existing Tab on repeated sidebar clicks', async () => {
    render(<App />);
    await screen.findByTestId('launcher-page');
    tauriCoreMocks.invoke.mockImplementation(async cmd => cmd === 'cmd_ensure_primary_session' ? { sessionId: 'shared-primary' } : undefined);
    for (let click = 0; click < 2; click++) {
      await act(async () => { await latestSidebarProps().onOpenPrimarySession(mocks.project); });
    }
    const primaryTabs = latestTabbarProps().tabs.filter(tab => tab.sessionId === 'shared-primary');
    expect(primaryTabs).toHaveLength(1);
    expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith('shared-primary', '/published-workspace', 'tab', primaryTabs[0].id);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it.each([true, false])('honors the last primary click when the first resolves early=%s', async firstEarly => {
    render(<App />);
    await screen.findByTestId('launcher-page');
    const pending: Array<(id: string) => void> = [];
    tauriCoreMocks.invoke.mockImplementation(async cmd => cmd === 'cmd_ensure_primary_session'
      ? new Promise(resolve => pending.push(sessionId => resolve({ sessionId }))) : undefined);
    const open = latestSidebarProps().onOpenPrimarySession;
    const first = open(mocks.project);
    await waitFor(() => expect(pending).toHaveLength(1));
    const last = open({ ...mocks.project, id: 'second', agentId: 'other' });
    await waitFor(() => expect(pending).toHaveLength(2));
    const resolveFirst = () => act(async () => { pending[0]('published'); await first; });
    const resolveLast = () => act(async () => { pending[1]('shared-primary'); await last; });
    if (firstEarly) { await resolveFirst(); await resolveLast(); }
    else { await resolveLast(); await resolveFirst(); }
    const { tabs, activeTabId } = latestTabbarProps();
    expect(tabs.find(tab => tab.id === activeTabId)?.sessionId).toBe('shared-primary');
    expect(tabs.some(tab => tab.sessionId === 'published')).toBe(false);
  });

  it('keeps the latest primary click when a previous optimistic Tab rolls back', async () => {
    render(<App />);
    await screen.findByTestId('launcher-page');
    let rejectFirst!: () => void;
    let completeSecond!: () => void;
    mocks.ensureSessionSidecar.mockImplementationOnce(() => new Promise((_, reject) => {
      rejectFirst = () => reject(new Error('startup failed'));
    }));
    tauriCoreMocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd !== 'cmd_ensure_primary_session') return undefined;
      if (args?.agentId === 'other') return new Promise(resolve => {
        completeSecond = () => resolve({ sessionId: 'shared-primary' });
      });
      return { sessionId: 'published' };
    });
    const open = latestSidebarProps().onOpenPrimarySession;
    let first!: Promise<void>;
    await act(async () => { first = open(mocks.project); });
    await waitFor(() => expect(rejectFirst).toBeDefined());
    const second = open({ ...mocks.project, id: 'second', agentId: 'other' });
    await waitFor(() => expect(completeSecond).toBeDefined());
    await act(async () => { rejectFirst(); await first; });
    await act(async () => { completeSecond(); await second; });
    const { tabs, activeTabId } = latestTabbarProps();
    expect(tabs.find(tab => tab.id === activeTabId)?.sessionId).toBe('shared-primary');
  });

  it('respects manual navigation during the primary metadata read', async () => {
    const { getSessions } = await import('@/api/sessionClient');
    render(<App />);
    await screen.findByTestId('launcher-page');
    tauriCoreMocks.invoke.mockImplementation(async cmd => cmd === 'cmd_ensure_primary_session' ? { sessionId: 'shared-primary' } : undefined);
    let finish!: () => void;
    vi.mocked(getSessions).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve([{ id: 'shared-primary', agentDir: '/published-workspace', title: 'Primary' } as Awaited<ReturnType<typeof getSessions>>[number]]);
    }));
    const opening = latestSidebarProps().onOpenPrimarySession(mocks.project);
    await waitFor(() => expect(finish).toBeDefined());
    await act(async () => { await latestSidebarProps().onOpenSettings(); });
    const selected = latestTabbarProps().activeTabId;
    await act(async () => { finish(); await opening; });
    expect(latestTabbarProps().activeTabId).toBe(selected);
    expect(latestTabbarProps().tabs.some(tab => tab.sessionId === 'shared-primary')).toBe(false);
  });

  it('uses current capacity even for a fork callback captured before opening other tabs', async () => {
    render(<App />);
    await screen.findByTestId('launcher-page');
    await act(async () => { await latestLauncherProps().onLaunchProject(mocks.project); });
    const { checkForkTabCapacity } = latestChatProps();
    expect(checkForkTabCapacity()).toBe(true);
    for (let i = 1; i < MAX_TABS; i++) act(() => latestTabbarProps().onNewTab());
    expect(latestTabbarProps().tabs).toHaveLength(MAX_TABS);
    act(() => { expect(checkForkTabCapacity()).toBe(false); });
  });

  it('leaves a stale primary in place and replaces a valid primary even when tabs are full', async () => {
    render(<App />);
    await screen.findByTestId('launcher-page');
    await act(async () => { await latestLauncherProps().onLaunchProject(mocks.project); });
    const source = latestTabbarProps().tabs.find(tab => tab.view === 'chat')!;
    const chat = latestChatProps();
    const selection = { runtime: 'codex', runtimeSource: 'system-cli' };
    tauriCoreMocks.invoke.mockImplementation(async cmd => {
      if (cmd !== 'cmd_new_desktop_session') return undefined;
      if (mocks.agent.primarySessionId !== source.sessionId) throw new Error('stale_primary');
      return { kind: 'primary', sessionId: 'rotated-runtime-session' };
    });
    mocks.agent.primarySessionId = 'already-rotated';
    await act(async () => {
      await expect(chat.onPrepareNewSession(source.sessionId!, mocks.project, true, selection)).rejects.toThrow('stale_primary');
    });
    expect(latestTabbarProps().tabs).toHaveLength(1);
    mocks.agent.primarySessionId = source.sessionId!;
    for (let i = 1; i < MAX_TABS; i++) {
      await act(async () => { await latestSidebarProps().onOpenSession({ id: `other-${i}`, agentDir: mocks.project.path, title: 'Other' }, mocks.project); });
    }
    await act(async () => {
      const target = await chat.onPrepareNewSession(source.sessionId!, mocks.project, true, selection);
      expect(await chat.onNewSession(source.sessionId!, target)).toBe(true);
    });
    expect(latestTabbarProps().tabs).toHaveLength(MAX_TABS);
    expect(latestTabbarProps().tabs.find(tab => tab.id === source.id)?.sessionId).toBe('rotated-runtime-session');
    expect(mocks.patchAgentConfig).not.toHaveBeenCalled();
  });

  it('keeps the source attached when preparing its replacement conversation fails', async () => {
    render(<App />);
    await screen.findByTestId('launcher-page');
    await act(async () => {
      await latestLauncherProps().onLaunchProject(mocks.project);
    });
    await waitFor(() => expect(mocks.chatProps.length).toBeGreaterThan(0));
    const source = latestTabbarProps().tabs.find(tab => tab.view === 'chat')!;
    mocks.releaseTabSession.mockClear();
    mocks.ensureSessionSidecar.mockRejectedValueOnce(new Error('startup failed'));
    await act(async () => {
      await expect(latestChatProps().onNewSession(source.sessionId!, { newSessionId: 'replacement' })).rejects.toThrow('startup failed');
    });
    expect(latestTabbarProps().tabs.find(tab => tab.id === source.id)?.sessionId).toBe(source.sessionId);
    expect(mocks.releaseTabSession).not.toHaveBeenCalledWith(source.sessionId, source.id);
  });


  function latestTabbarProps() {
    const props = mocks.tabbarProps.at(-1);
    if (!props) throw new Error('TabBar props were not captured');
    return props as {
      tabs: Array<{ id: string; title: string; sessionId?: string | null; view?: string; recordId?: string }>;
      activeTabId: string | null;
      onSelectTab: (tabId: string) => void;
      onCloseTab: (tabId: string) => void;
      onCloseGroup: (tabId: string, scope: 'others' | 'right') => void;
      onReorderTabs: (source: string, target: string) => void;
      onReopenTabs: () => void;
      recentlyClosedCount: number;
      onNewTab: () => void;
    };
  }

  function latestSettingsProps() {
    const props = [...mocks.settingsProps]
      .reverse()
      .find((candidate) => candidate.mode === 'capabilities');
    if (!props) throw new Error('Capabilities Settings props were not captured');
    return props;
  }

  function latestTaskCenterProps() {
    const props = mocks.taskCenterProps.at(-1);
    if (!props) throw new Error('Task Center props were not captured');
    return props as {
      onStartRecording: (selection: { microphone: boolean; system: boolean }) => Promise<void>;
    };
  }

  it('retains a generating Chat and its owner on failed handoff, then closes only after verified takeover', async () => {
    mocks.tauriEnvironment = true;
    render(<App />);
    const session = { id: 'busy-close', agentDir: mocks.project.path, title: 'Busy' };
    await act(async () => { await latestSidebarProps().onOpenSession(session, mocks.project); });
    const tabId = latestTabbarProps().activeTabId!;
    const provider = mocks.tabProviderProps.at(-1)!;
    act(() => (provider.onGeneratingChange as (generating: boolean, waiting: boolean) => void)(true, false));
    mocks.startBackgroundCompletionStrict.mockRejectedValueOnce(new Error('session activity unavailable'));
    await act(async () => latestTabbarProps().onCloseTab(tabId));
    expect(latestTabbarProps().activeTabId).toBe(tabId);
    expect(latestTabbarProps().recentlyClosedCount).toBe(0);
    expect(mocks.releaseTabSession).not.toHaveBeenCalled();
    expect(mocks.toast.error).toHaveBeenCalledWith(expect.stringContaining('已保留'));
    expect(mocks.toast.info).not.toHaveBeenCalledWith('AI 继续在后台完成任务');

    const pending = Promise.withResolvers<{ started: boolean; sessionId: string }>();
    mocks.startBackgroundCompletionStrict.mockReturnValueOnce(pending.promise);
    await act(async () => latestTabbarProps().onCloseTab(tabId));
    expect(latestTabbarProps().activeTabId).toBe(tabId);
    expect(mocks.releaseTabSession).not.toHaveBeenCalled();
    expect(mocks.toast.info).not.toHaveBeenCalledWith('AI 继续在后台完成任务');
    await act(async () => pending.resolve({ started: true, sessionId: session.id }));
    expect(mocks.toast.info).toHaveBeenCalledWith('AI 继续在后台完成任务');
    expect(mocks.releaseTabSession).toHaveBeenCalledExactlyOnceWith(session.id, tabId);
    expect(latestTabbarProps().recentlyClosedCount).toBe(1);
    expect(latestTabbarProps().tabs.some(tab => tab.id === tabId)).toBe(false);
  });

  it('reopens the reordered right side with a fresh chat owner and consumes manual reopens', async () => {
    render(<App />);
    const session = { id: 'recent-session', agentDir: mocks.project.path, title: 'History' };
    await act(async () => latestSidebarProps().onOpenSettings());
    await act(async () => { await latestSidebarProps().onOpenSession(session, mocks.project); });
    act(() => latestSidebarProps().onOpenCapabilities());
    const [launcher, settings, chat, tools] = latestTabbarProps().tabs;
    act(() => latestTabbarProps().onReorderTabs(tools.id, settings.id));
    await act(async () => latestTabbarProps().onCloseGroup(tools.id, 'right'));
    expect(latestTabbarProps().tabs).toEqual([launcher, tools]);
    expect(latestTabbarProps().recentlyClosedCount).toBe(2);
    expect(mocks.startBackgroundCompletion).toHaveBeenCalledWith(session.id);
    await act(async () => latestTabbarProps().onReopenTabs());
    const restored = latestTabbarProps();
    expect(restored.tabs.map(tab => tab.view)).toEqual(['launcher', 'capabilities', 'settings', 'chat']);
    expect(restored.tabs[3].id).not.toBe(chat.id);
    expect(restored.tabs[3]).not.toHaveProperty('initialMessage');
    expect(mocks.ensureSessionSidecar).toHaveBeenLastCalledWith(session.id, session.agentDir, 'tab', restored.tabs[3].id);
    expect(restored.recentlyClosedCount).toBe(0);
    await act(async () => latestTabbarProps().onCloseGroup(tools.id, 'others'));
    expect(latestTabbarProps().tabs).toEqual([tools]);
    expect(latestTabbarProps().activeTabId).toBe(tools.id);
    expect(latestTabbarProps().recentlyClosedCount).toBe(3);
    await act(async () => latestSidebarProps().onOpenSettings());
    expect(latestTabbarProps().recentlyClosedCount).toBe(2);
    await act(async () => latestTabbarProps().onReopenTabs());
    expect(latestTabbarProps().tabs.filter(tab => tab.view === 'settings')).toHaveLength(1);
  });

  it('protects background drafts and lets the user explicitly close them', async () => {
    render(<App />);
    const keep = latestTabbarProps().activeTabId!;
    await act(async () => {
      await latestSidebarProps().onOpenSession({ id: 'drafted', agentDir: mocks.project.path, title: 'Draft' }, mocks.project);
    });
    fireEvent.change(await screen.findByLabelText('Mock chat draft'), { target: { value: 'keep me' } });
    const chatId = latestTabbarProps().activeTabId!;
    act(() => latestSidebarProps().onOpenCapabilities());
    await act(async () => latestTabbarProps().onCloseGroup(keep, 'others'));
    expect(latestTabbarProps().tabs.map(tab => tab.id)).toEqual([keep, chatId]);
    expect(screen.getByLabelText('Mock chat draft')).toHaveValue('keep me');
    expect(latestTabbarProps().recentlyClosedCount).toBe(1);
    await act(async () => latestTabbarProps().onCloseTab(chatId));
    expect(latestTabbarProps().recentlyClosedCount).toBe(2);
  });

  it('does not steal focus or recreate a singleton opened during recent-session checks', async () => {
    render(<App />);
    const keep = latestTabbarProps().activeTabId!;
    await act(async () => latestSidebarProps().onOpenSettings());
    await act(async () => {
      await latestSidebarProps().onOpenSession({ id: 'slow', agentDir: mocks.project.path, title: 'Slow' }, mocks.project);
    });
    await act(async () => latestTabbarProps().onCloseGroup(keep, 'others'));
    let resolve!: (valid: boolean) => void;
    mocks.canRestoreSession.mockReturnValueOnce(new Promise<boolean>(done => { resolve = done; }));
    act(() => latestTabbarProps().onReopenTabs());
    await act(async () => latestSidebarProps().onOpenSettings());
    const selected = latestTabbarProps().activeTabId;
    await act(async () => resolve(true));
    expect(latestTabbarProps().activeTabId).toBe(selected);
    expect(latestTabbarProps().tabs.filter(tab => tab.view === 'settings')).toHaveLength(1);
    expect(latestTabbarProps().tabs.some(tab => tab.sessionId === 'slow')).toBe(true);
    expect(latestTabbarProps().recentlyClosedCount).toBe(0);
  });

  it('keeps the first message before Chat has consumed it, even after startup', async () => {
    render(<App />);
    await screen.findByTestId('launcher-page');
    await act(async () => { await latestLauncherProps().onLaunchProject(mocks.project, { text: 'still queued' }); });
    const first = latestTabbarProps().tabs[0];
    expect(first).toMatchObject({ view: 'chat', initialMessage: { text: 'still queued' } });
    act(() => latestTabbarProps().onNewTab());
    const keep = latestTabbarProps().activeTabId!;
    await act(async () => latestTabbarProps().onCloseGroup(keep, 'others'));
    expect(latestTabbarProps().tabs).toContain(first);
    expect(latestTabbarProps().recentlyClosedCount).toBe(0);
  });

  it('retains undo when a manual history open rolls back, consuming it only after success', async () => {
    render(<App />);
    const session = { id: 'manual', agentDir: mocks.project.path, title: 'Manual' };
    const open = async () => { await latestSidebarProps().onOpenSession(session, mocks.project); };
    await act(open);
    await act(async () => latestTabbarProps().onCloseTab(latestTabbarProps().activeTabId!));
    mocks.ensureSessionSidecar.mockRejectedValueOnce(new Error('manual open failed'));
    await act(open);
    expect(latestTabbarProps().recentlyClosedCount).toBe(1);
    await act(open);
    expect(latestTabbarProps().recentlyClosedCount).toBe(0);
  });

  it.each([true, false])('settles an independent manual retry during a slow restore (success: %s)', async success => {
    render(<App />);
    const keep = latestTabbarProps().activeTabId!;
    const open = (id: string) => latestSidebarProps().onOpenSession({ id, agentDir: mocks.project.path, title: id }, mocks.project);
    await act(async () => { await open('slow'); await open('retry'); });
    await act(async () => latestTabbarProps().onCloseGroup(keep, 'others'));
    let finish!: () => void;
    mocks.ensureSessionSidecar.mockRejectedValueOnce(new Error('offline')).mockImplementationOnce(() =>
      new Promise(resolve => { finish = () => resolve({ port: 31417, isNew: true }); }));
    await act(async () => latestTabbarProps().onReopenTabs());
    expect(latestTabbarProps().tabs.some(tab => tab.sessionId === 'retry')).toBe(false);
    let failRetry!: () => void;
    if (!success) {
      mocks.ensureSessionSidecar.mockImplementationOnce(() =>
        new Promise((_resolve, reject) => { failRetry = () => reject(new Error('still offline')); }));
    }
    let retry!: Promise<boolean>;
    await act(async () => { retry = open('retry'); });
    const selected = latestTabbarProps().activeTabId;
    await act(async () => finish());
    expect(latestTabbarProps().activeTabId).toBe(selected);
    expect(latestTabbarProps().tabs.map(tab => tab.sessionId).filter(Boolean)).toEqual(['slow', 'retry']);
    expect(latestTabbarProps().recentlyClosedCount).toBe(0);
    await act(async () => {
      if (!success) failRetry();
      expect(await retry).toBe(success);
    });
    expect(latestTabbarProps().recentlyClosedCount).toBe(success ? 0 : 1);
  });

  it('keeps overflow from a single undo eligible without exceeding capacity', async () => {
    render(<App />);
    const keep = latestTabbarProps().activeTabId!;
    act(() => latestSidebarProps().onOpenCapabilities());
    await act(async () => latestSidebarProps().onOpenSettings());
    act(() => latestTabbarProps().onCloseGroup(keep, 'right'));
    for (let i = 1; i < MAX_TABS - 1; i++) act(() => latestTabbarProps().onNewTab());
    await act(async () => latestTabbarProps().onReopenTabs());
    expect(latestTabbarProps().tabs).toHaveLength(MAX_TABS);
    expect(latestTabbarProps().tabs[1].view).toBe('settings');
    expect(latestTabbarProps().recentlyClosedCount).toBe(1);
    expect(mocks.toast.info).toHaveBeenCalledWith('已达到窗口上限，请关闭一些窗口哦');
  });

  it('drops missing sessions and retries failed attachment without reopening other successes', async () => {
    render(<App />);
    const keep = latestTabbarProps().activeTabId!;
    await act(async () => latestSidebarProps().onOpenSettings());
    for (const id of ['missing', 'unavailable']) {
      await act(async () => { await latestSidebarProps().onOpenSession({ id, agentDir: mocks.project.path, title: id }, mocks.project); });
    }
    await act(async () => latestTabbarProps().onCloseGroup(keep, 'others'));
    mocks.canRestoreSession.mockImplementation(async (...args: unknown[]) => args[0] !== 'missing');
    mocks.ensureSessionSidecar.mockRejectedValueOnce(new Error('unavailable'));
    await act(async () => latestTabbarProps().onReopenTabs());
    expect(latestTabbarProps().tabs.map(tab => tab.view)).toEqual(['launcher', 'settings']);
    expect(latestTabbarProps().recentlyClosedCount).toBe(1);
    await act(async () => latestTabbarProps().onReopenTabs());
    expect(latestTabbarProps().tabs.map(tab => tab.sessionId).filter(Boolean)).toEqual(['unavailable']);
    expect(latestTabbarProps().recentlyClosedCount).toBe(0);
  });

  it('reuses the leftmost Launcher from the sidebar while the Tab plus keeps creating', () => {
    render(<App />);
    const firstLauncherId = latestTabbarProps().tabs[0].id;

    act(() => latestTabbarProps().onNewTab());
    expect(latestTabbarProps().tabs).toHaveLength(2);
    expect(latestTabbarProps().activeTabId).not.toBe(firstLauncherId);

    act(() => latestSidebarProps().onNewTab());
    expect(latestTabbarProps().tabs).toHaveLength(2);
    expect(latestTabbarProps().activeTabId).toBe(firstLauncherId);

    act(() => latestTabbarProps().onNewTab());
    expect(latestTabbarProps().tabs).toHaveLength(3);
    expect(latestTabbarProps().activeTabId).toBe(latestTabbarProps().tabs[2].id);
  });

  it('creates a Launcher from the sidebar when no Launcher Tab exists', async () => {
    render(<App />);

    await act(async () => {
      await latestLauncherProps().onLaunchProject(mocks.project);
    });
    expect(latestTabbarProps().tabs.some((tab) => tab.view === 'launcher')).toBe(false);

    act(() => latestSidebarProps().onNewTab());
    const current = latestTabbarProps();
    expect(current.tabs).toHaveLength(2);
    expect(current.tabs.find((tab) => tab.id === current.activeTabId)?.view).toBe('launcher');
  });

  it.each(['builtin', 'dsh', 'claude-code'] as const)('owns the %s quote destination before the first message', async runtime => {
    mocks.agent.runtime = runtime;
    if (runtime === 'dsh') mocks.agent.runtimeConfig = { source: 'integrated' };
    render(<App />);
    await act(async () => {
      await latestLauncherProps().onLaunchProject(mocks.project, {
        text: '', sessionQuotes: [{ kind: 'session', sessionId: 'source', title: 'Earlier' }],
        ...(runtime === 'claude-code' ? { systemCliRuntime: runtime, runtimeModel: 'native-model' }
          : { builtinSelection: { providerId: 'api', model: 'chosen' } }),
      });
    });
    expect(mocks.createSession).toHaveBeenCalledWith(mocks.project.path, runtime,
      expect.objectContaining(runtime === 'claude-code' ? { runtimeSource: 'system-cli', model: 'native-model' }
        : { providerId: 'api', model: 'chosen', runtimeSource: runtime === 'dsh' ? 'integrated' : undefined }),
      expect.objectContaining({ type: 'tab', pendingSessionId: expect.stringMatching(/^pending-/) }));
    expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith('prepared-managed-session', mocks.project.path, 'tab', expect.any(String));
    expect(mocks.createSession.mock.invocationCallOrder[0]).toBeLessThan(mocks.ensureSessionSidecar.mock.invocationCallOrder[0]);
  });

  it.each([['api', 'dsh'], ['anthropic-api', 'builtin']] as const)(
    'uses the selected workspace and provider %s for quote birth with ambiguous paths', async (providerId, expected) => {
      const service = await import('@/config/services/agentConfigService');
      const byPath = vi.mocked(service.getProjectAgent);
      mocks.agent.runtime = 'dsh';
      mocks.agent.runtimeConfig = { source: 'integrated' };
      await byPath.withImplementation(() => undefined, async () => {
        render(<App />);
        await act(async () => {
          await latestLauncherProps().onLaunchProject(mocks.project, {
            text: 'first', sessionQuotes: [{ kind: 'session', sessionId: 'source', title: 'Earlier' }],
            builtinSelection: { providerId, model: 'chosen' },
          });
        });
        expect(service.getAgentById).toHaveBeenCalledWith(expect.anything(), mocks.project.agentId);
        expect(mocks.createSession).toHaveBeenCalledWith(mocks.project.path, expected,
          expect.objectContaining({ projectId: mocks.project.id, providerId }), expect.objectContaining({ type: 'tab' }));
      });
    },
  );

  it('reports the actual non-Codex birth failure and keeps the Launcher open', async () => {
    mocks.createSession.mockRejectedValueOnce(new Error('Quote birth rejected'));
    render(<App />);
    await act(async () => {
      await expect(latestLauncherProps().onLaunchProject(mocks.project, {
        text: 'first', sessionQuotes: [{ kind: 'session', sessionId: 'source', title: 'Earlier' }],
      })).resolves.toBe(false);
    });
    expect(mocks.launcherProps.at(-1)?.startError).toContain('Quote birth rejected');
    expect(mocks.ensureSessionSidecar).not.toHaveBeenCalled();
  });

  it('binds Managed Codex and leaves Agent defaults to the Session birth owner', async () => {
    Object.assign(mocks.agent, {
      runtime: 'codex', runtimePreference: { family: 'managed-provider', id: 'managed-codex' },
      runtimeConfig: { source: 'managed-provider', model: 'gpt-5.6-sol', permissionMode: 'auto-edit', reasoningEffort: 'high' },
      mcpEnabledServers: ['filesystem'],
    });
    mocks.resolveBuiltinSelection.mockReturnValue(undefined);

    render(<App />);
    await act(async () => { await latestLauncherProps().onLaunchProject(mocks.project); });

    expect(mocks.createSession).toHaveBeenCalledWith(mocks.project.path, 'codex', {
      runtimeSource: 'managed-provider', providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
      projectId: mocks.project.id,
      origin: { kind: 'desktop', surface: 'agent_card' }, prepareForFirstUserMessage: true,
      materializationSourceSessionId: expect.stringMatching(/^pending-/),
    }, expect.objectContaining({ type: 'tab', pendingSessionId: expect.stringMatching(/^pending-/) }));
    expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith(
      'prepared-managed-session', mocks.project.path, 'tab', expect.stringMatching(/^tab-/),
    );
  });

  it.each([undefined, null, 'gpt-5.6-sol'])('carries the Managed Codex model override %s into birth', async (model) => {
    render(<App />);
    await act(async () => {
      await latestLauncherProps().onLaunchProject(mocks.project, {
        text: 'launch', managedCodex: true, runtimeModel: model,
      });
    });

    const opts = mocks.createSession.mock.calls[0] as unknown as [string, string, Record<string, unknown>];
    expect(opts.slice(0, 2)).toEqual([mocks.project.path, 'codex']);
    if (model === undefined) expect(opts[2]).not.toHaveProperty('model');
    else expect(opts[2]).toHaveProperty('model', model);
    expect(opts[2]).not.toHaveProperty('providerExecutionIdentity');
  });

  it.each([
    { runtime: 'codex', model: null, permissionMode: 'auto-edit', tools: ['filesystem'] },
    { runtime: 'antigravity', model: 'native-model', permissionMode: 'auto', tools: [] },
  ])('commits the $runtime launch selection before opening Chat', async ({ runtime, model, permissionMode, tools }) => {
    render(<App />);
    await waitFor(() => expect(mocks.launcherProps.length).toBeGreaterThan(0));
    await act(async () => {
      await latestLauncherProps().onLaunchProject(mocks.project, {
        text: 'launch', systemCliRuntime: runtime, runtimeModel: model, permissionMode,
        reasoningEffort: 'high', mcpEnabledServers: tools,
      });
    });

    expect(mocks.createSession).toHaveBeenCalledWith(mocks.project.path, runtime,
      expect.objectContaining({
        runtimeSource: 'system-cli', model, permissionMode, reasoningEffort: 'high',
        mcpEnabledServers: tools,
      }), expect.objectContaining({ type: 'tab', pendingSessionId: expect.stringMatching(/^pending-/) }));
    expect(mocks.createSession.mock.invocationCallOrder[0]).toBeLessThan(mocks.ensureSessionSidecar.mock.invocationCallOrder[0]);
    expect(mocks.track.mock.calls.filter(([event]) => event === 'session_new')).toEqual([
      ['session_new', expect.objectContaining({
        session_id: 'prepared-managed-session', runtime, runtime_source: 'system-cli',
        triggered_by: 'launcher_input', has_initial_message: true,
      })],
    ]);
  });

  it('releases the newly bound Sidecar if the Launcher closes during CLI birth', async () => {
    let finishBirth!: (session: Awaited<ReturnType<typeof mocks.createSession>>) => void;
    mocks.createSession.mockImplementationOnce(() => new Promise(resolve => { finishBirth = resolve; }));
    render(<App />);
    act(() => latestTabbarProps().onNewTab());
    const tabId = latestTabbarProps().activeTabId!;
    let launch!: Promise<boolean>;
    await act(async () => {
      launch = latestLauncherProps().onLaunchProject(mocks.project, {
        text: 'launch', systemCliRuntime: 'codex',
      });
    });
    await waitFor(() => expect(finishBirth).toBeDefined());
    act(() => latestTabbarProps().onCloseTab(tabId));
    expect(latestTabbarProps().tabs.some(tab => tab.id === tabId)).toBe(false);
    await act(async () => {
      finishBirth({ id: 'born-cli-session', agentDir: mocks.project.path, title: 'Prepared',
        createdAt: '2026-11-28T00:00:00Z', lastActiveAt: '2026-11-28T00:00:00Z' });
      await expect(launch).resolves.toBe(false);
    });
    expect(mocks.releaseTabSession).toHaveBeenCalledWith('born-cli-session', tabId);
    expect(mocks.ensureSessionSidecar).not.toHaveBeenCalled();
  });

  it.each(['codex', 'antigravity'])('omits a product-only permission when the helper explicitly selects %s', async runtime => {
    mocks.agent.permissionMode = runtime === 'codex' ? 'auto' : 'fullAgency';
    render(<App />);
    await act(async () => {
      window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.LAUNCH_BUG_REPORT, {
        detail: { description: 'test helper', runtime, runtimeSource: 'system-cli' },
      }));
    });
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalledWith(mocks.project.path, runtime,
      expect.objectContaining({ runtimeSource: 'system-cli', permissionMode: undefined }), expect.anything()));
  });

  it('uses a Launcher birth hint before stale config when opening an empty workspace', async () => {
    const providerExecutionIdentity = {
      kind: 'runtime-backed-provider' as const,
      providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
      runtime: 'codex' as const,
      runtimeSource: 'managed-provider' as const,
      model: 'gpt-5.5',
    };

    render(<App />);

    await act(async () => {
      latestLauncherProps().onLaunchProject(
        mocks.project,
        undefined,
        { surface: 'agent_card', entryIntent: 'open_workspace' },
        {
          providerExecutionIdentity,
          permissionMode: 'fullAgency',
          reasoningEffort: 'xhigh',
          mcpEnabledServers: ['filesystem'],
          enabledPluginIds: ['plugin-a'],
        },
      );
    });

    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith(
        mocks.project.path,
        'codex',
        expect.objectContaining({
          runtimeSource: 'managed-provider',
          providerExecutionIdentity,
          providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
          model: 'gpt-5.5',
          permissionMode: 'no-restrictions',
          reasoningEffort: 'xhigh',
          mcpEnabledServers: ['filesystem'],
          enabledPluginIds: ['plugin-a'],
          prepareForFirstUserMessage: true,
          materializationSourceSessionId: expect.stringMatching(/^pending-/),
        }),
        expect.objectContaining({ type: 'tab', id: expect.any(String), pendingSessionId: expect.stringMatching(/^pending-/) }),
      );
    });
  });

  it('opens a provider-switched Managed Codex session through the prepared App launch path', async () => {
    const providerExecutionIdentity = {
      kind: 'runtime-backed-provider' as const,
      providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
      runtime: 'codex' as const,
      runtimeSource: 'managed-provider' as const,
      model: 'gpt-5.5',
    };

    render(<App />);
    await act(async () => {
      await latestLauncherProps().onLaunchProject(mocks.project);
    });
    await waitFor(() => expect(mocks.chatProps.length).toBeGreaterThan(0));
    const sourceTab = latestTabbarProps().tabs.find(
      (tab) => tab.id === latestTabbarProps().activeTabId,
    );
    expect(sourceTab?.view).toBe('chat');

    mocks.createSession.mockClear();
    mocks.ensureSessionSidecar.mockClear();
    mocks.reconcileSessionTabActivation.mockClear();

    let openedSessionId: string | null = null;
    await act(async () => {
      openedSessionId = await latestChatProps().onLaunchRuntimeBackedProviderSession(
        mocks.project,
        {
          providerExecutionIdentity,
          permissionMode: 'fullAgency',
          reasoningEffort: 'xhigh',
          mcpEnabledServers: ['filesystem'],
          enabledPluginIds: ['plugin-a'],
          origin: { kind: 'desktop', surface: 'session_fork' },
        },
        'Codex Subscription 会话',
      );
    });

    expect(openedSessionId).toBe('prepared-managed-session');
    expect(mocks.createSession).toHaveBeenCalledWith(
      mocks.project.path,
      'codex',
      expect.objectContaining({
        runtimeSource: 'managed-provider',
        providerExecutionIdentity,
        providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
        model: 'gpt-5.5',
        permissionMode: 'no-restrictions',
        reasoningEffort: 'xhigh',
        mcpEnabledServers: ['filesystem'],
        enabledPluginIds: ['plugin-a'],
        origin: { kind: 'desktop', surface: 'session_fork' },
        prepareForFirstUserMessage: true,
        materializationSourceSessionId: expect.stringMatching(/^pending-/),
      }),
        expect.objectContaining({ type: 'tab', id: expect.any(String), pendingSessionId: expect.stringMatching(/^pending-/) }),
      );
    const active = latestTabbarProps().tabs.find(
      (tab) => tab.id === latestTabbarProps().activeTabId,
    );
    expect(latestTabbarProps().tabs).toHaveLength(2);
    expect(active?.id).not.toBe(sourceTab?.id);
    expect(active?.sessionId).toBe('prepared-managed-session');
    expect(active?.view).toBe('chat');
    expect(active?.title).toBe('Codex Subscription 会话');
    expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith(
      'prepared-managed-session',
      mocks.project.path,
      'tab',
      active?.id,
    );
    expect(mocks.reconcileSessionTabActivation).toHaveBeenCalledWith(
      'prepared-managed-session',
      active?.id,
    );
    expect(latestTabbarProps().tabs.find((tab) => tab.id === sourceTab?.id)).toEqual(sourceTab);
  });

  it('opens a sidebar Session from a no-workspace functional Tab and reconciles the exact same Tab owner on reopen', async () => {
    render(<App />);
    act(() => latestSidebarProps().onOpenCapabilities());
    await waitFor(() => {
      expect(mocks.tabbarProps.at(-1)?.tabs).toHaveLength(2);
    });

    const session = {
      id: 'sidebar-session',
      agentDir: mocks.project.path,
      title: 'Sidebar history',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    };
    await act(async () => {
      await latestSidebarProps().onOpenSession(session, mocks.project);
    });
    await waitFor(() => {
      expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith(
        session.id,
        mocks.project.path,
        'tab',
        expect.stringMatching(/^tab-/),
      );
      expect(mocks.tabbarProps.at(-1)?.tabs).toHaveLength(3);
    });
    const sessionTab = (mocks.tabbarProps.at(-1)?.tabs as Array<{ id: string; sessionId?: string }>).find(
      (tab) => tab.sessionId === session.id,
    );
    expect(sessionTab).toBeTruthy();

    await act(async () => {
      await latestSidebarProps().onOpenSession(session, mocks.project);
    });

    expect(mocks.ensureSessionSidecar).toHaveBeenLastCalledWith(
      session.id,
      mocks.project.path,
      'tab',
      sessionTab?.id,
    );
    expect(mocks.tabbarProps.at(-1)?.tabs).toHaveLength(3);

    await act(async () => {
      await (mocks.tabbarProps.at(-1)?.onCloseTab as (tabId: string) => Promise<void>)(sessionTab!.id);
    });
    expect(mocks.releaseTabSession).toHaveBeenCalledWith(session.id, sessionTab!.id);
    expect(mocks.deleteSession).not.toHaveBeenCalled();
    expect(mocks.tabbarProps.at(-1)?.tabs).toHaveLength(2);
    await waitFor(() => {
      expect(mocks.track).toHaveBeenCalledWith('history_open', expect.objectContaining({
        session_id: session.id,
        entry_source: 'global_sidebar',
      }));
    });
  });

  it('does not let an older sidebar rename response overwrite the latest Tab title', async () => {
    const session: SessionMetadata = {
      id: 'rename-race-session',
      agentDir: mocks.project.path,
      title: 'Original title',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    };
    let resolveOlder!: (session: SessionMetadata) => void;
    let resolveNewer!: (session: SessionMetadata) => void;
    mocks.updateSession
      .mockReturnValueOnce(new Promise((resolve) => { resolveOlder = resolve; }))
      .mockReturnValueOnce(new Promise((resolve) => { resolveNewer = resolve; }));

    render(<App />);
    await act(async () => {
      await latestSidebarProps().onOpenSession(session, mocks.project);
    });

    let olderRename!: Promise<SessionMetadata | null>;
    let newerRename!: Promise<SessionMetadata | null>;
    act(() => {
      olderRename = latestSidebarProps().onRenameSession(session.id, 'Older response');
      newerRename = latestSidebarProps().onRenameSession(session.id, 'Newest title');
    });

    await act(async () => {
      resolveNewer({ ...session, title: 'Newest title', titleSource: 'user' });
      await newerRename;
    });
    expect(latestTabbarProps().tabs.find((tab) => tab.sessionId === session.id)?.title)
      .toBe('Newest title');

    await act(async () => {
      resolveOlder({ ...session, title: 'Older response', titleSource: 'user' });
      await olderRename;
    });
    expect(latestTabbarProps().tabs.find((tab) => tab.sessionId === session.id)?.title)
      .toBe('Newest title');
  });

  it('releases an owner acquired after the existing target Tab closes during reconcile', async () => {
    const session = {
      id: 'closing-reconcile-session',
      agentDir: mocks.project.path,
      title: 'Closing reconcile history',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    };
    render(<App />);
    await act(async () => {
      await latestSidebarProps().onOpenSession(session, mocks.project);
    });
    const sessionTab = (mocks.tabbarProps.at(-1)?.tabs as Array<{ id: string; sessionId?: string }>).find(
      (tab) => tab.sessionId === session.id,
    );
    expect(sessionTab).toBeTruthy();

    let resolveEnsure!: (result: { port: number; isNew: boolean }) => void;
    mocks.ensureSessionSidecar.mockReturnValueOnce(new Promise((resolve) => {
      resolveEnsure = resolve;
    }));
    let reopenPromise!: Promise<boolean>;
    act(() => {
      reopenPromise = latestSidebarProps().onOpenSession(session, mocks.project);
    });
    await waitFor(() => {
      expect(mocks.ensureSessionSidecar).toHaveBeenLastCalledWith(
        session.id,
        mocks.project.path,
        'tab',
        sessionTab!.id,
      );
    });

    await act(async () => {
      await (mocks.tabbarProps.at(-1)?.onCloseTab as (tabId: string) => Promise<void>)(sessionTab!.id);
    });
    let reopened = true;
    await act(async () => {
      resolveEnsure({ port: 31417, isNew: true });
      reopened = await reopenPromise;
    });

    expect(reopened).toBe(false);
    expect((mocks.tabbarProps.at(-1)?.tabs as Array<{ id: string }>).some((tab) => tab.id === sessionTab!.id)).toBe(false);
    expect(mocks.releaseTabSession).toHaveBeenLastCalledWith(session.id, sessionTab!.id);
  });

  it('releases a target Tab closed while Rust activation reconciliation is pending', async () => {
    const session = {
      id: 'closing-during-cancel-session',
      agentDir: mocks.project.path,
      title: 'Closing during cancel',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    };
    render(<App />);
    await act(async () => {
      await latestSidebarProps().onOpenSession(session, mocks.project);
    });
    const sessionTab = (mocks.tabbarProps.at(-1)?.tabs as Array<{ id: string; sessionId?: string }>).find(
      (tab) => tab.sessionId === session.id,
    );
    expect(sessionTab).toBeTruthy();

    mocks.reconcileSessionTabActivation.mockClear();
    mocks.releaseTabSession.mockClear();
    let resolveReconcile!: (value: boolean) => void;
    mocks.reconcileSessionTabActivation.mockReturnValueOnce(new Promise((resolve) => {
      resolveReconcile = resolve;
    }));
    let reopenPromise!: Promise<boolean>;
    act(() => {
      reopenPromise = latestSidebarProps().onOpenSession(session, mocks.project);
    });
    await waitFor(() => expect(mocks.reconcileSessionTabActivation).toHaveBeenCalledWith(
      session.id,
      sessionTab!.id,
    ));

    await act(async () => {
      await (mocks.tabbarProps.at(-1)?.onCloseTab as (tabId: string) => Promise<void>)(sessionTab!.id);
    });
    let reopened = true;
    await act(async () => {
      resolveReconcile(true);
      reopened = await reopenPromise;
    });

    expect(reopened).toBe(false);
    expect(mocks.releaseTabSession).toHaveBeenLastCalledWith(session.id, sessionTab!.id);
  });

  it('refreshes activation when ensure replaces the process behind the same Tab', async () => {
    const session = {
      id: 'replacement-port-session',
      agentDir: mocks.project.path,
      title: 'Replacement port',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    };
    render(<App />);
    await act(async () => {
      await latestSidebarProps().onOpenSession(session, mocks.project);
    });
    const sessionTab = (mocks.tabbarProps.at(-1)?.tabs as Array<{ id: string; sessionId?: string }>).find(
      (tab) => tab.sessionId === session.id,
    );
    expect(sessionTab).toBeTruthy();

    mocks.reconcileSessionTabActivation.mockClear();
    mocks.ensureSessionSidecar.mockResolvedValueOnce({ port: 32001, isNew: true });
    await act(async () => {
      await latestSidebarProps().onOpenSession(session, mocks.project);
    });

    expect(mocks.reconcileSessionTabActivation).toHaveBeenCalledWith(
      session.id,
      sessionTab!.id,
    );
  });

  it('opens developer Chat history through the same new-or-jump path as the sidebar', async () => {
    render(<App />);
    const sourceSession = {
      id: 'chat-history-source',
      agentDir: mocks.project.path,
      title: 'Source history',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    };
    await act(async () => {
      await latestSidebarProps().onOpenSession(sourceSession, mocks.project);
    });

    const chatProps = mocks.chatProps.at(-1) as {
      onOpenSession: (sessionId: string, title: string, source: string) => Promise<void>;
    };
    await act(async () => {
      await chatProps.onOpenSession('chat-history-target', 'Target history', 'chat_dropdown');
    });

    const tabs = mocks.tabbarProps.at(-1)?.tabs as Array<{ sessionId?: string }>;
    expect(tabs.filter(tab => tab.sessionId === sourceSession.id)).toHaveLength(1);
    expect(tabs.filter(tab => tab.sessionId === 'chat-history-target')).toHaveLength(1);
    expect(mocks.ensureSessionSidecar).toHaveBeenLastCalledWith(
      'chat-history-target',
      mocks.project.path,
      'tab',
      expect.stringMatching(/^tab-/),
    );
    expect(mocks.releaseTabSession).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(mocks.track).toHaveBeenCalledWith('history_open', expect.objectContaining({
        session_id: 'chat-history-target',
        entry_source: 'chat_dropdown',
      }));
    });
  });

  it('activates a new sidebar Session tab before its Sidecar is ready', async () => {
    let resolveEnsure!: (result: { port: number; isNew: boolean }) => void;
    mocks.ensureSessionSidecar.mockReturnValueOnce(new Promise((resolve) => {
      resolveEnsure = resolve;
    }));
    const session = {
      id: 'slow-sidebar-session',
      agentDir: mocks.project.path,
      title: 'Slow sidebar history',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    };
    render(<App />);

    let openPromise!: Promise<boolean>;
    act(() => {
      openPromise = latestSidebarProps().onOpenSession(session, mocks.project);
    });

    await waitFor(() => {
      expect(screen.getByTestId('tabbar-active')).toHaveTextContent('Slow sidebar history');
      expect(mocks.tabbarProps.at(-1)?.tabs).toHaveLength(2);
    });
    const pendingTab = (mocks.tabbarProps.at(-1)?.tabs as Array<{
      sessionId?: string;
      sidecarConfigDisposition?: string;
    }>).find((tab) => tab.sessionId === session.id);
    expect(pendingTab?.sidecarConfigDisposition).toBe('pending');
    expect(screen.getByTestId('tab-provider')).toBeInTheDocument();
    expect(screen.getByTestId('chat-page')).toBeInTheDocument();
    expect(mocks.activateSession).not.toHaveBeenCalled();

    await act(async () => {
      resolveEnsure({ port: 31417, isNew: true });
      await openPromise;
    });
    expect(mocks.reconcileSessionTabActivation).toHaveBeenCalledWith(
      session.id,
      expect.stringMatching(/^tab-/),
    );
    expect(screen.getByTestId('tab-provider')).toBeInTheDocument();
  });

  it.each(['missing', 'unavailable'])('does not launch a %s task conversation by path', async (reason) => {
    render(<App />);
    if (reason === 'unavailable') vi.mocked(getSessions).mockRejectedValueOnce(new Error('read failed'));
    act(() => {
      window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_SESSION_IN_NEW_TAB, {
        detail: { sessionId: 'removed', workspacePath: mocks.project.path, historyEntrySource: 'task_run_history' },
      }));
    });
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('关联对话加载失败'));
    expect(getSessions).toHaveBeenCalledWith(undefined, ['removed']);
    expect(mocks.reconcileSessionTabActivation).not.toHaveBeenCalled();
    expect(mocks.ensureSessionSidecar).not.toHaveBeenCalled();
  });

  it('admits only one custom-event open transition for the same Session', async () => {
    let resolveActivation!: (value: boolean) => void;
    mocks.reconcileSessionTabActivation.mockReturnValueOnce(new Promise((resolve) => {
      resolveActivation = resolve;
    }));
    render(<App />);

    const detail = {
      sessionId: 'task-center-session',
      workspacePath: mocks.project.path,
    };
    act(() => {
      window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_SESSION_IN_NEW_TAB, { detail }));
      window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_SESSION_IN_NEW_TAB, { detail }));
    });

    await waitFor(() => {
      expect(mocks.reconcileSessionTabActivation).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      resolveActivation(true);
    });
    await waitFor(() => {
      expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith(
        detail.sessionId,
        detail.workspacePath,
        'tab',
        expect.stringMatching(/^tab-/),
      );
    });
  });

  it('routes custom-event opens through the same existing-tab revive path', async () => {
    render(<App />);
    const session = {
      id: 'custom-event-revive-session',
      agentDir: mocks.project.path,
      title: 'Custom event session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    };
    await act(async () => {
      await latestSidebarProps().onOpenSession(session, mocks.project);
    });
    const sessionTab = (mocks.tabbarProps.at(-1)?.tabs as Array<{ id: string; sessionId?: string }>).find(
      (tab) => tab.sessionId === session.id,
    );
    expect(sessionTab).toBeTruthy();

    act(() => {
      window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_SESSION_IN_NEW_TAB, {
        detail: {
          sessionId: session.id,
          workspacePath: mocks.project.path,
          preview: { path: 'notes/review.md', initialLineNumber: 12 },
        },
      }));
    });

    await waitFor(() => {
      expect(mocks.ensureSessionSidecar).toHaveBeenLastCalledWith(
        session.id,
        mocks.project.path,
        'tab',
        sessionTab!.id,
      );
    });
    expect(mocks.tabbarProps.at(-1)?.tabs).toHaveLength(2);
  });

  it('serializes Settings helper resume with deletion of the same Session', async () => {
    let resolveActivation!: (value: boolean) => void;
    mocks.reconcileSessionTabActivation.mockReturnValueOnce(new Promise((resolve) => {
      resolveActivation = resolve;
    }));
    mocks.deleteTargetSessionId = 'helper-resume-session';
    render(<App />);

    act(() => {
      window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.LAUNCH_BUG_REPORT, {
        detail: {
          description: '',
          appVersion: '0.4.1',
          resumeSessionId: mocks.deleteTargetSessionId,
        },
      }));
    });
    await waitFor(() => {
      expect(mocks.reconcileSessionTabActivation).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByTestId('app-delete-session'));
    await waitFor(() => {
      expect(mocks.deleteResults).toEqual([{
        deleted: false,
        reason: 'transition-in-progress',
      }]);
    });
    expect(mocks.deleteSession).not.toHaveBeenCalled();

    await act(async () => {
      resolveActivation(true);
    });
    await waitFor(() => {
      expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith(
        mocks.deleteTargetSessionId,
        mocks.project.path,
        'tab',
        expect.stringMatching(/^tab-/),
      );
    });
  });

  it('restores a persisted Record tab without creating a Session owner', async () => {
    localStorage.clear();
    mocks.durableTabs = {
      version: 1,
      tabs: [
        {
          view: 'record',
          id: 'restored-record-tab',
          recordId: 'restored-record',
          title: 'Persisted Record title',
        },
      ],
      activeTabId: 'restored-record-tab',
    };
    render(<App />);

    fireEvent.click(await screen.findByTestId('restore-session'));

    await waitFor(() => {
      const latest = latestTabbarProps();
      const restored = latest.tabs.find(
        (tab) => tab.id === 'restored-record-tab',
      );
      expect(restored).toEqual(
        expect.objectContaining({
          view: 'record',
          recordId: 'restored-record',
          title: 'Recovered Record',
        }),
      );
      expect(restored).not.toHaveProperty('sessionId');
      expect(latest.activeTabId).toBe('restored-record-tab');
    });
    expect(mocks.recordGet).toHaveBeenCalledWith('restored-record');
    expect(mocks.canRestoreSession).not.toHaveBeenCalled();
    expect(mocks.ensureSessionSidecar).not.toHaveBeenCalled();
  });

  it('keeps a temporary Record read failure retryable without replacing it with the list', async () => {
    mocks.durableTabs = {
      version: 1, activeTabId: 'retry-record',
      tabs: [{ view: 'record', id: 'retry-record', recordId: 'restored-record', title: 'Notes' }],
    };
    mocks.recordGet.mockRejectedValueOnce(new Error('temporarily unavailable'));
    render(<App />);
    fireEvent.click(await screen.findByTestId('restore-session'));
    await waitFor(() => expect(screen.getByTestId('restore-session')).toBeEnabled());
    expect(latestTabbarProps().tabs.map(tab => tab.view)).toEqual(['launcher']);
    expect(JSON.parse(localStorage.getItem('myagents.openTabs.v1')!).pendingRestore.tabs[0].id).toBe('retry-record');
    fireEvent.click(screen.getByTestId('restore-session'));
    await waitFor(() => expect(latestTabbarProps().tabs.map(tab => tab.view)).toEqual(['record']));
    expect(screen.queryByTestId('restore-session')).not.toBeInTheDocument();
  });

  it('falls back to the Records list when a persisted Record was deleted', async () => {
    localStorage.clear();
    mocks.recordGet.mockResolvedValueOnce(null);
    mocks.durableTabs = {
      version: 1,
      tabs: [
        {
          view: 'record',
          id: 'missing-record-tab',
          recordId: 'deleted-record',
          title: 'Deleted Record',
        },
      ],
      activeTabId: 'missing-record-tab',
    };
    render(<App />);

    fireEvent.click(await screen.findByTestId('restore-session'));

    await waitFor(() => {
      const latest = latestTabbarProps();
      const fallback = latest.tabs.find(
        (tab) => tab.id === 'missing-record-tab',
      );
      expect(fallback).toEqual(
        expect.objectContaining({
          view: 'records',
        }),
      );
      expect(fallback).not.toHaveProperty('sessionId');
      expect(fallback).not.toHaveProperty('recordId');
      expect(latest.activeTabId).toBe('missing-record-tab');
    });
    expect(mocks.toast.info).toHaveBeenCalledTimes(1);
    expect(mocks.canRestoreSession).not.toHaveBeenCalled();
    expect(mocks.ensureSessionSidecar).not.toHaveBeenCalled();
  });

  it('collapses multiple deleted Record restore fallbacks into one Records list', async () => {
    localStorage.clear();
    mocks.recordGet.mockResolvedValue(null);
    mocks.durableTabs = {
      version: 1,
      tabs: [
        { view: 'record', id: 'missing-record-a', recordId: 'deleted-a', title: 'Deleted A' },
        { view: 'record', id: 'missing-record-b', recordId: 'deleted-b', title: 'Deleted B' },
      ],
      activeTabId: 'missing-record-b',
    };
    render(<App />);

    fireEvent.click(await screen.findByTestId('restore-session'));

    await waitFor(() => {
      const taskTabs = latestTabbarProps().tabs.filter((tab) => tab.view === 'records');
      expect(taskTabs).toHaveLength(1);
      expect(taskTabs[0]?.id).toBe('missing-record-a');
      expect(latestTabbarProps().activeTabId).toBe('missing-record-a');
    });
  });

  it('does not add a deleted Record fallback beside an already-open Records list', async () => {
    localStorage.clear();
    mocks.recordGet.mockResolvedValue(null);
    mocks.durableTabs = {
      version: 1,
      tabs: [{ view: 'record', id: 'missing-record', recordId: 'deleted-record', title: 'Deleted' }],
      activeTabId: 'missing-record',
    };
    render(<App />);
    act(() => latestSidebarProps().onOpenRecords());
    await waitFor(() => expect(latestTabbarProps().tabs.filter((tab) => tab.view === 'records')).toHaveLength(1));

    fireEvent.click(await screen.findByTestId('restore-session'));

    await waitFor(() => expect(latestTabbarProps().tabs.filter((tab) => tab.view === 'records')).toHaveLength(1));
    expect(latestTabbarProps().tabs.some((tab) => tab.id === 'missing-record')).toBe(false);
  });

  it('offers the last open tabs on cold launch and restores their order and focus on click', async () => {
    const tabIds = ['first-tab', 'closed-tab', 'focused-tab'];
    localStorage.setItem('myagents.openTabs.v1', JSON.stringify({
      version: 1,
      tabs: tabIds.map((id, index) => ({
        view: 'chat', id, title: id, agentDir: mocks.project.path,
        sessionId: `11111111-2222-4333-8444-55555555555${index}`,
      })),
      activeTabId: 'focused-tab',
    }));
    const previous = render(<App rendererAttachment={{
      rendererId: 'previous-renderer', replacement: true, previousTabOwners: [],
    }} />);
    await waitFor(() => expect(latestTabbarProps().tabs.map(tab => tab.id)).toEqual(tabIds));
    await act(async () => latestTabbarProps().onCloseTab('closed-tab'));
    fireEvent(window, new Event('pagehide'));
    previous.unmount();

    render(<App />);
    const restoreButton = await screen.findByTestId('restore-session');
    expect(latestTabbarProps().tabs.map(tab => tab.view)).toEqual(['launcher']);
    fireEvent.click(restoreButton);

    await waitFor(() => {
      expect(latestTabbarProps().tabs.map(tab => tab.id)).toEqual(['first-tab', 'focused-tab']);
      expect(latestTabbarProps().activeTabId).toBe('focused-tab');
      expect(screen.queryByTestId('restore-session')).not.toBeInTheDocument();
    });
  });

  it('keeps an unaccepted restore candidate through another renderer mount', async () => {
    localStorage.clear();
    localStorage.setItem('myagents.openTabs.v1', JSON.stringify({ version: 1, tabs: [{
      view: 'chat', id: 'retained-tab', agentDir: mocks.project.path,
      sessionId: '11111111-2222-4333-8444-555555555555', title: 'Retained',
    }], activeTabId: 'retained-tab' }));
    const first = render(<App />);
    await screen.findByTestId('restore-session');
    first.unmount();
    render(<App />);
    fireEvent.click(await screen.findByTestId('restore-session'));
    await waitFor(() => expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith(
      '11111111-2222-4333-8444-555555555555', mocks.project.path, 'tab', 'retained-tab',
    ));
  });

  it('locks the restore offer during validation and respects a later focus change', async () => {
    const sessionId = '11111111-2222-4333-8444-555555555551';
    localStorage.setItem('myagents.openTabs.v1', JSON.stringify({
      version: 1, activeTabId: 'late',
      tabs: [{ view: 'chat', id: 'late', title: 'Late', agentDir: mocks.project.path, sessionId }],
    }));
    let complete!: (valid: boolean) => void;
    mocks.canRestoreSession.mockImplementationOnce(() => new Promise<boolean>(resolve => { complete = resolve; }));
    render(<App />);
    const restore = await screen.findByTestId('restore-session');
    const first = latestTabbarProps().activeTabId!;
    act(() => latestTabbarProps().onNewTab());
    fireEvent.click(restore);
    expect(restore).toBeDisabled();
    fireEvent.click(restore);
    act(() => latestTabbarProps().onSelectTab(first));
    await act(async () => complete(true));
    expect(latestTabbarProps().tabs.map(tab => tab.id)).toContain('late');
    expect(latestTabbarProps().activeTabId).toBe(first);
    expect(mocks.ensureSessionSidecar).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('restore-session')).not.toBeInTheDocument();
  });

  it('keeps the launcher active when the user starts a draft during validation', async () => {
    localStorage.setItem('myagents.openTabs.v1', JSON.stringify({
      version: 1, activeTabId: 'slow',
      tabs: [{ view: 'chat', id: 'slow', title: 'Saved', agentDir: mocks.project.path, sessionId: '11111111-2222-4333-8444-555555555551' }],
    }));
    let complete!: (valid: boolean) => void;
    mocks.canRestoreSession.mockImplementationOnce(() => new Promise<boolean>(resolve => { complete = resolve; }));
    render(<App />);
    const restore = await screen.findByTestId('restore-session');
    const launcher = latestTabbarProps().activeTabId;
    fireEvent.click(restore);
    act(() => latestLauncherProps().onInteraction!());
    await act(async () => complete(true));
    expect(latestTabbarProps().tabs.map(tab => tab.id)).toEqual([launcher, 'slow']);
    expect(latestTabbarProps().activeTabId).toBe(launcher);
  });

  it('settles overlapping live and pending identities after native recovery without losing overflow', async () => {
    const tab = { view: 'chat', id: 'live', title: 'Live', agentDir: mocks.project.path, sessionId: '11111111-2222-4333-8444-555555555551' };
    const overflow = { view: 'records', id: 'extra', title: 'Notes' };
    const selected = { view: 'taskcenter', id: 'selected', title: 'Tasks' };
    localStorage.setItem('myagents.openTabs.v1', JSON.stringify({
      version: 1, tabs: [tab], activeTabId: tab.id,
      pendingRestore: { version: 1, tabs: [tab, overflow, selected], activeTabId: selected.id },
    }));
    render(<App rendererAttachment={{
      rendererId: 'replacement', replacement: true,
      previousTabOwners: [{ tabId: tab.id, sessionId: tab.sessionId }],
    }} />);
    expect(await screen.findByTestId('restore-session')).toHaveTextContent('2');
    expect(latestTabbarProps().activeTabId).toBe('live');
    const pending = JSON.parse(localStorage.getItem('myagents.openTabs.v1')!).pendingRestore;
    expect(pending.tabs).toEqual([overflow, selected]);
    expect(pending.activeTabId).toBe(selected.id);
    fireEvent.click(screen.getByTestId('restore-session'));
    await waitFor(() => expect(latestTabbarProps().activeTabId).toBe(selected.id));
  });

  it('does not reopen a matching page explicitly closed during restore validation', async () => {
    localStorage.setItem('myagents.openTabs.v1', JSON.stringify({
      version: 1, activeTabId: 'saved',
      tabs: [
        { view: 'records', id: 'saved', title: 'Records' },
        { view: 'chat', id: 'chat', title: 'Chat', agentDir: mocks.project.path, sessionId: '11111111-2222-4333-8444-555555555551' },
      ],
    }));
    let complete!: (valid: boolean) => void;
    mocks.canRestoreSession.mockImplementationOnce(() => new Promise<boolean>(resolve => { complete = resolve; }));
    render(<App />);
    fireEvent.click(await screen.findByTestId('restore-session'));
    act(() => latestSidebarProps().onOpenRecords());
    const opened = latestTabbarProps().activeTabId!;
    expect(latestTabbarProps().tabs.find(tab => tab.id === opened)?.view).toBe('records');
    await act(async () => latestTabbarProps().onCloseTab(opened));
    await act(async () => complete(true));
    expect(latestTabbarProps().tabs.map(tab => tab.view)).not.toContain('records');
    expect(latestTabbarProps().tabs.map(tab => tab.id)).toContain('chat');
    expect(screen.queryByTestId('restore-session')).not.toBeInTheDocument();
  });

  it.each([true, false])('only consumes an independent retry after a confirmed attachment (success: %s)', async success => {
    const saved = ['retry', 'slow'].map((id, index) => ({
      view: 'chat' as const, id, title: id, agentDir: mocks.project.path,
      sessionId: `11111111-2222-4333-8444-55555555555${index}`,
    }));
    mocks.durableTabs = { version: 1, tabs: saved, activeTabId: 'slow' };
    const owner = { port: 31417, isNew: false };
    let finish!: () => void;
    let settle!: () => void;
    mocks.ensureSessionSidecar.mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(owner); }))
      .mockImplementationOnce(() => new Promise((resolve, reject) => {
        settle = () => success ? resolve(owner) : reject(new Error('still offline'));
      }));
    render(<App />);
    const restore = await screen.findByTestId('restore-session');
    await act(async () => { fireEvent.click(restore); });
    const session = { id: saved[0].sessionId, agentDir: mocks.project.path, title: 'Retry' };
    let retry!: Promise<boolean>;
    await act(async () => { retry = latestSidebarProps().onOpenSession(session, mocks.project); });
    await act(async () => finish());
    expect(JSON.parse(localStorage.getItem('myagents.openTabs.v1')!).pendingRestore?.tabs[0].id).toBe('retry');
    await act(async () => { settle(); expect(await retry).toBe(success); });
    const pending = JSON.parse(localStorage.getItem('myagents.openTabs.v1')!).pendingRestore;
    if (success) {
      expect(pending).toBeUndefined();
      expect(screen.queryByTestId('restore-session')).not.toBeInTheDocument();
    } else {
      expect(pending.tabs.map((tab: { id: string }) => tab.id)).toEqual(['retry']);
      expect(screen.getByTestId('restore-session')).toHaveTextContent('1');
    }
  });

  it.each([false, true])('consumes a tab closed during sibling attachment (replacement: %s)', async replacement => {
    const firstSessionId = '11111111-2222-4333-8444-555555555551';
    const secondSessionId = '11111111-2222-4333-8444-555555555552';
    localStorage.setItem('myagents.openTabs.v1', JSON.stringify({
      version: 1,
      tabs: [firstSessionId, secondSessionId].map((sessionId, index) => ({
        view: 'chat', id: `restoring-${index}`, title: `Chat ${index}`,
        agentDir: mocks.project.path, sessionId,
      })),
      activeTabId: 'restoring-0',
    }));
    const sidecar = { port: 31417, isNew: false };
    let finishAttachment!: (value: typeof sidecar) => void;
    const pendingAttachment = new Promise<typeof sidecar>(resolve => { finishAttachment = resolve; });
    mocks.ensureSessionSidecar.mockResolvedValueOnce(sidecar).mockReturnValueOnce(pendingAttachment);
    render(<App rendererAttachment={{ rendererId: 'test-renderer', replacement, previousTabOwners: [] }} />);
    if (!replacement) fireEvent.click(await screen.findByTestId('restore-session'));
    await waitFor(() => expect(mocks.ensureSessionSidecar).toHaveBeenCalledTimes(2));
    expect(latestTabbarProps().tabs.map(tab => tab.id)).toEqual(['restoring-0', 'restoring-1']);
    expect(screen.queryByTestId('restore-session')).not.toBeInTheDocument();
    await act(async () => latestTabbarProps().onCloseTab('restoring-0'));
    expect(screen.queryByTestId('restore-session')).not.toBeInTheDocument();
    if (!replacement) {
      fireEvent(window, new Event('pagehide'));
      expect(JSON.parse(localStorage.getItem('myagents.openTabs.v1')!).pendingRestore.tabs)
        .toEqual([expect.objectContaining({ id: 'restoring-1' })]);
    }
    await act(async () => finishAttachment(sidecar));

    expect(latestTabbarProps().tabs.map(tab => tab.id)).toEqual(['restoring-1']);
    expect(screen.queryByTestId('restore-session')).not.toBeInTheDocument();
  });

  it('keeps the last session across another cold launch after restoring eleven tabs beside a draft', async () => {
    const tabs = Array.from({ length: 12 }, (_, i) => ({
      view: 'chat', id: 'tab-' + i, title: 'Chat ' + i, agentDir: mocks.project.path,
      sessionId: '11111111-2222-4333-8444-' + String(i).padStart(12, '0'),
    }));
    localStorage.setItem('myagents.openTabs.v1', JSON.stringify({
      version: 1, tabs: tabs.slice(0, 11), activeTabId: 'tab-5',
      pendingRestore: { version: 1, tabs: [tabs[11]], activeTabId: 'tab-11' },
    }));
    const sidecar = { port: 31417, isNew: false };
    let release!: (value: typeof sidecar) => void;
    mocks.ensureSessionSidecar.mockReturnValueOnce(new Promise<typeof sidecar>(resolve => { release = resolve; }));
    // Observe every committed layout, including frames before the first
    // attachment. A final waitFor alone misses the stale restore button.
    const overlaps: number[] = [];
    render(<Profiler id="restore" onRender={() => {
      if (mocks.tabbarProps.length && latestTabbarProps().tabs.some(tab => tab.id === 'tab-5')
        && screen.queryByTestId('restore-session')) overlaps.push(latestTabbarProps().tabs.length);
    }}><App /></Profiler>);
    fireEvent.click(await screen.findByTestId('restore-session'));
    await waitFor(() => expect(mocks.ensureSessionSidecar).toHaveBeenCalled());
    expect(latestTabbarProps().tabs.map(tab => tab.id)).toEqual(tabs.map(tab => tab.id));
    expect(latestTabbarProps().activeTabId).toBe('tab-5');
    expect(screen.queryByTestId('restore-session')).not.toBeInTheDocument();
    act(() => latestTabbarProps().onSelectTab('tab-3'));
    await act(async () => release(sidecar));
    await waitFor(() => expect(mocks.ensureSessionSidecar).toHaveBeenCalledTimes(12));
    expect(latestTabbarProps().activeTabId).toBe('tab-3');
    expect(overlaps).toEqual([]);
  });

  it('uses the update durable live layout before an older pending-only offer', async () => {
    localStorage.clear();
    localStorage.setItem('myagents.openTabs.v1', JSON.stringify({ version: 1, tabs: [], activeTabId: null,
      pendingRestore: { version: 1, tabs: [{ view: 'record', id: 'old-offer', recordId: 'old', title: 'Old' }], activeTabId: 'old-offer' },
    }));
    mocks.durableTabs = { version: 1, tabs: [{ view: 'record', id: 'new-live', recordId: 'new', title: 'New' }], activeTabId: 'new-live' };
    render(<App />);
    fireEvent.click(await screen.findByTestId('restore-session'));
    await waitFor(() => expect(latestTabbarProps().tabs).toEqual([expect.objectContaining({ id: 'new-live' })]));
    expect(mocks.recordGet).not.toHaveBeenCalledWith('old');
  });

  it('retains native recovery overflow together with the unaccepted offer', async () => {
    localStorage.clear();
    let completeValidation!: () => void;
    const gate = new Promise<void>(resolve => { completeValidation = resolve; });
    mocks.recordGet.mockImplementation(async recordId => {
      await gate;
      return { id: recordId, kind: 'audio', title: recordId, tags: [], createdAt: 1, updatedAt: 1, archived: false, convertedTaskIds: [], revision: 1 };
    });
    localStorage.setItem('myagents.openTabs.v1', JSON.stringify({ version: 1,
      tabs: Array.from({ length: 12 }, (_, i) => ({ view: 'record', id: `live-${i}`, recordId: `record-${i}`, title: `Record ${i}` })),
      activeTabId: 'live-0', pendingRestore: { version: 1,
        tabs: Array.from({ length: 12 }, (_, i) => ({ view: 'record', id: `offer-${i}`, recordId: `pending-${i}`, title: `Pending ${i}` })),
        activeTabId: 'offer-0',
      },
    }));
    render(<App rendererAttachment={{ rendererId: 'test-renderer', replacement: true, previousTabOwners: [] }} />);
    await waitFor(() => expect(mocks.recordGet).toHaveBeenCalledTimes(12));
    await act(async () => latestSidebarProps().onOpenSettings());
    await act(async () => completeValidation());
    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem('myagents.openTabs.v1')!);
      expect(stored.tabs).toHaveLength(10);
      expect(stored.pendingRestore.tabs).toHaveLength(14);
    });
    const { loadPendingRestoredTabs } = await import('@/utils/tabPersistence');
    expect(loadPendingRestoredTabs()?.tabs).toHaveLength(14);
  });

  it.each(['pending', 'failed-live'] as const)('defers %s restore until native old-token retirement finishes', async kind => {
    localStorage.clear();
    const sessionId = '11111111-2222-4333-8444-555555555555';
    const persistedTab = { view: 'chat', id: 'same-tab', agentDir: mocks.project.path, sessionId, title: 'Same identity' };
    if (kind === 'failed-live') mocks.ensureSessionSidecar.mockRejectedValueOnce(new Error('temporary attach failure'));
    let finishBackground!: (value: { started: boolean; sessionId: string }) => void;
    mocks.startBackgroundCompletion.mockReturnValueOnce(new Promise(resolve => { finishBackground = resolve; }));
    localStorage.setItem('myagents.openTabs.v1', JSON.stringify({ version: 1,
      tabs: kind === 'failed-live' ? [persistedTab] : [], activeTabId: kind === 'failed-live' ? 'same-tab' : null,
      ...(kind === 'pending' ? { pendingRestore: { version: 1, tabs: [persistedTab], activeTabId: 'same-tab' } } : {}),
    }));
    render(<App rendererAttachment={{ rendererId: 'test-renderer', replacement: true, previousTabOwners: [{ sessionId, tabId: 'same-tab' }] }} />);
    await waitFor(() => expect(mocks.startBackgroundCompletion).toHaveBeenCalledWith(sessionId));
    expect(screen.queryByTestId('restore-session')).not.toBeInTheDocument();
    // Even a previously captured callback cannot reattach during retirement.
    await act(async () => mocks.restoreSessionAction?.());
    expect(mocks.ensureSessionSidecar).toHaveBeenCalledTimes(kind === 'failed-live' ? 1 : 0);
    await act(async () => finishBackground({ started: false, sessionId }));
    fireEvent.click(await screen.findByTestId('restore-session'));
    await waitFor(() => expect(mocks.ensureSessionSidecar).toHaveBeenCalledTimes(kind === 'failed-live' ? 2 : 1));
    expect(mocks.ensureSessionSidecar).toHaveBeenLastCalledWith(sessionId, mocks.project.path, 'tab', 'same-tab');
    expect(mocks.releaseTabSession.mock.invocationCallOrder.at(-1)!).toBeLessThan(mocks.ensureSessionSidecar.mock.invocationCallOrder.at(-1)!);
  });

  it('keeps failed native Chat attachment as a retryable restore offer', async () => {
    localStorage.clear();
    mocks.ensureSessionSidecar.mockRejectedValueOnce(new Error('sidecar unavailable'));
    localStorage.setItem('myagents.openTabs.v1', JSON.stringify({ version: 1, tabs: [{
      view: 'chat', id: 'failed-tab', agentDir: mocks.project.path,
      sessionId: '11111111-2222-4333-8444-555555555555', title: 'Failed',
    }], activeTabId: 'failed-tab' }));
    render(<App rendererAttachment={{ rendererId: 'test-renderer', replacement: true, previousTabOwners: [] }} />);
    await screen.findByTestId('restore-session');
    await waitFor(() => expect(JSON.parse(localStorage.getItem('myagents.openTabs.v1')!).pendingRestore.tabs[0].id).toBe('failed-tab'));
    fireEvent.click(screen.getByTestId('restore-session'));
    await waitFor(() => expect(latestTabbarProps().tabs).toEqual([expect.objectContaining({ id: 'failed-tab', view: 'chat' })]));
  });

  it('keeps a pending offer while automatically restoring the newer live Record layout', async () => {
    localStorage.clear();
    mocks.recordGet.mockResolvedValue({ id: 'live-record', kind: 'audio', title: 'Live', tags: [], createdAt: 1, updatedAt: 1, archived: false, convertedTaskIds: [], revision: 1 });
    localStorage.setItem('myagents.openTabs.v1', JSON.stringify({ version: 1,
      tabs: [{ view: 'record', id: 'live-tab', recordId: 'live-record', title: 'Live' }],
      activeTabId: 'live-tab', pendingRestore: { version: 1, tabs: [{
        view: 'chat', id: 'pending-tab', agentDir: mocks.project.path,
        sessionId: '11111111-2222-4333-8444-555555555555', title: 'Pending',
      }], activeTabId: 'pending-tab' },
    }));
    render(<App rendererAttachment={{ rendererId: 'test-renderer', replacement: true, previousTabOwners: [] }} />);
    await waitFor(() => expect(latestTabbarProps().tabs).toEqual([
      expect.objectContaining({ id: 'live-tab', view: 'record' }),
    ]));
    expect(await screen.findByTestId('restore-session')).toBeInTheDocument();
    await waitFor(() => expect(JSON.parse(localStorage.getItem('myagents.openTabs.v1')!).pendingRestore.tabs[0].id).toBe('pending-tab'));
    expect(mocks.ensureSessionSidecar).not.toHaveBeenCalled();
  });

  it('preserves the recovery snapshot if the renderer is replaced during validation', async () => {
    localStorage.clear();
    localStorage.setItem('myagents.openTabs.v1', JSON.stringify({ version: 1, tabs: [{
      view: 'chat', id: 'recovering-tab', agentDir: mocks.project.path,
      sessionId: '11111111-2222-4333-8444-555555555555', title: 'Recovering',
    }], activeTabId: 'recovering-tab' }));
    mocks.canRestoreSession.mockReturnValueOnce(new Promise(() => {}));
    const first = render(<App rendererAttachment={{ rendererId: 'test-renderer', replacement: true, previousTabOwners: [] }} />);
    await waitFor(() => expect(mocks.canRestoreSession).toHaveBeenCalled());
    first.unmount();
    render(<App rendererAttachment={{ rendererId: 'test-renderer', replacement: true, previousTabOwners: [] }} />);
    await waitFor(() => expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith(
      '11111111-2222-4333-8444-555555555555', mocks.project.path, 'tab', 'recovering-tab',
    ));
  });

  it('automatically reattaches the same Tab identity after native renderer replacement', async () => {
    localStorage.clear();
    localStorage.setItem('myagents.openTabs.v1', JSON.stringify({ version: 1, tabs: [{
      view: 'chat', id: 'surviving-tab', agentDir: mocks.project.path,
      sessionId: '11111111-2222-4333-8444-555555555555', title: 'Surviving',
    }], activeTabId: 'surviving-tab' }));
    render(<App rendererAttachment={{ rendererId: 'test-renderer', replacement: true, previousTabOwners: [
      { tabId: 'surviving-tab', sessionId: '11111111-2222-4333-8444-555555555555' },
      { tabId: 'orphan-tab', sessionId: '11111111-2222-4333-8444-555555555556' },
    ] }} />);
    await waitFor(() => expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith(
      '11111111-2222-4333-8444-555555555555', mocks.project.path, 'tab', 'surviving-tab',
    ));
    await waitFor(() => expect(mocks.releaseTabSession).toHaveBeenCalledWith(
      '11111111-2222-4333-8444-555555555556', 'orphan-tab',
    ));
    expect(mocks.startBackgroundCompletion).toHaveBeenCalledWith('11111111-2222-4333-8444-555555555556');
    expect(mocks.releaseTabSession).not.toHaveBeenCalledWith('11111111-2222-4333-8444-555555555555', 'surviving-tab');
    expect(screen.queryByTestId('restore-session')).not.toBeInTheDocument();
  });

  it('holds Session opening admission while a restore candidate is validated', async () => {
    const sessionId = '11111111-2222-4333-8444-555555555555';
    let resolveRestoreCheck!: (value: boolean) => void;
    mocks.canRestoreSession.mockReturnValueOnce(new Promise((resolve) => {
      resolveRestoreCheck = resolve;
    }));
    mocks.deleteTargetSessionId = sessionId;
    mocks.durableTabs = {
      version: 1,
      tabs: [{
        view: 'chat',
        id: 'restored-tab',
        agentDir: mocks.project.path,
        sessionId,
        title: 'Restored history',
      }],
      activeTabId: 'restored-tab',
    };
    render(<App />);

    fireEvent.click(await screen.findByTestId('restore-session'));
    await waitFor(() => {
      expect(mocks.canRestoreSession).toHaveBeenCalledWith(sessionId, mocks.project.path);
    });

    fireEvent.click(screen.getByTestId('app-delete-session'));
    await waitFor(() => {
      expect(mocks.deleteResults).toEqual([{
        deleted: false,
        reason: 'transition-in-progress',
      }]);
    });
    expect(mocks.deleteSession).not.toHaveBeenCalled();

    await act(async () => {
      resolveRestoreCheck(true);
    });
    await waitFor(() => {
      expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith(
        sessionId,
        mocks.project.path,
        'tab',
        'restored-tab',
      );
    });
  });

  it('restores every Session lifecycle immediately but reveals Chat active-first', async () => {
    const frames: FrameRequestCallback[] = [];
    let nextFrameHandle = 1;
    vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => {
      frames.push(callback);
      return nextFrameHandle++;
    }));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const flushQueuedFrame = (timestamp: number) => {
      const callbacks = frames.splice(0);
      callbacks.forEach((callback) => callback(timestamp));
    };
    mocks.durableTabs = {
      version: 1,
      tabs: [
        {
          view: 'chat',
        id: 'restore-active',
          agentDir: mocks.project.path,
          sessionId: '11111111-2222-4333-8444-555555555551',
          title: 'Active history',
        },
        {
          view: 'chat',
        id: 'restore-inactive',
          agentDir: mocks.project.path,
          sessionId: '11111111-2222-4333-8444-555555555552',
          title: 'Inactive history',
        },
      ],
      activeTabId: 'restore-active',
    };
    render(<App />);

    fireEvent.click(await screen.findByTestId('restore-session'));
    await waitFor(() => {
      expect(mocks.ensureSessionSidecar).toHaveBeenCalledTimes(2);
    });

    const providers = screen.getAllByTestId('tab-provider');
    expect(providers).toHaveLength(2);
    expect(screen.getAllByTestId('chat-boot-overlay')).toHaveLength(2);
    expect(screen.queryByTestId('chat-page')).not.toBeInTheDocument();
    expect(frames.length).toBeGreaterThan(0);

    act(() => flushQueuedFrame(0));
    expect(screen.queryByTestId('chat-page')).not.toBeInTheDocument();
    act(() => flushQueuedFrame(16));
    await waitFor(() => {
      expect(screen.getAllByTestId('chat-page')).toHaveLength(1);
    });
    expect(
      providers.find((provider) => provider.dataset.tabId === 'restore-active')
        ?.querySelector('[data-testid="chat-page"]'),
    ).not.toBeNull();

    fireEvent.keyDown(window, { key: 'Tab', code: 'Tab', ctrlKey: true });
    expect(screen.getAllByTestId('chat-page')).toHaveLength(1);
    expect(screen.getByTestId('tabbar-active')).toHaveTextContent('Inactive history');
    act(() => flushQueuedFrame(32));
    act(() => flushQueuedFrame(48));
    await waitFor(() => {
      expect(screen.getAllByTestId('chat-page')).toHaveLength(2);
    });
  });

  it.each([true, false])('retains a blocked offer only if earlier deletion is refused (in use: %s)', async inUse => {
    localStorage.clear();
    const sessionId = '66666666-7777-4888-8999-000000000000';
    let resolveOwnerCheck!: (value: boolean) => void;
    mocks.querySessionHasPersistentOwners.mockReturnValueOnce(new Promise((resolve) => {
      resolveOwnerCheck = resolve;
    }));
    mocks.deleteTargetSessionId = sessionId;
    mocks.durableTabs = {
      version: 1,
      tabs: [{
        view: 'chat',
        id: 'refused-delete-restored-tab',
        agentDir: mocks.project.path,
        sessionId,
        title: 'Still restorable',
      }],
      activeTabId: 'refused-delete-restored-tab',
    };
    render(<App />);

    const restoreButton = await screen.findByTestId('restore-session');
    fireEvent.click(screen.getByTestId('app-delete-session'));
    await waitFor(() => {
      expect(mocks.querySessionHasPersistentOwners).toHaveBeenCalledWith(sessionId);
    });

    fireEvent.click(restoreButton);
    await waitFor(() => {
      expect(screen.getByTestId('tabbar-active')).toHaveTextContent('New Tab');
    });
    expect(mocks.canRestoreSession).not.toHaveBeenCalled();

    await act(async () => {
      resolveOwnerCheck(inUse);
    });
    await waitFor(() => {
      expect(mocks.deleteResults).toEqual([inUse ? { deleted: false, reason: 'in-use' } : { deleted: true }]);
    });
    const currentTabs = mocks.tabbarProps.at(-1)?.tabs as Array<{ id: string }>;
    expect(currentTabs).toHaveLength(1);
    expect(currentTabs).not.toContainEqual(expect.objectContaining({
      id: 'refused-delete-restored-tab',
    }));
    if (!inUse) {
      expect(screen.queryByTestId('restore-session')).not.toBeInTheDocument();
      expect(JSON.parse(localStorage.getItem('myagents.openTabs.v1') ?? '{}').pendingRestore).toBeUndefined();
      return;
    }
    expect(screen.getByTestId('restore-session')).toBeEnabled();
    expect(JSON.parse(localStorage.getItem('myagents.openTabs.v1')!).pendingRestore.tabs[0].sessionId).toBe(sessionId);
    fireEvent.click(screen.getByTestId('restore-session'));
    await waitFor(() => expect(latestTabbarProps().activeTabId).toBe('refused-delete-restored-tab'));
  });

  it('materializes every restored Tab without requiring a Tab selection', async () => {
    localStorage.clear();
    const firstSessionId = '11111111-2222-4333-8444-555555555551';
    const secondSessionId = '11111111-2222-4333-8444-555555555552';
    mocks.durableTabs = {
      version: 1,
      tabs: [
        {
          view: 'chat',
        id: 'restored-first',
          agentDir: mocks.project.path,
          sessionId: firstSessionId,
          title: 'First restored history',
        },
        {
          view: 'chat',
        id: 'restored-second',
          agentDir: mocks.project.path,
          sessionId: secondSessionId,
          title: 'Second restored history',
        },
      ],
      activeTabId: 'restored-second',
    };
    mocks.ensureSessionSidecar.mockResolvedValue({ port: 31417, isNew: false });
    render(<App />);

    fireEvent.click(await screen.findByTestId('restore-session'));

    await waitFor(() => {
      expect(mocks.ensureSessionSidecar).toHaveBeenCalledTimes(2);
      expect(mocks.reconcileSessionTabActivation).toHaveBeenCalledTimes(2);
    });
    expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith(
      firstSessionId,
      mocks.project.path,
      'tab',
      'restored-first',
    );
    expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith(
      secondSessionId,
      mocks.project.path,
      'tab',
      'restored-second',
    );
    expect(new Set(mocks.tabProviderProps.map((props) => props.sessionId))).toEqual(
      new Set([firstSessionId, secondSessionId]),
    );
    expect(screen.getAllByTestId('tab-provider')).toHaveLength(2);
    expect(await screen.findAllByTestId('chat-page')).toHaveLength(1);
    expect(screen.getByTestId('tabbar-active')).toHaveTextContent('Second restored history');
    expect(mocks.setAppActiveCorrelation).toHaveBeenCalledWith({
      tabId: 'restored-second',
      sessionId: secondSessionId,
      tabs: [
        { id: 'restored-first', sessionId: firstSessionId },
        { id: 'restored-second', sessionId: secondSessionId },
      ],
    });
    const restoredTabs = mocks.tabbarProps.at(-1)?.tabs as Array<{
      id: string;
      sidecarConfigDisposition?: string;
    }>;
    expect(restoredTabs).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'restored-first', sidecarConfigDisposition: 'adopt' }),
      expect.objectContaining({ id: 'restored-second', sidecarConfigDisposition: 'adopt' }),
    ]));
  });

  it('reconciles only confirmed stale bindings against the current workspace after a delayed read', async () => {
    mocks.tauriEnvironment = true;
    render(<App />);
    const open = (id: string) => act(async () => {
      await latestSidebarProps().onOpenSession({
        id, agentDir: mocks.project.path, title: id,
      }, mocks.project);
    });
    for (const id of ['live', 'gone', 'restarted', 'closing']) await open(id);
    const bound = (id: string) => latestTabbarProps().tabs.find(tab => tab.sessionId === id)!;
    const gone = bound('gone');
    let release!: (value: null) => void;
    let reopened = false;
    mocks.getSessionGeneration.mockImplementation(async id => {
      if (id === 'closing' && !reopened) return new Promise<null>(resolve => { release = resolve; });
      return id === 'gone' ? null : 2;
    });
    const reconcile = mocks.listeners.get('session:sidecar-terminal-reconcile')!;
    const result = Promise.resolve(reconcile({ payload: { liveSessionIds: ['live'] } }));
    await waitFor(() => expect(mocks.getSessionGeneration).toHaveBeenCalledWith('closing'));
    expect(mocks.getSessionGeneration).not.toHaveBeenCalledWith('live');
    await act(async () => latestTabbarProps().onCloseTab(bound('closing').id));
    reopened = true;
    await open('closing');
    await act(async () => {
      release(null);
      await result;
    });
    expect(latestTabbarProps().tabs.find(tab => tab.id === gone.id)).toMatchObject({ view: 'launcher' });
    for (const id of ['live', 'restarted', 'closing']) expect(bound(id)).toBeDefined();
  });

  it('keeps a restored Tab when a predecessor terminal read spans the whole opening', async () => {
    const sessionId = '22222222-3333-4444-8555-666666666666';
    let resolveFirstGeneration!: (generation: number | null) => void;
    mocks.tauriEnvironment = true;
    mocks.durableTabs = {
      version: 1,
      tabs: [{
        view: 'chat',
        id: 'restored-during-terminal-read',
        agentDir: mocks.project.path,
        sessionId,
        title: 'Restored during terminal read',
      }],
      activeTabId: 'restored-during-terminal-read',
    };
    mocks.ensureSessionSidecar.mockResolvedValue({ port: 31417, isNew: false });
    mocks.hasSessionSidecar.mockResolvedValue(false);
    mocks.getSessionGeneration
      .mockImplementationOnce(() => new Promise<number | null>((resolve) => {
        resolveFirstGeneration = resolve;
      }))
      .mockResolvedValue(2);

    render(<App />);

    const restoreButton = await screen.findByTestId('restore-session');
    await waitFor(() => {
      expect(mocks.listeners.has('session:sidecar-terminal')).toBe(true);
    });
    const terminalHandler = mocks.listeners.get('session:sidecar-terminal');
    expect(terminalHandler).toBeDefined();
    const terminalResult = Promise.resolve(terminalHandler!({
      payload: { sessionId, generation: 1 },
    }));
    await waitFor(() => expect(mocks.getSessionGeneration).toHaveBeenCalledTimes(1));

    fireEvent.click(restoreButton);
    await waitFor(() => {
      const restored = (mocks.tabbarProps.at(-1)?.tabs as Array<{
        id: string;
        sidecarConfigDisposition?: string;
      }>).find((tab) => tab.id === 'restored-during-terminal-read');
      expect(restored?.sidecarConfigDisposition).toBe('adopt');
    });

    await act(async () => {
      resolveFirstGeneration(null);
      await terminalResult;
    });

    expect(mocks.getSessionGeneration).toHaveBeenCalledTimes(2);
    expect(mocks.tabbarProps.at(-1)?.tabs).toContainEqual(expect.objectContaining({
      id: 'restored-during-terminal-read',
      sessionId,
      sidecarConfigDisposition: 'adopt',
    }));
  });

  it('loads every restored history but projects inactive Chat only after selection', async () => {
    const firstSessionId = '33333333-2222-4333-8444-555555555551';
    const secondSessionId = '33333333-2222-4333-8444-555555555552';
    mocks.useRealTabProvider = true;
    mocks.durableTabs = {
      version: 1,
      tabs: [
        {
          view: 'chat',
        id: 'history-first',
          agentDir: mocks.project.path,
          sessionId: firstSessionId,
          title: 'First history',
        },
        {
          view: 'chat',
        id: 'history-second',
          agentDir: mocks.project.path,
          sessionId: secondSessionId,
          title: 'Second history',
        },
      ],
      activeTabId: 'history-second',
    };
    mocks.ensureSessionSidecar.mockResolvedValue({ port: 31417, isNew: false });
    mocks.sessionSidecarFetch.mockImplementation(async (
      sessionId: string,
      _owner: { type: 'tab'; id: string },
      path: string,
    ) => {
      if (!path.startsWith('/sessions/')) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      const content = sessionId === firstSessionId
        ? 'First persisted restore message'
        : 'Second persisted restore message';
      return new Response(JSON.stringify({
        success: true,
        session: {
          id: sessionId,
          agentDir: mocks.project.path,
          title: sessionId === firstSessionId ? 'First history' : 'Second history',
          createdAt: '2026-08-01T00:00:00.000Z',
          lastActiveAt: '2026-08-01T00:00:01.000Z',
          runtime: 'builtin',
          messages: [{
            id: `${sessionId}-assistant`,
            role: 'assistant',
            content,
            timestamp: '2026-08-01T00:00:01.000Z',
          }],
          snapshotRevision: 1,
          liveSessionState: 'idle',
          liveStreamingMessage: null,
          hasMoreBefore: false,
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    render(<App />);
    fireEvent.click(await screen.findByTestId('restore-session'));

    expect(await screen.findByText('Second persisted restore message')).toBeInTheDocument();
    expect(screen.queryByText('First persisted restore message')).not.toBeInTheDocument();
    expect(mocks.sessionSidecarFetch).toHaveBeenCalledWith(
      firstSessionId,
      { type: 'tab', id: 'history-first' },
      expect.stringMatching(new RegExp(`^/sessions/${firstSessionId}\\?`)),
      expect.any(Object),
    );
    expect(mocks.sessionSidecarFetch).toHaveBeenCalledWith(
      secondSessionId,
      { type: 'tab', id: 'history-second' },
      expect.stringMatching(new RegExp(`^/sessions/${secondSessionId}\\?`)),
      expect.any(Object),
    );

    act(() => latestTabbarProps().onSelectTab('history-first'));
    expect(await screen.findByText('First persisted restore message')).toBeInTheDocument();
    expect(screen.getByText('Second persisted restore message')).toBeInTheDocument();
  });

  it('isolates one restored owner failure and preserves successful/current Tabs', async () => {
    const failedSessionId = '22222222-2222-4333-8444-555555555551';
    const successfulSessionId = '22222222-2222-4333-8444-555555555552';
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.durableTabs = {
      version: 1,
      tabs: [
        {
          view: 'chat',
        id: 'restore-fails',
          agentDir: mocks.project.path,
          sessionId: failedSessionId,
          title: 'Fails',
        },
        {
          view: 'chat',
        id: 'restore-succeeds',
          agentDir: mocks.project.path,
          sessionId: successfulSessionId,
          title: 'Succeeds',
        },
      ],
      activeTabId: 'restore-fails',
    };
    mocks.ensureSessionSidecar.mockResolvedValue({ port: 31417, isNew: false });
    mocks.reconcileSessionTabActivation.mockImplementation(async (sessionId: string) => (
      sessionId !== failedSessionId
    ));
    render(<App />);
    await act(async () => latestSidebarProps().onOpenSettings());
    await waitFor(() => {
      const latest = mocks.tabbarProps.at(-1);
      const active = (latest?.tabs as Array<{ id: string; view?: string }>).find(
        (tab) => tab.id === latest?.activeTabId,
      );
      expect(active?.view).toBe('settings');
    });

    fireEvent.click(await screen.findByTestId('restore-session'));

    await waitFor(() => {
      const latest = mocks.tabbarProps.at(-1);
      const tabs = latest?.tabs as Array<{
        id: string;
        view?: string;
        sidecarConfigDisposition?: string;
      }>;
      expect(tabs.some((tab) => tab.id === 'restore-fails')).toBe(false);
      expect(tabs.some((tab) => tab.id === 'restore-succeeds')).toBe(true);
      expect(tabs.find((tab) => tab.id === 'restore-succeeds')?.sidecarConfigDisposition).toBe('adopt');
      expect(tabs.some((tab) => tab.view === 'settings')).toBe(true);
      expect(tabs.find((tab) => tab.id === latest?.activeTabId)?.view).toBe('settings');
    });
    expect(mocks.releaseTabSession).toHaveBeenCalledWith(failedSessionId, 'restore-fails');
    expect(mocks.reconcileSessionTabActivation).toHaveBeenCalledWith(
      successfulSessionId,
      'restore-succeeds',
    );
    errorSpy.mockRestore();
  });

  it('does not yank focus back when a slow sidebar Session finishes after the user switches tabs', async () => {
    let resolveEnsure!: (result: { port: number; isNew: boolean }) => void;
    mocks.ensureSessionSidecar.mockReturnValueOnce(new Promise((resolve) => {
      resolveEnsure = resolve;
    }));
    const session = {
      id: 'background-ready-session',
      agentDir: mocks.project.path,
      title: 'Background ready history',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    };
    render(<App />);

    let openPromise!: Promise<boolean>;
    act(() => {
      openPromise = latestSidebarProps().onOpenSession(session, mocks.project);
    });
    await waitFor(() => expect(screen.getByTestId('tabbar-active')).toHaveTextContent('Background ready history'));

    await act(async () => latestSidebarProps().onOpenSettings());
    await waitFor(() => {
      const latest = mocks.tabbarProps.at(-1);
      const active = (latest?.tabs as Array<{ id: string; view?: string }>).find(
        (tab) => tab.id === latest?.activeTabId,
      );
      expect(active?.view).toBe('settings');
    });

    await act(async () => {
      resolveEnsure({ port: 31417, isNew: false });
      await openPromise;
    });

    const latest = mocks.tabbarProps.at(-1);
    const active = (latest?.tabs as Array<{ id: string; view?: string }>).find(
      (tab) => tab.id === latest?.activeTabId,
    );
    expect(active?.view).toBe('settings');
  });

  it('preserves Task ownership after optimistic activation of a cron-owned Session', async () => {
    mocks.ensureSessionSidecar.mockResolvedValue({ port: 31417, isNew: false });
    const session = {
      id: 'cron-owned-session',
      agentDir: mocks.project.path,
      title: 'Cron-owned history',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    };
    render(<App />);

    let opened = false;
    await act(async () => {
      opened = await latestSidebarProps().onOpenSession(session, mocks.project);
    });

    const sessionTab = (mocks.tabbarProps.at(-1)?.tabs as Array<{ id: string; sessionId?: string }>).find(
      (tab) => tab.sessionId === session.id,
    );
    expect(opened).toBe(true);
    expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith(
      session.id,
      mocks.project.path,
      'tab',
      sessionTab?.id,
    );
    expect(sessionTab).toBeTruthy();
    expect(mocks.reconcileSessionTabActivation).toHaveBeenCalledWith(
      session.id,
      sessionTab?.id,
    );
    expect(mocks.activateSession).not.toHaveBeenCalled();
    expect(mocks.cancelBackgroundCompletion).not.toHaveBeenCalled();
  });

  it('restores the previous active tab when an optimistic sidebar Session open fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let rejectEnsure!: (error: Error) => void;
    mocks.ensureSessionSidecar.mockReturnValueOnce(new Promise((_, reject) => {
      rejectEnsure = reject;
    }));
    const session = {
      id: 'failed-sidebar-session',
      agentDir: mocks.project.path,
      title: 'Failed sidebar history',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    };
    render(<App />);

    let openPromise!: Promise<boolean>;
    act(() => {
      openPromise = latestSidebarProps().onOpenSession(session, mocks.project);
    });
    await waitFor(() => expect(screen.getByTestId('tabbar-active')).toHaveTextContent('Failed sidebar history'));

    let opened = true;
    await act(async () => {
      rejectEnsure(new Error('ensure failed'));
      opened = await openPromise;
    });

    expect(opened).toBe(false);
    expect(screen.getByTestId('tabbar-active')).toHaveTextContent('New Tab');
    expect(mocks.tabbarProps.at(-1)?.tabs).toHaveLength(1);
    errorSpy.mockRestore();
  });

  it('opens a sidebar workspace as a fresh Chat tab without replacing the functional tab', async () => {
    render(<App />);
    act(() => latestSidebarProps().onOpenCapabilities());
    await waitFor(() => expect(mocks.tabbarProps.at(-1)?.tabs).toHaveLength(2));

    let opened = false;
    await act(async () => {
      opened = await latestSidebarProps().onOpenWorkspace(mocks.project);
    });

    expect(opened).toBe(true);
    await waitFor(() => {
      expect(mocks.tabbarProps.at(-1)?.tabs).toHaveLength(3);
      expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith(
        expect.any(String),
        mocks.project.path,
        'tab',
        expect.stringMatching(/^tab-/),
        { projectId: mocks.project.id },
      );
      expect(mocks.chatProps.length).toBeGreaterThan(0);
    });
    expect(mocks.track).toHaveBeenCalledWith('workspace_open', expect.objectContaining({
      surface: 'global_sidebar',
      entry_intent: 'open_workspace',
    }));
  });

  it.each(['onOpenSettings', 'onOpenCapabilities', 'onOpenTaskCenter', 'onOpenSpace'] as const)(
    'shows one capacity toast for %s without changing the active tab', async (action) => {
      render(<App />);
      for (let index = 1; index < 12; index += 1) {
        act(() => latestTabbarProps().onNewTab());
      }
      const before = latestTabbarProps();
      await act(async () => latestSidebarProps()[action]());
      expect(mocks.toast.info).toHaveBeenCalledExactlyOnceWith('已达到窗口上限，请关闭一些窗口哦');
      expect(latestTabbarProps().tabs).toEqual(before.tabs);
      expect(latestTabbarProps().activeTabId).toBe(before.activeTabId);
    },
  );

  it('focuses existing settings at capacity without a toast', async () => {
    render(<App />);
    await act(async () => latestSidebarProps().onOpenSettings());
    const settings = latestTabbarProps().tabs.find(tab => tab.view === 'settings')!;
    for (let index = 2; index < 12; index += 1) {
      act(() => latestTabbarProps().onNewTab());
    }
    await act(async () => latestSidebarProps().onOpenSettings());
    expect(latestTabbarProps().activeTabId).toBe(settings.id);
    expect(mocks.toast.info).not.toHaveBeenCalled();
  });

  it('reports capacity when a new-tab action or ordinary support launch is denied', async () => {
    render(<App />);
    for (let index = 1; index < 12; index += 1) {
      act(() => latestTabbarProps().onNewTab());
    }
    act(() => latestTabbarProps().onNewTab());
    expect(mocks.toast.info).toHaveBeenCalledExactlyOnceWith('已达到窗口上限，请关闭一些窗口哦');
    mocks.toast.info.mockClear();
    await act(async () => {
      window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.LAUNCH_BUG_REPORT, {
        detail: { description: 'Help', images: [] },
      }));
    });
    expect(mocks.toast.info).toHaveBeenCalledExactlyOnceWith('已达到窗口上限，请关闭一些窗口哦');
    expect(mocks.ensureSessionSidecar).not.toHaveBeenCalled();
  });

  it('stops helper launch if another action takes the last slot during preparation', async () => {
    let resolveWorkspace!: () => void;
    const original = vi.mocked(ensureSelfAwarenessWorkspace).getMockImplementation()!;
    vi.mocked(ensureSelfAwarenessWorkspace).mockImplementationOnce(async (...args) => {
      await new Promise<void>(resolve => { resolveWorkspace = resolve; });
      return original(...args);
    });
    render(<App />);
    for (let index = 1; index < 11; index += 1) {
      act(() => latestTabbarProps().onNewTab());
    }
    act(() => {
      window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.LAUNCH_BUG_REPORT, {
        detail: { description: 'Help', images: [] },
      }));
    });
    act(() => latestTabbarProps().onNewTab());
    const before = latestTabbarProps();
    await act(async () => resolveWorkspace());
    expect(mocks.toast.info).toHaveBeenCalledExactlyOnceWith('已达到窗口上限，请关闭一些窗口哦');
    expect(latestTabbarProps().tabs).toEqual(before.tabs);
    expect(latestTabbarProps().activeTabId).toBe(before.activeTabId);
    expect(mocks.ensureSessionSidecar).not.toHaveBeenCalled();
  });

  it.each([false, true])('stops discussion launch on late capacity denial (managed provider: %s)', async (managed) => {
    mocks.tauriEnvironment = true;
    if (managed) mocks.resolveBuiltinSelection.mockReturnValue({ provider: managedCodexProvider(), model: 'gpt-5.5' });
    let resolvePreparation!: (value: unknown) => void;
    tauriCoreMocks.invoke.mockImplementation(async command => {
      if (command === 'cmd_task_prepare_discussion') {
        return new Promise(resolve => { resolvePreparation = resolve; });
      }
      return undefined;
    });
    render(<App />);
    for (let index = 1; index < 11; index += 1) {
      act(() => latestTabbarProps().onNewTab());
    }
    act(() => {
      window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_AI_DISCUSSION, {
        detail: { content: 'Discuss this', workspaceId: mocks.project.id, tags: [] },
      }));
    });
    await waitFor(() => expect(resolvePreparation).toBeDefined());
    act(() => latestTabbarProps().onNewTab());
    const before = latestTabbarProps();
    await act(async () => resolvePreparation({ candidatesDir: '/tmp/discussion/candidates' }));
    expect(mocks.toast.info).toHaveBeenCalledExactlyOnceWith('已达到窗口上限，请关闭一些窗口哦');
    expect(latestTabbarProps().tabs).toEqual(before.tabs);
    expect(mocks.ensureSessionSidecar).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it.each([false, true])('reports a restore denied entirely by capacity (missing record: %s)', async (missingRecord) => {
    if (missingRecord) mocks.recordGet.mockResolvedValue(null);
    mocks.durableTabs = {
      version: 1,
      tabs: missingRecord
        ? [{ view: 'record', id: 'restore-capacity', recordId: 'missing-record', title: 'Record' }]
        : [{ view: 'chat', id: 'restore-capacity', agentDir: mocks.project.path,
          sessionId: '11111111-2222-4333-8444-555555555551', title: 'History' }],
      activeTabId: 'restore-capacity',
    };
    render(<App />);
    const restoreButton = await screen.findByTestId('restore-session');
    for (let index = 1; index < 12; index += 1) {
      act(() => latestTabbarProps().onNewTab());
    }
    await act(async () => fireEvent.click(restoreButton));
    expect(mocks.toast.info).toHaveBeenCalledExactlyOnceWith('已达到窗口上限，请关闭一些窗口哦');
    expect(latestTabbarProps().tabs).toHaveLength(12);
    expect(mocks.ensureSessionSidecar).not.toHaveBeenCalled();
  });

  it('keeps Settings and Capabilities as one tab each', async () => {
    render(<App />);

    act(() => latestSidebarProps().onOpenCapabilities());
    await waitFor(() => expect(mocks.tabbarProps.at(-1)?.tabs).toHaveLength(2));
    act(() => latestSidebarProps().onOpenCapabilities());
    await waitFor(() => expect(mocks.tabbarProps.at(-1)?.tabs).toHaveLength(2));

    await act(async () => latestSidebarProps().onOpenSettings());
    await waitFor(() => expect(mocks.tabbarProps.at(-1)?.tabs).toHaveLength(3));
    await act(async () => latestSidebarProps().onOpenSettings());

    expect(mocks.tabbarProps.at(-1)?.tabs).toHaveLength(3);
  });

  it('opens the official tool market from Capabilities and reuses its Space tab with a fresh intent', async () => {
    render(<App />);
    act(() => latestSidebarProps().onOpenCapabilities());
    const button = await screen.findByRole('button', { name: 'open tool market' });
    await act(async () => fireEvent.click(button));
    await screen.findByTestId('space-page');
    const first = mocks.spaceProps.at(-1)?.pendingRoute;
    expect(first).toEqual({ generation: 1, route: { version: 1, name: 'space.tools', params: { spaceId: 'official' } } });
    const firstTab = latestTabbarProps().tabs.find((tab) => tab.view === 'space');
    act(() => latestSidebarProps().onOpenCapabilities());
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'open tool market' })));
    expect(latestTabbarProps().tabs.filter((tab) => tab.view === 'space')).toEqual([expect.objectContaining({ id: firstTab?.id })]);
    expect(mocks.spaceProps.at(-1)?.pendingRoute).toEqual({ generation: 2, route: { version: 1, name: 'space.tools', params: { spaceId: 'official' } } });
  });

  it('routes chat link intents into one Space tab for home, list and detail', async () => {
    render(<App />);
    const routes = [
      { version: 1, name: 'space.home', params: {} },
      { version: 1, name: 'space.issues', params: { spaceId: 'official' } },
      { version: 1, name: 'space.issue', params: { spaceId: 'myagents', issueId: 'iss_123' } },
    ];
    let spaceTabId: string | undefined;
    for (const [index, route] of routes.entries()) {
      act(() => window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_APP_ROUTE, { detail: route })));
      await screen.findByTestId('space-page');
      const tabs = latestTabbarProps().tabs.filter(tab => tab.view === 'space');
      expect(tabs).toHaveLength(1);
      if (!spaceTabId) spaceTabId = tabs[0].id;
      expect(tabs[0].id).toBe(spaceTabId);
      expect(mocks.spaceProps.at(-1)?.pendingRoute).toEqual({ generation: index + 1, route });
    }
  });

  it('keeps chat Space links behind the explicit developer gate', async () => {
    mocks.spaceDevGate = false;
    render(<App />);
    act(() => window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_APP_ROUTE, { detail: { version: 1, name: 'space.home', params: {} } })));
    expect(latestTabbarProps().tabs.some(tab => tab.view === 'space')).toBe(false);
    expect(mocks.toast.info).toHaveBeenCalledWith('协作空间已被开发者关闭');
  });

  it('keeps the capability banner callback behind the developer Space gate', async () => {
    mocks.spaceDevGate = false;
    render(<App />);
    act(() => latestSidebarProps().onOpenCapabilities());
    const button = await screen.findByRole('button', { name: 'open tool market' });
    await act(async () => fireEvent.click(button));
    expect(latestTabbarProps().tabs.some((tab) => tab.view === 'space')).toBe(false);
  });

  it('keeps Task Center and default-enabled Collaboration Space as one tab each', async () => {
    render(<App />);

    act(() => latestSidebarProps().onOpenTaskCenter());
    await waitFor(() => expect(mocks.tabbarProps.at(-1)?.tabs).toHaveLength(2));
    act(() => latestSidebarProps().onOpenTaskCenter());
    await waitFor(() => expect(mocks.tabbarProps.at(-1)?.tabs).toHaveLength(2));

    act(() => latestSidebarProps().onOpenSpace());
    await waitFor(() => expect(mocks.tabbarProps.at(-1)?.tabs).toHaveLength(3));
    act(() => latestSidebarProps().onOpenSpace());

    expect(mocks.tabbarProps.at(-1)?.tabs).toHaveLength(3);
    expect(latestSidebarProps().teamSpaceAvailable).toBe(true);
    expect(latestTabbarProps().tabs).toContainEqual(
      expect.objectContaining({ view: 'space', title: 'Space 协作空间' }),
    );
  });

  it.each([false, true])('waits for config before opening Space, then honors persisted gate %s', async (enabled) => {
    mocks.configLoading = true;
    const view = render(<App />);
    expect(latestSidebarProps().teamSpaceAvailable).toBe(false);
    act(() => latestSidebarProps().onOpenSpace());
    expect(latestTabbarProps().tabs.some((tab) => tab.view === 'space')).toBe(false);
    expect(mocks.toast.info).toHaveBeenCalledWith('正在读取协作空间状态');

    mocks.spaceDevGate = enabled;
    mocks.configLoading = false;
    view.rerender(<App />);
    expect(latestSidebarProps().teamSpaceAvailable).toBe(enabled);
    act(() => latestSidebarProps().onOpenSpace());
    expect(latestTabbarProps().tabs.some((tab) => tab.view === 'space')).toBe(enabled);
  });

  it.each(['developer', 'build'] as const)('hides Collaboration Space when disabled by %s', async (gate) => {
    mocks.spaceDevGate = gate === 'developer' ? false : undefined;
    mocks.spaceBuildAvailable = gate !== 'build';
    render(<App />);
    expect(latestSidebarProps().teamSpaceAvailable).toBe(false);
    act(() => latestSidebarProps().onOpenSpace());
    expect(latestTabbarProps().tabs.some((tab) => tab.view === 'space')).toBe(false);
  });

  it('keeps the records draft mounted when capture needs a stop surface at capacity', async () => {
    render(<App />);
    act(() => latestSidebarProps().onOpenRecords());
    await waitFor(() => expect(latestTabbarProps().tabs.some((tab) => tab.view === 'records')).toBe(true));
    for (let index = latestTabbarProps().tabs.length; index < 12; index += 1) {
      act(() => latestTabbarProps().onNewTab());
    }
    expect(latestTabbarProps().tabs).toHaveLength(12);
    const records = latestTabbarProps().tabs.find((tab) => tab.view === 'records')!;
    act(() => latestTabbarProps().onSelectTab(records.id));
    await waitFor(() => expect(mocks.taskCenterProps.length).toBeGreaterThan(0));

    await act(async () => {
      await latestTaskCenterProps().onStartRecording({ microphone: true, system: true });
    });

    expect(latestTabbarProps().tabs).toHaveLength(13);
    expect(latestTabbarProps().tabs).toContainEqual(expect.objectContaining({ id: records.id, view: 'records' }));
    expect(latestTabbarProps().tabs).toContainEqual(
      expect.objectContaining({ view: 'record', recordId: 'active-record' }),
    );
  });

  it('routes capability deep links and item targets into the singleton Capabilities tab', async () => {
    render(<App />);
    const skillTarget = { kind: 'skill' as const, folderName: 'github', scope: 'user' as const };

    act(() => {
      window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_SETTINGS, {
        detail: {
          section: 'plugins',
          mcpServerId: 'mcp-one',
          officialToolId: 'image-understanding',
          selectItem: skillTarget,
        },
      }));
    });

    await waitFor(() => expect(latestSettingsProps()).toEqual(expect.objectContaining({
      mode: 'capabilities',
      initialSection: 'plugins',
      initialMcpId: 'mcp-one',
      initialOfficialToolId: 'image-understanding',
      initialSelect: skillTarget,
    })));
    const firstNonce = latestSettingsProps().navigationNonce as number;

    act(() => {
      window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_SETTINGS, {
        detail: { section: 'mcp', mcpServerId: 'mcp-two' },
      }));
    });

    await waitFor(() => expect(latestSettingsProps()).toEqual(expect.objectContaining({
      mode: 'capabilities',
      initialSection: 'mcp',
      initialMcpId: 'mcp-two',
      navigationNonce: firstNonce + 1,
    })));
    expect(mocks.tabbarProps.at(-1)?.tabs).toHaveLength(2);
  });

  it('keeps streaming-local Chat renders outside the global sidebar owner', async () => {
    render(<App />);
    await act(async () => {
      await latestSidebarProps().onOpenWorkspace(mocks.project);
    });
    await waitFor(() => expect(screen.getByTestId('chat-page')).toHaveTextContent('0'));
    const sidebarRenderCount = mocks.sidebarProps.length;

    act(() => {
      fireEvent.click(screen.getByTestId('chat-page'));
      fireEvent.click(screen.getByTestId('chat-page'));
      fireEvent.click(screen.getByTestId('chat-page'));
    });

    expect(screen.getByTestId('chat-page')).toHaveTextContent('3');
    expect(mocks.sidebarProps).toHaveLength(sidebarRenderCount);
  });

  it('keeps external-runtime empty launches on the pending-session path', async () => {
    mocks.agent.runtime = 'codex';
    mocks.resolveBuiltinSelection.mockReturnValue({
      provider: managedCodexProvider(),
      model: 'gpt-5.5',
    });

    render(<App />);

    await act(async () => {
      latestLauncherProps().onLaunchProject(mocks.project);
    });

    await waitFor(() => expect(mocks.ensureSessionSidecar).toHaveBeenCalled());
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith(
      expect.stringMatching(/^pending-tab-/),
      mocks.project.path,
      'tab',
      expect.stringMatching(/^tab-/),
      { projectId: mocks.project.id },
    );
  });

  it('starts Task discussion with the workspace external Runtime without requiring a builtin provider', async () => {
    mocks.tauriEnvironment = true;
    mocks.agent.runtime = 'codex';
    mocks.resolveBuiltinSelection.mockReturnValue(undefined);
    tauriCoreMocks.invoke.mockImplementation(async (command) => {
      if (command === 'cmd_task_prepare_discussion') {
        return {
          discussionId: 'discussion-external',
          discussionDir: '/tmp/task-discussions/discussion-external',
          candidatesDir: '/tmp/task-discussions/discussion-external/candidates',
        };
      }
      return undefined;
    });

    const recordBody = '    indented Record body\nkeep trailing spaces  \n';
    render(<App />);
    act(() => {
      window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_AI_DISCUSSION, {
        detail: {
            content: recordBody,
          workspaceId: mocks.project.id,
          tags: [],
        },
      }));
    });

    await waitFor(() => expect(mocks.ensureSessionSidecar).toHaveBeenCalled());
    expect(mocks.resolveBuiltinSelection).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith(
      expect.stringMatching(/^pending-tab-/),
      mocks.project.path,
      'tab',
      expect.stringMatching(/^tab-/),
      { projectId: mocks.project.id },
    );
    expect(mocks.toast.error).not.toHaveBeenCalledWith(
      expect.stringContaining('provider'),
    );
    const discussionChat = [...mocks.chatProps]
      .reverse()
      .find((props) => Boolean(props.initialMessage)) as
      | { initialMessage?: { text?: string } }
      | undefined;
    expect(discussionChat?.initialMessage?.text?.endsWith(recordBody)).toBe(
      true,
    );
  });

  it('ensures the canonical audio document before opening a Record discussion', async () => {
    mocks.tauriEnvironment = true;
    mocks.agent.runtime = 'codex';
    mocks.resolveBuiltinSelection.mockReturnValue(undefined);
    tauriCoreMocks.invoke.mockImplementation(async (command) => {
      if (command === 'cmd_record_discussion_context') {
        return {
          documentPath:
            '/Users/me/.myagents/records/2026-08/record-audio/content.md',
          audioSources: [
            {
              track: 'microphone',
              path: '/Users/me/.myagents/records/2026-08/record-audio/audio/microphone.opus',
            },
            {
              track: 'system',
              path: '/Users/me/.myagents/records/2026-08/record-audio/audio/system.opus',
            },
          ],
        };
      }
      if (command === 'cmd_task_prepare_discussion') {
        return {
          discussionId: 'discussion-audio',
          discussionDir: '/tmp/task-discussions/discussion-audio',
          candidatesDir: '/tmp/task-discussions/discussion-audio/candidates',
        };
      }
      return undefined;
    });

    render(<App />);
    act(() => {
      window.dispatchEvent(
        new CustomEvent(CUSTOM_EVENTS.OPEN_AI_DISCUSSION, {
          detail: {
            sourceRecordId: 'record-audio',
            sourceRecordKind: 'audio',
            workspaceId: mocks.project.id,
          },
        }),
      );
    });

    await waitFor(() => expect(mocks.ensureSessionSidecar).toHaveBeenCalled());
    const commands = tauriCoreMocks.invoke.mock.calls.map(
      ([command]) => command,
    );
    expect(commands.indexOf('cmd_record_discussion_context')).toBeLessThan(
      commands.indexOf('cmd_task_prepare_discussion'),
    );
    expect(tauriCoreMocks.invoke).toHaveBeenCalledWith(
      'cmd_task_prepare_discussion',
      expect.not.objectContaining({ sourceRecordTags: expect.anything() }),
    );
    const discussionChat = [...mocks.chatProps]
      .reverse()
      .find((props) => Boolean(props.initialMessage)) as
      | { initialMessage?: import("./types/tab").InitialMessage }
      | undefined;
    const initial = discussionChat?.initialMessage;
    expect(tauriCoreMocks.invoke).toHaveBeenCalledWith('cmd_task_save_discussion_input', {
      discussionId: expect.stringMatching(/^discussion-/),
      input: { text: initial?.text, clientRequestId: initial?.clientRequestId,
        primaryContext: initial?.primaryContext, requiredSystemSkill: TASK_ALIGNMENT_SKILL_REQUIREMENT },
    });
    expect(commands.indexOf('cmd_task_save_discussion_input')).toBeGreaterThan(commands.indexOf('cmd_task_prepare_discussion'));

    const prompt = composeQueryReminder({ visibleText: initial?.text ?? '', primaryContext: initial?.primaryContext });
    expect(prompt).toContain(
      'sourceRecordDocumentPath: /Users/me/.myagents/records/2026-08/record-audio/content.md',
    );
    expect(prompt).toContain(
      '- microphone: /Users/me/.myagents/records/2026-08/record-audio/audio/microphone.opus',
    );
    expect(prompt).toContain(
      '- system: /Users/me/.myagents/records/2026-08/record-audio/audio/system.opus',
    );
    expect(prompt).toContain(
      '请完整读取 sourceRecordDocumentPath 指向的录音文稿',
    );
    expect(prompt).not.toContain('discussionId:');
    expect(prompt).not.toContain('discussionDir:');
    expect(prompt).not.toContain('sourceRecordTags:');
    expect(discussionChat?.initialMessage?.requiredSystemSkill).toBeTruthy();
  });

  it('does not create discussion state when the canonical audio document is unavailable', async () => {
    mocks.tauriEnvironment = true;
    tauriCoreMocks.invoke.mockImplementation(async (command) => {
      if (command === 'cmd_record_discussion_context') {
        throw new Error('RECORD_DISCUSSION_DOCUMENT_NOT_READY');
      }
      return undefined;
    });

    render(<App />);
    act(() => {
      window.dispatchEvent(
        new CustomEvent(CUSTOM_EVENTS.OPEN_AI_DISCUSSION, {
          detail: {
            sourceRecordId: 'record-audio',
            sourceRecordKind: 'audio',
            workspaceId: mocks.project.id,
          },
        }),
      );
    });

    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalled());
    expect(tauriCoreMocks.invoke).not.toHaveBeenCalledWith(
      'cmd_task_prepare_discussion',
      expect.anything(),
    );
    expect(mocks.ensureSessionSidecar).not.toHaveBeenCalled();
  });

  it.each(['success', 'tab limit', 'workspace unavailable', 'startup failure'])(
    'reports the new Settings helper Session launch result once (%s)',
    async outcome => {
      const onLaunchResult = vi.fn();
      if (outcome === 'workspace unavailable') mocks.selfAwarenessProject = null;
      if (outcome === 'startup failure') mocks.ensureSessionSidecar.mockRejectedValueOnce(new Error('startup failed'));
      render(<App />);
      if (outcome === 'tab limit') {
        for (let i = 1; i < MAX_TABS; i++) act(() => latestTabbarProps().onNewTab());
      }
      await act(async () => {
        dispatchHelperRequest({ description: 'Help', appVersion: 'test', assistantEntry: 'settings', onLaunchResult });
      });
      expect(onLaunchResult).toHaveBeenCalledExactlyOnceWith(outcome === 'success');
    },
  );

  it('commits the helper tab before launching so the active tab is renderable', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      render(<App />);

      await act(async () => {
        window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.LAUNCH_BUG_REPORT, {
          detail: {
            description: '怎么创建工作区？',
            providerId: mocks.provider.id,
            model: 'mimo-v2.5-pro',
            appVersion: 'test',
            images: [],
          },
        }));
      });

      await waitFor(() => expect(mocks.ensureSessionSidecar).toHaveBeenCalled());

      await waitFor(() => expect(latestChatProps().initialMessage?.text).toContain('怎么创建工作区？'));
      const prompt = latestChatProps().initialMessage?.text;
      for (const skill of ['/myagents-docs', '/myagents-cli', '/support', '/tool-install']) {
        expect(prompt).toContain(skill);
      }
      expect(prompt).not.toContain('请使用 /support');

      const launchStart = logSpy.mock.calls
        .map(call => String(call[0]))
        .find(message => message.includes('[App][launch] START'));

      expect(launchStart).toContain('view=launcher');
      expect(launchStart).not.toContain('view=undefined');
      expect(mocks.setAppActiveTabId).toHaveBeenCalledWith(
        expect.stringMatching(/^tab-/),
        expect.arrayContaining([expect.stringMatching(/^tab-/)]),
      );
      expect(mocks.setAppActiveCorrelation).toHaveBeenCalledWith(expect.objectContaining({
        tabId: expect.stringMatching(/^tab-/),
      }));
    } finally {
      logSpy.mockRestore();
    }
  });

  it('launches Space Tool installation without the support prompt wrapper', async () => {
    const prompt = [
      '## 工具安装请求',
      '',
      '**工具**：FFmpeg',
      '',
      '```',
      'brew install ffmpeg',
      '```',
    ].join('\n');
    render(<App />);

    await act(async () => {
      window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.LAUNCH_BUG_REPORT, {
        detail: {
          scenario: 'space_tool_install',
          description: prompt,
          images: [],
        },
      }));
    });

    await waitFor(() => expect(mocks.ensureSessionSidecar).toHaveBeenCalled());
    const helperChat = [...mocks.chatProps].reverse().find((props) =>
      Boolean(props.initialMessage),
    ) as { initialMessage?: { text?: string } } | undefined;
    expect(helperChat?.initialMessage?.text).toBe(prompt);
    expect(helperChat?.initialMessage?.text).not.toContain('用户请求');
    await waitFor(() => {
      expect(mocks.track).toHaveBeenCalledWith(
        'space_tool_mutation',
        expect.objectContaining({
          space_surface: 'tools',
          operation: 'helper_launch',
          tool_kind: 'custom_install_prompt',
          result: 'success',
        }),
      );
    });
    expect(latestTabbarProps().tabs).toContainEqual(
      expect.objectContaining({ title: '安装工具' }),
    );
  });

  it('reports Space Tool helper launch failure when the tab limit is reached', async () => {
    render(<App />);
    for (let index = 0; index < 30; index += 1) {
      act(() => latestTabbarProps().onNewTab());
    }
    mocks.track.mockClear();
    mocks.toast.error.mockClear();

    act(() => {
      window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.LAUNCH_BUG_REPORT, {
        detail: {
          scenario: 'space_tool_install',
          description: 'Install safely',
          images: [],
        },
      }));
    });

    await waitFor(() => expect(mocks.track).toHaveBeenCalledWith(
      'space_tool_mutation',
      expect.objectContaining({
        operation: 'helper_launch',
        result: 'failure',
      }),
    ));
    expect(mocks.toast.info).toHaveBeenCalledWith(
      '已达到窗口上限，请关闭一些窗口哦',
    );
  });

  it('reports Space Tool helper launch failure when its workspace is unavailable', async () => {
    mocks.selfAwarenessProject = null;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      render(<App />);
      act(() => {
        window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.LAUNCH_BUG_REPORT, {
          detail: {
            scenario: 'space_tool_install',
            description: 'Install safely',
            images: [],
          },
        }));
      });

      await waitFor(() => expect(mocks.track).toHaveBeenCalledWith(
        'space_tool_mutation',
        expect.objectContaining({
          operation: 'helper_launch',
          result: 'failure',
        }),
      ));
      expect(mocks.toast.error).toHaveBeenCalledWith(
        '无法启动工具安装小助手，请重试。',
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('reports Space Tool helper launch failure when Session startup rejects', async () => {
    mocks.ensureSessionSidecar.mockRejectedValueOnce(new Error('startup failed'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      render(<App />);
      act(() => {
        window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.LAUNCH_BUG_REPORT, {
          detail: {
            scenario: 'space_tool_install',
            description: 'Install safely',
            images: [],
          },
        }));
      });

      await waitFor(() => expect(mocks.track).toHaveBeenCalledWith(
        'space_tool_mutation',
        expect.objectContaining({
          operation: 'helper_launch',
          result: 'failure',
        }),
      ));
      expect(mocks.toast.error).toHaveBeenCalledWith(
        '无法启动工具安装小助手，请重试。',
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('serializes fork owner acquisition with deletion of the forked Session', async () => {
    render(<App />);
    await act(async () => {
      window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.LAUNCH_BUG_REPORT, {
        detail: {
          description: 'help',
          providerId: mocks.provider.id,
          model: 'mimo-v2.5-pro',
          appVersion: 'test',
          images: [],
        },
      }));
    });
    await waitFor(() => {
      expect(mocks.chatProps.some((props) => typeof props.onForkSession === 'function')).toBe(true);
    });

    let resolveForkEnsure!: (result: { port: number; isNew: boolean }) => void;
    mocks.ensureSessionSidecar.mockReturnValueOnce(new Promise((resolve) => {
      resolveForkEnsure = resolve;
    }));
    mocks.deleteTargetSessionId = 'fork-delete-race';
    const chatProps = [...mocks.chatProps]
      .reverse()
      .find((props) => typeof props.onForkSession === 'function') as {
        onForkSession: (sessionId: string, agentDir: string, title: string) => Promise<boolean>;
      };

    let forkPromise!: Promise<boolean>;
    act(() => {
      forkPromise = chatProps.onForkSession(
        mocks.deleteTargetSessionId!,
        mocks.project.path,
        'Fork race',
      );
    });
    await waitFor(() => {
      expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith(
        mocks.deleteTargetSessionId,
        mocks.project.path,
        'tab',
        expect.stringMatching(/^tab-/),
      );
    });

    fireEvent.click(screen.getByTestId('app-delete-session'));
    await waitFor(() => {
      expect(mocks.deleteResults).toEqual([{
        deleted: false,
        reason: 'transition-in-progress',
      }]);
    });
    expect(mocks.deleteSession).not.toHaveBeenCalled();

    let opened = false;
    await act(async () => {
      resolveForkEnsure({ port: 31417, isNew: true });
      opened = await forkPromise;
    });
    expect(opened).toBe(true);
  });

  it('serializes pending-to-real identity adoption with deletion of the target Session', async () => {
    render(<App />);
    await act(async () => {
      await latestLauncherProps().onLaunchProject(mocks.project);
    });
    const providerProps = [...mocks.tabProviderProps]
      .reverse()
      .find((props) => typeof props.onSessionIdChange === 'function') as {
        sessionId: string;
        onSessionIdChange: (
          newSessionId: string,
          options?: { sidecarAlreadyMigrated?: boolean },
        ) => Promise<boolean>;
      };
    expect(providerProps.sessionId).toMatch(/^pending-/);

    let resolveUpgrade!: (upgraded: boolean) => void;
    mocks.upgradeSessionId.mockReturnValueOnce(new Promise((resolve) => {
      resolveUpgrade = resolve;
    }));
    mocks.deleteTargetSessionId = 'real-session-delete-race';
    let adoptionPromise!: Promise<boolean>;
    act(() => {
      adoptionPromise = providerProps.onSessionIdChange(mocks.deleteTargetSessionId!);
    });
    await waitFor(() => {
      expect(mocks.upgradeSessionId).toHaveBeenCalledWith(
        providerProps.sessionId,
        mocks.deleteTargetSessionId,
        expect.stringMatching(/^tab-/),
      );
    });

    fireEvent.click(screen.getByTestId('app-delete-session'));
    await waitFor(() => {
      expect(mocks.deleteResults).toEqual([{
        deleted: false,
        reason: 'transition-in-progress',
      }]);
    });
    expect(mocks.deleteSession).not.toHaveBeenCalled();

    let adopted = false;
    await act(async () => {
      resolveUpgrade(true);
      adopted = await adoptionPromise;
    });
    expect(adopted).toBe(true);
  });

  it('does not repeat a Tab-only Rust rekey after proof-bearing surface migration', async () => {
    render(<App />);
    await act(async () => {
      await latestLauncherProps().onLaunchProject(mocks.project);
    });
    const providerProps = [...mocks.tabProviderProps]
      .reverse()
      .find((props) => typeof props.onSessionIdChange === 'function') as {
        onSessionIdChange: (
          newSessionId: string,
          options?: { sidecarAlreadyMigrated?: boolean },
        ) => Promise<boolean>;
      };

    await expect(providerProps.onSessionIdChange('session-a')).resolves.toBe(true);
    mocks.upgradeSessionId.mockClear();

    await expect(providerProps.onSessionIdChange(
      'session-b',
      { sidecarAlreadyMigrated: true },
    )).resolves.toBe(true);

    expect(mocks.upgradeSessionId).not.toHaveBeenCalled();
    const currentTabs = mocks.tabbarProps.at(-1)?.tabs as Array<{
      sessionId?: string | null;
    }>;
    expect(currentTabs).toContainEqual(expect.objectContaining({ sessionId: 'session-b' }));
  });

  it('releases the migrated Tab owner when the initiating Tab closed before adoption', async () => {
    render(<App />);
    await act(async () => {
      await latestLauncherProps().onLaunchProject(mocks.project);
    });
    const providerProps = [...mocks.tabProviderProps]
      .reverse()
      .find((props) => typeof props.onSessionIdChange === 'function') as {
        tabId: string;
        onSessionIdChange: (
          newSessionId: string,
          options?: { sidecarAlreadyMigrated?: boolean },
        ) => Promise<boolean>;
      };
    await expect(providerProps.onSessionIdChange('session-a')).resolves.toBe(true);

    await act(async () => {
      await (mocks.tabbarProps.at(-1)?.onCloseTab as (tabId: string) => Promise<void>)(
        providerProps.tabId,
      );
    });
    mocks.releaseTabSession.mockClear();

    await expect(providerProps.onSessionIdChange(
      'session-b',
      { sidecarAlreadyMigrated: true },
    )).resolves.toBe(false);

    expect(mocks.releaseTabSession).toHaveBeenCalledWith('session-b', providerProps.tabId);
  });

  it('serializes identity adoption per Tab and advances from the committed predecessor', async () => {
    render(<App />);
    await act(async () => {
      await latestLauncherProps().onLaunchProject(mocks.project);
    });
    const providerProps = [...mocks.tabProviderProps]
      .reverse()
      .find((props) => typeof props.onSessionIdChange === 'function') as {
        sessionId: string;
        onSessionIdChange: (newSessionId: string) => Promise<boolean>;
      };
    let resolveFirst!: (upgraded: boolean) => void;
    mocks.upgradeSessionId.mockReturnValueOnce(new Promise((resolve) => {
      resolveFirst = resolve;
    }));

    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    act(() => {
      first = providerProps.onSessionIdChange('real-session-b');
      second = providerProps.onSessionIdChange('real-session-c');
    });
    await waitFor(() => expect(mocks.upgradeSessionId).toHaveBeenCalledTimes(1));

    await act(async () => {
      resolveFirst(true);
      await first;
    });
    await waitFor(() => expect(mocks.upgradeSessionId).toHaveBeenCalledTimes(2));
    expect(mocks.upgradeSessionId).toHaveBeenNthCalledWith(
      1,
      providerProps.sessionId,
      'real-session-b',
      expect.stringMatching(/^tab-/),
    );
    expect(mocks.upgradeSessionId).toHaveBeenNthCalledWith(
      2,
      'real-session-b',
      'real-session-c',
      expect.stringMatching(/^tab-/),
    );
    await expect(second).resolves.toBe(true);
  });

  it('does not replace a pending source that finishes rekeying while a published replacement is queued', async () => {
    render(<App />);
    await act(async () => { await latestLauncherProps().onLaunchProject(mocks.project); });
    const chat = latestChatProps();
    const provider = [...mocks.tabProviderProps].reverse().find(props => typeof props.onSessionIdChange === 'function') as {
      sessionId: string;
      onSessionIdChange: (id: string, options: { expectedSourceSessionId: string }) => Promise<boolean>;
    };
    let finishUpgrade!: (ok: boolean) => void;
    mocks.upgradeSessionId.mockReturnValueOnce(new Promise(resolve => { finishUpgrade = resolve; }));
    let upgrade!: Promise<boolean>;
    let replace!: Promise<boolean>;
    act(() => { upgrade = provider.onSessionIdChange('materialized', { expectedSourceSessionId: provider.sessionId }); });
    await waitFor(() => expect(mocks.upgradeSessionId).toHaveBeenCalledOnce());
    act(() => { replace = chat.onNewSession(provider.sessionId, { newSessionId: 'replacement', workspacePath: '/published-workspace' }); });
    await act(async () => {
      finishUpgrade(true);
      expect(await upgrade).toBe(true);
      expect(await replace).toBe(false);
    });
    expect(latestTabbarProps().tabs[0].sessionId).toBe('materialized');
    expect(mocks.ensureSessionSidecar).not.toHaveBeenCalledWith('replacement', expect.anything(), 'tab', expect.anything());
  });

  it('lets an earlier deletion terminate a pending creator before it can adopt that identity', async () => {
    render(<App />);
    await act(async () => {
      await latestLauncherProps().onLaunchProject(mocks.project);
    });
    const providerProps = [...mocks.tabProviderProps]
      .reverse()
      .find((props) => typeof props.onSessionIdChange === 'function') as {
        sessionId: string;
        onSessionIdChange: (newSessionId: string) => Promise<boolean>;
      };
    expect(providerProps.sessionId).toMatch(/^pending-/);

    let resolveOwnerCheck!: (hasOwners: boolean) => void;
    mocks.querySessionHasPersistentOwners.mockReturnValueOnce(new Promise((resolve) => {
      resolveOwnerCheck = resolve;
    }));
    mocks.deleteTargetSessionId = 'delete-first-real-session';
    fireEvent.click(screen.getByTestId('app-delete-session'));
    await waitFor(() => {
      expect(mocks.querySessionHasPersistentOwners).toHaveBeenCalledWith(
        mocks.deleteTargetSessionId,
      );
    });

    let adopted = true;
    await act(async () => {
      adopted = await providerProps.onSessionIdChange(mocks.deleteTargetSessionId!);
    });
    expect(adopted).toBe(false);
    expect(mocks.upgradeSessionId).not.toHaveBeenCalled();
    expect(mocks.releaseTabSession).toHaveBeenCalledWith(
      providerProps.sessionId,
      expect.stringMatching(/^tab-/),
    );

    await act(async () => {
      resolveOwnerCheck(false);
    });
    await waitFor(() => {
      expect(mocks.deleteResults).toEqual([{ deleted: true }]);
    });
    const currentTabs = mocks.tabbarProps.at(-1)?.tabs as Array<{
      view?: string;
      sessionId?: string | null;
    }>;
    expect(currentTabs).toContainEqual(expect.objectContaining({
      view: 'launcher',
    }));
    expect(currentTabs.find((tab) => tab.view === 'launcher')).not.toHaveProperty(
      'sessionId',
    );
  });

  it('keeps a refused deletion from reviving the pending creator it already defeated', async () => {
    render(<App />);
    await act(async () => {
      await latestLauncherProps().onLaunchProject(mocks.project);
    });
    const providerProps = [...mocks.tabProviderProps]
      .reverse()
      .find((props) => typeof props.onSessionIdChange === 'function') as {
        sessionId: string;
        onSessionIdChange: (
          newSessionId: string,
          options?: { sidecarAlreadyMigrated?: boolean },
        ) => Promise<boolean>;
      };

    let resolveOwnerCheck!: (hasOwners: boolean) => void;
    mocks.querySessionHasPersistentOwners.mockReturnValueOnce(new Promise((resolve) => {
      resolveOwnerCheck = resolve;
    }));
    mocks.deleteTargetSessionId = 'delete-first-owned-session';
    fireEvent.click(screen.getByTestId('app-delete-session'));
    await waitFor(() => {
      expect(mocks.querySessionHasPersistentOwners).toHaveBeenCalledWith(
        mocks.deleteTargetSessionId,
      );
    });

    await expect(providerProps.onSessionIdChange(
      mocks.deleteTargetSessionId!,
      { sidecarAlreadyMigrated: true },
    )).resolves.toBe(false);
    await act(async () => {
      resolveOwnerCheck(true);
    });
    await waitFor(() => {
      expect(mocks.deleteResults).toEqual([{ deleted: false, reason: 'in-use' }]);
    });
    expect(mocks.upgradeSessionId).not.toHaveBeenCalled();
    expect(mocks.releaseTabSession).toHaveBeenCalledWith(
      mocks.deleteTargetSessionId,
      expect.stringMatching(/^tab-/),
    );
    const currentTabs = mocks.tabbarProps.at(-1)?.tabs as Array<{
      view?: string;
      sessionId?: string | null;
    }>;
    expect(currentTabs).toContainEqual(expect.objectContaining({
      view: 'launcher',
    }));
    expect(currentTabs.find((tab) => tab.view === 'launcher')).not.toHaveProperty(
      'sessionId',
    );
  });

  it('releases the fork tab owner when owner reconciliation fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      render(<App />);

      await act(async () => {
        window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.LAUNCH_BUG_REPORT, {
          detail: {
            description: 'help',
            providerId: mocks.provider.id,
            model: 'mimo-v2.5-pro',
            appVersion: 'test',
            images: [],
          },
        }));
      });

      await waitFor(() => {
        expect(mocks.chatProps.some((props) => typeof props.onForkSession === 'function')).toBe(true);
      });

      mocks.reconcileSessionTabActivation.mockResolvedValueOnce(false);
      const chatProps = [...mocks.chatProps]
        .reverse()
        .find((props) => typeof props.onForkSession === 'function') as {
          onForkSession: (sessionId: string, agentDir: string, title: string) => Promise<boolean>;
        };

      let opened = true;
      await act(async () => {
        opened = await chatProps.onForkSession('fork-session', mocks.project.path, 'Fork');
      });

      expect(opened).toBe(false);
      expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith(
        'fork-session',
        mocks.project.path,
        'tab',
        expect.stringMatching(/^tab-/),
      );
      expect(mocks.releaseTabSession).toHaveBeenCalledWith(
        'fork-session',
        expect.stringMatching(/^tab-/),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });
it('keeps discussion input at its source when durable saving fails', async () => {
  mocks.tauriEnvironment = true;
  let rejectSave!: (error: Error) => void;
  tauriCoreMocks.invoke.mockImplementation(async command => {
    if (command === 'cmd_task_prepare_discussion') return { candidatesDir: '/data/discussion/candidates' };
    if (command === 'cmd_task_save_discussion_input') return new Promise((_resolve, reject) => { rejectSave = reject; });
    return undefined;
  });
  render(<App />);
  const before = latestTabbarProps().tabs;
  act(() => window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_AI_DISCUSSION, { detail: { content: 'original requirement', workspaceId: mocks.project.id } })));
  await waitFor(() => expect(rejectSave).toBeDefined());
  expect(latestTabbarProps().tabs).toEqual(before);
  expect(mocks.ensureSessionSidecar).not.toHaveBeenCalled();
  await act(async () => rejectSave(new Error('disk full')));
  expect(latestTabbarProps().tabs).toEqual(before);
  expect(mocks.toast.error).toHaveBeenCalledWith('disk full');
});

  it('restores an unadmitted discussion even if Session validation or Sidecar startup fails, without auto-replay', async () => {
    mocks.tauriEnvironment = true;
    mocks.canRestoreSession.mockResolvedValue(false);
    mocks.durableTabs = { version: 1, activeTabId: 'discussion-recovery', tabs: [{ view: 'chat', id: 'discussion-recovery', agentDir: mocks.project.path, sessionId: 'pending-discussion-recovery', title: 'Discussion', discussionId: 'discussion-saved' }] };
    tauriCoreMocks.invoke.mockImplementation(async command => command === 'cmd_task_read_discussion_input' ? { text: 'original', primaryContext: { kind: 'task-discussion', input: { workspacePath: mocks.project.path } } } : undefined);
    render(<App />);
    fireEvent.click(await screen.findByTestId('restore-session'));
    await waitFor(() => expect(mocks.chatProps.some(props => !!props.startupError)).toBe(true));
    expect(mocks.ensureSessionSidecar).not.toHaveBeenCalled();
    await waitFor(() => expect(latestTabbarProps().tabs).toContainEqual(expect.objectContaining({ id: 'discussion-recovery', discussionId: 'discussion-saved' })));
    const restored = latestTabbarProps().tabs.find(tab => tab.id === 'discussion-recovery');
    expect(restored).not.toHaveProperty('initialMessage');
    expect(tauriCoreMocks.invoke).not.toHaveBeenCalledWith('cmd_task_save_discussion_input', expect.anything());
  });

  it('retains the smart-create form and its text when durable discussion input saving is rejected', async () => {
    mocks.tauriEnvironment = true;
    tauriCoreMocks.invoke.mockImplementation(async command => {
      if (command === 'cmd_task_prepare_discussion') return { candidatesDir: '/data/discussion/candidates' };
      if (command === 'cmd_task_save_discussion_input') throw new Error('disk full');
      return undefined;
    });
    render(<App />);
    act(() => window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_TASK_CREATE, { detail: { initialMode: 'smart', source: 'sidebar', defaultWorkspacePath: mocks.project.path } })));
    const input = await screen.findByPlaceholderText('想让 Agent 帮你做什么？可以先写下目标和要求…');
    fireEvent.change(input, { target: { value: 'Keep my complete requirement' } });
    fireEvent.click(screen.getByRole('button', { name: '与 AI 讨论' }));
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('disk full'));
    expect(input).toHaveValue('Keep my complete requirement');
    expect(input).toBeInTheDocument();
    expect(mocks.ensureSessionSidecar).not.toHaveBeenCalled();
  });

  it('keeps managed discussion recovery before birth failure and retries birth without sending the saved body', async () => {
    mocks.tauriEnvironment = true;
    mocks.resolveBuiltinSelection.mockReturnValue({ provider: managedCodexProvider(), model: 'gpt-5.5' });
    mocks.createSession.mockRejectedValueOnce(new Error('birth failed'));
    tauriCoreMocks.invoke.mockImplementation(async command => command === 'cmd_task_prepare_discussion' ? { candidatesDir: '/data/discussion/candidates' } : undefined);
    render(<App />);
    act(() => window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_AI_DISCUSSION, { detail: { content: 'original managed input', workspaceId: mocks.project.id } })));
    await waitFor(() => expect(mocks.chatProps.some(props => !!props.startupError)).toBe(true));
    const failed = mocks.chatProps.at(-1)!;
    expect(failed.discussionId).toMatch(/^discussion-/);
    expect(failed.initialMessage).toMatchObject({ text: 'original managed input', requiredSystemSkill: TASK_ALIGNMENT_SKILL_REQUIREMENT });
    expect(mocks.ensureSessionSidecar).not.toHaveBeenCalled();
    await act(async () => { await (failed.onRetryStartup as () => Promise<void>)(); });
    expect(mocks.createSession).toHaveBeenCalledTimes(2);
    expect(mocks.chatProps.at(-1)?.initialMessage).toBeUndefined();
    expect(mocks.chatProps.at(-1)?.discussionId).toBe(failed.discussionId);
    expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith('prepared-managed-session', mocks.project.path, 'tab', expect.any(String));
  });

  it('exposes the saved recovery and startup failure even while the first input is unconsumed', async () => {
    mocks.tauriEnvironment = true;
    mocks.ensureSessionSidecar.mockRejectedValueOnce(new Error('startup failed'));
    tauriCoreMocks.invoke.mockImplementation(async command => command === 'cmd_task_prepare_discussion' ? { candidatesDir: '/data/discussion/candidates' } : undefined);
    render(<App />);
    act(() => window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_AI_DISCUSSION, { detail: { content: 'original input', workspaceId: mocks.project.id } })));
    await waitFor(() => expect(mocks.chatProps.some(props => !!props.startupError && !!props.discussionId && !!props.initialMessage)).toBe(true));
  });

  it('uses normal Session validation when the archived discussion input is temporarily unreadable', async () => {
    mocks.tauriEnvironment = true;
    mocks.durableTabs = { version: 1, activeTabId: 'read-failure', tabs: [{ view: 'chat', id: 'read-failure', agentDir: mocks.project.path, sessionId: 'saved-session', title: 'Discussion', discussionId: 'saved-discussion' }] };
    tauriCoreMocks.invoke.mockImplementation(async command => { if (command === 'cmd_task_read_discussion_input') throw new Error('temporarily unreadable'); return undefined; });
    render(<App />);
    fireEvent.click(await screen.findByTestId('restore-session'));
    await waitFor(() => expect(mocks.canRestoreSession).toHaveBeenCalledWith('saved-session', mocks.project.path));
    await waitFor(() => expect(latestTabbarProps().tabs).toContainEqual(expect.objectContaining({ id: 'read-failure', discussionId: 'saved-discussion' })));
  });

  it.each([false, true])('distinguishes ordinary birth from explicit pending-discussion reset (reset: %s)', async newConversation => {
    mocks.tauriEnvironment = true;
    tauriCoreMocks.invoke.mockImplementation(async command => command === 'cmd_task_prepare_discussion' ? { candidatesDir: '/data/discussion/candidates' } : undefined);
    render(<App />);
    act(() => window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_AI_DISCUSSION, { detail: { content: 'original input', workspaceId: mocks.project.id } })));
    await waitFor(() => expect(mocks.ensureSessionSidecar).toHaveBeenCalled());
    const provider = mocks.tabProviderProps.at(-1)!;
    const original = mocks.chatProps.at(-1)!;
    await act(async () => { await (provider.onSessionIdChange as (id: string, options?: { newConversation: boolean }) => Promise<boolean>)('new-real-session', newConversation ? { newConversation } : undefined); });
    expect(mocks.chatProps.at(-1)?.discussionId).toBe(newConversation ? undefined : original.discussionId);
    expect(!!mocks.chatProps.at(-1)?.initialMessage).toBe(!newConversation);
  });

  it('keeps startup retry available when a prepared managed discussion fails again', async () => {
    mocks.tauriEnvironment = true;
    mocks.resolveBuiltinSelection.mockReturnValue({ provider: managedCodexProvider(), model: 'gpt-5.5' });
    mocks.ensureSessionSidecar.mockRejectedValueOnce(new Error('startup failed')).mockRejectedValueOnce(new Error('startup failed again'));
    tauriCoreMocks.invoke.mockImplementation(async command => command === 'cmd_task_prepare_discussion' ? { candidatesDir: '/data/discussion/candidates' } : undefined);
    render(<App />);
    act(() => window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_AI_DISCUSSION, { detail: { content: 'original input', workspaceId: mocks.project.id } })));
    await waitFor(() => expect(mocks.chatProps.some(props => !!props.startupError)).toBe(true));
    const failed = mocks.chatProps.at(-1)!;
    await act(async () => { await (failed.onRetryStartup as () => Promise<void>)(); });
    expect(mocks.chatProps.at(-1)?.startupError).toBeTruthy();
    expect(mocks.chatProps.at(-1)?.discussionId).toBe(failed.discussionId);
    expect(mocks.chatProps.at(-1)?.initialMessage).toBeUndefined();
  });

});
