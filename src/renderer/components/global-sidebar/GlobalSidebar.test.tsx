import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/WorkspaceConfigPanel', async () => {
  const { default: OverlayBackdrop } = await import('@/components/OverlayBackdrop');
  const { useOverlayOwnerActive } = await import('@/context/OverlayOwnerActiveContext');
  return { default: function TestSettings({ projectId }: { projectId: string }) {
    const active = useOverlayOwnerActive();
    return <OverlayBackdrop><input hidden={!active} aria-label={'draft-' + projectId} /></OverlayBackdrop>;
  } };
});

const mocks = vi.hoisted(() => ({
  config: { teamAiPanelEnabled: undefined as boolean | undefined, defaultWorkspacePath: null as string | null, agents: [] as Array<{id: string; enabled: boolean; teamPrimary?: boolean; primarySessionId?: string}> },
  createdPurpose: undefined as 'team-ai' | undefined,
  archive: vi.fn(),
  unarchive: vi.fn(),
  reconcile: vi.fn(),
  setEnabled: vi.fn(),
  stopChannels: vi.fn(),
  projects: [] as Array<Record<string, unknown>>,
  taskData: {
    sessions: [] as Array<Record<string, unknown>>,
    openSessionProjects: new Map<string, string | null>(),
    isSessionsLoading: false,
    error: null as string | null,
    sessionTagsMap: new Map(),
    workspaceSessionStates: new Map<string, { isLoading: boolean; error: string | null }>(),
    deleteProtectedSessionIds: new Set<string>(),
    refresh: vi.fn(),
    actions: {
      deleteSession: vi.fn(async () => ({ deleted: true as const })),
      setSessionFavorite: vi.fn(async () => true),
      beginSessionMetadataMutation: vi.fn(() => 1),
      applySessionMetadata: vi.fn(() => true),
      refreshSessions: vi.fn(),
    },
  },
  addProject: vi.fn(),
  removeProject: vi.fn(),
  patchProject: vi.fn(),
  touchProject: vi.fn(),
  refreshConfig: vi.fn(),
  configError: null as string | null,
  forcedRail: true,
  background: [] as import('@/api/tauriClient').SidebarSessionActivity[],
  isTauri: false,
  openExternal: vi.fn(async () => undefined),
  openPathExternal: vi.fn(async () => undefined),
  deleteSession: vi.fn(),
  updateSession: vi.fn(),
  notificationSnapshot: {
    loadState: 'ready',
    authState: 'signed_out',
    items: [] as Array<Record<string, unknown>>,
    hasUnread: false,
    hasMore: false,
    isLoadingMore: false,
    feedCutoff: null,
    lastSyncedAt: null,
    errorCode: null,
  },
  notificationRefresh: vi.fn(),
  notificationLoadMore: vi.fn(async () => undefined),
  notificationMarkAllRead: vi.fn(async () => undefined),
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock('@/features/account/useMyAgentsAccount', () => ({
  useMyAgentsAccount: () => ({
    scope: 'production', enabled: false, generation: 0, loadState: 'ready',
    view: null, error: null,
    avatarPresets: { people: [], agents: [], lastFetchedAt: 0, isLoading: false, error: null },
  }),
}));

vi.mock('./useSidebarActivity', () => ({ useSidebarActivity: () => mocks.background }));

vi.mock('@/config/services/projectService', async original => ({
  ...await original<typeof import('@/config/services/projectService')>(),
  archiveProject: mocks.archive,
  unarchiveProject: mocks.unarchive,
  reconcileProjectAgentMode: mocks.reconcile,
}));

vi.mock('@/config/services/agentConfigService', async original => ({
  ...await original<typeof import('@/config/services/agentConfigService')>(),
  setAgentEnabledForLifecycle: mocks.setEnabled,
  stopAgentChannelsForLifecycle: mocks.stopChannels,
}));

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: mocks.config,
    projects: mocks.projects,
    isLoading: false,
    error: mocks.configError,
    addProject: mocks.addProject,
    removeProject: mocks.removeProject,
    patchProject: mocks.patchProject,
    touchProject: mocks.touchProject,
    refreshConfig: mocks.refreshConfig,
  }),
}));

vi.mock('@/hooks/useTaskCenterData', () => ({
  useGlobalSidebarTaskCenterData: vi.fn(() => mocks.taskData),
}));

vi.mock('@/hooks/taskCenterStore', () => ({ ensureWorkspaceSessions: vi.fn() }));

vi.mock('@/hooks/useWorkspaceFileService', () => ({
  useWorkspaceFileService: () => ({ openPathExternal: mocks.openPathExternal }),
}));

vi.mock('@/utils/browserMock', () => ({
  isBrowserDevMode: () => false,
  isTauriEnvironment: () => mocks.isTauri,
  pickFolderForDialog: vi.fn(),
}));

vi.mock('@/utils/openExternal', () => ({
  openExternal: mocks.openExternal,
}));

vi.mock('@/components/HistorySearchOverlayContent', () => ({
  default: ({
    onClose,
    onOpenSession,
    projects,
    taskCenterData,
  }: {
    onClose: () => void;
    onOpenSession: (session: Record<string, unknown>, project: Record<string, unknown>, history: { sessionId: unknown; query: string }, isCurrent: () => boolean) => void;
    projects: Array<Record<string, unknown>>;
    taskCenterData: { sessions: Array<Record<string, unknown>> };
  }) => (
    <div data-testid="task-center-overlay">
      <button type="button" onClick={onClose}>Close search test overlay</button>
      {taskCenterData.sessions[0] && projects[0] && (
        <button
          type="button"
          onClick={event => {
            const field = event.currentTarget;
            onOpenSession(taskCenterData.sessions[0], projects[0], { sessionId: taskCenterData.sessions[0].id, query: 'packaging' },
              () => field.isConnected && !field.dataset.superseded);
          }}
        >
          Open search session test
        </button>
      )}
    </div>
  ),
}));

vi.mock('@/components/FeedbackPopover', () => ({ default: () => null }));

vi.mock('@/notifications/useNotificationCenter', () => ({
  useNotificationCenter: () => ({
    snapshot: mocks.notificationSnapshot,
    refresh: mocks.notificationRefresh,
    loadMore: mocks.notificationLoadMore,
    markAllRead: mocks.notificationMarkAllRead,
  }),
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => mocks.toast,
}));

vi.mock('@/context/SessionDeletionContext', () => ({
  useSessionDeletion: () => mocks.deleteSession,
}));

vi.mock('@/api/sessionClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/sessionClient')>();
  return { ...actual, updateSession: mocks.updateSession };
});

vi.mock('@/components/launcher', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/launcher')>()),
  // The panel has its own suite; here only its contract with the sidebar matters.
  NewAgentPanel: ({ onCreated, onClose }: { onCreated: (project: { id: string; name: string; path: string; purpose?: 'team-ai' }) => void; onClose: () => void }) => (
    <button
      type="button"
      data-testid="fake-new-agent-panel"
      onClick={() => {
        onCreated({ id: 'project-1', name: 'Project one', path: '/work/project-one', purpose: mocks.createdPurpose });
        onClose();
      }}
    />
  ),
}));

import { useGlobalSidebarTaskCenterData } from '@/hooks/useTaskCenterData';
import { i18n } from '@/i18n';
import type { ChatTab, Tab } from '@/types/tab';
import { GLOBAL_SIDEBAR_PREFERENCE_KEY } from '@/utils/globalSidebarPreference';
import GlobalSidebar, { isPointerWithinBounds, sortWorkspaceSessions } from './GlobalSidebar';
import * as taskAttention from './useTaskAttention';

const launcherTab: Tab = {
  id: 'launcher-tab',
  view: 'launcher',
  title: 'Launcher',
};

type SidebarProps = ComponentProps<typeof GlobalSidebar>;

function sidebar(overrides: Partial<SidebarProps> = {}) {
  return (
    <GlobalSidebar
      tabs={[launcherTab]}
      activeTab={launcherTab}
      teamSpaceAvailable
      onNewTab={vi.fn()}
      onOpenTaskCenter={vi.fn()}
      onCreateTask={vi.fn()}
      onOpenSpace={vi.fn()}
      onOpenTeamAi={vi.fn()}
      onOpenCapabilities={vi.fn()}
      onOpenSettings={vi.fn()}
      onOpenBugReport={vi.fn()}
      onOpenWorkspace={vi.fn(async () => true)}
      onOpenSession={vi.fn(async () => true)}
      onRenameSession={vi.fn(async () => null)}
      newAgentPanelOpen={false}
      onNewAgentPanelOpenChange={vi.fn()}
      {...overrides}
    />
  );
}

function renderSidebar(overrides: Partial<SidebarProps> = {}) {
  return render(sidebar(overrides));
}

