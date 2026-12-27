import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import WorkspaceGeneralTab from './WorkspaceGeneralTab';
import { CUSTOM_EVENTS } from '../../../shared/constants';
import type { TeamAiOpenRequest } from '@/features/team-ai/tabContract';
import { DEFAULT_MEMORY_AUTO_UPDATE_CONFIG } from '../../../shared/types/im';
import type { AgentConfig } from '../../../shared/types/agent';

const mocked = vi.hoisted(() => ({
  purpose: undefined as 'team-ai' | undefined,
  archivedAt: undefined as string | undefined,
  enabled: true,
  memory: {} as Pick<AgentConfig, 'memoryAutoUpdate' | 'memoryEvolution'>,
  patch: vi.fn(),
  invoke: vi.fn(),
  error: vi.fn(),
  patchProject: vi.fn(),
  patchAgentProject: vi.fn(),
  setEnabled: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: { agents: [{ id: 'agent', enabled: true, channels: [] }], teamAiEnabled: true },
    projects: [{ id: 'project', path: '/work', agentId: 'agent', isAgent: true, purpose: mocked.purpose, archivedAt: mocked.archivedAt }],
    patchProject: mocked.patchProject,
    refreshConfig: mocked.refresh,
  }),
}));
vi.mock('@/config/services/agentConfigService', () => ({
  getAgentById: () => ({ id: 'agent', enabled: mocked.enabled, channels: [], ...mocked.memory }),
  setProactiveAgentEnabled: mocked.setEnabled,
  patchAgentConfig: mocked.patch,
  patchAgentProjectConfig: mocked.patchAgentProject,
}));
vi.mock('@/hooks/useAgentStatuses', () => ({
  useAgentStatuses: () => ({ statuses: {}, refresh: mocked.refresh }),
}));
vi.mock('@/components/Toast', () => ({ useToast: () => ({ error: mocked.error }) }));
vi.mock('@/utils/browserMock', () => ({ isTauriEnvironment: () => true }));
vi.mock('@/utils/tauriListen', () => ({ listenWithCleanup: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocked.invoke }));
vi.mock('../FilePreviewModal', () => ({ default: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('../../../shared/agentWorkspaceIdentity', () => ({
  resolveAgentWorkspaceProjections: () => ({ diagnostics: [] }),
}));
vi.mock('./WorkspaceBasicsSection', () => ({ default: () => null }));
vi.mock('./sections/AgentChannelsSection', () => ({
  default: ({ onOpenTeamAi }: { onOpenTeamAi?: (filter: TeamAiOpenRequest['filter']) => void }) =>
    onOpenTeamAi ? <button onClick={() => onOpenTeamAi({ channelId: 'bot-a', kind: 'private' })}>team shortcut</button> : null,
}));
vi.mock('./sections/AgentHeartbeatSection', () => ({ default: () => null }));
vi.mock('./sections/AgentTasksSection', () => ({ default: () => null }));
vi.mock('./sections/PrimaryImBindingsSection', () => ({ default: () => <p>primary bindings</p> }));
vi.mock('@/components/ConfirmDialog', () => ({
  default: ({ onConfirm, onCancel }: { onConfirm: () => void; onCancel: () => void }) => (
    <div role="dialog">
      <button onClick={onCancel}>cancel</button>
      <button onClick={onConfirm}>confirm</button>
    </div>
  ),
}));

describe('workspace mode selector', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocked.purpose = undefined;
    mocked.archivedAt = undefined;
    mocked.enabled = true;
    mocked.memory = {};
    mocked.patch.mockResolvedValue(undefined);
    mocked.invoke.mockImplementation(async command => {
      if (command === 'cmd_get_memory_evolution_status') return {
        gardener: { executedAt: Date.now(), success: true },
        molt: { executedAt: Date.now(), success: false },
      };
      if (command === 'cmd_ensure_update_memory_file') return { content: 'Workspace rules' };
    });
    mocked.patchProject.mockResolvedValue(undefined);
    mocked.setEnabled.mockResolvedValue(undefined);
    mocked.refresh.mockResolvedValue(undefined);
  });

  it('offers both memory controls on an older team even when the personal assistant is off', async () => {
    mocked.purpose = 'team-ai';
    mocked.enabled = false;
    render(<WorkspaceGeneralTab agentDir="/work" projectId="project" page="memory" />);
    const update = screen.getByRole('switch', { name: 'agentSettings.memory.title' });
    const evolution = screen.getByRole('switch', { name: 'agentSettings.memoryEvolution.title' });
    expect(update).toBeChecked();
    expect(evolution).toBeChecked();
    expect(screen.getByText(/agentSettings.memory.teamDescriptionSuffix/)).toBeInTheDocument();
    expect(screen.getByText('agentSettings.memoryEvolution.teamDescription')).toBeInTheDocument();
    expect(await screen.findByText('agentSettings.memoryEvolution.lastRunSuccess')).toBeInTheDocument();
    expect(screen.getByText('agentSettings.memoryEvolution.lastRunFailure')).toBeInTheDocument();
    expect(screen.getByText('agentSettings.memoryEvolution.gardener')).toBeInTheDocument();
    expect(screen.getByText('agentSettings.memoryEvolution.molt')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'agentSettings.common.moreSettings' }));
    expect(screen.getByLabelText('agentSettings.memory.windowStart')).toHaveValue('21:00');
    expect(screen.getByLabelText('agentSettings.memory.windowEnd')).toHaveValue('09:00');
    const threshold = screen.getByRole('spinbutton', { name: 'agentSettings.memory.threshold' });
    expect(threshold).toHaveValue(3);
    fireEvent.change(threshold, { target: { value: '1' } });
    expect(threshold).toHaveValue(1);
    fireEvent.change(threshold, { target: { value: '12' } });
    expect(mocked.patch).not.toHaveBeenCalled();
    fireEvent.blur(threshold);
    expect(mocked.patch).toHaveBeenCalledWith('agent', { memoryAutoUpdatePatch: { queryThreshold: 12 } }, expect.anything());
    fireEvent.change(threshold, { target: { value: '51' } });
    fireEvent.blur(threshold);
    fireEvent.change(threshold, { target: { value: '20' } });
    fireEvent.keyDown(threshold, { key: 'Escape' });
    fireEvent.blur(threshold);
    expect(mocked.patch).toHaveBeenCalledTimes(1);
    expect(threshold).toHaveValue(3);
    fireEvent.click(update);
    fireEvent.click(evolution);
    expect(mocked.patch).toHaveBeenCalledWith('agent', { memoryAutoUpdatePatch: { enabled: false } }, expect.anything());
    expect(mocked.patch).toHaveBeenCalledWith('agent', { memoryEvolutionEnabled: false }, expect.anything());
    expect(mocked.setEnabled).not.toHaveBeenCalled();
    expect(mocked.invoke).toHaveBeenCalledExactlyOnceWith('cmd_get_memory_evolution_status', { workspacePath: '/work', agentId: 'agent' });
  });

  it('honors team opt-outs, keeps last batch visible and uses the exact Agent for rule creation and preview', async () => {
    mocked.purpose = 'team-ai';
    mocked.memory = {
      memoryAutoUpdate: { ...DEFAULT_MEMORY_AUTO_UPDATE_CONFIG, enabled: false, lastBatchAt: new Date().toISOString() },
      memoryEvolution: { enabled: false },
    };
    render(<WorkspaceGeneralTab agentDir="/old" projectId="project" page="memory" />);
    expect(screen.getByText('agentSettings.memory.lastUpdated')).toBeInTheDocument();
    const switches = screen.getAllByRole('switch');
    expect(switches).toHaveLength(2);
    await screen.findByText('agentSettings.memoryEvolution.lastRunSuccess');
    for (const [index, toggle] of switches.entries()) {
      expect(toggle).not.toBeChecked();
      fireEvent.click(toggle);
      await waitFor(() => expect(mocked.patch).toHaveBeenCalledTimes(index + 1));
    }
    const owner = { workspacePath: '/work', agentId: 'agent' };
    expect(mocked.invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_ensure_memory_rule_substrate'))
      .toEqual(Array(2).fill(['cmd_ensure_memory_rule_substrate', owner]));
    fireEvent.click(screen.getByRole('button', { name: 'UPDATE_MEMORY.md' }));
    expect(await screen.findByText('Workspace rules')).toBeInTheDocument();
    expect(mocked.invoke).toHaveBeenCalledWith('cmd_ensure_update_memory_file', owner);
  });

  it('refreshes persisted evolution state on sync failure without writing stale settings back', async () => {
    mocked.purpose = 'team-ai';
    mocked.patch.mockRejectedValueOnce(new Error('Cannot schedule'));
    render(<WorkspaceGeneralTab agentDir="/work" page="memory" />);
    fireEvent.click(screen.getByRole('switch', { name: 'agentSettings.memoryEvolution.title' }));
    await waitFor(() => expect(mocked.error).toHaveBeenCalledWith('agentSettings.memoryEvolution.taskError'));
    expect(mocked.refresh).toHaveBeenCalled();
    expect(mocked.patch).toHaveBeenCalledTimes(1);
  });

  it('leaves unset personal memory off and hides the page entirely for ordinary projects', async () => {
    const view = render(<WorkspaceGeneralTab agentDir="/work" page="memory" />);
    await screen.findByText('agentSettings.memoryEvolution.lastRunSuccess');
    expect(screen.getByRole('switch', { name: 'agentSettings.memory.title' })).not.toBeChecked();
    expect(screen.getByRole('switch', { name: 'agentSettings.memoryEvolution.title' })).not.toBeChecked();
    expect(screen.queryByText('agentSettings.memoryEvolution.teamDescription')).toBeNull();
    mocked.enabled = false;
    view.rerender(<WorkspaceGeneralTab agentDir="/work" page="memory" />);
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('shows both personal modes and the primary bindings in a personal workspace', () => {
    render(<WorkspaceGeneralTab agentDir="/work" projectId="project" />);
    expect(screen.getAllByRole('radio')).toHaveLength(2);
    expect(screen.getByRole('radio', { name: 'agentSettings.general.modes.personal-proactive' })).toHaveProperty('checked', true);
    expect(screen.getByText('primary bindings')).toBeTruthy();
    expect(screen.queryByText('team shortcut')).toBeNull();
  });

  it('does not offer a shortcut that would fall back to another team for an archived workspace', () => {
    mocked.purpose = 'team-ai';
    mocked.archivedAt = '2026-07-03T00:00:00.000Z';
    render(<WorkspaceGeneralTab agentDir="/work" projectId="project" />);
    expect(screen.queryByText('team shortcut')).toBeNull();
  });

  it('uses project identity and waits for the tab to accept the shortcut before closing settings', () => {
    mocked.purpose = 'team-ai';
    const leave = vi.fn();
    const receive = vi.fn((event: Event) => {
      const request = (event as CustomEvent<TeamAiOpenRequest>).detail;
      expect(request).toMatchObject({ projectId: 'project', filter: { channelId: 'bot-a', kind: 'private' } });
      request.opened = receive.mock.calls.length === 2;
    });
    window.addEventListener(CUSTOM_EVENTS.OPEN_TEAM_AI, receive);
    try {
      render(<WorkspaceGeneralTab agentDir="/old-path" projectId="project" onLeaveSettings={leave} />);
      fireEvent.click(screen.getByText('team shortcut'));
      expect(leave).not.toHaveBeenCalled();
      fireEvent.click(screen.getByText('team shortcut'));
      expect(leave).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener(CUSTOM_EVENTS.OPEN_TEAM_AI, receive);
    }
  });

  it('compares both modes and waits for confirmation before activating the assistant', async () => {
    mocked.enabled = false;
    render(<WorkspaceGeneralTab agentDir="/work" projectId="project" />);
    const standard = screen.getByRole('radio', { name: 'agentSettings.general.modes.standard' });
    const assistant = screen.getByRole('radio', { name: 'agentSettings.general.modes.personal-proactive' });
    expect(standard).toHaveAccessibleDescription('agentSettings.general.modeDescriptions.standard');
    expect(assistant).toHaveAccessibleDescription('agentSettings.general.modeDescriptions.personal-proactive');
    fireEvent.click(assistant);
    expect(standard).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'cancel' }));
    expect(mocked.setEnabled).not.toHaveBeenCalled();
    fireEvent.click(assistant);
    fireEvent.click(screen.getByRole('button', { name: 'confirm' }));
    await waitFor(() => expect(mocked.setEnabled).toHaveBeenCalledWith('agent', true));
  });

  it.each(['standard', 'personal-proactive'])('keeps Team AI until confirmation and leaves for %s without resetting child switches', async next => {
    mocked.purpose = 'team-ai';
    mocked.enabled = next === 'standard';
    render(<WorkspaceGeneralTab agentDir="/work" projectId="project" />);
    expect(screen.getAllByRole('radio')).toHaveLength(3);
    expect(screen.getByRole('radio', { name: 'agentSettings.general.modes.team-ai' })).toHaveProperty('checked', true);
    expect(screen.getByRole('group', { name: 'agentSettings.general.modeTitle' })).not.toHaveAttribute('aria-describedby');
    expect(screen.queryByText('primary bindings')).toBeNull();

    const target = screen.getByRole('radio', { name: `agentSettings.general.modes.${next}` });
    fireEvent.click(target);
    fireEvent.click(screen.getByRole('button', { name: 'cancel' }));
    expect(mocked.patchAgentProject).not.toHaveBeenCalled();

    fireEvent.click(target);
    fireEvent.click(screen.getByRole('button', { name: 'confirm' }));
    await waitFor(() => expect(mocked.patchAgentProject).toHaveBeenCalledExactlyOnceWith(
      'agent', { enabled: next === 'personal-proactive' }, 'project', { purpose: undefined }, { memoryAutoUpdateReconcileFailure: 'throw' },
    ));
    expect(mocked.patchProject).not.toHaveBeenCalled();
    expect(mocked.setEnabled).not.toHaveBeenCalled();
  });
});
