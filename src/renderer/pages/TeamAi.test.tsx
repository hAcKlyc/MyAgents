import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { registerCloseLayer } from '@/utils/closeLayer';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '@/config/types';
import type { SessionMetadata } from '@/api/sessionClient';
import type { TeamChannel, TeamPeer, TeamPeerConfig } from '@/../shared/teamAi';
import { i18n } from '@/i18n';
const mocks = vi.hoisted(() => ({ listeners: new Map<string, (event: { payload: { botId?: string } }) => void>(), projects: [] as Project[], patch: vi.fn(), channels: vi.fn(), sessions: vi.fn(), action: vi.fn(), review: vi.fn(), states: vi.fn(), enable: vi.fn(), peerConfig: vi.fn(), openPath: vi.fn(), translate: vi.fn<(key: string, options?: Record<string, unknown>) => string | undefined>() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, options?: Record<string, unknown>) => mocks.translate(key, options) ?? key }) }));
vi.mock('@/config/useConfigData', () => ({ useConfigData: () => ({ projects: mocks.projects, config: {} }) }));
vi.mock('@/config/useConfigActions', () => ({ useConfigActions: () => ({ patchProject: mocks.patch, refreshConfig: async () => undefined }) }));
vi.mock('@/config/services/agentConfigService', () => ({ startAndEnableAgentChannel: mocks.enable, getAgentById: () => ({ id: 'agent', name: 'Agent', enabled: true, channels: [] }) }));
vi.mock('@/components/AgentSettings/sections/AgentChannelsSection', () => ({
  ChannelOverlay: ({ entry, onClose }: { entry: unknown; onClose: () => void }) => <div data-testid="channel-page" data-entry={JSON.stringify(entry)}><button onClick={onClose}>close channel page</button></div>,
}));
vi.mock('@/utils/tauriListen', () => ({ listenWithCleanup: vi.fn(async (event, callback, signal) => { mocks.listeners.set(event, callback); signal?.addEventListener('abort', () => { if (mocks.listeners.get(event) === callback) mocks.listeners.delete(event); }); }) }));
vi.mock('@/hooks/useWorkspaceFileService', () => ({ useWorkspaceFileService: () => ({ openPathExternal: mocks.openPath }) }));
vi.mock('@/components/WorkspaceConfigPanel', () => ({
  default: ({ projectId, agentDir, onClose, requestClose }: { projectId: string; agentDir: string; onClose: () => void; requestClose?: boolean }) => (
    <div data-testid="workspace-config-panel" data-project={projectId} data-path={agentDir} data-closing={requestClose}>
      <button onClick={onClose}>Close settings</button>
    </div>
  ),
}));
vi.mock('@/api/sessionClient', () => ({ getSessions: mocks.sessions }));
vi.mock('@/features/team-ai/client', () => ({ teamChannels: mocks.channels, teamAction: mocks.action, reviewTeamGroup: mocks.review, teamStates: mocks.states, teamPeerConfig: mocks.peerConfig }));
vi.mock('@/hooks/useRuntimeDetections', () => ({
  useRuntimeDetections: () => ({ detections: {
    builtin: { installed: true }, dsh: { installed: true }, codex: { installed: true },
    'claude-code': { installed: true }, antigravity: { installed: true },
  } }),
}));
import TeamAi from './TeamAi';

const project: Project = { id: 'workspace', agentId: 'agent', name: 'Support department', path: '/workspace', purpose: 'team-ai', providerId: null, permissionMode: null };
const now = Date.now();
const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
const metadata: SessionMetadata = { id: 'session-a', agentDir: '/workspace', title: 'Budget analysis', createdAt: iso(90), lastActiveAt: iso(5), runtime: 'builtin', model: 'model-a', configSnapshotAt: 'observed', mcpEnabledServers: ['mcp-a'] };
const earlier: SessionMetadata = { ...metadata, id: 'session-b', title: 'Earlier analysis', lastActiveAt: iso(3000) };
const peer: TeamPeer = { id: 'group:room', access: 'approved', sessionKey: 'agent:agent:feishu:group:room', sourceId: 'room', sourceType: 'group', name: 'Planning room', sessionId: 'session-a', sessionIds: ['session-a', 'session-b', 'session-gone'], hasProfile: false };
const privatePeer: TeamPeer = { id: 'private:u1', access: 'bound', sessionKey: 'agent:agent:feishu:private:u1', sourceId: 'u1', sourceType: 'private', name: 'Li', sessionId: null, sessionIds: [], hasProfile: false };
const channel: TeamChannel = { channelId: 'bot-a', platform: 'feishu', name: 'Department Bot', online: true, enabled: true, status: 'online', peers: [privatePeer, peer] };
const selectionA = { kind: 'product-provider', providerId: 'provider-a', model: 'model-a' } as const;
const selectionC = { kind: 'product-provider', providerId: 'provider-a', model: 'model-c' } as const;
const selectionB = { kind: 'product-provider', providerId: 'provider-b', model: 'model-b' } as const;
const view = (overrides: Partial<TeamPeerConfig> = {}): TeamPeerConfig => ({
  config: { runtime: 'builtin', providerId: 'provider-a', model: 'model-a', reasoningEffort: 'default', mcpEnabledServers: ['mcp-a'], enabledPluginIds: [], enabledOfficialToolIds: [] },
  custom: false,
  models: [
    { group: 'Department provider', name: 'Current model', isCurrent: true, appliesNow: true, selection: selectionA },
    { group: 'Department provider', name: 'Sibling model', isCurrent: false, appliesNow: true, selection: selectionC },
    { group: 'Other provider', name: 'Other model', isCurrent: false, appliesNow: false, selection: selectionB },
  ],
  effortChoices: ['low', 'high'],
  tools: { canManageExtensions: true, mcp: [{ id: 'mcp-a', name: 'Department MCP' }], plugins: [{ id: 'plugin-a', name: 'Department plugin' }], official: [{ id: 'image-understanding', name: 'Official tool' }] },
  ...overrides,
});
const props = () => ({ isActive: true, onCreate: vi.fn(), onSelectProject: vi.fn(), onOpenSession: vi.fn(), onOpenWorkspace: vi.fn() });
const selectPeer = async (name = 'Planning room') => fireEvent.click(await screen.findByRole('option', { name: new RegExp(name) }));
const row = (label: string) => screen.getByRole('group', { name: label });
const openConfig = async () => {
  fireEvent.click(await screen.findByRole('button', { name: /teamAi.config.title/ }));
  await screen.findByRole('group', { name: 'teamAi.model' });
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.listeners.clear();
  mocks.projects = [project];
  mocks.states.mockResolvedValue({ states: [] });
  mocks.channels.mockResolvedValue({ channels: [channel] });
  mocks.sessions.mockResolvedValue([metadata, earlier]);
  mocks.enable.mockResolvedValue(undefined);
  mocks.peerConfig.mockResolvedValue(view());
  mocks.openPath.mockResolvedValue(undefined);
  mocks.action.mockResolvedValue({ success: true });
});

