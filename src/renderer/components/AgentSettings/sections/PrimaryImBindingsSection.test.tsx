import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { AgentConfig } from '../../../../shared/types/agent';
import PrimaryImBindingsSection from './PrimaryImBindingsSection';

const api = vi.hoisted(() => ({
  list: vi.fn(),
  update: vi.fn(),
}));
vi.mock('@/api/primarySessionClient', () => ({
  listPrimaryImCandidates: api.list,
  updatePrimaryImBindings: api.update,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const one = {
  channelId: 'one', sessionKey: 'one-peer', sourceId: 'one-address',
  displayName: 'Existing chat', platform: 'telegram', channelName: 'Travel bot', bound: true,
};
const two = {
  channelId: 'two', sessionKey: 'two-peer', sourceId: 'two-address',
  displayName: 'New chat', platform: 'feishu', channelName: 'Office bot', bound: false,
};
const agent: AgentConfig = {
  id: 'agent', name: 'Agent', enabled: true, permissionMode: 'auto',
  channels: [
    { id: 'one', type: 'telegram', enabled: true },
    { id: 'two', type: 'feishu', enabled: true },
  ],
  primarySessionImBindings: [{ channelId: one.channelId, sessionKey: one.sessionKey, sourceId: one.sourceId }],
};

it('adds an available private chat and removes only the selected existing binding', async () => {
  api.list.mockResolvedValue([one, two]);
  api.update.mockResolvedValue(undefined);
  const refreshed = vi.fn(async () => {});
  const { rerender } = render(<PrimaryImBindingsSection agent={agent} onAgentChanged={refreshed} />);
  expect(await screen.findByText(one.displayName)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'agentSettings.primaryBindings.add' }));
  const available = await screen.findByText(two.displayName);
  expect(screen.getAllByText(one.displayName)).toHaveLength(1);
  fireEvent.click(available);
  const added = { channelId: two.channelId, sessionKey: two.sessionKey, sourceId: two.sourceId };
  await waitFor(() => expect(api.update).toHaveBeenCalledWith('agent', [...agent.primarySessionImBindings!, added]));
  rerender(<PrimaryImBindingsSection agent={{ ...agent, primarySessionImBindings: [...agent.primarySessionImBindings!, added] }} onAgentChanged={refreshed} />);
  fireEvent.click(screen.getAllByRole('button', { name: 'agentSettings.primaryBindings.remove' })[0]);
  await waitFor(() => expect(api.update).toHaveBeenLastCalledWith('agent', [added]));
  expect(refreshed).toHaveBeenCalledTimes(2);
});
