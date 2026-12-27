import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CUSTOM_EVENTS } from '../../shared/constants';
import { i18n } from '@/i18n';
import WorkspaceConfigPanel from './WorkspaceConfigPanel';

const mocks = vi.hoisted(() => ({
  refreshConfig: vi.fn(),
  patchProject: vi.fn(),
  useAgentStatuses: vi.fn(),
  invoke: vi.fn(),
  getAllMcpServers: vi.fn(),
  getEnabledMcpServerIds: vi.fn(),
  getWorkspaceCronTasks: vi.fn(),
  patchAgentProjectConfig: vi.fn(),
  plugins: false,
  toastWarning: vi.fn(),
  systemPromptsEditing: false,
  workspacePath: '/Users/me/mino',
  team: false,
  agentRuntime: 'codex',
  agentPermissionMode: 'plan',
}));

vi.mock('@/config/services/agentConfigService', async importOriginal => ({
  ...await importOriginal<typeof import('@/config/services/agentConfigService')>(),
  patchAgentProjectConfig: mocks.patchAgentProjectConfig,
}));
vi.mock('@/hooks/useDeliveryChannels', () => ({ useDeliveryChannels: () => ({ channels: [], options: [], getChannelInfo: vi.fn() }) }));
vi.mock('./scheduled-tasks/TaskRunHistory', () => ({ default: () => null }));

vi.mock('@/components/OverlayBackdrop', () => ({
  default: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    warning: (...args: unknown[]) => mocks.toastWarning(...args),
  }),
}));

vi.mock('./SystemPromptsPanel', async () => {
  const React = await import('react');
  const MockSystemPromptsPanel = React.forwardRef(function MockSystemPromptsPanel({ agentDir }: { agentDir: string }, ref) {
    React.useImperativeHandle(ref, () => ({ isEditing: () => mocks.systemPromptsEditing }));
    return React.createElement('div', null, agentDir);
  });
  return {
    default: MockSystemPromptsPanel,
  };
});

vi.mock('./IntroductionPanel', async () => {
  const React = await import('react');
  const MockIntroductionPanel = React.forwardRef(function MockIntroductionPanel(_, ref) {
    React.useImperativeHandle(ref, () => ({ isEditing: () => false }));
    return React.createElement('div', null);
  });
  return {
    default: MockIntroductionPanel,
  };
});

vi.mock('./SkillDetailPanel', async () => {
  const React = await import('react');
  const MockSkillDetailPanel = React.forwardRef(function MockSkillDetailPanel(_, ref) {
    React.useImperativeHandle(ref, () => ({ isEditing: () => false }));
    return React.createElement('div', null);
  });
  return {
    default: MockSkillDetailPanel,
  };
});

vi.mock('./CommandDetailPanel', async () => {
  const React = await import('react');
  const MockCommandDetailPanel = React.forwardRef(function MockCommandDetailPanel(_, ref) {
    React.useImperativeHandle(ref, () => ({ isEditing: () => false }));
    return React.createElement('div', null);
  });
  return {
    default: MockCommandDetailPanel,
  };
});

vi.mock('./AgentDetailPanel', async () => {
  const React = await import('react');
  const MockAgentDetailPanel = React.forwardRef(function MockAgentDetailPanel(_, ref) {
    React.useImperativeHandle(ref, () => ({ isEditing: () => false }));
    return React.createElement('div', null);
  });
  return {
    default: MockAgentDetailPanel,
  };
});

vi.mock('./SkillsCommandsList', () => ({
  default: ({ header, onSelectCommand }: { header: ReactNode; onSelectCommand: (name: string, scope: 'project') => void }) =>
    <div>{header}<button onClick={() => onSelectCommand('summary.md', 'project')}>summary</button></div>,
}));

vi.mock('./WorkspaceAgentsList', () => ({
  default: () => <div />,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}));

vi.mock('@/hooks/useAgentStatuses', () => ({
  useAgentStatuses: (...args: unknown[]) => mocks.useAgentStatuses(...args),
}));

vi.mock('@/config/configService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config/configService')>();
  return {
    ...actual,
    getAllMcpServers: (...args: unknown[]) => mocks.getAllMcpServers(...args),
    getEnabledMcpServerIds: (...args: unknown[]) => mocks.getEnabledMcpServerIds(...args),
  };
});

vi.mock('@/api/taskCenter', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/api/taskCenter')>(),
  taskCenterAvailable: () => false,
  taskList: () => mocks.getWorkspaceCronTasks(),
  taskReadDoc: async () => 'Check progress',
}));

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    apiKeys: {},
    config: {
      agents: [{
        id: 'agent-1',
        name: 'mino',
        enabled: !mocks.team,
        workspacePath: mocks.workspacePath,
        runtime: mocks.agentRuntime,
        permissionMode: mocks.agentPermissionMode,
        runtimeConfig: { envPolicy: { proxy: 'myagents' } },
        channels: [],
        mcpEnabledServers: [],
      }],
      defaultPermissionMode: 'plan',
      enabledPlugins: { docs: true },
      plugins: mocks.plugins ? [{ id: 'docs', name: 'Documents' }] : [],
    },
    patchProject: mocks.patchProject,
    projects: [{
      id: 'workspace-1',
      agentId: 'agent-1',
      purpose: mocks.team ? 'team-ai' : undefined,
      displayName: 'mino',
      icon: 'bolt',
      isAgent: true,
      isHidden: false,
      name: 'mino',
      path: mocks.workspacePath,
    }],
    providerVerifyStatus: {},
    providers: [],
    refreshConfig: mocks.refreshConfig,
  }),
}));