describe('Team AI list', () => {
  it('moves selection and keyboard focus together inside the active list', async () => {
    const user = userEvent.setup();
    mocks.channels.mockResolvedValue({ channels: [channel, { ...channel, channelId: 'bot-b', peers: [privatePeer] }] });
    render(<TeamAi {...props()} />);
    const other = render(<TeamAi {...props()} />);
    const rows = await within(other.container).findAllByRole('option');
    expect(rows).toHaveLength(3);
    const detail = within(other.container).getByRole('main', { hidden: true });
    rows[0].focus();
    for (const [key, index] of [
      ['ArrowDown', 1], ['ArrowDown', 2], ['ArrowDown', 2],
      ['ArrowUp', 1], ['ArrowUp', 0], ['ArrowUp', 0],
    ] as const) {
      await user.keyboard(`{${key}}`);
      expect(rows[index]).toHaveFocus();
      expect(rows[index]).toHaveAttribute('aria-selected', 'true');
      expect(detail).toHaveClass('hidden'); // keep the list visible in the narrow layout
    }
    for (const [key, index] of [['{Enter}', 1], [' ', 2]] as const) {
      rows[index].focus();
      await user.keyboard(key);
      expect(rows[index]).toHaveAttribute('aria-selected', 'true');
      expect(detail).not.toHaveClass('hidden');
      fireEvent.click(within(detail).getByRole('button', { name: 'teamAi.back' }));
    }
  });

  it('locks conflicting writes across contacts but keeps history openable until a failed action settles', async () => {
    let fail!: () => void;
    mocks.action.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error('busy')); }));
    const page = props();
    render(<TeamAi {...page} />);
    await selectPeer('Li');
    fireEvent.click(screen.getByRole('button', { name: 'teamAi.new' }));
    expect(screen.getByRole('button', { name: 'teamAi.creating' })).toBeDisabled();
    await selectPeer();
    const create = screen.getByRole('button', { name: 'teamAi.new' });
    expect(create).toBeDisabled();
    fireEvent.click(await screen.findByRole('button', { name: /Earlier analysis/ }));
    expect(page.onOpenSession).toHaveBeenCalledWith(earlier, project);
    await act(async () => fail());
    expect(create).toBeEnabled();
    expect(screen.queryByText('busy')).not.toBeInTheDocument();
    fireEvent.click(create);
    await waitFor(() => expect(mocks.action).toHaveBeenLastCalledWith('agent', 'bot-a', peer, { kind: 'new' }));
  });

  it('scopes shortcuts to one Bot, keeps its channel settings and clears the filter explicitly', async () => {
    const pending = { ...peer, access: 'pending' as const, name: 'Apply here', id: 'pending', sessionKey: null, sessionId: null, sessionIds: [] };
    const channels = [
      { ...channel, peers: [pending, peer, privatePeer] },
      { ...channel, channelId: 'bot-b', name: 'Other bot', peers: [{ ...pending, name: 'Other request' }] },
    ];
    mocks.channels.mockResolvedValue({ channels });
    const page = props();
    const { rerender } = render(<TeamAi {...page} projectId={project.id} filter={{ channelId: 'bot-a', kind: 'pending' }} />);
    await screen.findByRole('option', { name: /Apply here/ });
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'teamAi.access.allow' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'teamAi.filters.clear' }));
    expect(page.onSelectProject).toHaveBeenCalledWith(project.id, undefined);
    rerender(<TeamAi {...page} projectId={project.id} filter={{ channelId: 'bot-a', kind: 'group' }} />);
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(screen.getByRole('option')).toHaveTextContent('Planning room');
    rerender(<TeamAi {...page} projectId={project.id} filter={{ channelId: 'bot-a', kind: 'custom' }} />);
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(screen.getByText('teamAi.filters.empty')).toBeInTheDocument();
    rerender(<TeamAi {...page} projectId={project.id} />);
    expect(screen.getAllByRole('option')).toHaveLength(4);
    expect(screen.queryByRole('button', { name: 'teamAi.access.allow' })).toBeNull();
  });

  it('never applies a stale channel shortcut to the default team when its project is gone', async () => {
    render(<TeamAi {...props()} projectId="removed" filter={{ channelId: 'bot-a', kind: 'pending' }} />);
    await screen.findByRole('option', { name: /Planning room/ });
    expect(screen.getAllByRole('option')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'teamAi.filters.clear' })).toBeNull();
  });

  it('opens the desktop main chat even without a channel', async () => {
    mocks.channels.mockResolvedValue({ channels: [] });
    const open = vi.fn();
    render(<TeamAi {...props()} onOpenPrimarySession={open} />);
    fireEvent.click(await screen.findByRole('button', { name: 'teamAi.primary' }));
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: 'workspace' }));
  });

  it('lists every peer flat, most recent first, with its kind and Bot', async () => {
    render(<TeamAi {...props()} />);
    const options = await screen.findAllByRole('option');
    expect(options.map(option => option.textContent)).toEqual([
      expect.stringContaining('Planning room'),
      expect.stringContaining('Li'),
    ]);
    expect(options[0]).toHaveTextContent('teamAi.group');
    expect(options[0]).toHaveTextContent('Department Bot');
    expect(screen.getByText('teamAi.selectPeer')).toBeInTheDocument();
  });

  it('marks only what needs attention and keeps disabled Bots browsable', async () => {
    mocks.channels.mockResolvedValue({ channels: [{ ...channel, enabled: false, online: false, status: 'stopped' }] });
    mocks.states.mockResolvedValue({ states: [{ channelId: 'bot-a', sessionKey: peer.sessionKey, sessionId: 'session-a', state: 'error' }] });
    render(<TeamAi {...props()} />);
    const planning = await screen.findByRole('option', { name: /Planning room/ });
    expect(within(planning).getByLabelText('teamAi.status.error')).toBeInTheDocument();
    // Bot status is stated once, on the Bot, not repeated on each conversation.
    expect(within(screen.getByRole('region', { name: 'teamAi.connectedChannels' })).getByText('teamAi.disabled')).toBeInTheDocument();
    expect(within(planning).queryByText('teamAi.disabled')).toBeNull();
    fireEvent.click(planning);
    expect(await screen.findByText('teamAi.channelOff')).toBeInTheDocument();
    await openConfig();
    expect(within(row('teamAi.model')).getByRole('button')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'teamAi.new' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'teamAi.enable' }));
    await waitFor(() => expect(mocks.enable).toHaveBeenCalledWith('agent', 'bot-a'));
    expect(mocks.action).not.toHaveBeenCalled();
  });

  it('distinguishes a failed Channel read from a Bot without conversations', async () => {
    mocks.channels.mockResolvedValue({ channels: [{ ...channel, peers: [], loadError: 'State file unreadable' }, { ...channel, channelId: 'bot-b', name: 'Quiet Bot', peers: [] }] });
    render(<TeamAi {...props()} />);
    const bots = await screen.findByRole('region', { name: 'teamAi.connectedChannels' });
    expect(within(bots).getByText('teamAi.loadFailedRetry')).toBeInTheDocument();
    expect(within(bots).getByText('Quiet Bot')).toBeInTheDocument();
    expect(screen.getByText('teamAi.noPeers')).toBeInTheDocument();
    const reads = mocks.channels.mock.calls.length;
    fireEvent.click(within(bots).getByText('teamAi.loadFailedRetry'));
    await waitFor(() => expect(mocks.channels.mock.calls.length).toBeGreaterThan(reads));
  });

  it('keeps same-platform Bots with identical peer keys separately targeted', async () => {
    mocks.channels.mockResolvedValue({ channels: [channel, { ...channel, channelId: 'bot-b', name: 'Second Bot', peers: [{ ...peer, sessionId: 'session-b', sessionIds: ['session-a', 'session-b'] }] }] });
    render(<TeamAi {...props()} />);
    fireEvent.click(await screen.findByRole('option', { name: /Planning room.*Second Bot/ }));
    fireEvent.contextMenu(await screen.findByRole('button', { name: /Budget analysis/ }), { clientX: 40, clientY: 70 });
    fireEvent.click(await screen.findByText('teamAi.setCurrentMenu'));
    await waitFor(() => expect(mocks.action).toHaveBeenCalledWith('agent', 'bot-b', expect.objectContaining({ sessionId: 'session-b' }), { kind: 'setPrimary', sessionId: 'session-a' }));
  });
});

