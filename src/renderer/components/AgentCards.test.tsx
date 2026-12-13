import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { AgentItem } from '../../shared/agentTypes';
import { AgentCard } from './AgentCards';

const agent: AgentItem = {
  name: 'review-agent',
  description: 'Reviews project changes',
  scope: 'user',
  path: '/global/agents/review-agent.md',
  folderName: 'review-agent',
  layout: 'flat',
  synced: true,
};

describe('AgentCard capability identity', () => {
  it('opens the synced subagent from its row without a global switch', () => {
    const open = vi.fn();
    render(<AgentCard agent={agent} onClick={open} />);
    expect(screen.getByText('Claude Code')).toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: agent.name }));
    expect(open).toHaveBeenCalledOnce();
  });
});