describe('GlobalSidebar rail flyout', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    window.localStorage.clear();
    mocks.projects.length = 0;
    mocks.taskData.sessions.length = 0;
    mocks.taskData.openSessionProjects = new Map();
    mocks.taskData.sessionTagsMap.clear();
    mocks.taskData.workspaceSessionStates.clear();
    mocks.taskData.deleteProtectedSessionIds.clear();
    mocks.deleteSession.mockResolvedValue({ deleted: true });
    mocks.updateSession.mockReset();
    mocks.config.defaultWorkspacePath = null;
    mocks.config.teamAiPanelEnabled = undefined;
    mocks.createdPurpose = undefined;
    mocks.config.agents = [];
    mocks.configError = null;
    mocks.forcedRail = true;
    mocks.background = [];
    mocks.isTauri = false;
    mocks.notificationSnapshot.hasUnread = false;
    mocks.notificationSnapshot.items = [];
    mocks.touchProject.mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn(() => ({
        matches: mocks.forcedRail,
        media: '(max-width: 1080px)',
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    await i18n.changeLanguage('zh-CN');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('centers the More indicator on the row and moves it off the icon when collapsed', () => {
    mocks.forcedRail = false;
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1, preferredMode: 'expanded', hasSeededDefaultExpansion: true, navOrder: ['more', 'tasks'],
    }));
    const attention = vi.spyOn(taskAttention, 'useTaskAttention').mockReturnValue({ count: 2, scheduled: new Set() });
    try {
      renderSidebar();
      const dot = screen.getByLabelText('2 个任务待恢复');
      expect(dot.closest('[data-sidebar-more]')).not.toBeNull();
      expect(dot).toHaveClass('inset-y-0', 'my-auto');
      fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.collapse')) }));
      expect(screen.getByLabelText('2 个任务待恢复')).toHaveClass('top-1', 'right-1');
    } finally {
      attention.mockRestore();
    }
  });

  it('persists keyboard width across remounts, preserves mode and resets on double click', () => {
    mocks.forcedRail = false;
    const view = renderSidebar();
    fireEvent.keyDown(screen.getByRole('separator'), { key: 'End' });
    const saved = JSON.parse(localStorage.getItem('myagents.globalSidebar.v1')!);
    expect(saved.expandedWidth).toBe(480);
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.collapse')) }));
    expect(screen.queryByRole('separator')).toBeNull();
    expect(JSON.parse(localStorage.getItem('myagents.globalSidebar.v1')!).expandedWidth).toBe(480);
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.expand')) }));
    expect(screen.getByRole('separator')).toHaveAttribute('aria-valuenow', '480');
    view.unmount();
    renderSidebar();
    expect(screen.getByRole('separator')).toHaveAttribute('aria-valuenow', '480');
    fireEvent.doubleClick(screen.getByRole('separator'));
    expect(JSON.parse(localStorage.getItem('myagents.globalSidebar.v1')!).expandedWidth).toBe(256);
  });

  it('keeps the new width in memory and reports a failed save, then permits retry', () => {
    mocks.forcedRail = false;
    renderSidebar();
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    fireEvent.keyDown(screen.getByRole('separator'), { key: 'End' });
    expect(screen.getByRole('separator')).toHaveAttribute('aria-valuenow', '480');
    expect(mocks.toast.warning).toHaveBeenCalledExactlyOnceWith(String(i18n.t('app:globalSidebar.resizeSaveFailed')));
    setItem.mockRestore();
    fireEvent.keyDown(screen.getByRole('separator'), { key: 'End' });
    expect(JSON.parse(localStorage.getItem('myagents.globalSidebar.v1')!).expandedWidth).toBe(480);
  });

  it('positions the body notification portal from the committed width and closes it on a resize gesture', () => {
    mocks.forcedRail = false;
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:notificationCenter.bell')) }));
    const panel = document.querySelector<HTMLElement>('[data-notification-center-shell]')!;
    const handle = screen.getByRole('separator');
    expect(panel.parentElement).toBe(document.body);
    expect(panel.style.left).toBe('calc(256px + var(--space-2))');
    fireEvent.keyDown(handle, { key: 'Home' });
    expect(panel.style.left).toBe('calc(224px + var(--space-2))');
    fireEvent.keyDown(handle, { key: 'End' });
    expect(panel.style.left).toBe('calc(480px + var(--space-2))');
    handle.setPointerCapture = vi.fn(); // jsdom has no native pointer capture.
    fireEvent.pointerDown(handle);
    expect(document.querySelector('[data-notification-center-shell]')).toBeNull();
    fireEvent.pointerUp(window);
  });

  it('keeps helper and settings above independent account and notification controls', () => {
    mocks.forcedRail = false;
    const onOpenSpace = vi.fn();
    renderSidebar({ onOpenSpace });
    const footer = document.querySelector('[data-global-sidebar-footer-actions]')!;
    const row = document.querySelector('[data-global-sidebar-account-row]')!;
    const account = screen.getByRole('button', { name: '登录 MyAgents' });
    const notification = screen.getByRole('button', { name: String(i18n.t('app:notificationCenter.bell')) });
    expect(footer.lastElementChild).toBe(row);
    expect(row.contains(account)).toBe(true);
    expect(row.contains(notification)).toBe(true);
    expect(row.contains(screen.getByRole('button', { name: '设置' }))).toBe(false);
    expect(row.contains(screen.getByRole('button', { name: '小助理' }))).toBe(false);
    fireEvent.click(account);
    expect(onOpenSpace).toHaveBeenCalledOnce();
    expect(mocks.notificationRefresh).not.toHaveBeenCalled();
    fireEvent.click(notification);
    expect(onOpenSpace).toHaveBeenCalledOnce();
    expect(mocks.notificationRefresh).toHaveBeenCalledOnce();
  });

  it('keeps only notification in the last rail row with no hidden account focus target', () => {
    renderSidebar();
    const row = document.querySelector('[data-global-sidebar-account-row]')!;
    expect(within(row as HTMLElement).getAllByRole('button')).toHaveLength(1);
    expect(within(row as HTMLElement).getByRole('button', { name: String(i18n.t('app:notificationCenter.bell')) })).toBeInTheDocument();
    expect(document.querySelector('[data-global-account-trigger]')).toBeNull();
  });

  it('renders healthy workspaces alongside invalid persisted Project rows without modifying them', () => {
    mocks.forcedRail = false;
    mocks.projects = [
      { id: 'bad-path', name: 'Bad path', path: null },
      { id: '', name: 'Missing identity', path: '/missing' },
      { id: 'duplicate', name: 'Duplicate one', path: '/one' },
      { id: 'duplicate', name: 'Duplicate two', path: '/two' },
      { id: 'healthy', name: 'Healthy workspace', path: '/healthy' },
    ];
    const source = JSON.stringify(mocks.projects);
    renderSidebar();
    expect(screen.getByText('Healthy workspace')).toBeInTheDocument();
    expect(screen.queryByText('Bad path')).not.toBeInTheDocument();
    expect(screen.queryByText('Duplicate one')).not.toBeInTheDocument();
    expect(JSON.stringify(mocks.projects)).toBe(source);
  });

  it('keeps the notification bell visible, distinguishes unread, and opens one fixed panel', () => {
    mocks.notificationSnapshot.hasUnread = true;
    renderSidebar();

    const bell = screen.getByRole('button', {
      name: String(i18n.t('app:notificationCenter.bellUnread')),
    });
    expect(bell.querySelector('.bg-\\[var\\(--accent-warm\\)\\]')).toBeInTheDocument();
    fireEvent.click(bell);

    expect(mocks.notificationRefresh).toHaveBeenCalledOnce();
    expect(screen.getByRole('dialog', {
      name: String(i18n.t('app:notificationCenter.title')),
    })).toBeInTheDocument();
    const shell = document.querySelector<HTMLElement>('[data-notification-center-shell]');
    expect(shell).not.toBeNull();
    expect(shell).toHaveClass(
      'bg-[var(--paper-elevated)]',
      'shadow-xl',
      'rounded-xl',
      'border-[var(--line)]',
    );
    expect(shell).not.toHaveClass('bg-[var(--global-sidebar-bg)]', 'shadow-md');
    expect(document.querySelectorAll('[data-notification-center-shell]')).toHaveLength(1);
  });

  it('extends the helper popover anchor to the sidebar edge', () => {
    renderSidebar();

    const anchor = document.querySelector('[data-feedback-popover-anchor]');
    expect(anchor).toHaveClass('-mr-3', 'pr-3');
  });

  it('keeps App Shell flyouts mutually exclusive in both directions', () => {
    renderSidebar();
    const bell = screen.getByRole('button', {
      name: String(i18n.t('app:notificationCenter.bell')),
    });
    fireEvent.click(bell);
    expect(screen.getByRole('dialog', {
      name: String(i18n.t('app:notificationCenter.title')),
    })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', {
      name: String(i18n.t('app:globalSidebar.helper')),
    }));
    expect(screen.queryByRole('dialog', {
      name: String(i18n.t('app:notificationCenter.title')),
    })).not.toBeInTheDocument();

    fireEvent.click(bell);
    const workspaceTrigger = screen.getByRole('button', { name: 'Agent 工作区' });
    fireEvent.pointerEnter(workspaceTrigger);
    act(() => vi.advanceTimersByTime(125));
    expect(screen.queryByRole('dialog', {
      name: String(i18n.t('app:notificationCenter.title')),
    })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Agent 工作区' })).toBeInTheDocument();
  });

  it('opens idempotently on click even after the hover delay has elapsed', () => {
    renderSidebar();
    const trigger = screen.getByRole('button', { name: 'Agent 工作区' });

    fireEvent.pointerEnter(trigger);
    act(() => vi.advanceTimersByTime(125));
    const region = screen.getByRole('region', { name: 'Agent 工作区' });
    expect(region).toBeInTheDocument();
    const shell = region.closest('[data-global-sidebar-flyout]');
    expect(shell).toHaveClass(
      'bg-[var(--paper-elevated)]',
      'shadow-xl',
      'rounded-xl',
      'border-[var(--line)]',
    );
    expect(shell).not.toHaveClass('bg-[var(--global-sidebar-bg)]', 'shadow-md');

    fireEvent.click(trigger);
    expect(screen.getByRole('region', { name: 'Agent 工作区' })).toBeInTheDocument();
  });

  it('opens the product website from the compact brand link without a row hover surface', async () => {
    mocks.forcedRail = false;
    renderSidebar();

    const brandLink = screen.getByRole('button', {
      name: String(i18n.t('app:globalSidebar.openWebsite')),
    });
    const brandRow = brandLink.closest('[data-global-sidebar-brand-row]');

    expect(brandLink).toHaveClass('cursor-pointer');
    expect(brandLink).not.toHaveClass('w-full', 'hover:bg-[var(--hover-bg)]', 'hover:bg-[var(--paper-inset)]');
    expect(brandRow).not.toHaveClass('cursor-pointer', 'hover:bg-[var(--hover-bg)]');

    fireEvent.click(brandLink);

    await vi.waitFor(() => {
      expect(mocks.openExternal).toHaveBeenCalledWith('https://myagents.io');
    });
  });

  it('opens immediately from keyboard focus', () => {
    renderSidebar();
    const trigger = screen.getByRole('button', { name: 'Agent 工作区' });

    fireEvent.focus(trigger);

    expect(screen.getByRole('region', { name: 'Agent 工作区' })).toBeInTheDocument();
  });

  it('hands Tab focus from the rail trigger into the viewport-owned flyout', () => {
    renderSidebar();
    const trigger = screen.getByRole('button', { name: 'Agent 工作区' });
    fireEvent.focus(trigger);
    const region = screen.getByRole('region', { name: 'Agent 工作区' });

    fireEvent.keyDown(trigger, { key: 'Tab' });

    expect(within(region).getByRole('button', {
      name: String(i18n.t('app:globalSidebar.workspaceViewOptions')),
    })).toHaveFocus();
    act(() => vi.advanceTimersByTime(220));
    expect(region).toBeInTheDocument();
  });

  it('hands Shift+Tab focus from the first flyout action back to its rail trigger', () => {
    renderSidebar();
    const trigger = screen.getByRole('button', { name: 'Agent 工作区' });
    fireEvent.focus(trigger);
    const region = screen.getByRole('region', { name: 'Agent 工作区' });
    fireEvent.keyDown(trigger, { key: 'Tab' });
    const firstAction = within(region).getByRole('button', {
      name: String(i18n.t('app:globalSidebar.workspaceViewOptions')),
    });

    fireEvent.keyDown(firstAction, { key: 'Tab', shiftKey: true });

    expect(trigger).toHaveFocus();
    act(() => vi.advanceTimersByTime(220));
    expect(region).toBeInTheDocument();
  });

  it('closes after a workspace navigation succeeds', async () => {
    const onOpenWorkspace = vi.fn(async () => true);
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    renderSidebar({ onOpenWorkspace });
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.newChatHere')) }));
    });

    await vi.waitFor(() => expect(onOpenWorkspace).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('region', { name: 'Agent 工作区' })).not.toBeInTheDocument();
  });

  it('closes on Escape from the rail trigger and restores trigger focus', () => {
    renderSidebar();
    const trigger = screen.getByRole('button', { name: 'Agent 工作区' });
    fireEvent.click(trigger);
    expect(screen.getByRole('region', { name: 'Agent 工作区' })).toBeInTheDocument();

    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'Escape' });

    expect(screen.queryByRole('region', { name: 'Agent 工作区' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('closes on Escape from inside the viewport-owned flyout and restores trigger focus', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    renderSidebar();
    const trigger = screen.getByRole('button', { name: 'Agent 工作区' });
    fireEvent.click(trigger);
    const workspaceToggle = screen.getByText('Project one')
      .closest('[data-global-sidebar-workspace-row]')!
      .querySelector('button')!;

    workspaceToggle.focus();
    fireEvent.keyDown(workspaceToggle, { key: 'Escape' });

    expect(screen.queryByRole('region', { name: 'Agent 工作区' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('closes after the pointer leaves an otherwise idle flyout', () => {
    renderSidebar();
    const trigger = screen.getByRole('button', { name: 'Agent 工作区' });
    fireEvent.click(trigger);
    const region = screen.getByRole('region', { name: 'Agent 工作区' });

    fireEvent.pointerLeave(region);
    act(() => vi.advanceTimersByTime(219));
    expect(screen.getByRole('region', { name: 'Agent 工作区' })).toBeInTheDocument();

    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByRole('region', { name: 'Agent 工作区' })).not.toBeInTheDocument();
  });

  it('keeps the flyout open when collapsing a workspace only changes layout beneath the pointer', () => {
    const bounds = { left: 72, right: 392, top: 48, bottom: 700 };

    expect(isPointerWithinBounds(bounds, 200, 160)).toBe(true);
    expect(isPointerWithinBounds(bounds, 420, 160)).toBe(false);
    expect(isPointerWithinBounds(bounds, bounds.right, 160)).toBe(false);
    expect(isPointerWithinBounds(bounds, 200, bounds.bottom)).toBe(false);
    expect(isPointerWithinBounds({ left: 0, right: 0, top: 0, bottom: 0 }, 0, 0)).toBe(false);

  });

  it('keeps the flyout open when collapsing a workspace removes the focused Session under a stationary pointer', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: 'session-1',
      agentDir: '/work/project-one',
      title: 'Focused session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      expandedWorkspaceKeys: ['/work/project-one'],
      hasSeededDefaultExpansion: true,
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));
    const region = screen.getByRole('region', { name: 'Agent 工作区' });
    const flyout = region.closest('[data-global-sidebar-flyout]')!;
    const session = screen.getByRole('button', { name: /Focused session/ });
    const workspaceToggle = screen.getByText('Project one').closest('[data-global-sidebar-workspace-row]')!
      .querySelector('button')!;
    const branch = screen.getByText('Focused session').closest('[data-global-sidebar-workspace-branch]')!;

    fireEvent.pointerEnter(flyout);
    session.focus();
    fireEvent.blur(session);
    fireEvent.click(workspaceToggle);

    expect(branch).toHaveAttribute('data-state', 'closed');
    expect(branch).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByRole('button', { name: /Focused session/, hidden: true })).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(199));
    expect(screen.getByRole('button', { name: /Focused session/, hidden: true })).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));

    expect(screen.getByRole('region', { name: 'Agent 工作区' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Focused session/ })).not.toBeInTheDocument();
  });

  it('uses the shared App Shell surface and invisible fixed-height placeholders in the rail flyout', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.workspaceSessionStates.set('/work/project-one', { isLoading: true, error: null });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      expandedWorkspaceKeys: ['/work/project-one'],
      hasSeededDefaultExpansion: true,
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));

    const region = screen.getByRole('region', { name: 'Agent 工作区' });
    const flyout = region.closest('[data-global-sidebar-flyout]');
    expect(flyout).toHaveClass('bg-[var(--paper-elevated)]', 'shadow-xl');
    expect(flyout).toHaveClass('fixed', 'top-32', 'bottom-28');
    expect(flyout).not.toHaveClass('absolute', 'top-12', 'bottom-3');
    expect(flyout).not.toHaveClass('bg-[var(--global-sidebar-bg)]', 'shadow-md');
    const placeholder = region.querySelector('[data-global-sidebar-session-placeholder]')!;
    expect(placeholder.children).toHaveLength(3);
    for (const row of Array.from(placeholder.children)) {
      expect(row).toHaveClass('h-7.5');
      expect(row).not.toHaveClass('animate-pulse', 'bg-[var(--paper-inset)]/60');
      expect(row).toHaveAttribute('aria-hidden', 'true');
    }
  });

  it('opens the single New Agent panel from the + button and the empty state', () => {
    const onNewAgentPanelOpenChange = vi.fn();
    renderSidebar({ onNewAgentPanelOpenChange });
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));

    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('launcher:newAgentPanel.title')) }));
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.addFolder')) }));

    expect(onNewAgentPanelOpenChange.mock.calls).toEqual([[true], [true]]);
  });

  it('returns focus to the + entry after the panel it opened closes', () => {
    const onNewAgentPanelOpenChange = vi.fn();
    const view = renderSidebar({ onNewAgentPanelOpenChange });
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));
    const addButton = screen.getByRole('button', { name: String(i18n.t('launcher:newAgentPanel.title')) });

    fireEvent.click(addButton);
    view.rerender(sidebar({ onNewAgentPanelOpenChange, newAgentPanelOpen: true }));
    (document.activeElement as HTMLElement | null)?.blur();
    // The fake panel closes through its onClose prop, like every real close path.
    fireEvent.click(screen.getByTestId('fake-new-agent-panel'));

    expect(onNewAgentPanelOpenChange).toHaveBeenLastCalledWith(false);
    expect(addButton).toHaveFocus();
  });

  it('opens the newly created team by its project id even from the ordinary picker', () => {
    const onTeamAiCreated = vi.fn();
    mocks.createdPurpose = 'team-ai';
    renderSidebar({ newAgentPanelOpen: true, onTeamAiCreated });
    fireEvent.click(screen.getByTestId('fake-new-agent-panel'));
    expect(onTeamAiCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'project-1', purpose: 'team-ai' }));
  });

  it.each([undefined, false, true])('opens Team AI from More without an existing team (legacy flag=%s)', async legacy => {
    vi.useRealTimers();
    mocks.config.teamAiPanelEnabled = legacy;
    const onOpenTeamAi = vi.fn();
    renderSidebar({ onOpenTeamAi });
    expect(screen.queryByRole('button', { name: 'Team AI' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '更多' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Team AI' }));
    expect(onOpenTeamAi).toHaveBeenCalledOnce();
  });

  it('keeps Team AI pinned when upgrading from a hidden shortcut', () => {
    mocks.forcedRail = false;
    mocks.config.teamAiPanelEnabled = false;
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1, preferredMode: 'expanded', hasSeededDefaultExpansion: true, navOrder: ['teamai', 'more'],
    }));
    const onOpenTeamAi = vi.fn();
    renderSidebar({ onOpenTeamAi });
    fireEvent.click(screen.getByRole('button', { name: 'Team AI' }));
    expect(onOpenTeamAi).toHaveBeenCalledOnce();
  });

  it('flashes the workspace created from the New Agent panel', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    const onNewAgentPanelOpenChange = vi.fn();
    renderSidebar({ newAgentPanelOpen: true, onNewAgentPanelOpenChange });
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));

    fireEvent.click(screen.getByTestId('fake-new-agent-panel'));

    const row = screen.getByText('Project one').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    expect(row).toHaveAttribute('data-recently-created');
    expect(onNewAgentPanelOpenChange).toHaveBeenCalledWith(false);
    act(() => {
      vi.advanceTimersByTime(1600);
    });
    expect(row).not.toHaveAttribute('data-recently-created');
  });

  it('uses instant portaled tooltips for workspace header and row actions', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));

    const addButton = screen.getByRole('button', { name: String(i18n.t('launcher:newAgentPanel.title')) });
    const viewOptionsButton = screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.workspaceViewOptions')) });
    const workspaceRow = screen.getByText('Project one').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    const newChatButton = within(workspaceRow).getByRole('button', { name: String(i18n.t('app:globalSidebar.newChatHere')) });
    const moreButton = within(workspaceRow).getByRole('button', { name: String(i18n.t('launcher:workspaceCard.more')) });

    expect(Boolean(viewOptionsButton.compareDocumentPosition(addButton) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(Boolean(moreButton.compareDocumentPosition(newChatButton) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    for (const [button, label] of [
      [addButton, String(i18n.t('launcher:newAgentPanel.title'))],
      [viewOptionsButton, '更多'],
      [newChatButton, '新对话'],
      [moreButton, '更多'],
    ] as const) {
      expect(button).toHaveClass('global-sidebar-inline-action', 'global-sidebar-action-button');
      expect(button).not.toHaveAttribute('title');
      fireEvent.mouseEnter(button.parentElement!);
      const tip = screen.getByRole('tooltip', { name: label });
      expect(tip).toHaveClass('bg-[var(--button-dark-bg)]/90');
      expect(tip).not.toHaveClass('delay-500', 'transition-opacity');
      expect(button.parentElement).not.toContainElement(tip);
      fireEvent.mouseLeave(button.parentElement!);
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    }
  });

  it('isolates settings by source tab and project while retaining the first draft', async () => {
    vi.useRealTimers();
    mocks.projects.push({ id: 'a', name: 'Alpha', path: '/work/a' }, { id: 'b', name: 'Beta', path: '/work/b' });
    const other: Tab = { id: 'other', view: 'launcher', title: 'Other' };
    const tabs = [launcherTab, other];
    const release = vi.fn();
    const registerBulkCloseBlocker = vi.fn(() => release);
    const { rerender } = renderSidebar({ tabs, registerBulkCloseBlocker });
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));
    function open(name: string) {
      fireEvent.contextMenu(screen.getByText(name).closest('[data-global-sidebar-workspace-row]')!);
      fireEvent.click(screen.getByText(String(i18n.t('launcher:workspaceCard.agentSettings'))));
    }
    open('Alpha');
    const draft = await screen.findByLabelText('draft-a');
    fireEvent.change(draft, { target: { value: 'keep' } });
    rerender(sidebar({ tabs, activeTab: other, registerBulkCloseBlocker }));
    expect(registerBulkCloseBlocker).toHaveBeenLastCalledWith(launcherTab.id, expect.any(Function));
    expect(draft).not.toBeVisible();
    if (!screen.queryByText('Beta')) fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));
    open('Beta');
    expect(await screen.findByLabelText('draft-b')).toBeVisible();
    rerender(sidebar({ tabs, activeTab: launcherTab }));
    expect(draft).toBeVisible();
    expect(draft).toHaveValue('keep');
    expect(screen.getByLabelText('draft-b')).not.toBeVisible();
    rerender(sidebar({ tabs: [other], activeTab: other }));
    expect(draft).not.toBeInTheDocument();
    expect(release).toHaveBeenCalled();
  });

  it('opens a workspace context menu without allowing right-click text selection', () => {
    const workspacePath = 'D:\\work\\project-one';
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: workspacePath });
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));

    const workspaceRow = screen.getByText('Project one').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    expect(workspaceRow).toHaveClass('select-none');

    const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 });
    fireEvent(workspaceRow, mouseDown);
    expect(mouseDown.defaultPrevented).toBe(true);

    const contextMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    fireEvent(workspaceRow, contextMenu);
    expect(contextMenu.defaultPrevented).toBe(true);
    const pinItem = screen.getByRole('button', { name: String(i18n.t('launcher:workspaceCard.pin')) });
    const menu = pinItem.closest<HTMLElement>('.global-sidebar-nested-layer')!;
    expect(within(menu).getAllByRole('button').map((item) => item.textContent)).toEqual([
      String(i18n.t('launcher:workspaceCard.agentSettings')),
      String(i18n.t('launcher:workspaceCard.openFolder')),
      String(i18n.t('launcher:workspaceCard.pin')),
      String(i18n.t('launcher:workspaceCard.archive')),
      String(i18n.t('launcher:workspaceCard.remove')),
    ]);

    fireEvent.click(within(menu).getByRole('button', {
      name: String(i18n.t('launcher:workspaceCard.openFolder')),
    }));
    expect(mocks.openPathExternal).toHaveBeenCalledWith({
      fullPath: workspacePath,
      workspace: workspacePath,
    });
  });

  it('opens a Session context menu without allowing right-click text selection', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: 'session-1',
      agentDir: '/work/project-one',
      title: 'Selectable session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      expandedWorkspaceKeys: ['/work/project-one'],
      hasSeededDefaultExpansion: true,
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));

    const sessionRow = screen.getByText('Selectable session').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    expect(sessionRow).toHaveClass('select-none');

    const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 });
    fireEvent(sessionRow, mouseDown);
    expect(mouseDown.defaultPrevented).toBe(true);

    const contextMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    fireEvent(sessionRow, contextMenu);
    expect(contextMenu.defaultPrevented).toBe(true);
    expect(screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.rename')) })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.pin')) })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.copySessionId')) })).toBeInTheDocument();
  });

  it('renames a sidebar Session through the shared dialog with the current title prefilled', async () => {
    const current = {
      id: 'session-rename',
      agentDir: '/work/project-one',
      title: 'Before rename',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    };
    const onRenameSession = vi.fn(async (_sessionId: string, title: string) => ({ ...current, title }));
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push(current);
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      expandedWorkspaceKeys: ['/work/project-one'],
      hasSeededDefaultExpansion: true,
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar({ onRenameSession });
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));

    const row = screen.getByText('Before rename').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.rename')) }));
    const input = screen.getByLabelText(String(i18n.t('launcher:rightRail.renameDialogLabel')));
    expect(input).toHaveValue('Before rename');
    fireEvent.change(input, { target: { value: 'After rename' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: String(i18n.t('common:actions.save')) }));
    });

    expect(onRenameSession).toHaveBeenCalledWith('session-rename', 'After rename');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps pinned Sessions ahead of recency and orders later pins first', () => {
    const ordered = sortWorkspaceSessions([
      { id: 'recent', agentDir: '/work', title: 'Recent', createdAt: '', lastActiveAt: '2026-09-02T12:00:00.000Z' },
      { id: 'pin-old', agentDir: '/work', title: 'Old pin', createdAt: '', lastActiveAt: '2026-01-01T00:00:00.000Z', pinnedAt: '2026-09-02T08:00:00.000Z' },
      { id: 'pin-new', agentDir: '/work', title: 'New pin', createdAt: '', lastActiveAt: '2025-01-01T00:00:00.000Z', pinnedAt: '2026-09-02T09:00:00.000Z' },
      { id: 'older', agentDir: '/work', title: 'Older', createdAt: '', lastActiveAt: '2026-09-01T12:00:00.000Z' },
    ]);

    expect(ordered.map((session) => session.id)).toEqual(['pin-new', 'pin-old', 'recent', 'older']);
  });

  it('sorts full titles naturally with stable ties and keeps pin order for every mode', () => {
    const rows = ['项目10', '项目2', '阿', 'New Chat', 'A10', 'a2', 'a2'].map((title, index) => ({
      id: String(index), title, lastMessagePreview: '笔记', createdAt: '2026-01-0' + (index + 1),
      lastActiveAt: '2026-02-01', agentDir: '/work',
    }));
    const ids = (mode: Parameters<typeof sortWorkspaceSessions>[1]) =>
      sortWorkspaceSessions([...rows].reverse(), mode).map(row => row.id);
    expect(ids('nameAsc').filter(id => +id < 4)).toEqual(['2', '3', '1', '0']);
    expect(ids('nameDesc').filter(id => +id >= 4)).toEqual(['4', '5', '6']);
    expect(ids('createdAsc')).toEqual(['0', '1', '2', '3', '4', '5', '6']);
    expect(ids('createdDesc')).toEqual(['6', '5', '4', '3', '2', '1', '0']);
    const prefix = 'x'.repeat(40);
    const pinned = [
      { ...rows[0], pinnedAt: '2026-02-02' }, { ...rows[1], pinnedAt: '2026-02-01' },
      { ...rows[2], title: prefix + 'b' }, { ...rows[3], title: prefix + 'a' },
    ];
    expect(sortWorkspaceSessions(pinned, 'nameAsc').map(row => row.id)).toEqual(['0', '1', '3', '2']);
    expect(sortWorkspaceSessions(pinned, 'createdDesc').map(row => row.id)).toEqual(['0', '1', '3', '2']);
  });

  it('applies session sort before pagination and restores the view after remount', () => {
    mocks.forcedRail = false;
    mocks.projects.push({ id: 'p', name: 'Work', path: '/work' });
    mocks.taskData.sessions = [6, 5, 4, 3, 2, 1].map(n => ({
      id: 's' + n, projectId: 'p', title: '项目' + n, createdAt: '', lastActiveAt: '2026-02-0' + n,
    }));
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1, preferredMode: 'expanded', expandedWorkspaceKeys: ['/work'], hasSeededDefaultExpansion: true,
    }));
    const titles = () => [...document.querySelectorAll('[data-global-sidebar-session-title]')].map(el => el.textContent);
    const first = renderSidebar();
    expect(titles()).toEqual(['项目6', '项目5', '项目4', '项目3', '项目2']);
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.workspaceViewOptions')) }));
    fireEvent.click(screen.getByRole('button', { name: '名称 A → Z' }));
    expect(titles()).toEqual(['项目1', '项目2', '项目3', '项目4', '项目5']);
    first.unmount();
    renderSidebar();
    expect(titles()[0]).toBe('项目1');
  });

  it('keeps pinned favorites first without leaking non-favorites into the favorites view', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push(
      { id: 'favorite-recent', agentDir: '/work/project-one', title: 'Favorite recent', createdAt: '', lastActiveAt: '2026-09-02T12:00:00.000Z', favorite: true },
      { id: 'favorite-pin-old', agentDir: '/work/project-one', title: 'Favorite pin old', createdAt: '', lastActiveAt: '2026-01-01T00:00:00.000Z', favorite: true, pinnedAt: '2026-09-02T08:00:00.000Z' },
      { id: 'favorite-pin-new', agentDir: '/work/project-one', title: 'Favorite pin new', createdAt: '', lastActiveAt: '2025-01-01T00:00:00.000Z', favorite: true, pinnedAt: '2026-09-02T09:00:00.000Z' },
      { id: 'non-favorite-pin', agentDir: '/work/project-one', title: 'Non favorite pin', createdAt: '', lastActiveAt: '2026-09-02T13:00:00.000Z', pinnedAt: '2026-09-02T10:00:00.000Z' },
    );
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      expandedWorkspaceKeys: ['/work/project-one'],
      hasSeededDefaultExpansion: true,
      showAutomationSessions: true,
      sessionView: 'favorites',
    }));
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));

    const titles = Array.from(document.querySelectorAll('[data-global-sidebar-session-title]'))
      .map((element) => element.textContent);
    expect(titles).toEqual(['Favorite pin new', 'Favorite pin old', 'Favorite recent']);
    expect(screen.queryByText('Non favorite pin')).not.toBeInTheDocument();
    expect(screen.getAllByRole('img', { name: String(i18n.t('launcher:rightRail.pinned')) })).toHaveLength(2);
  });

  it('separates the full Team AI disclosure from opening the main chat without a type tooltip', () => {
    mocks.forcedRail = false;
    mocks.projects.push({ id: 'Team', agentId: 'Team', name: 'Team', path: '/work/Team', purpose: 'team-ai' });
    mocks.config.agents = [{ id: 'Team', enabled: false, teamPrimary: true, primarySessionId: 'Team-session' }];
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1, preferredMode: 'expanded', expandedWorkspaceKeys: [], hasSeededDefaultExpansion: true,
    }));
    const onOpenPrimarySession = vi.fn();
    renderSidebar({ onOpenPrimarySession });
    const teamRow = screen.getByText('Team').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    const teamToggle = within(teamRow).getByRole('button', { expanded: false });
    const title = within(teamRow).getByText('Team');
    const primary = title.closest('button')!;
    expect(title).toHaveClass('pointer-events-none');
    expect(teamToggle).toHaveClass('h-full', 'w-12', 'transform-none!');
    expect(primary).toHaveClass('h-full', 'transform-none!');
    expect(teamToggle.nextElementSibling).toBe(primary);
    expect(teamToggle).toHaveAttribute('aria-description', 'Team AI');
    fireEvent.mouseEnter(teamToggle);
    expect(screen.queryByRole('tooltip', { name: 'Team AI' })).toBeNull();
    fireEvent.mouseLeave(teamToggle);
    const slot = teamToggle.querySelector('[data-global-sidebar-disclosure-slot]')!;
    const actions = teamRow.querySelectorAll('[data-global-sidebar-workspace-actions] button');
    expect(actions).toHaveLength(2);
    for (const surface of [slot, ...actions]) {
      expect(surface).toHaveClass('global-sidebar-action-button', 'global-sidebar-inline-action');
    }
    expect(primary).not.toHaveClass('global-sidebar-inline-action');
    const avatarLayer = slot.firstElementChild!;
    expect(avatarLayer).toHaveClass('group-hover/workspace:invisible', 'group-focus-visible/disclosure:invisible');
    expect(avatarLayer.querySelector('.global-sidebar-team-avatar')).toBeInTheDocument();
    const mark = avatarLayer.querySelector('.app-icon-team-ai');
    expect(mark).toHaveAttribute('aria-hidden', 'true');
    expect(mark).toHaveClass('pointer-events-none');

    fireEvent.click(teamToggle);
    act(() => vi.advanceTimersByTime(16));
    expect(teamToggle).toHaveAttribute('aria-expanded', 'true');
    expect(onOpenPrimarySession).not.toHaveBeenCalled();
    fireEvent.click(primary);
    expect(onOpenPrimarySession).toHaveBeenCalledWith(mocks.projects[0]);
    expect(teamToggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(teamToggle);
    act(() => vi.advanceTimersByTime(16));
    expect(teamToggle).toHaveAttribute('aria-expanded', 'false');
    expect(onOpenPrimarySession).toHaveBeenCalledOnce();
  });

  it('demands collapsed workspaces with a main chat and sorts their cards using unfiltered primary metadata', () => {
    mocks.forcedRail = false;
    const names = ['Team', 'Standard', 'Latest', 'Earlier', 'Empty'];
    mocks.projects = names.map(name => ({
      id: name, agentId: name, name, path: '/work/' + name, purpose: name === 'Team' ? 'team-ai' : undefined,
    }));
    mocks.config.agents = names.map(id => ({
      id, enabled: id !== 'Standard' && id !== 'Team', teamPrimary: id === 'Team', primarySessionId: id === 'Empty' ? undefined : id + '-session',
    }));
    mocks.taskData.sessions = [
      { id: 'Earlier-session', projectId: 'Earlier', title: 'Older conversation', createdAt: '2026-12-01', lastActiveAt: '2026-12-02' },
      { id: 'Latest-session', projectId: 'Latest', title: 'Old title', createdAt: '2026-12-01', lastActiveAt: '2026-12-03', cronTaskId: 'auto', lastTurnPreview: 'Newest reply' },
    ];
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1, preferredMode: 'expanded', expandedWorkspaceKeys: [], hasSeededDefaultExpansion: true,
      showAutomationSessions: false, sessionView: 'favorites',
    }));
    const onOpenPrimarySession = vi.fn();
    const onOpenWorkspace = vi.fn(async () => true);
    const { rerender } = renderSidebar({ onOpenPrimarySession, onOpenWorkspace });
    const titles = () => [...document.querySelectorAll('[data-global-sidebar-workspace-title]')].map(node => node.textContent);
    expect(titles().slice(0, 4)).toEqual(['Latest', 'Earlier', 'Team', 'Empty']);
    expect(document.querySelectorAll('[data-global-sidebar-workspace-row] .app-icon-team-ai')).toHaveLength(1);
    const groupOrder = [...screen.getByRole('tree').querySelectorAll('h3, [data-global-sidebar-workspace-title]')]
      .map(node => node.textContent);
    expect(groupOrder).toEqual(['Latest', 'Earlier', 'Team', 'Empty', '项目工作区', 'Standard']);
    const demand = vi.mocked(useGlobalSidebarTaskCenterData).mock.lastCall![0];
    expect([...demand].sort()).toEqual(['/work/Earlier', '/work/Empty', '/work/Latest', '/work/Team']);
    expect(screen.getByText('Older conversation')).toBeInTheDocument();
    const card = screen.getByText('Newest reply').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    fireEvent.click(screen.getByText('Newest reply'));
    expect(onOpenPrimarySession).toHaveBeenCalledWith(mocks.projects[2]);
    expect(card).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(within(card).getByRole('button', { name: String(i18n.t('app:globalSidebar.newChatHere')) }));
    expect(onOpenWorkspace).toHaveBeenCalledOnce();
    const disclosure = within(card).getByRole('button', { expanded: false });
    disclosure.focus();
    const slot = disclosure.querySelector('[data-global-sidebar-disclosure-slot]');
    expect(slot).toHaveAttribute('aria-hidden', 'true');
    expect(slot?.firstElementChild).toHaveClass('group-hover/workspace:invisible', 'group-focus-visible/disclosure:invisible');
    expect(slot?.lastElementChild).toHaveClass('invisible', 'group-hover/workspace:visible', 'group-focus-visible/disclosure:visible');
    fireEvent.click(disclosure);
    act(() => vi.advanceTimersByTime(16));
    expect(card).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(screen.getByText('主对话'));
    expect(onOpenPrimarySession).toHaveBeenCalledTimes(2);
    fireEvent.contextMenu(screen.getByText('主对话'));
    expect(screen.getByText(String(i18n.t('launcher:rightRail.viewStats')))).toBeInTheDocument();
    expect(screen.queryByText(String(i18n.t('launcher:rightRail.delete')))).toBeNull();
    // The same workspace's replacement pointer is empty. Its new createdAt
    // determines order and neither reply nor date can come from the retired id.
    mocks.config.agents = mocks.config.agents.map(agent => agent.id === 'Latest' ? { ...agent, primarySessionId: 'rotated' } : agent);
    mocks.taskData.sessions = [...mocks.taskData.sessions, {
      id: 'rotated', projectId: 'Latest', title: 'New Chat', createdAt: '2026-12-01', lastActiveAt: '2026-12-05',
    }];
    rerender(sidebar({ onOpenPrimarySession, onOpenWorkspace }));
    expect(titles().slice(0, 4)).toEqual(['Earlier', 'Latest', 'Team', 'Empty']);
    expect(screen.queryByText('Newest reply')).toBeNull();
    expect(within(card).getByText('开始主对话')).toBeInTheDocument();

    mocks.projects = mocks.projects.slice(2);
    rerender(sidebar({ onOpenPrimarySession, onOpenWorkspace }));
    expect(screen.queryByRole('heading', { name: '项目工作区' })).not.toBeInTheDocument();
  });

  it('keeps the current Agent or project selected while switching tabs with collapsed or filtered history', () => {
    mocks.forcedRail = false;
    mocks.projects = [
      { id: 'agent-a', name: 'Agent A', path: '/work/agent-a', agentId: 'agent-a' },
      { id: 'agent-b', name: 'Agent B', path: '/work/agent-b', agentId: 'agent-b' },
      { id: 'project', name: 'Project', path: '/work/project' },
    ];
    mocks.config.agents = [
      { id: 'agent-a', enabled: true, primarySessionId: 'primary-a' },
      { id: 'agent-b', enabled: true, primarySessionId: 'primary-b' },
    ];
    mocks.taskData.sessions = [
      { id: 'primary-b', projectId: 'agent-b', agentDir: '/work/old-b', title: 'Chat B', createdAt: '2026-12-01', lastActiveAt: '2026-12-02' },
      { id: 'ordinary', projectId: 'project', agentDir: '/work/project', title: 'History only', createdAt: '2026-12-01', lastActiveAt: '2026-12-02' },
    ];
    mocks.taskData.openSessionProjects.set('ordinary', 'project');
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1, preferredMode: 'expanded', expandedWorkspaceKeys: ['/work/project'],
      hasSeededDefaultExpansion: true, sessionView: 'favorites',
    }));
    const chat = (sessionId: string, agentDir: string): ChatTab => ({
      id: `${sessionId}-tab`, view: 'chat', title: 'Chat', agentDir, sessionId, sidecarConfigDisposition: 'adopt',
    });
    const launch = { ...launcherTab, launcherWorkspacePath: '/work/project' };
    const primaryA = chat('primary-a', '/work/agent-a');
    const primaryB = chat('primary-b', '/work/old-b');
    const ordinary = chat('ordinary', '/work/project');
    const settings: Tab = { id: 'settings', view: 'settings', title: 'Settings' };
    const tabs = [launch, primaryA, primaryB, ordinary, settings];
    const { rerender } = renderSidebar({ tabs, activeTab: launch });
    const selectedWorkspaces = () => Array.from(
      screen.getByRole('tree').querySelectorAll('[data-global-sidebar-workspace-row][aria-selected="true"] [data-global-sidebar-workspace-title]'),
      title => title.textContent,
    );

    expect(selectedWorkspaces()).toEqual(['Project']);
    rerender(sidebar({ tabs, activeTab: primaryA }));
    expect(selectedWorkspaces()).toEqual(['Agent A']);
    rerender(sidebar({ tabs, activeTab: primaryB }));
    expect(selectedWorkspaces()).toEqual(['Agent B']);
    const agentB = screen.getByText('Agent B').closest('[data-global-sidebar-workspace-row]')!;
    expect(agentB).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(within(agentB as HTMLElement).getByRole('button', { expanded: false }));
    act(() => vi.advanceTimersByTime(20));
    expect(screen.getByText('主对话').closest('[data-global-sidebar-session-row]')).toHaveAttribute('aria-current', 'page');
    expect(selectedWorkspaces()).toEqual(['Agent B']);

    rerender(sidebar({ tabs, activeTab: ordinary }));
    expect(selectedWorkspaces()).toEqual(['Project']);
    expect(screen.queryByText('History only')).not.toBeInTheDocument();
    expect(screen.getByText('主对话').closest('[data-global-sidebar-session-row]')).not.toHaveAttribute('aria-current');
    rerender(sidebar({ tabs, activeTab: settings }));
    expect(selectedWorkspaces()).toEqual([]);
  });

  it('uses exact open-Session ownership for a collapsed relocated project and its activity', () => {
    mocks.forcedRail = false;
    mocks.projects = [
      { id: 'owner', name: 'Moved project', path: '/work/current' },
      { id: 'replacement', name: 'Former directory', path: '/work/old' },
    ];
    mocks.taskData.sessions = [{
      id: 'restored-session', agentDir: '/work/old', title: 'Cached legacy Chat',
      createdAt: '2026-12-01', lastActiveAt: '2026-12-02',
    }];
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1, preferredMode: 'expanded', expandedWorkspaceKeys: [], hasSeededDefaultExpansion: true,
    }));
    const activeTab: ChatTab = {
      id: 'restored-tab', view: 'chat', title: 'Restored Chat', agentDir: '/work/old',
      sessionId: 'restored-session', sidecarConfigDisposition: 'adopt', isGenerating: true,
    };
    const view = renderSidebar({ tabs: [activeTab], activeTab });
    const moved = screen.getByText('Moved project').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    const former = screen.getByText('Former directory').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    expect(former).not.toHaveAttribute('aria-selected');
    expect(former?.querySelector('[data-tab-activity-indicator]')).toBeNull();

    mocks.taskData.openSessionProjects = new Map([['restored-session', 'owner']]);
    view.rerender(sidebar({ tabs: [{ ...activeTab }], activeTab: { ...activeTab } }));
    expect(moved).toHaveAttribute('aria-expanded', 'false');
    expect(moved).toHaveAttribute('aria-selected', 'true');
    expect(moved?.querySelector('[data-tab-activity-indicator]')).toHaveAttribute('data-tab-activity-indicator', 'generating');
    expect(former).not.toHaveAttribute('aria-selected');
    expect(screen.queryByText('Cached legacy Chat')).not.toBeInTheDocument();

    fireEvent.click(within(former).getByRole('button', { name: /Former directory/ }));
    act(() => vi.advanceTimersByTime(20));
    expect(screen.queryByText('Cached legacy Chat')).not.toBeInTheDocument();
    fireEvent.click(within(moved).getByRole('button', { name: /Moved project/ }));
    act(() => vi.advanceTimersByTime(20));
    const historyRow = screen.getByText('Cached legacy Chat').closest<HTMLElement>('[data-global-sidebar-session-row]');
    expect(moved.parentElement).toContainElement(historyRow);
    expect(historyRow).toHaveAttribute('aria-current', 'page');
  });

  it('marks a visible current main conversation while its history loads', () => {
    mocks.forcedRail = false;
    mocks.projects = [{ id: 'agent', agentId: 'agent', name: 'Agent', path: '/work/current' }];
    mocks.config.agents = [{ id: 'agent', enabled: true, primarySessionId: 'primary-session' }];
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1, preferredMode: 'expanded', expandedWorkspaceKeys: ['/work/current'], hasSeededDefaultExpansion: true,
    }));
    const activeTab: ChatTab = {
      id: 'primary-tab', view: 'chat', title: 'Primary Chat', agentDir: '/work/old',
      sessionId: 'primary-session', sidecarConfigDisposition: 'adopt',
    };
    mocks.taskData.workspaceSessionStates.set('/work/current', { isLoading: true, error: null });
    const view = renderSidebar({ tabs: [activeTab], activeTab });

    const row = screen.getByText('Agent').closest('[data-global-sidebar-workspace-row]');
    const statusSlot = row?.querySelector('[data-global-sidebar-workspace-activity]');
    expect(row).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: '主对话' }).closest('[data-global-sidebar-session-row]')).toHaveAttribute('aria-current', 'page');
    expect(statusSlot).toHaveClass('shrink-0');
    expect(statusSlot?.querySelector('[data-tab-activity-indicator]')).toBeNull();
    view.rerender(sidebar({ tabs: [{ ...activeTab, isGenerating: true }], activeTab }));
    expect(row?.querySelector('[data-global-sidebar-workspace-activity]')).toBe(statusSlot);
    expect(statusSlot?.querySelector('[data-tab-activity-indicator]')).toHaveAttribute('data-tab-activity-indicator', 'generating');
  });

  it('places only explicitly owned history under Projects with the same legacy directory', () => {
    mocks.forcedRail = false;
    mocks.projects = [
      { id: 'explicit-owner', name: 'Owner', path: 'D:\\Work' },
      { id: 'other-project', name: 'Other', path: 'd:/work/' },
    ];
    mocks.taskData.sessions = [
      { id: 'legacy', title: 'Unattributed legacy Chat', agentDir: 'd:/work', createdAt: '2026-12-01', lastActiveAt: '2026-12-02' },
      { id: 'explicit', title: 'Bound Chat', agentDir: 'd:/work', projectId: 'explicit-owner', createdAt: '2026-12-01', lastActiveAt: '2026-12-02' },
    ];
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1, preferredMode: 'expanded', expandedWorkspaceKeys: ['d:/work'], hasSeededDefaultExpansion: true,
    }));
    const activeTab: ChatTab = {
      id: 'legacy-chat', view: 'chat', title: 'Legacy Chat', agentDir: 'd:/work',
      sessionId: 'legacy', sidecarConfigDisposition: 'adopt', isGenerating: true,
    };
    mocks.taskData.openSessionProjects.set('legacy', null);
    const view = renderSidebar({ tabs: [activeTab], activeTab });
    expect(screen.queryByText('Unattributed legacy Chat')).not.toBeInTheDocument();
    expect(document.querySelector('[data-global-sidebar-workspace-row][aria-selected]')).toBeNull();
    expect(document.querySelector('[data-tab-activity-indicator]')).toBeNull();

    const boundTab = { ...activeTab, id: 'bound-chat', sessionId: 'explicit' };
    mocks.taskData.openSessionProjects = new Map([['explicit', 'explicit-owner']]);
    view.rerender(sidebar({ tabs: [boundTab], activeTab: boundTab }));
    const owner = screen.getByText('Owner').closest('[data-global-sidebar-workspace-row]');
    const bound = screen.getByText('Bound Chat').closest<HTMLElement>('[data-global-sidebar-session-row]');
    expect(owner).toHaveAttribute('aria-selected', 'true');
    expect(owner?.parentElement).toContainElement(bound);
    expect(bound).toHaveAttribute('aria-current', 'page');
  });

  it('cleans Markdown only in the primary conversation preview', () => {
    mocks.forcedRail = false;
    mocks.projects = [{ id: 'a', agentId: 'a', name: 'Mino', path: '/work/a' }];
    mocks.config.agents = [{ id: 'a', enabled: true, primarySessionId: 'primary' }];
    const session = { id: 'primary', projectId: 'a', title: 'New Chat', lastTurnPreview: '当前模型是 **GPT-6**', createdAt: '2026-12-01', lastActiveAt: '2026-12-02' };
    mocks.taskData.sessions = [session];
    renderSidebar();
    expect(screen.getByText('当前模型是 GPT-6')).toBeInTheDocument();
    expect(session.lastTurnPreview).toBe('当前模型是 **GPT-6**');
  });

  it('restores the retired main conversation to ordinary history and its deletion menu', () => {
    mocks.forcedRail = false;
    mocks.projects = [{ id: 'a', agentId: 'a', name: 'Mino', path: '/work/a' }];
    mocks.config.agents = [{ id: 'a', enabled: true, primarySessionId: 'initial' }];
    mocks.taskData.sessions = [
      { id: 'initial', projectId: 'a', title: 'First conversation', titleSource: 'user', lastTurnPreview: 'First response', createdAt: '2026-12-01', lastActiveAt: '2026-12-02' },
      { id: 'other', projectId: 'a', title: 'Other conversation', createdAt: '2026-12-02', lastActiveAt: '2026-12-03', pinnedAt: '2026-12-04' },
    ];
    const { rerender } = renderSidebar();
    const card = screen.getByText('Mino').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    fireEvent.click(within(card).getByRole('button', { expanded: false }));
    act(() => vi.advanceTimersByTime(16));
    const titles = () => [...document.querySelectorAll('[data-global-sidebar-session-title]')].map(node => node.textContent);
    expect(titles()).toEqual(['First conversation', 'Other conversation']);
    mocks.config.agents = [{ id: 'a', enabled: true, primarySessionId: 'replacement' }];
    mocks.taskData.sessions = [...mocks.taskData.sessions, { id: 'replacement', projectId: 'a', title: 'New Chat', createdAt: '2026-12-06' }];
    rerender(sidebar());
    expect(titles()).toEqual(['主对话', 'Other conversation', 'First conversation']);
    fireEvent.contextMenu(screen.getByText('First conversation'));
    expect(screen.getByText(String(i18n.t('launcher:rightRail.delete')))).toBeInTheDocument();
  });

  it('keeps an actionable first row before the primary has been created or while its metadata is loading', () => {
    mocks.forcedRail = false;
    mocks.projects = [{ id: 'a', agentId: 'a', name: 'Mino', path: '/work/a' }];
    mocks.config.agents = [{ id: 'a', enabled: true }];
    mocks.taskData.workspaceSessionStates.set('/work/a', { isLoading: true, error: null });
    const onOpenPrimarySession = vi.fn();
    renderSidebar({ onOpenPrimarySession });
    const card = screen.getByText('Mino').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    fireEvent.click(within(card).getByRole('button', { expanded: false }));
    act(() => vi.advanceTimersByTime(16));
    const main = screen.getByRole('button', { name: '主对话' });
    expect(card.nextElementSibling?.querySelector('button')).toBe(main);
    expect(card.querySelector('time')).toBeNull();
    fireEvent.click(main);
    expect(onOpenPrimarySession).toHaveBeenCalledWith(mocks.projects[0]);
  });

  it('persists a sidebar pin intent and publishes the canonical Session response', async () => {
    const current = {
      id: 'session-pin',
      agentDir: '/work/project-one',
      title: 'Pin me',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    };
    const updated = { ...current, pinnedAt: '2026-09-02T08:00:00.000Z' };
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push(current);
    mocks.updateSession.mockResolvedValue(updated);
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      expandedWorkspaceKeys: ['/work/project-one'],
      hasSeededDefaultExpansion: true,
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));

    const row = screen.getByText('Pin me').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.pin')) }));

    await vi.waitFor(() => expect(mocks.updateSession).toHaveBeenCalledWith('session-pin', { pinned: true }));
    expect(mocks.taskData.actions.beginSessionMetadataMutation).toHaveBeenCalledWith('session-pin');
    expect(mocks.taskData.actions.applySessionMetadata).toHaveBeenCalledWith(updated, 1);
  });

  it('keeps truncated Session titles free of extra hover information', () => {
    const title = 'A very long historical conversation title that cannot fit in the sidebar';
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: 'session-1',
      agentDir: '/work/project-one',
      title,
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      expandedWorkspaceKeys: ['/work/project-one'],
      hasSeededDefaultExpansion: true,
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));

    const trigger = document.querySelector<HTMLElement>('[data-global-sidebar-session-title]')!;
    expect(trigger).not.toHaveTextContent(title);
    expect(trigger.textContent).toMatch(/\.\.\.$/);
    Object.defineProperty(trigger, 'clientWidth', { configurable: true, value: 360 });
    Object.defineProperty(trigger, 'scrollWidth', { configurable: true, value: 200 });
    fireEvent.pointerEnter(trigger);
    act(() => vi.advanceTimersByTime(999));
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(trigger).not.toHaveAttribute('title');
  });

  it('routes sidebar Session deletion through the App-owned lifecycle capability', async () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: 'deletable-session',
      agentDir: '/work/project-one',
      title: 'Deletable session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      expandedWorkspaceKeys: ['/work/project-one'],
      hasSeededDefaultExpansion: true,
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));

    const row = screen.getByText('Deletable session').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    fireEvent.click(within(row).getByRole('button', { name: String(i18n.t('launcher:rightRail.more')) }));
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.delete')) }));

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '删除' }));
      await Promise.resolve();
    });

    expect(mocks.deleteSession).toHaveBeenCalledWith('deletable-session');
    expect(mocks.toast.success).toHaveBeenCalledWith(String(i18n.t('launcher:rightRail.deleted')));
  });

  it('lets the Rust authority decide protected sidebar deletion and explains its refusal', async () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: 'protected-session',
      agentDir: '/work/project-one',
      title: 'Protected session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    mocks.taskData.deleteProtectedSessionIds.add('protected-session');
    mocks.deleteSession.mockResolvedValue({ deleted: false, reason: 'in-use' });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      expandedWorkspaceKeys: ['/work/project-one'],
      hasSeededDefaultExpansion: true,
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));

    const row = screen.getByText('Protected session').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    fireEvent.click(within(row).getByRole('button', { name: String(i18n.t('launcher:rightRail.more')) }));
    const deleteButton = screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.delete')) });
    expect(deleteButton).not.toBeDisabled();
    fireEvent.click(deleteButton);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '删除' }));
      await Promise.resolve();
    });

    expect(mocks.deleteSession).toHaveBeenCalledWith('protected-session');
    expect(mocks.toast.warning).toHaveBeenCalledWith(String(i18n.t('launcher:rightRail.deleteBlockedByOwner')));
  });

  it('copies the Session ID from the Session resource menu', async () => {
    const sessionId = '642ea003-5219-4af7-a812-a9812d6e79de';
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: sessionId,
      agentDir: '/work/project-one',
      title: 'Copyable session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      expandedWorkspaceKeys: ['/work/project-one'],
      hasSeededDefaultExpansion: true,
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));

    const sessionRow = screen.getByText('Copyable session').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    fireEvent.click(within(sessionRow).getByRole('button', { name: String(i18n.t('launcher:rightRail.more')) }));
    const copyButton = screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.copySessionId')) });
    const menu = copyButton.closest<HTMLElement>('.global-sidebar-nested-layer')!;
    const menuButtons = within(menu).getAllByRole('button');
    expect(menuButtons[0]).toBe(copyButton);
    expect(menuButtons[1]).toHaveAccessibleName(String(i18n.t('launcher:rightRail.rename')));

    await act(async () => {
      fireEvent.click(copyButton);
      await Promise.resolve();
    });

    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(`SessionID: ${sessionId}`);
    expect(mocks.toast.success).toHaveBeenCalledWith(String(i18n.t('launcher:rightRail.copySessionIdSuccess')));
  });

  it('shows the full AgentNet label on hover and focus only when expanded text is clipped', async () => {
    mocks.forcedRail = false;
    await i18n.changeLanguage('en-US');
    const name = 'AgentNet Multi-Device Network';
    renderSidebar({ onOpenAgentNetwork: vi.fn() });
    const button = screen.getByRole('button', { name });
    const label = within(button).getByText(name);
    Object.defineProperty(label, 'clientWidth', { configurable: true, value: 200 });
    Object.defineProperty(label, 'scrollWidth', { configurable: true, value: 198 });
    fireEvent.mouseEnter(button);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    fireEvent.mouseLeave(button);

    Object.defineProperty(label, 'scrollWidth', { configurable: true, value: 240 });
    fireEvent.mouseEnter(button);
    expect(screen.getByRole('tooltip')).toHaveTextContent(name);
    fireEvent.mouseLeave(button);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    fireEvent.focus(button);
    expect(screen.getByRole('tooltip')).toHaveTextContent(name);
    fireEvent.click(button);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('reserves tooltips for non-workspace rail actions', () => {
    renderSidebar();

    expect(screen.queryByRole('tooltip', { name: 'Agent 工作区' })).not.toBeInTheDocument();
    const taskButton = screen.getByRole('button', { name: '自动化任务' });
    fireEvent.mouseEnter(taskButton.parentElement!);
    const taskTip = screen.getByRole('tooltip', { name: '自动化任务' });
    expect(taskTip).toHaveClass('bg-[var(--button-dark-bg)]/90');
    expect(taskTip).not.toHaveClass('delay-500', 'transition-opacity');

    fireEvent.mouseLeave(taskButton.parentElement!);
    fireEvent.click(screen.getByRole('button', { name: '小助理' }));
    expect(screen.queryByRole('tooltip', { name: '小助理' })).not.toBeInTheDocument();
  });

  it('keeps task creation separate from task navigation and removes its focus target in rail mode', () => {
    mocks.forcedRail = false;
    window.localStorage.setItem(
      GLOBAL_SIDEBAR_PREFERENCE_KEY,
      JSON.stringify({
        version: 1,
        preferredMode: 'expanded',
        expandedWorkspaceKeys: [],
        hasSeededDefaultExpansion: true,
        showAutomationSessions: true,
        sessionView: 'all',
      }),
    );
    const onOpenTaskCenter = vi.fn();
    const onCreateTask = vi.fn();
    renderSidebar({ onOpenTaskCenter, onCreateTask });
    const createButton = screen.getByRole('button', { name: '创建任务' });
    expect(createButton).toHaveClass('global-sidebar-inline-action', 'global-sidebar-action-button');
    const tooltipAnchor = createButton.parentElement;
    const rowOverlay = tooltipAnchor?.parentElement;
    expect(tooltipAnchor).toHaveClass('relative', 'inline-flex');
    expect(tooltipAnchor).not.toHaveClass('absolute');
    expect(rowOverlay).toHaveClass('absolute', 'right-1', 'inset-y-0', 'pointer-events-none');
    expect(rowOverlay?.parentElement).toHaveClass('group/task-create', 'relative');
    fireEvent.click(createButton);
    expect(onCreateTask).toHaveBeenCalledOnce();
    expect(onOpenTaskCenter).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.collapse')) }));
    expect(screen.queryByLabelText('创建任务')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '自动化任务' }));
    expect(onOpenTaskCenter).toHaveBeenCalledOnce();
    expect(onCreateTask).toHaveBeenCalledOnce();
  });

  it('keeps task attention visible on the forced rail without a create shortcut', () => {
    const attention = vi.spyOn(taskAttention, 'useTaskAttention').mockReturnValue({ count: 2, scheduled: new Set() });
    try {
      renderSidebar();
      expect(screen.queryByLabelText('创建任务')).toBeNull();
      expect(screen.getByLabelText('2 个任务待恢复')).not.toHaveClass('group-hover/task-create:opacity-0');
    } finally {
      attention.mockRestore();
    }
  });

  it.each([false, true])('shows the custom overflow task shortcut only while expanded (rail=%s)', async rail => {
    vi.useRealTimers();
    mocks.forcedRail = rail;
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1, preferredMode: 'expanded', hasSeededDefaultExpansion: true, navOrder: ['more', 'tasks'],
    }));
    const onCreateTask = vi.fn();
    renderSidebar({ onCreateTask });
    fireEvent.click(screen.getByRole('button', { name: '更多' }));
    expect(await screen.findByRole('menuitem', { name: '自动化任务' })).toBeInTheDocument();
    const create = screen.queryByRole('menuitem', { name: '创建任务' });
    if (rail) {
      expect(create).toBeNull();
    } else {
      expect(create).toHaveClass('global-sidebar-inline-action');
      fireEvent.click(create!);
      expect(onCreateTask).toHaveBeenCalledOnce();
    }
  });

  it('keeps the workspace surface open when Session navigation is rejected', async () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: 'rejected-session',
      agentDir: '/work/project-one',
      title: 'Rejected session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      expandedWorkspaceKeys: ['/work/project-one'],
      hasSeededDefaultExpansion: true,
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    const onOpenSession = vi.fn(async () => false);
    renderSidebar({ onOpenSession });
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Rejected session/ }));
    });

    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('region', { name: 'Agent 工作区' })).toBeInTheDocument();
  });

  it('keeps the workspace surface open when Session navigation throws', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: 'failed-session',
      agentDir: '/work/project-one',
      title: 'Failed session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      expandedWorkspaceKeys: ['/work/project-one'],
      hasSeededDefaultExpansion: true,
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    const onOpenSession = vi.fn(async () => {
      throw new Error('navigation failed');
    });
    renderSidebar({ onOpenSession });
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Failed session/ }));
    });

    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('region', { name: 'Agent 工作区' })).toBeInTheDocument();
    expect(errorSpy).toHaveBeenCalledWith(
      '[GlobalSidebar] Failed to open Session:',
      expect.any(Error),
    );
    errorSpy.mockRestore();
  });

  it('closes the workspace surface when the authoritative active Tab changes', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    const view = renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));
    expect(screen.getByRole('region', { name: 'Agent 工作区' })).toBeInTheDocument();

    const refreshed = { ...launcherTab, title: 'Updated title' };
    view.rerender(sidebar({ tabs: [refreshed], activeTab: refreshed }));
    expect(screen.getByRole('region', { name: 'Agent 工作区' })).toBeInTheDocument();

    const activeSessionTab: Tab = {
      id: 'active-session-tab',
      agentDir: '/work/project-one',
      sessionId: 'active-session',
      view: 'chat',
      title: 'Active Session',
      sidecarConfigDisposition: 'adopt',
    };
    view.rerender(sidebar({
      tabs: [launcherTab, activeSessionTab],
      activeTab: activeSessionTab,
    }));

    expect(screen.queryByRole('region', { name: 'Agent 工作区' })).not.toBeInTheDocument();
  });

  it('does not let an old Session completion close a newly reopened flyout', async () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: 'slow-session',
      agentDir: '/work/project-one',
      title: 'Slow session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      expandedWorkspaceKeys: ['/work/project-one'],
      hasSeededDefaultExpansion: true,
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    let resolveOpen!: (opened: boolean) => void;
    const onOpenSession = vi.fn(() => new Promise<boolean>((resolve) => {
      resolveOpen = resolve;
    }));
    const view = renderSidebar({ onOpenSession });
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));
    fireEvent.click(screen.getByRole('button', { name: /Slow session/ }));

    const activeSessionTab: Tab = {
      id: 'slow-session-tab',
      agentDir: '/work/project-one',
      sessionId: 'slow-session',
      view: 'chat',
      title: 'Slow session',
      sidecarConfigDisposition: 'pending',
    };
    view.rerender(sidebar({
      tabs: [launcherTab, activeSessionTab],
      activeTab: activeSessionTab,
      onOpenSession,
    }));
    expect(screen.queryByRole('region', { name: 'Agent 工作区' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));
    expect(screen.getByRole('region', { name: 'Agent 工作区' })).toBeInTheDocument();

    await act(async () => {
      resolveOpen(true);
      await Promise.resolve();
    });

    expect(screen.getByRole('region', { name: 'Agent 工作区' })).toBeInTheDocument();
  });

  it('does not let an old workspace completion close a newly reopened flyout', async () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    let resolveOpen!: (opened: boolean) => void;
    const onOpenWorkspace = vi.fn(() => new Promise<boolean>((resolve) => {
      resolveOpen = resolve;
    }));
    const view = renderSidebar({ onOpenWorkspace });
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.newChatHere')) }));

    const pendingWorkspaceTab: Tab = {
      id: 'pending-workspace-tab',
      agentDir: '/work/project-one',
      sessionId: null,
      view: 'chat',
      title: 'Project one',
      sidecarConfigDisposition: 'pending',
    };
    view.rerender(sidebar({
      tabs: [launcherTab, pendingWorkspaceTab],
      activeTab: pendingWorkspaceTab,
      onOpenWorkspace,
    }));
    expect(screen.queryByRole('region', { name: 'Agent 工作区' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));
    expect(screen.getByRole('region', { name: 'Agent 工作区' })).toBeInTheDocument();

    await act(async () => {
      resolveOpen(true);
      await Promise.resolve();
    });

    expect(screen.getByRole('region', { name: 'Agent 工作区' })).toBeInTheDocument();
  });

  it('keeps toggle, search and notification mounted across manual modes and replaces the rail website entry', () => {
    mocks.forcedRail = false;
    mocks.isTauri = true;
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      expandedWorkspaceKeys: [],
      hasSeededDefaultExpansion: true,
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    const first = renderSidebar();
    const navigation = screen.getByRole('complementary', { name: String(i18n.t('app:globalSidebar.navigation')) });
    expect(navigation).toHaveAttribute('data-global-sidebar-mode', 'rail');
    expect(navigation).not.toHaveAttribute('data-global-sidebar-motion');
    expect(navigation).toHaveAttribute('data-global-sidebar-tabbar-toggle', 'true');
    expect(navigation).toHaveClass('[--global-sidebar-surface:var(--global-sidebar-bg)]');
    expect(navigation).not.toHaveClass('bg-[var(--global-sidebar-bg)]');
    expect(navigation).not.toHaveClass('bg-[var(--paper)]', 'bg-[var(--paper-elevated)]', 'border-r');
    expect(navigation).not.toHaveClass('border-[var(--line)]');
    const brandIcon = navigation.querySelector('[data-global-sidebar-brand-icon]');
    const brandLink = navigation.querySelector('[data-global-sidebar-brand-link]');
    const brandName = navigation.querySelector('[data-global-sidebar-brand-name]');
    const brandRow = navigation.querySelector('[data-global-sidebar-brand-row]');
    const search = screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.search')) });
    const notification = screen.getByRole('button', { name: String(i18n.t('app:notificationCenter.bell')) });
    const primaryNav = navigation.querySelector('[data-global-sidebar-primary-nav]');
    const workspaceRail = navigation.querySelector('[data-global-sidebar-workspace-rail]');
    const footerActions = navigation.querySelector('[data-global-sidebar-footer-actions]');
    expect(brandIcon).not.toBeNull();
    expect(brandLink).toHaveClass('w-10', 'overflow-hidden');
    expect(brandLink).toHaveAttribute('inert');
    expect(brandLink).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByRole('button', { name: String(i18n.t('app:globalSidebar.openWebsite')) })).not.toBeInTheDocument();
    expect(brandRow).toContainElement(search);
    expect(primaryNav).not.toContainElement(search);
    expect(brandName).toHaveAttribute('aria-hidden', 'true');
    expect(brandRow).toHaveClass('global-sidebar-brand-row');
    expect(primaryNav).toHaveClass('global-sidebar-rail-stack');
    expect(primaryNav).not.toHaveClass('items-center', 'px-2', 'border-t', 'space-y-1');
    expect(workspaceRail).toHaveClass('global-sidebar-rail-stack');
    expect(workspaceRail).not.toHaveClass('items-center', 'px-2', 'border-t', 'border-[var(--line-subtle)]');
    expect(footerActions).toHaveClass('global-sidebar-rail-stack');
    expect(footerActions).not.toHaveClass('items-center', 'px-2', 'space-y-1', 'border-t', 'border-[var(--line-subtle)]');
    const expand = screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.expand')) });
    expect(expand).toHaveAttribute('data-global-sidebar-toggle');
    expect(expand).not.toHaveAttribute('title');
    const toggleSlot = expand.closest('.absolute');
    expect(toggleSlot).toHaveClass('left-[var(--global-sidebar-toggle-left)]');
    expect(expand.querySelector('[data-global-sidebar-toggle-icon]')).toHaveClass('app-icon-sidebar');
    fireEvent.mouseEnter(expand.parentElement!);
    expect(screen.getByRole('tooltip', { name: String(i18n.t('app:globalSidebar.expand')) }))
      .toHaveClass('bg-[var(--button-dark-bg)]/90');
    fireEvent.click(expand);
    const collapse = screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.collapse')) });
    expect(collapse).toBe(expand);
    expect(collapse.closest('.absolute')).toBe(toggleSlot);
    expect(collapse.querySelector('[data-global-sidebar-toggle-icon]')).toHaveClass('app-icon-sidebar');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    fireEvent.mouseLeave(collapse.parentElement!);
    fireEvent.mouseEnter(collapse.parentElement!);
    expect(screen.getByRole('tooltip', { name: String(i18n.t('app:globalSidebar.collapse')) }))
      .not.toHaveClass('delay-500', 'transition-opacity');
    expect(navigation).toHaveAttribute('data-global-sidebar-mode', 'expanded');
    expect(navigation).toHaveAttribute('data-global-sidebar-motion', 'expand');
    expect(navigation).toHaveAttribute('data-global-sidebar-tabbar-toggle', 'false');
    expect(navigation.querySelector('[data-global-sidebar-brand-icon]')).toBe(brandIcon);
    expect(navigation.querySelector('[data-global-sidebar-brand-link]')).toBe(brandLink);
    expect(brandLink).not.toHaveClass('w-10', 'overflow-hidden');
    expect(brandLink).not.toHaveAttribute('inert');
    expect(brandLink).toHaveAttribute('aria-hidden', 'false');
    expect(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.search')) })).toBe(search);
    expect(screen.getByRole('button', { name: String(i18n.t('app:notificationCenter.bell')) })).toBe(notification);
    expect(navigation.querySelector('[data-global-sidebar-brand-row]')).toBe(brandRow);
    expect(navigation.querySelector('[data-global-sidebar-primary-nav]')).not.toHaveClass('global-sidebar-rail-stack');
    expect(navigation.querySelector('[data-global-sidebar-workspace-rail]')).not.toBeInTheDocument();
    expect(navigation.querySelector('[data-global-sidebar-workspace-region]')).not.toHaveClass('border-t', 'border-[var(--line-subtle)]');
    expect(navigation.querySelector('[data-global-sidebar-footer-actions]')).not.toHaveClass('global-sidebar-rail-stack');
    expect(brandName?.querySelector('[data-myagents-logotype]')).toHaveAccessibleName('MyAgents');
    expect(brandName).toHaveClass('theme-product-wordmark', 'text-sm', 'font-medium');
    expect(brandName).not.toHaveClass('font-semibold', 'tracking-wide', 'theme-launcher-hero-title');
    expect(brandName).toHaveAttribute('aria-hidden', 'false');

    fireEvent.click(collapse);
    expect(navigation).toHaveAttribute('data-global-sidebar-mode', 'rail');
    expect(navigation).toHaveAttribute('data-global-sidebar-motion', 'collapse');
    expect(brandLink).toHaveAttribute('inert');
    expect(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.search')) })).toBe(search);
    expect(screen.getByRole('button', { name: String(i18n.t('app:notificationCenter.bell')) })).toBe(notification);
    expect(navigation.querySelector('[data-global-sidebar-workspace-region]'))
      .toHaveAttribute('aria-hidden', 'true');
    expect(navigation.querySelector('[data-global-sidebar-workspace-rail]')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.expand')) }));
    expect(navigation).toHaveAttribute('data-global-sidebar-mode', 'expanded');
    expect(navigation).toHaveAttribute('data-global-sidebar-motion', 'expand');
    act(() => { vi.advanceTimersByTime(200); });
    expect(navigation.querySelector('[data-global-sidebar-workspace-region]')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.collapse')) }));
    act(() => { vi.advanceTimersByTime(200); });
    expect(navigation.querySelector('[data-global-sidebar-workspace-region]')).not.toBeInTheDocument();
    first.unmount();

    mocks.forcedRail = true;
    renderSidebar();
    expect(screen.queryByRole('button', { name: String(i18n.t('app:globalSidebar.expand')) })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: String(i18n.t('app:globalSidebar.openWebsite')) })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.search')) })).toBeInTheDocument();
    expect(screen.getByRole('complementary', { name: String(i18n.t('app:globalSidebar.navigation')) }))
      .toHaveAttribute('data-global-sidebar-toggle-visible', 'false');
  });

  it('keeps compact geometry and stable workspace weight across selection and menus', () => {
    mocks.forcedRail = false;
    mocks.projects.push(
      { id: 'project-1', name: 'Project one', path: '/work/project-one' },
      { id: 'project-2', name: 'Project two', path: '/work/project-two' },
    );
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      expandedWorkspaceKeys: [],
      hasSeededDefaultExpansion: true,
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar({ activeTab: { ...launcherTab, launcherWorkspacePath: '/work/project-one' } });

    for (const label of [
      i18n.t('app:globalSidebar.newChat'),
      i18n.t('app:globalSidebar.tasks'),
      i18n.t('app:globalSidebar.more'),
      i18n.t('app:globalSidebar.capabilities'),
      i18n.t('app:globalSidebar.helper'),
      i18n.t('app:globalSidebar.settings'),
    ]) {
      const action = screen.getAllByRole('button', { name: String(label) }).find(button => button.hasAttribute('data-global-sidebar-nav-button'))!;
      expect(action).toHaveClass('h-8');
      expect(action).not.toHaveClass('h-9', 'h-10');
    }

    const activeRow = screen.getByText('Project one').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    const inactiveRow = screen.getByText('Project two').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    const activeTitle = activeRow.querySelector('[data-global-sidebar-workspace-title]');
    const inactiveTitle = inactiveRow.querySelector('[data-global-sidebar-workspace-title]');
    // Navigation, workspace and session rows share one 32px rhythm.
    expect(activeRow).toHaveClass('h-8');
    expect(inactiveRow).toHaveClass('h-8');
    expect(activeTitle).toHaveClass('font-medium');
    expect(inactiveTitle).toHaveClass('font-medium');
    expect(inactiveTitle?.className).not.toContain('group-hover/workspace:font-medium');
    expect(inactiveTitle?.className).not.toContain('group-focus-within/workspace:font-medium');
    const notificationButton = screen.getByRole('button', {
      name: String(i18n.t('app:notificationCenter.bell')),
    });
    const helperButton = screen.getByRole('button', {
      name: String(i18n.t('app:globalSidebar.helper')),
    });
    expect(notificationButton.querySelector('.global-sidebar-nav-label')).not.toBeInTheDocument();
    expect(helperButton.querySelector('.global-sidebar-nav-label')).toBeInTheDocument();
    const workspaceFade = document.querySelector<HTMLElement>('[data-global-sidebar-workspace-fade]');
    expect(workspaceFade).toHaveClass('pointer-events-none', 'absolute', 'inset-x-0', 'bottom-0', 'h-6');
    expect(workspaceFade?.style.background).toContain('linear-gradient(to bottom');
    expect(workspaceFade?.style.background).toContain('var(--global-sidebar-bg-a0)');
    expect(workspaceFade?.style.background).toContain('var(--global-sidebar-bg)');
    expect(document.querySelector('[role="tree"]')).toHaveClass('pt-2', 'pb-6');
    const workspaceFadeTop = document.querySelector<HTMLElement>('[data-global-sidebar-workspace-fade-top]');
    expect(workspaceFadeTop).toHaveClass('pointer-events-none', 'absolute', 'inset-x-0', 'top-8', 'h-2');
    expect(workspaceFadeTop?.style.background).toContain('linear-gradient(to bottom');
    expect(workspaceFadeTop?.style.background).toContain('var(--global-sidebar-bg)');
    expect(workspaceFadeTop?.style.background).toContain('var(--global-sidebar-bg-a0)');
    // The top fade must consume the header row's former bottom slack: the
    // header shrinks from h-12 to h-8 so the scroller edge (and the fade)
    // occupy the exact pixels that used to be solid spacing below the
    // section title, instead of stacking a fade below an unchanged gap.
    const workspaceSectionHeader = screen.getByText(String(i18n.t('app:globalSidebar.workspaceSection'))).closest('div');
    expect(workspaceSectionHeader).toHaveClass('h-8', 'pl-6', 'pr-[var(--global-sidebar-action-inset)]');
    // The fade must consume the spacing directly above the notification entry:
    // the expanded footer drops its top padding so the scroller edge (and the
    // fade) reach the notification button, instead of stacking an extra
    // gradient band on top of an unchanged gap.
    const footerActions = document.querySelector<HTMLElement>('[data-global-sidebar-footer-actions]');
    expect(footerActions).toHaveClass('pt-0', 'pb-2');
    const workspaceToggle = within(inactiveRow).getAllByRole('button')[0];
    const workspaceActions = inactiveRow.querySelector<HTMLElement>('[data-global-sidebar-workspace-actions]');
    expect(inactiveRow).toHaveClass('relative');
    expect(workspaceToggle).toHaveClass('flex-1');
    expect(workspaceActions).toHaveClass('pointer-events-none', 'absolute', 'inset-y-0', 'right-0', 'gap-1');
    expect(workspaceActions).not.toHaveClass('shrink-0');
    expect(workspaceActions).toHaveClass('global-sidebar-workspace-actions');

    fireEvent.click(within(inactiveRow).getByRole('button', { name: String(i18n.t('launcher:workspaceCard.more')) }));
    expect(inactiveTitle).toHaveClass('font-medium');
    expect(inactiveTitle).not.toHaveClass('font-normal');
    expect(inactiveRow).toHaveAttribute('data-menu-open', 'true');
    expect(inactiveRow).not.toHaveAttribute('aria-selected');
    expect(activeRow).toHaveAttribute('aria-selected', 'true');
  });

  it('animates workspace branches in the expanded sidebar and cancels a pending collapse when reopened', () => {
    mocks.forcedRail = false;
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: 'session-1',
      agentDir: '/work/project-one',
      title: 'Animated session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      expandedWorkspaceKeys: [],
      hasSeededDefaultExpansion: true,
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar();

    const workspaceRow = screen.getByText('Project one').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    const workspaceToggle = within(workspaceRow).getAllByRole('button')[0];
    const branch = workspaceRow.nextElementSibling as HTMLElement;
    const disclosureSlot = workspaceToggle.querySelector('[data-global-sidebar-disclosure-slot]');
    const workspaceChevron = workspaceToggle.querySelector('[data-global-sidebar-disclosure-chevron]');
    expect(branch).toHaveAttribute('data-global-sidebar-workspace-branch');
    expect(branch).toHaveAttribute('data-state', 'closed');
    // Avatar and chevron share one 16px slot on the sidebar icon axis; the
    // chevron only appears on row hover or keyboard focus.
    expect(workspaceToggle).toHaveClass('pl-4', 'pr-2', 'text-sm');
    expect(workspaceToggle.querySelector('[data-global-sidebar-workspace-title]')).toHaveClass('ml-3');
    expect(disclosureSlot).toHaveClass('h-4', 'w-4');
    expect(disclosureSlot?.firstElementChild).toHaveClass('group-hover/workspace:invisible');
    expect(workspaceChevron).toHaveClass('absolute', 'invisible', 'group-hover/workspace:visible', 'transition-transform');
    expect(workspaceChevron).not.toHaveClass('rotate-90');
    expect(screen.queryByText('Animated session')).not.toBeInTheDocument();

    fireEvent.click(workspaceToggle);
    act(() => vi.advanceTimersByTime(16));
    expect(branch).toHaveAttribute('data-state', 'open');
    expect(branch).toHaveClass('grid-rows-[1fr]', 'duration-200', 'motion-reduce:transition-none');
    expect(workspaceChevron).toHaveClass('rotate-90');
    expect(branch.querySelector('.ml-6')).toHaveClass('border-l', 'pl-1.5');
    expect(screen.getByText('Animated session')).toHaveClass('global-sidebar-session-title');

    fireEvent.click(workspaceToggle);
    expect(branch).toHaveAttribute('data-state', 'closed');
    expect(screen.getByText('Animated session')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(100));
    fireEvent.click(workspaceToggle);
    act(() => vi.advanceTimersByTime(200));

    expect(branch).toHaveAttribute('data-state', 'open');
    expect(screen.getByText('Animated session')).toBeInTheDocument();
  });

  it('opens the global search overlay with one stable lazy-loaded shell', async () => {
    mocks.isTauri = true;
    const { container } = renderSidebar();

    const search = screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.search')) });
    expect(container.querySelector('[data-global-sidebar-brand-row]')).toContainElement(search);
    expect(container.querySelector('[data-global-sidebar-primary-nav]')).not.toContainElement(search);
    fireEvent.click(search);
    expect(search).toHaveAttribute('aria-expanded', 'true');
    const coldPanel = document.querySelector('[data-history-search-overlay-panel]');
    expect(coldPanel).toBeInTheDocument();
    const coldFilters = document.querySelector('[data-history-search-fallback-filters]');
    expect(coldFilters).toBeInTheDocument();
    expect(coldFilters?.nextElementSibling).toHaveAttribute('data-history-search-bar');
    expect(coldFilters?.parentElement?.lastElementChild).toHaveClass('history-close');

    const backdrop = coldPanel?.parentElement ?? null;
    expect(container).not.toContainElement(backdrop);
    expect(backdrop?.parentElement).toBe(document.body);

    await act(async () => {
      await vi.dynamicImportSettled();
    });

    expect(screen.getByTestId('task-center-overlay')).toBeInTheDocument();
    expect(document.querySelector('[data-history-search-overlay-panel]')).toBe(coldPanel);
    fireEvent.click(screen.getByRole('button', { name: 'Close search test overlay' }));
    expect(search).toHaveFocus();
  });

  it('closes history from the surrounding backdrop and returns focus to search', async () => {
    mocks.isTauri = true;
    renderSidebar();
    const trigger = screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.search')) });
    fireEvent.mouseEnter(trigger.parentElement!);
    expect(screen.getByRole('tooltip')).toHaveTextContent(trigger.getAttribute('aria-label')!);
    fireEvent.click(trigger);
    fireEvent.mouseLeave(trigger.parentElement!);
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    const panel = document.querySelector('[data-history-search-overlay-panel]')!;
    fireEvent.mouseDown(panel);
    expect(panel).toBeInTheDocument();
    fireEvent.mouseDown(panel.parentElement!);
    expect(panel).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    fireEvent.mouseEnter(trigger.parentElement!);
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    fireEvent.mouseLeave(trigger.parentElement!);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('retains the same search after optimistic activation rolls back and closes on confirmed retry', async () => {
    mocks.isTauri = true;
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: 'found', agentDir: '/work/project-one', title: 'History target',
      createdAt: '2026-07-20T00:00:00.000Z', lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    const tab: ChatTab = {
      id: 'found-tab', view: 'chat', title: 'Chat', agentDir: '/work/project-one', sessionId: 'found', sidecarConfigDisposition: 'pending',
    };
    let finish!: (ok: boolean) => void;
    const onOpenSession = () => new Promise<boolean>(resolve => { finish = resolve; });
    const { container, rerender } = renderSidebar({ onOpenSession });
    const workspace = document.createElement('div');
    workspace.dataset.tabWorkspace = '';
    workspace.dataset.chatConversation = '';
    const header = document.createElement('div');
    header.id = 'history-return-found';
    const composer = document.createElement('textarea');
    composer.dataset.chatComposer = '';
    workspace.append(header, composer);
    container.append(workspace);
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.search')) }));
    await act(async () => { await vi.dynamicImportSettled(); });
    const open = screen.getByRole('button', { name: 'Open search session test' });
    for (const outcome of ['rollback', 'superseded', 'confirmed']) {
      fireEvent.click(open);
      rerender(sidebar({ onOpenSession, tabs: [launcherTab, tab], activeTab: tab }));
      expect(open).toBeInTheDocument();
      expect(workspace.inert).toBe(true);
      if (outcome === 'rollback') rerender(sidebar({ onOpenSession }));
      if (outcome === 'superseded') open.dataset.superseded = 'true';
      await act(async () => finish(outcome !== 'rollback'));
      delete open.dataset.superseded;
      expect(open.isConnected).toBe(outcome !== 'confirmed');
      expect(workspace.inert).toBe(open.isConnected);
    }
    expect(composer).toHaveFocus();
  });

  it('keeps a reopened search through a previous pending Tab rollback but closes on a manual switch', async () => {
    mocks.isTauri = true;
    const pending: ChatTab = {
      id: 'pending', view: 'chat', title: 'Waiting', agentDir: '/work/project-one', sessionId: 'opening', sidecarConfigDisposition: 'pending',
    };
    const both = [launcherTab, pending];
    const { rerender } = renderSidebar({ tabs: both, activeTab: pending });
    const trigger = screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.search')) });
    fireEvent.click(trigger);
    await act(async () => { await vi.dynamicImportSettled(); });
    const search = screen.getByTestId('task-center-overlay');
    rerender(sidebar({ tabs: [launcherTab], activeTab: launcherTab }));
    expect(search).toBeInTheDocument();
    rerender(sidebar({ tabs: both, activeTab: pending }));
    expect(search).not.toBeInTheDocument();
  });

  it('places the search return action inside the matching Chat header and drops it on Tab change', async () => {
    mocks.isTauri = true;
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: 'found', agentDir: '/work/project-one', title: 'History target',
      createdAt: '2026-07-20T00:00:00.000Z', lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    const tab: ChatTab = {
      id: 'found-tab', view: 'chat', title: 'Chat', agentDir: '/work/project-one', sessionId: 'found', sidecarConfigDisposition: 'adopt',
    };
    const host = document.createElement('div');
    host.id = 'history-return-found';
    document.body.appendChild(host);
    try {
      const { rerender } = renderSidebar({ tabs: [tab], activeTab: tab, onOpenSession: async () => true });
      fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.search')) }));
      await act(async () => { await vi.dynamicImportSettled(); });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Open search session test' }));
      });
      const label = String(i18n.t('app:historyOverlay.returnSearch'));
      expect(host).toContainElement(screen.getByRole('button', { name: label }));
      rerender(sidebar());
      expect(screen.queryByRole('button', { name: label })).toBeNull();
    } finally {
      host.remove();
    }
  });

  it('consumes a Tag navigation intent when the search surface closes before content handles it', async () => {
    mocks.isTauri = true;
    const onHistoryTagIntentConsumed = vi.fn();
    renderSidebar({
      historyTagIntent: { id: 41, tag: 'Alpha' },
      onHistoryTagIntentConsumed,
    });

    await act(async () => {
      await vi.dynamicImportSettled();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Close search test overlay' }));
    expect(onHistoryTagIntentConsumed).toHaveBeenCalledWith(41);
  });

  it('hides the Team Space navigation entry when the feature is unavailable', () => {
    const onOpenSpace = vi.fn();
    renderSidebar({ teamSpaceAvailable: false, onOpenSpace });

    expect(screen.queryByRole('button', { name: String(i18n.t('app:globalSidebar.team')) }))
      .not.toBeInTheDocument();
    expect(onOpenSpace).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.more')) })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: String(i18n.t('app:tabs.agentNetwork')) })).toBeInTheDocument();
  });

  it('does not let an old Session completion close a newly reopened search overlay', async () => {
    mocks.isTauri = true;
    mocks.forcedRail = false;
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: 'slow-search-session',
      agentDir: '/work/project-one',
      title: 'Slow search session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    let resolveOpen!: (opened: boolean) => void;
    const onOpenSession = vi.fn(() => new Promise<boolean>((resolve) => {
      resolveOpen = resolve;
    }));
    renderSidebar({ onOpenSession });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.search')) }));
      await vi.dynamicImportSettled();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Open search session test' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close search test overlay' }));
    expect(screen.queryByTestId('task-center-overlay')).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.search')) }));
      await vi.dynamicImportSettled();
    });
    expect(screen.getByTestId('task-center-overlay')).toBeInTheDocument();

    await act(async () => {
      resolveOpen(true);
      await Promise.resolve();
    });

    expect(screen.getByTestId('task-center-overlay')).toBeInTheDocument();
  });

  it.each([false, true])('reconciles team work on archive and restore without changing personal mode (personal=%s)', async enabled => {
    const team = { id: 'p1', agentId: 'a1', name: 'Team', path: '/work/team', purpose: 'team-ai' };
    const archived = { ...team, archivedAt: '2026-07-20T00:00:00Z', archivedAgentEnabledBeforeArchive: enabled };
    mocks.archive.mockResolvedValueOnce(archived);
    mocks.unarchive.mockResolvedValueOnce(team);
    mocks.projects.push(team);
    mocks.config.agents.push({ id: 'a1', enabled });
    const view = renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));
    fireEvent.contextMenu(screen.getByText('Team').closest('[data-global-sidebar-workspace-row]')!);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: String(i18n.t('launcher:workspaceCard.archive')) }));
    });
    expect(mocks.archive).toHaveBeenCalledWith('p1', { agentEnabledBeforeArchive: enabled });
    expect(mocks.stopChannels).toHaveBeenCalledOnce();
    expect(mocks.reconcile.mock.calls).toEqual(enabled ? [] : [['a1']]);
    mocks.config.agents = [{ id: 'a1', enabled: false }];
    mocks.projects = [archived];
    view.rerender(sidebar());
    fireEvent.click(screen.getByRole('button', { name: /已归档/ }));
    fireEvent.click(within(screen.getByText('Team').parentElement!).getByRole('button', {
      name: String(i18n.t('launcher:workspaceCard.more')),
    }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: String(i18n.t('launcher:workspaceCard.unarchive')) }));
    });
    expect(mocks.unarchive).toHaveBeenCalledWith('p1');
    expect(mocks.setEnabled.mock.calls).toEqual(enabled ? [['a1', false], ['a1', true]] : []);
    expect(mocks.reconcile.mock.calls).toEqual(enabled ? [] : [['a1'], ['a1']]);
  });

  it('keeps archived workspaces reachable when there are no active workspaces', () => {
    const workspacePath = 'E:\\work\\archived';
    mocks.projects.push({
      id: 'archived-1',
      name: 'Archived project',
      path: workspacePath,
      archivedAt: '2026-07-20T00:00:00.000Z',
    });
    renderSidebar();

    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));
    const archived = screen.getByRole('button', { name: /已归档/ });
    expect(archived).toBeInTheDocument();
    const slot = archived.querySelector('[data-global-sidebar-disclosure-slot]');
    expect(slot?.firstElementChild).toHaveClass('group-hover/disclosure:invisible');
    expect(slot?.lastElementChild).toHaveClass('group-hover/disclosure:visible');
    fireEvent.click(archived);
    const archivedRow = screen.getByText('Archived project').parentElement!;
    expect(archivedRow).not.toHaveClass('hover:bg-[var(--hover-bg)]');
    const more = within(archivedRow).getByRole('button', {
      name: String(i18n.t('launcher:workspaceCard.more')),
    });
    expect(more).toHaveClass('global-sidebar-action-button', 'global-sidebar-inline-action');
    fireEvent.click(more);
    fireEvent.click(screen.getByRole('button', {
      name: String(i18n.t('launcher:workspaceCard.openFolder')),
    }));
    expect(mocks.openPathExternal).toHaveBeenCalledWith({
      fullPath: workspacePath,
      workspace: workspacePath,
    });
  });

  it('keeps the flyout alive while a menu-launched confirmation owns focus', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    renderSidebar();

    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));
    const region = screen.getByRole('region', { name: 'Agent 工作区' });
    const workspaceRow = screen.getByText('Project one').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    const moreButton = within(workspaceRow).getByRole('button', { name: String(i18n.t('launcher:workspaceCard.more')) });
    fireEvent.click(moreButton);
    fireEvent.click(screen.getByText(String(i18n.t('launcher:workspaceCard.remove'))));

    fireEvent.pointerLeave(region);
    act(() => vi.advanceTimersByTime(220));
    expect(screen.getByRole('region', { name: 'Agent 工作区' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /取消/ }));
    expect(moreButton).toHaveFocus();
  });

  it('removes the confirmed Agent and workspace with a single action', () => {
    mocks.projects.push({ id: 'project-1', agentId: 'agent-1', name: 'Project one', path: '/work/project-one' });
    renderSidebar();

    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));
    const row = screen.getByText('Project one').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    fireEvent.click(within(row).getByRole('button', { name: String(i18n.t('launcher:workspaceCard.more')) }));
    fireEvent.click(screen.getByText(String(i18n.t('launcher:workspaceCard.remove'))));
    expect(mocks.removeProject).not.toHaveBeenCalled();
    expect(screen.getByText(/磁盘文件和会话历史会保留/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('launcher:dialogs.remove')) }));
    expect(mocks.removeProject).toHaveBeenCalledExactlyOnceWith('project-1', 'agent-1');
  });

  it('returns focus to a nested menu anchor when Escape dismisses the portal', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    renderSidebar();

    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));
    const region = screen.getByRole('region', { name: 'Agent 工作区' });
    const workspaceRow = screen.getByText('Project one').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    const moreButton = within(workspaceRow).getByRole('button', { name: String(i18n.t('launcher:workspaceCard.more')) });
    fireEvent.click(moreButton);
    const pinItem = screen.getByText(String(i18n.t('launcher:workspaceCard.pin')));
    pinItem.focus();
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(moreButton).toHaveFocus();
    fireEvent.pointerLeave(region);
    act(() => vi.advanceTimersByTime(220));
    expect(screen.getByRole('region', { name: 'Agent 工作区' })).toBeInTheDocument();
  });

  it('pages 11 sessions as 5 → 10 → 11, exposes every tag, and leaves no icon spacer for a closed session', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      expandedWorkspaceKeys: ['/work/project-one'],
      hasSeededDefaultExpansion: true,
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    for (let index = 1; index <= 11; index += 1) {
      mocks.taskData.sessions.push({
        id: `session-${index}`,
        agentDir: '/work/project-one',
        title: `Session ${index}`,
        createdAt: `2026-07-${String(index).padStart(2, '0')}T00:00:00.000Z`,
        lastActiveAt: `2026-07-${String(12 - index).padStart(2, '0')}T00:00:00.000Z`,
      });
    }
    mocks.taskData.workspaceSessionStates.set('/work/project-one', { isLoading: false, error: null });
    mocks.taskData.sessionTagsMap.set('session-1', [
      { type: 'im', platform: 'Telegram' },
      { type: 'cron' },
    ]);

    renderSidebar({ activeTab: { ...launcherTab, launcherWorkspacePath: '/work/project-one' } });
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));

    expect(document.querySelector('[data-global-sidebar-workspace-list]')).not.toHaveClass('space-y-1');
    const workspaceRow = screen.getByText('Project one').closest('[data-global-sidebar-workspace-row]');
    expect(workspaceRow).toHaveAttribute('aria-selected', 'true');
    expect(workspaceRow).not.toHaveClass('bg-[var(--paper-elevated)]', 'shadow-sm');
    expect(workspaceRow?.querySelector('[data-global-sidebar-workspace-actions]')).toHaveClass('global-sidebar-workspace-actions');
    const firstSession = screen.getByRole('button', { name: /Session 1/ });
    expect(firstSession.className).toContain('focus-visible:ring-2');
    expect(firstSession.firstElementChild?.textContent).toBe('Session 1');
    expect(firstSession).toHaveTextContent('Telegram');
    expect(firstSession).not.toHaveTextContent(String(i18n.t('app:sessionTags.cron')));
    const firstSessionRow = firstSession.closest('[data-global-sidebar-session-row]');
    expect(firstSessionRow).toHaveClass('h-7.5');
    expect(firstSessionRow?.querySelector('[data-global-sidebar-session-title]')).toHaveClass('global-sidebar-session-title');
    expect(firstSessionRow?.querySelector('[data-global-sidebar-session-title]')).not.toHaveClass('text-xs');
    expect(screen.getByText('Telegram').parentElement).toHaveClass('global-sidebar-channel', 'text-xs');
    expect(firstSession).toHaveClass('w-full');
    expect(firstSessionRow?.querySelector('[data-global-sidebar-session-date]')).toHaveClass('ml-auto');
    const sessionDate = firstSessionRow?.querySelector('[data-global-sidebar-session-date]');
    expect(sessionDate).toHaveClass('text-xs');
    const sessionMore = firstSessionRow?.querySelector('button[data-global-sidebar-session-action-overlay]');
    expect(sessionMore).toHaveClass('absolute', 'pointer-events-none', 'global-sidebar-inline-action');
    expect(sessionMore?.parentElement).toBe(firstSessionRow);
    expect(sessionDate).not.toHaveClass('opacity-0');
    fireEvent.click(sessionMore!);
    expect(sessionDate).toHaveClass('opacity-0');
    fireEvent.click(sessionMore!);
    expect(screen.queryByText('Session 6')).not.toBeInTheDocument();
    expect(screen.queryByText('Session 11')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.loadMore')) }));
    expect(screen.getByText('Session 10')).toBeInTheDocument();
    expect(screen.queryByText('Session 11')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.loadMore')) }));
    expect(screen.getByText('Session 11')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: String(i18n.t('app:globalSidebar.loadMore')) })).not.toBeInTheDocument();
  });

  it('keeps channel, schedule, live work and unread state independent across Tab handoff', async () => {
    mocks.forcedRail = false;
    mocks.projects.push({ id: 'p', path: '/work/p', name: 'Project' });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1, preferredMode: 'expanded', expandedWorkspaceKeys: ['/work/p'], hasSeededDefaultExpansion: true,
    }));
    const session = { id: 's', title: 'Review report', agentDir: '/work/p', projectId: 'p',
      createdAt: '2026-07-20T00:00:00.000Z', lastActiveAt: '2026-07-20T00:00:00.000Z' };
    mocks.taskData.sessions.push(session);
    mocks.taskData.openSessionProjects.set('s', 'p');
    mocks.taskData.sessionTagsMap.set('s', [{ type: 'im', platform: '企业微信' }, { type: 'background' }]);
    const attention = vi.spyOn(taskAttention, 'useTaskAttention').mockReturnValue({ count: 0, scheduled: new Set(['s']) });
    const onOpenSession = vi.fn(async () => true);
    const view = renderSidebar({ onOpenSession, sessionNotificationBadgeCounts: new Map([['s', 23]]) });
    const row = screen.getByText('Review report').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    expect(row.querySelector('.global-sidebar-channel-short')).toHaveTextContent('企微');
    expect(within(row).getByLabelText(String(i18n.t('app:globalSidebar.scheduled')))).toBeInTheDocument();
    expect(row.querySelector('[data-global-sidebar-session-date]')).not.toBeNull();
    expect(row.querySelector('[data-session-activity]')).toBeNull();
    expect(row).not.toHaveTextContent('后台');
    expect(row.querySelectorAll('[data-tab-activity-indicator=unread]')).toHaveLength(1);
    expect(row).not.toHaveTextContent('23');
    await act(async () => { fireEvent.click(row.querySelector('.global-sidebar-session-unread')!); });
    expect(onOpenSession).toHaveBeenCalledWith(session, mocks.projects[0]);
    const tab: ChatTab = { view: 'chat', title: session.title, id: 't', agentDir: session.agentDir,
      sessionId: 's', sidecarConfigDisposition: 'adopt', isGenerating: true };
    view.rerender(sidebar({ tabs: [tab], activeTab: tab }));
    expect(row).toHaveAttribute('aria-current', 'page');
    expect(row.querySelector('.global-sidebar-session-unread')).toBeNull();
    expect(row.querySelector('[data-session-activity=running]')).toHaveTextContent('进行中');
    expect(row.querySelector('[data-global-sidebar-session-date]')).toBeNull();
    mocks.background = [{ sessionId: 's', activity: 'running' }];
    view.rerender(sidebar({ tabs: [{ ...tab, waitingForUser: true }], activeTab: tab }));
    expect(row.querySelector('[data-session-activity=waitingForUser]')).toHaveTextContent('待确认');
    view.rerender(sidebar({ tabs: [{ ...tab, isGenerating: false }], activeTab: tab }));
    expect(row.querySelector('[data-session-activity]')).toBeNull();
    view.rerender(sidebar({ tabs: [{ ...tab, isGenerating: undefined }], activeTab: tab }));
    expect(row.querySelector('[data-session-activity=running]')).not.toBeNull();
    mocks.background = [{ sessionId: 's', activity: 'stopping' }];
    view.rerender(sidebar({ tabs: [tab], activeTab: tab }));
    expect(row.querySelector('[data-session-activity=stopping]')).toHaveTextContent('收尾中');
    mocks.background = [{ sessionId: 's', activity: 'running' }];
    view.rerender(sidebar());
    expect(row.querySelector('[data-tab-activity-indicator=generating]')).not.toBeNull();
    expect(document.querySelector('[data-global-sidebar-workspace-activity] [data-tab-activity-indicator]')).toBeNull();
    mocks.background = [];
    view.rerender(sidebar());
    expect(row.querySelector('[data-global-sidebar-session-date]')).not.toBeNull();
    expect(within(row).getByLabelText(String(i18n.t('app:globalSidebar.scheduled')))).toBeInTheDocument();
    attention.mockRestore();
  });

  it('projects the shared generating and unread Tab signals into Session rows', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      expandedWorkspaceKeys: ['/work/project-one'],
      hasSeededDefaultExpansion: true,
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    const sessionSpecs = [
      { id: 'active-session', title: 'Active session' },
      { id: 'open-session', title: 'Open session' },
      { id: 'unread-session', title: 'Unread session' },
      { id: 'generating-session', title: 'Generating session' },
    ];
    sessionSpecs.forEach((session, index) => {
      mocks.taskData.openSessionProjects.set(session.id, 'project-1');
      mocks.taskData.sessions.push({
        ...session,
        agentDir: '/work/project-one',
        createdAt: `2026-07-2${index}T00:00:00.000Z`,
        lastActiveAt: `2026-07-2${index}T00:00:00.000Z`,
      });
    });
    mocks.taskData.workspaceSessionStates.set('/work/project-one', { isLoading: false, error: null });

    const activeSessionTab: Tab = {
      id: 'active-tab',
      agentDir: '/work/project-one',
      sessionId: 'active-session',
      view: 'chat',
      title: 'Active session',
      sidecarConfigDisposition: 'adopt',
    };
    const openSessionTab: Tab = {
      ...activeSessionTab,
      id: 'open-tab',
      sessionId: 'open-session',
      title: 'Open session',
    };
    const unreadSessionTab: Tab = {
      ...activeSessionTab,
      id: 'unread-tab',
      sessionId: 'unread-session',
      title: 'Unread session',
      hasUnread: true,
    };
    const generatingSessionTab: Tab = {
      ...activeSessionTab,
      id: 'generating-tab',
      sessionId: 'generating-session',
      title: 'Generating session',
      isGenerating: true,
      hasUnread: true,
    };

    renderSidebar({
      tabs: [launcherTab, activeSessionTab, openSessionTab, unreadSessionTab, generatingSessionTab],
      activeTab: activeSessionTab,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));

    const rowFor = (title: string) => screen.getByText(title).closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    const activeRow = rowFor('Active session');
    const workspaceRow = screen.getByText('Project one').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    expect(workspaceRow).toHaveAttribute('aria-selected', 'true');
    expect(workspaceRow).not.toHaveClass('bg-[var(--hover-bg)]');
    expect(workspaceRow.querySelector('[data-global-sidebar-workspace-title]')).toHaveClass('font-medium');
    expect(activeRow).toHaveClass('global-sidebar-resource-row');
    expect(activeRow).toHaveAttribute('aria-current', 'page');
    expect(activeRow.querySelector('[data-tab-activity-indicator]')).toBeNull();
    expect(rowFor('Open session').querySelector('[data-tab-activity-indicator]')).toBeNull();

    const unreadIndicator = rowFor('Unread session').querySelector('[data-tab-activity-indicator]');
    expect(unreadIndicator).toHaveAttribute('data-tab-activity-indicator', 'unread');
    expect(unreadIndicator).toHaveClass('bg-[var(--accent-warm)]');

    const generatingIndicator = rowFor('Generating session').querySelector('[data-tab-activity-indicator=generating]');
    expect(generatingIndicator).toHaveAttribute('data-tab-activity-indicator', 'generating');
    expect(generatingIndicator?.children).toHaveLength(2);
    Array.from(generatingIndicator?.children ?? []).forEach((dot) => {
      expect(dot).toHaveClass('bg-[var(--success)]');
    });
  });

  it.each(['expanded', 'rail'] as const)('keeps collapsed workspace activity live without history in %s mode', (preferredMode) => {
    mocks.forcedRail = false;
    mocks.projects.push(
      { id: 'project-a', name: 'Project A', path: 'C:\\Work\\Agent' },
      { id: 'project-b', name: 'Project B', path: '/work/b' },
      { id: 'project-empty', name: 'Empty project', path: '/work/empty' },
    );
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1, preferredMode, expandedWorkspaceKeys: [], hasSeededDefaultExpansion: true,
    }));
    const running: ChatTab = {
      id: 'running-tab', view: 'chat', title: 'New session', agentDir: 'c:/work/agent/',
      sessionId: null, sidecarConfigDisposition: 'push', isGenerating: true,
    };
    const unread: ChatTab = {
      ...running, id: 'unread-tab', sessionId: 'unread-session', isGenerating: false, hasUnread: true,
    };
    const idle: ChatTab = {
      ...running, id: 'idle-tab', sessionId: 'idle-session', isGenerating: false,
    };
    const otherUnread: ChatTab = { ...unread, id: 'other-tab', sessionId: 'other-session', agentDir: '/work/b' };
    const foreign: ChatTab = { ...running, id: 'foreign-tab', agentDir: '/work/elsewhere' };
    mocks.taskData.openSessionProjects.set('unread-session', 'project-a');
    mocks.taskData.openSessionProjects.set('other-session', 'project-b');
    const initialTabs = [launcherTab, running, unread, idle, otherUnread, foreign];
    const view = renderSidebar({ tabs: initialTabs });
    if (preferredMode === 'rail') fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));

    const workspaceRow = (name: string) => screen.getByText(name).closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    const indicator = (name: string) => workspaceRow(name).querySelector('[data-tab-activity-indicator]');
    const statusSlot = workspaceRow('Project A').querySelector('[data-global-sidebar-workspace-activity]');
    expect(workspaceRow('Project A')).toHaveAttribute('aria-expanded', 'false');
    expect(document.querySelector('[data-global-sidebar-session-row]')).toBeNull();
    expect(statusSlot).toHaveClass('min-w-6', 'shrink-0', 'pointer-events-none');
    expect(statusSlot).not.toHaveClass('absolute');
    expect(statusSlot?.querySelector('[data-tab-activity-indicator]')).toHaveAttribute('data-tab-activity-indicator', 'generating');
    expect(within(workspaceRow('Project A')).getByText(String(i18n.t('app:tabs.generating')))).toHaveClass('sr-only');
    expect(indicator('Project B')).toHaveAttribute('data-tab-activity-indicator', 'unread');
    expect(indicator('Empty project')).toBeNull();

    // Completion of the last running Session leaves the other unread result visible.
    const completed = { ...running, sessionId: 'new-session', isGenerating: false };
    view.rerender(sidebar({ tabs: [launcherTab, completed, unread, idle, otherUnread, foreign] }));
    expect(indicator('Project A')).toHaveAttribute('data-tab-activity-indicator', 'unread');
    expect(indicator('Project A')).toHaveClass('bg-[var(--accent-warm)]');
    expect(workspaceRow('Project A').querySelector('[data-global-sidebar-workspace-activity]')).toBe(statusSlot);

    view.rerender(sidebar({ tabs: [launcherTab, completed, { ...unread, hasUnread: false }, idle, otherUnread, foreign] }));
    expect(indicator('Project A')).toBeNull();
    expect(indicator('Project B')).toHaveAttribute('data-tab-activity-indicator', 'unread');

    // Removing Tabs must not retain the old aggregate or borrow another workspace's activity.
    view.rerender(sidebar({ tabs: [launcherTab, foreign] }));
    expect(indicator('Project A')).toBeNull();
    expect(indicator('Project B')).toBeNull();
    expect(indicator('Empty project')).toBeNull();
  });

  it('includes activity beyond the session page and behind favorites or automation filters', () => {
    mocks.forcedRail = false;
    mocks.projects.push({ id: 'project-a', name: 'Project A', path: '/work/a' });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1, preferredMode: 'expanded', expandedWorkspaceKeys: ['/work/a'],
      hasSeededDefaultExpansion: true, showAutomationSessions: true, sessionView: 'all',
    }));
    for (let index = 0; index < 6; index++) {
      mocks.taskData.sessions.push({
        id: `session-${index}`, title: `Session ${index}`, agentDir: '/work/a',
        createdAt: '2026-10-29T00:00:00.000Z', lastActiveAt: `2026-10-${20 - index}T00:00:00.000Z`,
        origin: { kind: 'automation', surface: 'task_run' },
      });
    }
    const running: ChatTab = {
      id: 'running-tab', view: 'chat', title: 'Session 5', agentDir: '/work/a',
      sessionId: 'session-5', sidecarConfigDisposition: 'adopt', isGenerating: true,
    };
    mocks.taskData.openSessionProjects.set('session-5', 'project-a');
    renderSidebar({ tabs: [launcherTab, running] });
    const workspaceRow = screen.getByText('Project A').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    const expectRunning = () => expect(workspaceRow.querySelector('[data-tab-activity-indicator]'))
      .toHaveAttribute('data-tab-activity-indicator', 'generating');
    expect(document.querySelectorAll('[data-global-sidebar-session-row]')).toHaveLength(5);
    expect(screen.queryByText('Session 5')).not.toBeInTheDocument();
    expectRunning();

    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.workspaceViewOptions')) }));
    fireEvent.click(screen.getByText(String(i18n.t('app:globalSidebar.favoriteSessions'))));
    expect(document.querySelector('[data-global-sidebar-session-row]')).toBeNull();
    expectRunning();

    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.workspaceViewOptions')) }));
    fireEvent.click(screen.getByText(String(i18n.t('app:globalSidebar.allSessions'))));
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.workspaceViewOptions')) }));
    fireEvent.click(screen.getByText(String(i18n.t('app:globalSidebar.hideAutomationHistory'))));
    expect(document.querySelector('[data-global-sidebar-session-row]')).toBeNull();
    expectRunning();

    fireEvent.click(within(workspaceRow).getByRole('button', { name: /Project A/ }));
    expect(workspaceRow).toHaveAttribute('aria-expanded', 'false');
    expectRunning();
  });

  it('keeps one workspace failure local while another workspace remains usable', () => {
    mocks.projects.push(
      { id: 'project-a', name: 'Project A', path: '/work/a' },
      { id: 'project-b', name: 'Project B', path: '/work/b' },
    );
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      expandedWorkspaceKeys: ['/work/a', '/work/b'],
      hasSeededDefaultExpansion: true,
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    mocks.taskData.sessions.push({
      id: 'session-b',
      agentDir: '/work/b',
      title: 'Healthy session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    mocks.taskData.workspaceSessionStates.set('/work/a', { isLoading: false, error: 'A failed' });
    mocks.taskData.workspaceSessionStates.set('/work/b', { isLoading: false, error: null });

    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));

    expect(screen.getByText('A failed')).toBeInTheDocument();
    expect(screen.getByText('Healthy session')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: String(i18n.t('launcher:rightRail.retry')) })).toHaveLength(1);
  });

  it('shows config loading failures with an explicit retry action', () => {
    mocks.configError = 'config unavailable';
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Agent 工作区' }));

    expect(screen.getByText('config unavailable')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.retry')) }));
    expect(mocks.refreshConfig).toHaveBeenCalled();
  });
});