describe('Team AI peer detail', () => {
  it('shows exact stats, a collapsed config summary and no transcript', async () => {
    mocks.sessions.mockResolvedValue([{ ...metadata, stats: { turnCount: 4, totalInputTokens: 0, totalOutputTokens: 0 } }, { ...earlier, lastActiveAt: iso(60 * 24 * 8), stats: { turnCount: 3, totalInputTokens: 0, totalOutputTokens: 0 } }]);
    render(<TeamAi {...props()} />);
    await selectPeer();
    expect(await screen.findByText('7')).toBeInTheDocument(); // total turns
    expect(screen.getByText('1')).toBeInTheDocument(); // only one Session active in the last 7 days
    const config = await screen.findByRole('button', { name: /teamAi.config.title/ });
    expect(config).toHaveAttribute('aria-expanded', 'false');
    await waitFor(() => expect(config).toHaveTextContent('Current model'));
    expect(config).toHaveTextContent('teamAi.profile.default');
    expect(mocks.peerConfig).toHaveBeenCalledWith('agent', 'bot-a', peer.sessionKey);
  });

  it('edits the peer config and reports when only new Sessions take the change', async () => {
    mocks.action.mockResolvedValue({ success: true, peerProfile: 'saved', sessionApply: 'skipped' });
    render(<TeamAi {...props()} />);
    await selectPeer();
    await openConfig();
    fireEvent.click(within(row('teamAi.model')).getByRole('button'));
    fireEvent.click(await screen.findByRole('button', { name: 'Other provider' }));
    expect(await screen.findByText('teamAi.config.laterTag')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Other model'));
    await waitFor(() => expect(mocks.action).toHaveBeenCalledWith('agent', 'bot-a', peer, { kind: 'updateConfig', change: { selection: selectionB } }));
    expect(await screen.findByText('teamAi.done.savedAsOwnteamAi.apply.skipped')).toBeInTheDocument();
    expect(mocks.patch).not.toHaveBeenCalled();
  });

  it('offers a new conversation when the current Session cannot take the change', async () => {
    mocks.action.mockResolvedValueOnce({ success: true, peerProfile: 'saved', sessionApply: 'skipped' });
    render(<TeamAi {...props()} />);
    await selectPeer();
    await openConfig();
    fireEvent.click(within(row('teamAi.runtime')).getByRole('button'));
    fireEvent.click(await screen.findByText('MyAgents (DeepSeek Harness)'));
    await waitFor(() => expect(mocks.action).toHaveBeenCalledWith('agent', 'bot-a', peer, { kind: 'updateConfig', change: { runtime: 'dsh' } }));
    expect(await screen.findByText('teamAi.config.needsNewMessage')).toBeInTheDocument();
    expect(mocks.action.mock.calls.some(call => call[3].kind === 'new')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'teamAi.config.needsNewConfirm' }));
    await waitFor(() => expect(mocks.action).toHaveBeenLastCalledWith('agent', 'bot-a', peer, { kind: 'new' }));
  });

  it('waits to offer a new Session when a slow refresh overlaps a later write', async () => {
    const refresh = Promise.withResolvers<SessionMetadata[]>();
    const save = Promise.withResolvers<{ success: boolean }>();
    mocks.action.mockResolvedValueOnce({ success: true, peerProfile: 'saved', sessionApply: 'skipped' })
      .mockReturnValueOnce(save.promise);
    render(<TeamAi {...props()} />);
    await selectPeer();
    await openConfig();
    mocks.sessions.mockReturnValueOnce(refresh.promise);
    fireEvent.click(within(row('teamAi.runtime')).getByRole('button'));
    fireEvent.click(await screen.findByText('MyAgents (DeepSeek Harness)'));
    await waitFor(() => expect(mocks.sessions).toHaveBeenCalledTimes(2));
    fireEvent.click(within(row('teamAi.tools')).getByRole('button'));
    fireEvent.click(await screen.findByRole('switch', { name: 'Official tool' }));
    expect(mocks.action).toHaveBeenCalledTimes(2);

    await act(async () => refresh.resolve([metadata, earlier]));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await act(async () => save.resolve({ success: true }));
    fireEvent.click(await screen.findByRole('button', { name: 'teamAi.config.needsNewConfirm' }));
    expect(mocks.action).toHaveBeenLastCalledWith('agent', 'bot-a', peer, { kind: 'new' });
  });

  it('asks nothing when the change reached the current Session', async () => {
    mocks.action.mockResolvedValueOnce({ success: true, peerProfile: 'saved', sessionApply: 'applied' });
    render(<TeamAi {...props()} />);
    await selectPeer();
    await openConfig();
    fireEvent.click(within(row('teamAi.runtime')).getByRole('button'));
    fireEvent.click(await screen.findByText('MyAgents (DeepSeek Harness)'));
    await waitFor(() => expect(mocks.action).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.channels.mock.calls.length).toBeGreaterThan(1));
    expect(screen.queryByText('teamAi.config.needsNewMessage')).not.toBeInTheDocument();
    expect(screen.queryByText('teamAi.config.differs')).not.toBeInTheDocument();
  });

  it.each(['peer', 'rebound', 'removed', 'agent'])('drops a delayed new Session confirmation when the target changes (%s)', async change => {
    let finish!: () => void;
    mocks.action.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ success: true, peerProfile: 'saved', sessionApply: 'skipped' });
    }));
    const page = props();
    const { rerender } = render(<TeamAi {...page} projectId={project.id} />);
    await selectPeer();
    await openConfig();
    fireEvent.click(within(row('teamAi.runtime')).getByRole('button'));
    fireEvent.click(await screen.findByText('MyAgents (DeepSeek Harness)'));
    expect(mocks.action).toHaveBeenCalledOnce();
    if (change === 'peer') {
      await selectPeer('Li');
      expect(screen.getByRole('heading', { name: 'Li' })).toBeVisible();
    } else if (change === 'agent') {
      mocks.projects = [project, { ...project, id: 'other', agentId: 'agent-b', path: '/other' }];
      rerender(<TeamAi {...page} projectId="other" />);
    } else {
      mocks.channels.mockResolvedValue({ channels: [{ ...channel,
        peers: change === 'removed' ? [privatePeer] : [{ ...peer, sessionId: 'session-b' }],
      }] });
    }
    await act(async () => finish());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(mocks.action).toHaveBeenCalledOnce();
  });

  it('keeps reset feedback after the sole custom peer leaves the filter', async () => {
    mocks.channels.mockResolvedValueOnce({ channels: [{ ...channel, peers: [{ ...peer, hasProfile: true }] }] });
    mocks.peerConfig.mockResolvedValue(view({ custom: true }));
    render(<TeamAi {...props()} projectId={project.id} filter={{ channelId: channel.channelId, kind: 'custom' }} />);
    await openConfig();
    fireEvent.click(screen.getByRole('button', { name: 'teamAi.profile.reset' }));
    fireEvent.click(await screen.findByRole('button', { name: 'teamAi.profile.resetConfirm' }));
    expect(await screen.findByText('teamAi.filters.empty')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('teamAi.profile.resetDone');
  });

  it('restores Agent defaults for a peer that owns its settings', async () => {
    mocks.peerConfig.mockResolvedValue(view({ custom: true }));
    render(<TeamAi {...props()} />);
    await selectPeer();
    await openConfig();
    expect(screen.getAllByText('teamAi.profile.custom').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'teamAi.profile.reset' }));
    fireEvent.click(await screen.findByRole('button', { name: 'teamAi.profile.resetConfirm' }));
    await waitFor(() => expect(mocks.action).toHaveBeenCalledWith('agent', 'bot-a', expect.objectContaining({ sessionKey: peer.sessionKey }), { kind: 'clearProfile' }));
  });

  it('lets a peer remove a globally disabled browser from a saved conflict without editing the Agent', async () => {
    mocks.peerConfig.mockResolvedValue(view({
      config: { ...view().config, mcpEnabledServers: ['mcp-a', 'myagents-browser', 'playwright'] },
      tools: { ...view().tools, mcp: [{ id: 'playwright', name: 'Playwright' }, { id: 'myagents-browser', name: 'Managed' }] },
    }));
    render(<TeamAi {...props()} />);
    await selectPeer();
    await openConfig();
    fireEvent.click(within(row('teamAi.tools')).getByRole('button'));
    expect(await screen.findByText('toolbox.browserSelection.conflict')).toBeInTheDocument();
    expect(mocks.action).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('switch', { name: 'Managed' }));
    await waitFor(() => expect(mocks.action).toHaveBeenCalledWith('agent', 'bot-a', peer, {
      kind: 'updateConfig', change: { tools: { mcpEnabledServers: ['mcp-a', 'playwright'], enabledPluginIds: [], enabledOfficialToolIds: [] } },
    }));
  });

  it('saves each tool toggle as a whole tool set and keeps native CLI extensions read-only', async () => {
    render(<TeamAi {...props()} />);
    await selectPeer();
    await openConfig();
    fireEvent.click(within(row('teamAi.tools')).getByRole('button'));
    fireEvent.click(await screen.findByRole('switch', { name: 'Official tool' }));
    await waitFor(() => expect(mocks.action).toHaveBeenCalledWith('agent', 'bot-a', peer, {
      kind: 'updateConfig', change: { tools: { mcpEnabledServers: ['mcp-a'], enabledPluginIds: [], enabledOfficialToolIds: ['image-understanding'] } },
    }));
  });

  it('builds each tool toggle on the previous one, even before the config view refreshes', async () => {
    let release!: () => void;
    mocks.action.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ success: true, peerProfile: 'saved', sessionApply: 'applied' }); }));
    render(<TeamAi {...props()} />);
    await selectPeer();
    await openConfig();
    fireEvent.click(within(row('teamAi.tools')).getByRole('button'));
    fireEvent.click(await screen.findByRole('switch', { name: 'Official tool' }));
    mocks.peerConfig.mockReturnValueOnce(new Promise(() => {}));
    release();
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Department plugin' })).toBeEnabled());
    fireEvent.click(screen.getByRole('switch', { name: 'Department plugin' }));
    await waitFor(() => expect(mocks.action).toHaveBeenLastCalledWith('agent', 'bot-a', peer, {
      kind: 'updateConfig', change: { tools: { mcpEnabledServers: ['mcp-a'], enabledPluginIds: ['plugin-a'], enabledOfficialToolIds: ['image-understanding'] } },
    }));
  });

  it.each(['rejected', 'failed', 'saved', 'recovered'])('uses the last confirmed tools for another toggle (%s)', async outcome => {
    if (outcome === 'rejected' || outcome === 'recovered') mocks.action.mockRejectedValueOnce('Channel is stopping');
    else mocks.action.mockResolvedValueOnce({ success: false, peerProfile: outcome, sessionApply: 'failed' });
    render(<TeamAi {...props()} />);
    await selectPeer();
    await openConfig();
    fireEvent.click(within(row('teamAi.tools')).getByRole('button'));
    const first = await screen.findByRole('switch', { name: 'Official tool' });
    const saved = outcome === 'saved' || outcome === 'recovered';
    if (outcome === 'saved') mocks.peerConfig.mockReturnValueOnce(new Promise(() => {}));
    if (outcome === 'recovered') {
      mocks.peerConfig.mockResolvedValue(view({ config: { ...view().config, enabledOfficialToolIds: ['image-understanding'] } }));
    }
    fireEvent.click(first);
    await waitFor(() => expect(mocks.peerConfig).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(first).toHaveAttribute('aria-checked', String(saved)));
    const second = screen.getByRole('switch', { name: 'Department plugin' });
    expect(second).toBeEnabled();
    fireEvent.click(second);
    await waitFor(() => expect(mocks.action).toHaveBeenLastCalledWith('agent', 'bot-a', peer, {
      kind: 'updateConfig', change: { tools: {
        mcpEnabledServers: ['mcp-a'], enabledPluginIds: ['plugin-a'], enabledOfficialToolIds: saved ? ['image-understanding'] : [],
      } },
    }));
  });

  it('requires a fresh tool set after losing a receipt, including when the first read fails', async () => {
    mocks.action.mockRejectedValueOnce('lost receipt');
    render(<TeamAi {...props()} />);
    await selectPeer();
    await openConfig();
    const read = Promise.withResolvers<ReturnType<typeof view>>();
    mocks.peerConfig.mockReturnValueOnce(read.promise);
    fireEvent.click(within(row('teamAi.tools')).getByRole('button'));
    fireEvent.click(await screen.findByRole('switch', { name: 'Official tool' }));
    await waitFor(() => expect(mocks.peerConfig).toHaveBeenCalledTimes(2));
    const plugin = screen.getByRole('switch', { name: 'Department plugin' });
    expect(plugin).toBeDisabled();
    read.reject(new Error('unavailable'));
    const retry = await screen.findByRole('button', { name: 'teamAi.retry' });
    mocks.peerConfig.mockResolvedValue(view({ config: { ...view().config, enabledOfficialToolIds: ['image-understanding'] } }));
    fireEvent.click(retry);
    await waitFor(() => expect(within(row('teamAi.tools')).getByRole('button')).toBeEnabled());
    fireEvent.click(within(row('teamAi.tools')).getByRole('button'));
    fireEvent.click(await screen.findByRole('switch', { name: 'Department plugin' }));
    expect(mocks.action).toHaveBeenLastCalledWith('agent', 'bot-a', peer, {
      kind: 'updateConfig', change: { tools: {
        mcpEnabledServers: ['mcp-a'], enabledPluginIds: ['plugin-a'], enabledOfficialToolIds: ['image-understanding'],
      } },
    });
  });

  it('says the settings were saved when the current Session could not take them', async () => {
    mocks.action.mockResolvedValue({ success: false, peerProfile: 'saved', sessionApply: 'failed', error: 'Session Sidecar failed to start' });
    render(<TeamAi {...props()} />);
    await selectPeer();
    await openConfig();
    fireEvent.click(within(row('teamAi.effort')).getByRole('button'));
    fireEvent.click(await screen.findByText('teamAi.efforts.high'));
    expect(await screen.findByText('teamAi.apply.failed Session Sidecar failed to start')).toBeInTheDocument();
  });

  it('shows a config read failure with a retry instead of loading forever', async () => {
    mocks.peerConfig.mockRejectedValueOnce(new Error('Global Sidecar unavailable'));
    render(<TeamAi {...props()} />);
    await selectPeer();
    fireEvent.click(await screen.findByRole('button', { name: /teamAi.config.title/ }));
    expect(await screen.findByText('teamAi.config.loadFailed')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'teamAi.retry' }));
    expect(await screen.findByRole('group', { name: 'teamAi.model' })).toBeInTheDocument();
  });

  it('keeps native CLI MCP and plugins read-only', async () => {
    mocks.peerConfig.mockResolvedValue(view({ config: { runtime: 'codex', runtimeSource: 'system-cli', model: 'cli' }, tools: { ...view().tools, canManageExtensions: false } }));
    render(<TeamAi {...props()} />);
    await selectPeer();
    await openConfig();
    fireEvent.click(within(row('teamAi.tools')).getByRole('button'));
    expect(await screen.findByRole('switch', { name: 'Department MCP' })).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'Official tool' })).toBeEnabled();
  });
});

