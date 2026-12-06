import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { AgentConfig } from '../../../../shared/types/agent';
import PrimaryImBindingsSection from './PrimaryImBindingsSection';

const api = vi.hoisted(() => ({
  list: vi.fn(),
  update: vi.fn(),
}));
vi.mock('@/api/primarySessionClient', () => ({
  listPrimaryImCandidates: api.list,
  updatePrimaryImBinding: api.update,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const one = {
  channelId: 'one', sessionKey: 'one-peer', sourceId: 'one-address',
  displayName: 'Existing chat', platform: 'telegram', channelName: 'Travel bot',
};
const two = {
  channelId: 'two', sessionKey: 'two-peer', sourceId: 'two-address',
  displayName: 'New chat', platform: 'feishu', channelName: 'Office bot',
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
  const available = await screen.findByRole('button', { name: /New chat/ });
  await waitFor(() => expect(available).toBeEnabled());
  expect(screen.getAllByText(one.displayName)).toHaveLength(1);
  fireEvent.click(available);
  const added = { channelId: two.channelId, sessionKey: two.sessionKey, sourceId: two.sourceId };
  await waitFor(() => expect(api.update).toHaveBeenCalledWith('agent', two, true));
  rerender(<PrimaryImBindingsSection agent={{ ...agent, primarySessionImBindings: [...agent.primarySessionImBindings!, added] }} onAgentChanged={refreshed} />);
  fireEvent.click(screen.getAllByRole('button', { name: 'agentSettings.primaryBindings.remove' })[0]);
  await waitFor(() => expect(api.update).toHaveBeenLastCalledWith('agent', agent.primarySessionImBindings![0], false));
  expect(refreshed).toHaveBeenCalledTimes(2);
});

it('keeps previously loaded candidates visible during a fresh check', async () => {
  api.list.mockResolvedValue([one, two]);
  const refreshed = vi.fn(async () => {});
  render(<PrimaryImBindingsSection agent={agent} onAgentChanged={refreshed} />);
  await screen.findByText(one.displayName);
  let finish!: (rows: (typeof two)[]) => void;
  api.list.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));

  fireEvent.click(screen.getByRole('button', { name: 'agentSettings.primaryBindings.add' }));
  const available = screen.getByRole('button', { name: /New chat/ });
  expect(available).toBeDisabled();
  expect(screen.queryByText('agentSettings.primaryBindings.loading')).not.toBeInTheDocument();

  await act(async () => finish([one, two]));
  expect(screen.getByRole('button', { name: /New chat/ })).toBe(available);
  expect(available).toBeEnabled();
});
