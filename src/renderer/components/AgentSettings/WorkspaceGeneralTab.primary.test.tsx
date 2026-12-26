import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import WorkspaceGeneralTab from './WorkspaceGeneralTab';
import { CUSTOM_EVENTS } from '../../../shared/constants';
import type { TeamAiOpenRequest } from '@/features/team-ai/tabContract';

const mocked = vi.hoisted(() => ({
  purpose: undefined as 'team-ai' | undefined,
  archivedAt: undefined as string | undefined,
  enabled: true,
  patchProject: vi.fn(),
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
  getAgentById: () => ({ id: 'agent', enabled: mocked.enabled, channels: [] }),
  setProactiveAgentEnabled: mocked.setEnabled,
}));
vi.mock('@/hooks/useAgentStatuses', () => ({
  useAgentStatuses: () => ({ statuses: {}, refresh: mocked.refresh }),
}));
vi.mock('@/components/Toast', () => ({ useToast: () => ({ error: vi.fn() }) }));
vi.mock('../../../shared/agentWorkspaceIdentity', () => ({
  resolveAgentWorkspaceProjections: () => ({ diagnostics: [] }),
}));
vi.mock('./WorkspaceBasicsSection', () => ({ default: () => null }));
vi.mock('./sections/AgentChannelsSection', () => ({
  default: ({ onOpenTeamAi }: { onOpenTeamAi?: (filter: TeamAiOpenRequest['filter']) => void }) =>
    onOpenTeamAi ? <button onClick={() => onOpenTeamAi({ channelId: 'bot-a', kind: 'private' })}>team shortcut</button> : null,
}));
vi.mock('./sections/AgentHeartbeatSection', () => ({ default: () => null }));
vi.mock('./sections/AgentMemoryUpdateSection', () => ({ default: () => null }));
vi.mock('./sections/AgentMemoryEvolutionSection', () => ({ default: () => null }));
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
    mocked.patchProject.mockResolvedValue(undefined);
    mocked.setEnabled.mockResolvedValue(undefined);
    mocked.refresh.mockResolvedValue(undefined);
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

  it('keeps Team AI selected until the user confirms leaving', async () => {
    mocked.purpose = 'team-ai';
    render(<WorkspaceGeneralTab agentDir="/work" projectId="project" />);
    expect(screen.getAllByRole('radio')).toHaveLength(3);
    expect(screen.getByRole('radio', { name: 'agentSettings.general.modes.team-ai' })).toHaveProperty('checked', true);
    expect(screen.getByRole('group', { name: 'agentSettings.general.modeTitle' })).not.toHaveAttribute('aria-describedby');
    expect(screen.queryByText('primary bindings')).toBeNull();

    const standard = screen.getByRole('radio', { name: 'agentSettings.general.modes.standard' });
    fireEvent.click(standard);
    fireEvent.click(screen.getByRole('button', { name: 'cancel' }));
    expect(mocked.patchProject).not.toHaveBeenCalled();

    fireEvent.click(standard);
    fireEvent.click(screen.getByRole('button', { name: 'confirm' }));
    await waitFor(() => expect(mocked.patchProject).toHaveBeenCalledWith('project', { purpose: undefined }));
    expect(mocked.setEnabled).toHaveBeenCalledWith('agent', false);
  });
});