describe('Team AI sessions', () => {
  const dot = (row: HTMLElement) => row.querySelector('[data-tab-activity-indicator="generating"]');

  it('lists current and earlier Sessions together: current tag first, green dot only while running, no status text', async () => {
    mocks.states.mockResolvedValue({ states: [
      { channelId: 'bot-a', sessionKey: peer.sessionKey, sessionId: 'session-a', state: null },
      { channelId: 'bot-a', sessionKey: peer.sessionKey, sessionId: 'session-b', state: 'running' },
    ] });
    const page = props();
    render(<TeamAi {...page} />);
    await selectPeer();
    const current = await screen.findByRole('button', { name: /Budget analysis/ });
    const tag = within(current).getByText('teamAi.currentTag');
    expect(tag.compareDocumentPosition(within(current).getByText('Budget analysis')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(dot(current)).toBeNull();
    expect(within(current).queryByText(/teamAi.status/)).toBeNull();
    const history = screen.getByRole('button', { name: /Earlier analysis/ });
    expect(dot(history)).not.toBeNull();
    expect(screen.getByText('teamAi.deletedCount')).toBeInTheDocument();
    fireEvent.click(history);
    expect(page.onOpenSession).toHaveBeenCalledWith(earlier, project);
    fireEvent.click(current);
    expect(page.onOpenSession).toHaveBeenCalledWith(metadata, project);
  });

  it('shows session action failures next to the list, even with the config collapsed', async () => {
    mocks.action.mockResolvedValue({ success: false, error: 'Binding failed', createdSessionId: 'session-new-1234' });
    render(<TeamAi {...props()} />);
    await selectPeer();
    fireEvent.click(await screen.findByRole('button', { name: 'teamAi.new' }));
    expect(await screen.findByText('Binding failed teamAi.createdUnbound')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /teamAi.config.title/ })).toHaveAttribute('aria-expanded', 'false');
  });

  it('sets an earlier Session as current from its floating menu, only for the peer that owns it', async () => {
    render(<TeamAi {...props()} />);
    await selectPeer();
    const history = await screen.findByRole('button', { name: /Earlier analysis/ });
    fireEvent.click(within(history.parentElement!).getByTitle('teamAi.peerMenu'));
    fireEvent.click(await screen.findByRole('button', { name: 'teamAi.setCurrentMenu' }));
    await waitFor(() => expect(mocks.action).toHaveBeenCalledWith('agent', 'bot-a', peer, { kind: 'setPrimary', sessionId: 'session-b' }));
  });

  it.each([['zh-CN', '正在启动'], ['en-US', 'Starting']])('labels the list activity with real %s translations', async (locale, label) => {
    await i18n.changeLanguage(locale);
    mocks.translate.mockImplementation((key, options) => String(i18n.t(key, { ...options, ns: 'app' })));
    mocks.states.mockResolvedValue({ states: [{ channelId: 'bot-a', sessionKey: peer.sessionKey, sessionId: 'session-a', state: 'starting' }] });
    render(<TeamAi {...props()} />);
    expect(await screen.findByTitle(label)).toBeInTheDocument();
  });
});

