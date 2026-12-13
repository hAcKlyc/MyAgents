import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentItem } from '../../shared/agentTypes';
import WorkspaceAgentsList from './WorkspaceAgentsList';

const apiMocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  delete: vi.fn(),
}));

vi.mock('@/api/apiFetch', () => ({
  apiGetJson: apiMocks.get,
  apiPostJson: apiMocks.post,
  apiPutJson: apiMocks.put,
  apiDelete: apiMocks.delete,
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
  }),
}));

const localAgent: AgentItem = {
  name: 'workspace-reviewer',
  description: 'Reviews workspace changes',
  scope: 'project',
  path: '/workspace/.claude/agents/workspace-reviewer.md',
  folderName: 'workspace-reviewer',
  layout: 'flat',
};

describe('WorkspaceAgentsList capability identity', () => {
  beforeEach(() => {
    apiMocks.get.mockReset();
    apiMocks.post.mockReset();
    apiMocks.put.mockReset();
    apiMocks.delete.mockReset();
    apiMocks.get.mockImplementation(async (path: string) => {
      if (path === '/api/agents?scope=project&agentDir=%2Fworkspace') {
        return { success: true, agents: [localAgent] };
      }
      if (path === '/api/agents?scope=user') {
        return { success: true, agents: [] };
      }
      if (path === '/api/agents/workspace-config?agentDir=%2Fworkspace') {
        return { success: true, config: { local: {}, global_refs: {} } };
      }
      return { success: false };
    });
  });

  it('keeps the local switch separate from the subagent detail button', async () => {
    render(
      <WorkspaceAgentsList
        scope="project"
        agentDir="/workspace"
        onSelectAgent={vi.fn()}
      />,
    );

    const title = await screen.findByText('workspace-reviewer');
    expect(title).toHaveRole('button');
    expect(screen.getByRole('switch', { name: localAgent.name })).toHaveAttribute('aria-checked', 'true');
  });

  it('removes an inherited sub-agent reference without deleting the global file or opening details', async () => {
    const onSelectAgent = vi.fn();
    apiMocks.get
      .mockResolvedValueOnce({ success: true, agents: [localAgent] })
      .mockResolvedValueOnce({ success: true, agents: [{ ...localAgent, scope: 'user', name: 'shared', folderName: 'shared' }] })
      .mockResolvedValueOnce({ success: true, config: { local: {}, global_refs: { shared: { enabled: true } } } });
    apiMocks.put.mockResolvedValue({ success: true });
    render(<WorkspaceAgentsList scope="project" agentDir="/workspace" onSelectAgent={onSelectAgent} />);

    fireEvent.click(await screen.findByTitle('移除引用'));
    fireEvent.click(screen.getByRole('button', { name: '移除' }));
    await waitFor(() => expect(screen.queryByText('shared')).not.toBeInTheDocument());
    expect(apiMocks.put).toHaveBeenCalledWith('/api/agents/workspace-config', {
      agentDir: '/workspace', config: { local: {}, global_refs: {} },
    });
    expect(apiMocks.delete).not.toHaveBeenCalled();
    expect(onSelectAgent).not.toHaveBeenCalled();
    expect(screen.getByText(localAgent.name)).toBeVisible();
  });

  it('keeps current Sub-Agent cards visible until the updated list arrives', async () => {
    const props = { scope: 'project' as const, agentDir: '/workspace', onSelectAgent: vi.fn() };
    const { rerender } = render(<WorkspaceAgentsList {...props} refreshKey={0} />);
    const title = await screen.findByText(localAgent.name);
    let finish!: (value: { success: true; agents: AgentItem[] }) => void;
    apiMocks.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));

    rerender(<WorkspaceAgentsList {...props} refreshKey={1} />);
    expect(screen.getByText(localAgent.name)).toBe(title);
    expect(title.closest('[aria-busy]')).toHaveAttribute('aria-busy', 'true');

    await act(async () => finish({ success: true, agents: [localAgent] }));
    expect(screen.getByText(localAgent.name)).toBe(title);
    expect(title.closest('[aria-busy]')).toHaveAttribute('aria-busy', 'false');
  });
});