describe('WorkspaceConfigPanel i18n', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.plugins = false;
    mocks.agentRuntime = 'codex';
    mocks.agentPermissionMode = 'plan';
    mocks.systemPromptsEditing = false;
    mocks.workspacePath = '/Users/me/mino';
    mocks.team = false;
    await i18n.changeLanguage('en-US');
    const runtimes = {
      builtin: { installed: true },
      antigravity: { installed: true },
      'claude-code': { installed: true },
      codex: { installed: true },
    };
    mocks.invoke.mockImplementation(async command => command === 'cmd_list_agent_private_im_candidates' ? [] : runtimes);
    mocks.useAgentStatuses.mockReturnValue({
      refresh: vi.fn(),
      statuses: { 'agent-1': { agentId: 'agent-1', agentName: 'mino', channels: [], enabled: true } },
    });
    mocks.getAllMcpServers.mockResolvedValue([]);
    mocks.getEnabledMcpServerIds.mockResolvedValue([]);
    mocks.getWorkspaceCronTasks.mockResolvedValue([]);
  });

  it('resets the system prompt editor when the current workspace path changes', () => {
    const onClose = vi.fn();
    const panel = () => <WorkspaceConfigPanel agentDir="/Users/me/mino" projectId="workspace-1" initialTab="system-prompts" onClose={onClose} />;
    const { rerender } = render(panel());
    const oldEditor = screen.getByText('/Users/me/mino');

    mocks.workspacePath = '/Users/me/mino/';
    rerender(panel());
    expect(screen.getByText('/Users/me/mino/')).toBe(oldEditor);

    mocks.workspacePath = '/Users/me/mino-renamed';
    rerender(panel());
    expect(oldEditor).not.toBeInTheDocument();
    expect(screen.getByText('/Users/me/mino-renamed')).toBeInTheDocument();
  });

  it('renders the Agent settings shell and General tab chrome in English', async () => {
    render(<WorkspaceConfigPanel agentDir="/Users/me/mino" onClose={vi.fn()} />);

    expect(screen.getByRole('dialog', { name: 'Agent Settings' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Overview' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Instructions & rules' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Guide' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Skills & commands' })).toBeInTheDocument();

    expect(screen.getByText('New chat defaults')).toBeInTheDocument();
    expect(screen.getByText('Runtime')).toBeInTheDocument();
    expect(screen.getByText('Network proxy')).toBeInTheDocument();
    expect(screen.queryByText('Existing chats stay unchanged')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'About this runtime' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Network proxy Follow MyAgents settings' })).toBeInTheDocument();
    expect(screen.queryByText('Follow local terminal')).not.toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Agent mode' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Agent assistant' })).toBeChecked();

    expect(mocks.getWorkspaceCronTasks).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Memory & heartbeat' })).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Automations' }));
    expect(screen.getByRole('heading', { name: 'Automations' })).toBeInTheDocument();
    expect(screen.queryByText('New chat defaults')).not.toBeInTheDocument();
    await waitFor(() => expect(mocks.getWorkspaceCronTasks).toHaveBeenCalledOnce());
    expect(await screen.findByText('Current')).toBeInTheDocument();
    expect(screen.queryByText('Agent 设置')).not.toBeInTheDocument();
    expect(screen.queryByText('基础设置')).not.toBeInTheDocument();
  });

  it('offers one memory and heartbeat settings page for a team without the personal assistant', async () => {
    mocks.team = true;
    render(<WorkspaceConfigPanel agentDir={mocks.workspacePath} onClose={vi.fn()} />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Memory & heartbeat' }));
    expect(screen.getByRole('switch', { name: 'Heartbeat' })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Memory Update' })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Memory Evolution' })).toBeChecked();
    expect(screen.getByText(/separately for the team main chat/)).toBeInTheDocument();
  });

  it('uses the shared permission menu in Agent settings', async () => {
    mocks.agentRuntime = 'builtin';
    const user = userEvent.setup();
    render(<WorkspaceConfigPanel agentDir="/Users/me/mino" onClose={vi.fn()} />);

    const trigger = screen.getByRole('button', { name: 'Permission Plan' });
    await user.click(trigger);

    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Session mode')).toBeInTheDocument();
    expect(document.querySelector('.app-icon-shield-check')).toBeInTheDocument();
    expect(document.querySelector('.app-icon-eye')).toBeInTheDocument();
    expect(document.querySelector('.app-icon-lock-open')).toBeInTheDocument();
    expect(screen.queryByText(/⚡|📋|🚀/u)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Plan\s*Agent only researches information/ })).toHaveAttribute('aria-current', 'true');
  });

  it.each([true, false])('checks for unsaved edits on a close requested by the owner (editing=%s)', editing => {
    const onClose = vi.fn();
    const panel = (requestClose: boolean) => <WorkspaceConfigPanel agentDir={mocks.workspacePath}
      initialTab="system-prompts" requestClose={requestClose} onClose={onClose} />;
    const { rerender } = render(panel(false));
    mocks.systemPromptsEditing = editing;
    rerender(panel(true));
    expect(onClose).toHaveBeenCalledTimes(editing ? 0 : 1);
    expect(mocks.toastWarning).toHaveBeenCalledTimes(editing ? 1 : 0);
  });

  it('routes the close layer through the unsaved-edit guard', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<WorkspaceConfigPanel agentDir="/Users/me/mino" onClose={onClose} />);

    await user.click(screen.getByRole('button', { name: 'Instructions & rules' }));
    mocks.systemPromptsEditing = true;
    await user.click(screen.getByRole('button', { name: 'Guide' }));
    expect(screen.getByRole('heading', { name: 'Instructions & rules' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(mocks.toastWarning).toHaveBeenCalledTimes(2);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('returns from a command deep link to the selected capability list', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<WorkspaceConfigPanel agentDir={mocks.workspacePath} onClose={onClose}
      initialSelect={{ kind: 'command', scope: 'project', fileName: 'summary.md' }} />);
    expect(screen.getByRole('button', { name: 'Back to list' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.getByRole('heading', { name: 'Skills' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Skills' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Slash commands' })).not.toBeInTheDocument();
    const command = screen.getByRole('button', { name: 'summary' });
    await user.click(command);
    expect(screen.getByRole('button', { name: 'Back to list' })).toHaveFocus();
    expect(screen.queryByRole('button', { name: 'summary' })).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(command).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('keeps profile edits local until save and mirrors only the edited fields', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<WorkspaceConfigPanel agentDir={mocks.workspacePath} onClose={onClose} />);
    const trigger = screen.getByRole('button', { name: 'Edit name and icon for mino' });
    await user.click(trigger);
    await user.type(screen.getByRole('textbox'), ' draft');
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    expect(mocks.patchAgentProjectConfig).not.toHaveBeenCalled();
    await user.click(trigger);
    await user.type(screen.getByRole('textbox'), ' QA');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(mocks.patchAgentProjectConfig).toHaveBeenCalledWith(
      'agent-1', { name: 'mino QA' }, 'workspace-1', { displayName: 'mino QA' },
    );
  });

  it('keeps plugin selection out of new chat defaults and uses the workspace mirror', async () => {
    mocks.agentRuntime = 'builtin';
    mocks.plugins = true;
    const user = userEvent.setup();
    render(<WorkspaceConfigPanel agentDir={mocks.workspacePath} onClose={vi.fn()} />);
    expect(screen.queryByText('Plugins')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Skills & commands' }));
    await user.click(screen.getByRole('button', { name: 'Plugins' }));
    await user.click(screen.getByRole('checkbox', { name: 'Documents' }));
    expect(mocks.patchAgentProjectConfig).toHaveBeenCalledWith(
      'agent-1', { enabledPluginIds: ['docs'] }, 'workspace-1', { enabledPluginIds: ['docs'] },
    );
  });

  it('dismisses task details before settings and passes the current directory to task creation', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    mocks.getWorkspaceCronTasks.mockResolvedValue([{
      id: 'task', workspacePath: mocks.workspacePath, status: 'running', name: 'Daily check',
      intervalMinutes: 30, endConditions: {}, executionMode: 'recurring', description: 'Check progress', executionCount: 0,
      sessionIds: [], tags: [], statusHistory: [], workspaceId: 'workspace-1', createdAt: 1, updatedAt: 1,
    }, {
      id: 'old', workspacePath: mocks.workspacePath, status: 'blocked', name: 'Stale task',
      sessionIds: [], tags: [], statusHistory: [], workspaceId: 'replaced-project', createdAt: 1, updatedAt: 1,
    }]);
    render(<WorkspaceConfigPanel agentDir={mocks.workspacePath} onClose={onClose} />);
    await user.click(screen.getByRole('button', { name: 'Automations' }));
    const task = await screen.findByRole('button', { name: /Daily check/ });
    expect(screen.queryByText('Stale task')).not.toBeInTheDocument();
    await user.click(task);
    expect((await screen.findAllByText('Check progress')).length).toBeGreaterThan(0);
    await user.keyboard('{Escape}');
    expect(screen.queryByText('Check progress')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    const openTask = vi.fn();
    window.addEventListener(CUSTOM_EVENTS.OPEN_TASK_CREATE, openTask, { once: true });
    await user.click(screen.getByRole('button', { name: 'New task' }));
    expect(onClose).not.toHaveBeenCalled();
    expect(openTask.mock.calls[0][0].detail).toMatchObject({ initialMode: 'manual', defaultWorkspacePath: mocks.workspacePath });
  });
});