describe('Team AI header and connected Channels', () => {
  it('lists connected Bots above the conversation list, without a search box, each opening its own settings', async () => {
    render(<TeamAi {...props()} />);
    const bots = await screen.findByRole('region', { name: 'teamAi.connectedChannels' });
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(within(bots).getByTitle('teamAi.channelSettings'));
    expect(await screen.findByTestId('channel-page')).toHaveAttribute('data-entry', JSON.stringify({ view: 'detail', channelId: 'bot-a' }));
    expect(screen.queryByTestId('workspace-config-panel')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'close channel page' }));
    expect(screen.queryByTestId('channel-page')).toBeNull();
    expect(screen.queryByTestId('workspace-config-panel')).toBeNull();
  });

  it('opens the whole Agent settings panel only from Agent settings', async () => {
    render(<TeamAi {...props()} />);
    await screen.findAllByRole('option');
    fireEvent.click(screen.getByRole('button', { name: /teamAi.agentSettings/ }));
    expect(await screen.findByTestId('workspace-config-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('channel-page')).toBeNull();
  });

  it.each([project.id, undefined])('keeps the opened workspace identity across demotion and a path change (tab=%s)', async projectId => {
    const other = { ...project, id: 'other', agentId: 'other-agent', path: '/other', name: 'Other Team' };
    mocks.projects = [project, other];
    const page = props();
    const { rerender } = render(<TeamAi {...page} projectId={projectId} />);
    const open = () => fireEvent.click(screen.getByRole('button', { name: 'teamAi.agentSettings' }));
    open();
    const editor = await screen.findByTestId('workspace-config-panel');
    expect(editor).toHaveAttribute('data-project', project.id);
    mocks.projects = [{ ...project, path: '/moved', purpose: undefined }, other];
    rerender(<TeamAi {...page} projectId={projectId} />);
    expect(screen.getByRole('button', { name: 'teamAi.switchAgent' })).toHaveTextContent('Other Team');
    expect(editor).toHaveAttribute('data-project', project.id);
    expect(editor).toHaveAttribute('data-path', '/moved');
    expect(editor).toHaveAttribute('data-closing', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
    open();
    expect(await screen.findByTestId('workspace-config-panel')).toHaveAttribute('data-project', 'other');
  });

  it('keeps the last workspace editor mounted and requests a guarded close only if the workspace vanishes', async () => {
    const page = props();
    const { rerender } = render(<TeamAi {...page} />);
    fireEvent.click(screen.getByRole('button', { name: 'teamAi.agentSettings' }));
    const editor = await screen.findByTestId('workspace-config-panel');
    mocks.projects = [{ ...project, purpose: undefined }];
    rerender(<TeamAi {...page} />);
    expect(screen.getByTestId('workspace-config-panel')).toBe(editor);
    expect(editor).toHaveAttribute('data-closing', 'false');
    mocks.projects = [];
    rerender(<TeamAi {...page} />);
    expect(editor).toHaveAttribute('data-closing', 'true');
  });

  it('never stacks the settings panel under a Channel page, even when reached by keyboard', async () => {
    render(<TeamAi {...props()} />);
    const bots = await screen.findByRole('region', { name: 'teamAi.connectedChannels' });
    fireEvent.click(within(bots).getByTitle('teamAi.channelSettings'));
    expect(await screen.findByTestId('channel-page')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'teamAi.agentSettings' }));
    expect(screen.queryByTestId('channel-page')).toBeNull();
    expect(screen.getByTestId('workspace-config-panel')).toBeInTheDocument();
  });

  it('adds a Bot from the connected Channels heading', async () => {
    render(<TeamAi {...props()} />);
    const bots = await screen.findByRole('region', { name: 'teamAi.connectedChannels' });
    fireEvent.click(within(bots).getByRole('button', { name: 'teamAi.connectBot' }));
    expect(await screen.findByTestId('channel-page')).toHaveAttribute('data-entry', JSON.stringify({ view: 'add' }));
    expect(screen.queryByTestId('workspace-config-panel')).toBeNull();
  });

  it('times each conversation by its current Session, exactly as the detail shows it', async () => {
    // An earlier Session finished more recently; the list still follows the current one.
    mocks.sessions.mockResolvedValue([{ ...metadata, lastActiveAt: iso(90) }, { ...earlier, lastActiveAt: iso(2) }]);
    render(<TeamAi {...props()} />);
    const option = await screen.findByRole('option', { name: /Planning room/ });
    const label = within(option).getByText(/ago|前/);
    fireEvent.click(option);
    const current = await screen.findByRole('button', { name: /Budget analysis/ });
    expect(within(current).getByText(label.textContent!)).toBeInTheDocument();
  });

  it('opens the workspace folder in the file manager and connects a Bot through the add-Channel page', async () => {
    render(<TeamAi {...props()} />);
    await screen.findAllByRole('option');
    fireEvent.click(screen.getByTitle('teamAi.agentMenu'));
    fireEvent.click(await screen.findByRole('button', { name: 'teamAi.openFolder' }));
    expect(mocks.openPath).toHaveBeenCalledWith({ fullPath: '/workspace', workspace: '/workspace' });
    fireEvent.click(screen.getByTitle('teamAi.agentMenu'));
    const menuItem = (await screen.findAllByRole('button', { name: 'teamAi.connectBot' })).find(button => !button.closest('[aria-label="teamAi.connectedChannels"]'))!;
    fireEvent.click(menuItem);
    expect(await screen.findByTestId('channel-page')).toHaveAttribute('data-entry', JSON.stringify({ view: 'add' }));
    expect(screen.queryByTestId('workspace-config-panel')).toBeNull();
  });
});