describe('Agent network and Space navigation', () => {
  beforeEach(() => { vi.useRealTimers(); vi.clearAllMocks(); mocks.projects = []; window.localStorage.clear(); });
  it('opens the right menu by keyboard and restores focus on Escape', async () => {
    const onOpenSpace = vi.fn();
    renderSidebar({ onOpenSpace });
    const more = screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.more')) });
    more.focus(); fireEvent.keyDown(more, { key: 'ArrowRight' });
    const space = await screen.findByRole('menuitem', { name: String(i18n.t('app:globalSidebar.team')) });
    expect(more).toHaveAttribute('aria-expanded', 'true');
    const records = screen.getByRole('menuitem', { name: '记录' });
    expect(records.querySelector('.app-icon-note')).toBeInTheDocument();
    await vi.waitFor(() => expect(records).toHaveFocus());
    fireEvent.keyDown(records, { key: 'ArrowDown' });
    expect(space).toHaveFocus();
    const bot = screen.getByRole('menuitem', { name: '聊天机器人 Bot' });
    fireEvent.keyDown(space, { key: 'ArrowDown' });
    expect(bot).toHaveFocus();
    fireEvent.keyDown(bot, { key: 'ArrowUp' });
    expect(space).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(more).toHaveFocus();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    fireEvent.click(more); fireEvent.click(await screen.findByRole('menuitem', { name: String(i18n.t('app:globalSidebar.team')) }));
    expect(onOpenSpace).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });
  it('exposes AgentNet in primary navigation and keeps Space, Bot and Team AI in the hover menu', async () => {
    const onOpenAgentNetwork = vi.fn();
    const networkTab: Tab = { id: 'network-tab', view: 'agentnetwork', title: 'AgentNet' };
    const view = renderSidebar({ onOpenAgentNetwork, activeTab: networkTab });
    const buttons = screen.getAllByRole('button').filter(button => button.hasAttribute('data-global-sidebar-nav-button'));
    const labels = buttons.map(button => button.getAttribute('aria-label'));
    expect(labels).toEqual(['新对话', '自动化任务', '技能与工具', 'AgentNet 多设备组网', '更多', '小助理', '设置']);
    const network = screen.getByRole('button', { name: String(i18n.t('app:tabs.agentNetwork')) });
    const more = screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.more')) });
    expect(network).toHaveAttribute('aria-current', 'page');
    expect(more).not.toHaveAttribute('aria-current');
    fireEvent.click(network);
    expect(onOpenAgentNetwork).toHaveBeenCalledOnce();
    fireEvent.pointerEnter(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.more')) }));
    expect(await screen.findByRole('menuitem', { name: String(i18n.t('app:globalSidebar.team')) })).toBeVisible();
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['记录', String(i18n.t('app:globalSidebar.team')), '聊天机器人 Bot', 'Team AI', '自定义侧栏']);
    expect(screen.queryByRole('menuitem', { name: String(i18n.t('app:tabs.agentNetwork')) })).not.toBeInTheDocument();
    fireEvent.click(more);
    expect(more).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('menuitem', { name: String(i18n.t('app:globalSidebar.team')) })).toBeVisible();
    fireEvent.click(more);
    expect(screen.getByRole('menu')).toBeVisible();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    const spaceTab: Tab = { id: 'space-tab', view: 'space', title: 'Space' };
    view.rerender(sidebar({ onOpenAgentNetwork, activeTab: spaceTab }));
    expect(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.more')) })).toHaveAttribute('aria-current', 'page');
    expect(network).not.toHaveAttribute('aria-current');
  });
});
describe('Bot settings shortcut', () => {
  beforeEach(() => { vi.useRealTimers(); vi.clearAllMocks(); mocks.projects = []; window.localStorage.clear(); });
  it.each([true, false])('opens Bot with Space available=%s, closes the menu, and preserves Settings navigation', async available => {
    const onOpenSettings = vi.fn();
    const settingsTab: Tab = { id: 'settings-tab', view: 'settings', title: 'Settings' };
    renderSidebar({ teamSpaceAvailable: available, onOpenSettings, activeTab: settingsTab });
    const more = screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.more')) });
    const settings = screen.getByRole('button', { name: '设置' });
    expect(settings).toHaveAttribute('aria-current', 'page');
    expect(more).not.toHaveAttribute('aria-current');
    fireEvent.pointerEnter(more);
    const bot = await screen.findByRole('menuitem', { name: '聊天机器人 Bot' });
    expect(screen.queryByRole('menuitem', { name: String(i18n.t('app:globalSidebar.team')) }) !== null).toBe(available);
    fireEvent.click(bot);
    expect(onOpenSettings).toHaveBeenCalledWith('agent');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    fireEvent.click(settings);
    expect(onOpenSettings).toHaveBeenLastCalledWith();
    fireEvent.keyDown(more, { key: 'ArrowRight' });
    expect(await screen.findByRole('menuitem', { name: '聊天机器人 Bot' })).toBeVisible();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(more).toHaveFocus();
  });
});
