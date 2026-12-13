import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SkillItem } from '../../shared/skillsTypes';
import { SkillsAgentsSection } from '@/pages/settings/sections/SkillsAgentsSection';

vi.mock('./GlobalAgentsPanel', () => ({ default: ({ onOpen }: { onOpen: (kind: string, name: string) => void }) =>
  <button data-testid="sub-agents" onClick={() => onOpen('agent', 'late')}>Agent</button> }));
vi.mock('./AgentDetailPanel', () => ({ default: ({ name }: { name: string }) => <div data-testid="agent-detail">{name}</div> }));

const apiMocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
}));

vi.mock('@/api/apiFetch', () => ({
  apiGetJson: apiMocks.get,
  apiPostJson: apiMocks.post,
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
  }),
}));

vi.mock('./SkillDetailPanel', async () => {
  const React = await import('react');
  return {
    default: React.forwardRef(function MockSkillDetailPanel() {
      return <div data-testid="skill-detail" />;
    }),
  };
});

vi.mock('./CommandDetailPanel', async () => {
  const React = await import('react');
  return {
    default: React.forwardRef(function MockCommandDetailPanel() {
      return <div data-testid="command-detail" />;
    }),
  };
});

const requiredSkill: SkillItem = {
  name: 'myagents-cli',
  description: 'MyAgents product operations',
  scope: 'user',
  path: '/tmp/myagents-cli/SKILL.md',
  folderName: 'myagents-cli',
  author: 'MyAgents',
  systemOwned: true,
  required: true,
  enabled: true,
};

const optionalSystemSkill: SkillItem = {
  name: 'prompt-writer',
  description: 'Prompt methodology',
  scope: 'user',
  path: '/tmp/prompt-writer/SKILL.md',
  folderName: 'prompt-writer',
  systemOwned: true,
  required: false,
  enabled: true,
};