describe('Team AI workspaces', () => {
  it('keeps the first workspace confirmation on failure and retries the same project', async () => {
    mocks.projects = [{ ...project, displayName: 'Support', purpose: undefined }];
    const page = props();
    let reject!: (error: Error) => void;
    mocks.patch.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    render(<TeamAi {...page} />);
    fireEvent.click(screen.getByRole('button', { name: 'teamAi.join' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Support/ }));
    const dialog = within(screen.getByRole('alertdialog'));
    expect(screen.getByRole('alertdialog')).toHaveTextContent('teamAi.memoryUpdateOn');
    expect(screen.getByRole('alertdialog')).toHaveTextContent('teamAi.memoryEvolutionOn');
    const join = dialog.getByRole('button', { name: 'teamAi.join' });
    fireEvent.click(join);
    expect(join).toBeDisabled();
    await act(async () => reject(new Error('Cannot save workspace')));
    expect(dialog.getByRole('alert')).toHaveTextContent('Cannot save workspace');
    expect(page.onSelectProject).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: 'teamAi.retry' }));
    await waitFor(() => expect(page.onSelectProject).toHaveBeenCalledWith(project.id));
    expect(mocks.patch.mock.calls).toEqual(Array(2).fill([project.id, { purpose: 'team-ai' }, { agentId: project.agentId, purpose: undefined }]));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('keeps a checklist error separate from joining and clears it when dismissed', async () => {
    const user = userEvent.setup();
    mocks.projects = [{ ...project, purpose: undefined }];
    mocks.openPath.mockRejectedValueOnce(new Error('Cannot open folder'));
    render(<TeamAi {...props()} />);
    const pick = async () => {
      await user.click(screen.getByRole('button', { name: 'teamAi.join' }));
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Support department/ }));
      return within(screen.getByRole('alertdialog'));
    };
    const dialog = await pick();
    await user.click(dialog.getByRole('button', { name: 'teamAi.reviewChecklist' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('Cannot open folder');
    expect(dialog.getByRole('button', { name: 'teamAi.join' })).toBeEnabled();
    await user.keyboard('{Escape}');
    expect((await pick()).queryByRole('alert')).toBeNull();
    expect(mocks.patch).not.toHaveBeenCalled();
  });

  it('keeps a retry when the purpose committed but runtime reconciliation failed', async () => {
    mocks.projects = [{ ...project, displayName: 'Support', purpose: undefined }];
    mocks.patch.mockRejectedValueOnce(new Error('sync failed'));
    const page = props();
    const view = render(<TeamAi {...page} />);
    fireEvent.click(screen.getByRole('button', { name: 'teamAi.join' }));
    fireEvent.click(screen.getByRole('button', { name: /Support/ }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'teamAi.join' }));
    await screen.findByText('sync failed');
    mocks.projects = [project];
    view.rerender(<TeamAi {...page} />);
    fireEvent.click(screen.getByRole('button', { name: 'teamAi.retry' }));
    await waitFor(() => expect(page.onSelectProject).toHaveBeenCalledWith(project.id));
    expect(mocks.patch).toHaveBeenLastCalledWith(project.id, { purpose: 'team-ai' },
      { agentId: project.agentId, purpose: 'team-ai' });
  });

  it('withdraws confirmation when another client archives the candidate', () => {
    const candidate = { ...project, displayName: 'Support department', purpose: undefined };
    mocks.projects = [candidate];
    const page = props();
    const view = render(<TeamAi {...page} />);
    fireEvent.click(screen.getByRole('button', { name: 'teamAi.join' }));
    fireEvent.click(screen.getByRole('button', { name: /Support department/ }));
    expect(screen.getByRole('alertdialog')).toBeVisible();
    mocks.projects = [{ ...candidate, archivedAt: '2026-10-24T00:00:00Z' }];
    view.rerender(<TeamAi {...page} />);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(mocks.patch).not.toHaveBeenCalled();
  });

  it('joins an existing workspace with a usage patch and preserves its identity', async () => {
    mocks.projects = [
      { ...project, displayName: 'Support department', purpose: undefined },
      { ...project, id: 'hidden', purpose: undefined, hidden: true },
      { ...project, id: 'archived', purpose: undefined, archivedAt: '2026-10-24T00:00:00Z' },
      { ...project, id: 'no-agent', purpose: undefined, agentId: undefined },
    ];
    const page = props();
    render(<TeamAi {...page} />);
    expect(screen.getByText('teamAi.onboarding.title')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'teamAi.join' }));
    const dialog = screen.getByRole('dialog', { name: 'teamAi.selectWorkspaceTitle' });
    expect(within(dialog).getAllByRole('button')).toHaveLength(2); // close + sole eligible workspace
    fireEvent.click(within(dialog).getByRole('button', { name: /Support department/ }));
    expect(mocks.patch).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'teamAi.join' }));
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledWith('workspace', { purpose: 'team-ai' }, { agentId: project.agentId, purpose: undefined }));
    expect(page.onSelectProject).toHaveBeenCalledWith('workspace');
  });

  it('dismisses the workspace picker with Escape and restores focus without changing config', async () => {
    const user = userEvent.setup();
    mocks.projects = [{ ...project, purpose: undefined }];
    render(<TeamAi {...props()} />);
    const trigger = screen.getByRole('button', { name: 'teamAi.join' });
    await user.click(trigger);
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(mocks.patch).not.toHaveBeenCalled();
  });

  it('switches Team AI from the header and removes only the usage tag', async () => {
    mocks.projects = [project, { ...project, id: 'new-team', agentId: 'new-agent', path: '/new-team', name: 'New Team' }];
    const page = props();
    render(<TeamAi {...page} projectId="new-team" />);
    await waitFor(() => expect(mocks.channels).toHaveBeenCalledWith('new-agent'));
    const switcher = screen.getByRole('button', { name: 'teamAi.switchAgent' });
    expect(switcher).toHaveTextContent('New Team');
    fireEvent.click(switcher);
    fireEvent.click(await screen.findByRole('menuitem', { name: /Support department/ }));
    expect(page.onSelectProject).toHaveBeenCalledWith('workspace');
  });

  it('distinguishes a failed page read from an empty Channel list', async () => {
    mocks.channels.mockRejectedValue(new Error('Config unreadable'));
    render(<TeamAi {...props()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Config unreadable');
    expect(screen.queryByText('teamAi.noChannelTitle')).toBeNull();
  });

  it('offers to connect a chatbot when the Agent has none', async () => {
    mocks.channels.mockResolvedValue({ channels: [] });
    render(<TeamAi {...props()} />);
    expect(await screen.findByText('teamAi.noChannelTitle')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /teamAi.connectBot/ }).length).toBeGreaterThan(0);
  });
});


describe('Team AI live discovery', () => {
  it('pauses while sidebar settings cover the panel and refreshes on return', async () => {
    render(<TeamAi {...props()} />);
    await screen.findAllByRole('option');
    const reads = mocks.channels.mock.calls.length;
    let release!: () => void;
    act(() => { release = registerCloseLayer(() => true, 200, true); });
    try {
      fireEvent.focus(window);
      expect(mocks.channels).toHaveBeenCalledTimes(reads);
      expect(mocks.listeners.has('im:group-permission-changed')).toBe(false);
    } finally {
      act(() => release());
    }
    await waitFor(() => expect(mocks.channels).toHaveBeenCalledTimes(reads + 1));
  });

  it('returns to the filtered list with feedback when the only pending group is approved', async () => {
    const waiting = { ...peer, access: 'pending' as const, sessionKey: null, sessionId: null, sessionIds: [] };
    mocks.channels.mockResolvedValueOnce({ channels: [{ ...channel, peers: [waiting] }] })
      .mockResolvedValue({ channels: [channel] });
    render(<TeamAi {...props()} projectId={project.id} filter={{ channelId: channel.channelId, kind: 'pending' }} />);
    fireEvent.click(await screen.findByRole('button', { name: 'teamAi.access.allow' }));
    expect(await screen.findByRole('status')).toHaveTextContent('teamAi.access.approved');
    expect(screen.getByText('teamAi.filters.empty')).toBeInTheDocument();
    expect(screen.queryByText('teamAi.selectPeer')).toBeNull();
    expect(screen.getByRole('button', { name: 'teamAi.filters.clear' })).toBeEnabled();
    expect(mocks.review).toHaveBeenCalledWith(channel.channelId, peer.sourceId, 'approve');
  });

  it('refreshes discovered peers immediately on channel config changes', async () => {
    render(<TeamAi {...props()} />);
    await screen.findByRole('option', { name: /Planning room/ });
    mocks.channels.mockResolvedValue({ channels: [{ ...channel, peers: [...channel.peers, { ...privatePeer, id: 'private:u2', name: 'Newly bound', sourceId: 'u2', sessionKey: null }] }] });
    mocks.listeners.get('im:bot-config-changed')?.({ payload: { botId: 'bot-a' } });
    expect(await screen.findByRole('option', { name: /Newly bound/ })).toBeInTheDocument();
  });

  it.each(['approve', 'reject'] as const)('handles %s for a group with no Session at the selected detail header', async decision => {
    const waiting = { ...peer, access: 'pending' as const, sessionKey: null, sessionId: null, sessionIds: [] };
    mocks.channels.mockResolvedValue({ channels: [{ ...channel, peers: [waiting, privatePeer] }] });
    mocks.review.mockImplementation(async () => {
      mocks.channels.mockResolvedValue({ channels: [{ ...channel, peers: decision === 'approve' ? [{ ...waiting, access: 'approved' }, privatePeer] : [privatePeer] }] });
    });
    render(<TeamAi {...props()} />);
    await selectPeer();
    expect(screen.getByText('teamAi.access.noConversation')).toBeInTheDocument();
    expect(mocks.peerConfig).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: decision === 'approve' ? 'teamAi.access.allow' : 'teamAi.access.reject' }));
    await waitFor(() => expect(mocks.review).toHaveBeenCalledWith('bot-a', 'room', decision));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'teamAi.access.allow' })).not.toBeInTheDocument());
    if (decision === 'approve') expect(screen.getByText('teamAi.access.approved')).toBeInTheDocument();
    else {
      expect(screen.queryByRole('option', { name: /Planning room/ })).not.toBeInTheDocument();
      expect(screen.getByRole('status')).toHaveTextContent('teamAi.access.rejected');
    }
    expect(mocks.action).not.toHaveBeenCalled();
  });

  it('keeps the buttons and an inline error after a failed review', async () => {
    mocks.channels.mockResolvedValue({ channels: [{ ...channel, peers: [{ ...peer, access: 'pending' }] }] });
    mocks.review.mockRejectedValue(new Error('Could not save approval'));
    render(<TeamAi {...props()} />); await selectPeer();
    fireEvent.click(screen.getByRole('button', { name: 'teamAi.access.allow' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save approval');
    expect(screen.getByRole('button', { name: 'teamAi.access.allow' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'teamAi.access.reject' })).toBeEnabled();
  });

  it.each(['approve', 'reject'] as const)('retains the confirmed %s result when the follow-up membership read fails', async decision => {
    mocks.channels.mockResolvedValue({ channels: [{ ...channel, peers: [{ ...peer, access: 'pending', sessionKey: null, sessionId: null, sessionIds: [] }] }] });
    mocks.review.mockImplementation(async () => { mocks.channels.mockRejectedValue(new Error('Membership refresh failed')); });
    render(<TeamAi {...props()} />); await selectPeer();
    fireEvent.click(screen.getByRole('button', { name: decision === 'approve' ? 'teamAi.access.allow' : 'teamAi.access.reject' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Membership refresh failed');
    expect(screen.queryByRole('button', { name: 'teamAi.access.allow' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'teamAi.access.reject' })).not.toBeInTheDocument();
    if (decision === 'approve') expect(screen.getByText('teamAi.access.approved')).toBeInTheDocument();
    else expect(screen.queryByRole('option', { name: /Planning room/ })).not.toBeInTheDocument();
  });

  it('disables duplicate review and leaves a newly selected peer alone on completion', async () => {
    let complete!: () => void;
    mocks.review.mockImplementation(() => new Promise<void>(resolve => { complete = resolve; }));
    mocks.channels.mockResolvedValue({ channels: [{ ...channel, peers: [{ ...peer, access: 'pending' }, privatePeer] }] });
    render(<TeamAi {...props()} />); await selectPeer();
    fireEvent.click(screen.getByRole('button', { name: 'teamAi.access.reject' }));
    expect(screen.getByRole('button', { name: 'teamAi.access.allow' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'teamAi.access.allow' }));
    expect(mocks.review).toHaveBeenCalledTimes(1);
    await selectPeer('Li');
    expect(screen.getByRole('button', { name: 'teamAi.new' })).toBeDisabled();
    complete();
    await waitFor(() => expect(screen.getByRole('button', { name: 'teamAi.new' })).toBeEnabled());
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Li' })).toBeInTheDocument());
    expect(screen.queryByText('teamAi.access.rejected')).not.toBeInTheDocument();
  });

  it.each(['open', 'blocked', 'approved'] as const)('does not offer pending approval for %s groups', async access => {
    mocks.channels.mockResolvedValue({ channels: [{ ...channel, peers: [{ ...peer, access }] }] });
    render(<TeamAi {...props()} />); await selectPeer();
    expect(screen.queryByRole('button', { name: 'teamAi.access.allow' })).not.toBeInTheDocument();
  });
});