describe('GlobalSkillsPanel required skill controls', () => {
  beforeEach(() => {
    apiMocks.get.mockReset();
    apiMocks.post.mockReset();
    apiMocks.get.mockImplementation(async (path: string) => {
      if (path === '/api/skills?scope=user') {
        return { success: true, skills: [requiredSkill, optionalSystemSkill] };
      }
      if (path === '/api/command-items?scope=user') {
        return { success: true, commands: [] };
      }
      if (path === '/api/skill/sync-check') {
        return { canSync: false, count: 0, folders: [] };
      }
      return { success: false };
    });
    apiMocks.post.mockResolvedValue({ success: true });
  });

  it('hides only the required switch while keeping the required card navigable', async () => {
    render(<SkillsAgentsSection />);

    const summary = await screen.findByText('系统技能');
    expect(summary.closest('details')).not.toHaveAttribute('open');
    fireEvent.click(summary);
    expect(summary.closest('details')).toHaveAttribute('open');
    const requiredTitle = await screen.findByRole('button', { name: 'myagents-cli' });
    const optionalTitle = screen.getByText('prompt-writer');
    const requiredCard = requiredTitle.closest('.group');
    const optionalCard = optionalTitle.closest('.group');

    expect(requiredCard).not.toBeNull();
    expect(optionalCard).not.toBeNull();
    expect(requiredCard?.querySelector('[role="switch"]')).toBeNull();
    expect(optionalCard?.querySelector('[role="switch"]')).not.toBeNull();
    expect(screen.getAllByRole('switch')).toHaveLength(1);

    expect(requiredTitle).toHaveAttribute('title', 'myagents-cli · MyAgents');

    fireEvent.click(requiredTitle);
    expect(screen.getByTestId('skill-detail')).toBeVisible();
  });

  it('keeps one visible detail across late opens and cross-kind navigation', async () => {
    const consumed = vi.fn();
    const view = render(<SkillsAgentsSection initialSelect={{ kind: 'skill', scope: 'user', folderName: 'review' }} />);
    await screen.findByTestId('skill-detail');
    fireEvent.click(screen.getByTestId('sub-agents'));
    expect(screen.getByTestId('skill-detail')).toBeVisible();
    view.rerender(<SkillsAgentsSection initialSelect={{ kind: 'agent', scope: 'user', folderName: 'selected' }} onSelectConsumed={consumed} />);
    expect(screen.getByTestId('agent-detail')).toHaveTextContent('selected');
    expect(consumed).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('skill-detail')).toBeNull();
    fireEvent.click(screen.getByText('返回列表'));
    expect(screen.getByTestId('sub-agents')).toBeVisible();
  });

  it('restores the expanded group and scroll offset after viewing a system skill', async () => {
    render(<div data-testid="scroll-area"><SkillsAgentsSection /></div>);
    const area = screen.getByTestId('scroll-area');
    fireEvent.click(await screen.findByText('系统技能'));
    area.scrollTop = 520;
    fireEvent.click(screen.getByRole('button', { name: 'myagents-cli' }));
    expect(area.scrollTop).toBe(0);
    expect(screen.getByTestId('sub-agents')).not.toBeVisible();
    fireEvent.click(screen.getByText('返回列表'));
    expect(screen.getByText('系统技能').closest('details')).toHaveAttribute('open');
    expect(screen.getByTestId('sub-agents')).toBeVisible();
    expect(area.scrollTop).toBe(520);
  });

  it('confirms a global disable without navigating to detail', async () => {
    render(<SkillsAgentsSection />);
    fireEvent.click(await screen.findByRole('switch'));
    expect(apiMocks.post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(apiMocks.post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('switch'));
    fireEvent.click(screen.getByRole('button', { name: '停用' }));
    await waitFor(() => expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false'));
    expect(apiMocks.post).toHaveBeenCalledWith('/api/skill/toggle-enable', { folderName: 'prompt-writer', enabled: false });
  });

  it('shows blocked and warning integrity evidence without offering automatic repair', async () => {
    apiMocks.get.mockImplementation(async (path: string) => {
      if (path === '/api/skills?scope=user') {
        return {
          success: true,
          skills: [optionalSystemSkill],
          integrityIssues: [
            {
              reason: 'missing_canonical_entry',
              severity: 'blocked',
              folderName: 'pdf',
              canonicalPresent: false,
              revealPath: '/tmp/pdf',
              required: false,
            },
            {
              reason: 'reserved_entry_sibling',
              severity: 'warning',
              folderName: 'prompt-writer',
              canonicalPresent: true,
              revealPath: '/tmp/prompt-writer',
              required: false,
            },
          ],
        };
      }
      if (path === '/api/command-items?scope=user') return { success: true, commands: [] };
      if (path === '/api/skill/sync-check') return { canSync: false, count: 0, folders: [] };
      return { success: false };
    });

    render(<SkillsAgentsSection />);

    expect(await screen.findByText('pdf')).toBeInTheDocument();
    expect(screen.getByText('已阻止加载')).toBeInTheDocument();
    expect(screen.getByText('需检查')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /修复/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '在文件夹中显示' })).toHaveLength(2);
  });

  it('invalidates mounted project capability snapshots after creating a global Command', async () => {
    const changed = vi.fn();
    window.addEventListener('project-capabilities-changed', changed);
    try {
      render(<SkillsAgentsSection />);
      const newButtons = await screen.findAllByRole('button', { name: /New|新建/ });
      fireEvent.click(newButtons.at(-1)!);

      const inputs = await screen.findAllByRole('textbox');
      fireEvent.change(inputs[0]!, { target: { value: '中文 总结' } });
      fireEvent.click(screen.getByRole('button', { name: /Create|创建/ }));

      await waitFor(() => expect(apiMocks.post).toHaveBeenCalledWith('/api/command-item/create', {
        name: '中文 总结',
        scope: 'user',
        description: undefined,
      }));
      await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    } finally {
      window.removeEventListener('project-capabilities-changed', changed);
    }
  });

  it('shows the exact sync candidates before importing them disabled', async () => {
    apiMocks.get.mockImplementation(async (path: string) => {
      if (path === '/api/skills?scope=user') return { success: true, skills: [] };
      if (path === '/api/command-items?scope=user') return { success: true, commands: [] };
      if (path === '/api/skill/sync-check') return { canSync: true, count: 2, folders: ['alpha', 'beta'] };
      return { success: false };
    });
    apiMocks.post.mockResolvedValue({ success: true, synced: 2, failed: 0 });
    render(<SkillsAgentsSection />);
    const newButtons = await screen.findAllByRole('button', { name: /New|新建/ });
    fireEvent.click(newButtons[0]!);
    fireEvent.click(await screen.findByRole('button', { name: /从 Claude Code 同步|Sync from Claude Code/ }));
    expect(screen.getByText('alpha')).toBeInTheDocument();
    expect(screen.getByText('beta')).toBeInTheDocument();
    expect(apiMocks.post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /导入列出的技能|Import listed skills/ }));
    await waitFor(() => expect(apiMocks.post).toHaveBeenCalledWith('/api/skill/sync-from-claude', {
      expectedFolders: ['alpha', 'beta'], folders: ['alpha', 'beta'],
    }));
  });
});
