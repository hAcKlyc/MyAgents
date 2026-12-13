import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { CommandItem, SkillItem } from '../../shared/skillsTypes';
import { TabApiContext } from '@/context/TabContext';
import SkillsCommandsList from './SkillsCommandsList';

const apiMocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  delete: vi.fn(),
}));

vi.mock('@/api/apiFetch', () => ({
  apiGetJson: apiMocks.get,
  apiPostJson: apiMocks.post,
  apiDelete: apiMocks.delete,
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
  }),
}));

const requiredSkill: SkillItem = {
  name: 'myagents-cli',
  description: 'Required operations',
  scope: 'user',
  path: '/global/myagents-cli/SKILL.md',
  folderName: 'myagents-cli',
  systemOwned: true,
  required: true,
  enabled: true,
  capabilityId: 'global:skill:myagents-cli',
  origin: 'global',
};

const optionalSkill: SkillItem = {
  name: 'review',
  description: 'Project review',
  scope: 'project',
  path: '/workspace/.claude/skills/review/SKILL.md',
  folderName: 'review',
  systemOwned: false,
  required: false,
  enabled: true,
  capabilityId: 'project:skill:review',
  origin: 'project',
};

const globalCommand: CommandItem = {
  name: 'ship',
  description: 'Ship release',
  scope: 'user',
  path: '/global/commands/ship.md',
  fileName: 'ship',
  enabled: false,
  capabilityId: 'global:command:ship',
  origin: 'global',
  author: 'MyAgents',
};

describe('SkillsCommandsList project capability controls', () => {
  beforeEach(() => {
    apiMocks.get.mockReset();
    apiMocks.post.mockReset();
    apiMocks.delete.mockReset();
    apiMocks.get.mockResolvedValue({
      success: true,
      skills: [requiredSkill, optionalSkill],
      commands: [globalCommand],
    });
    apiMocks.post.mockResolvedValue({
      success: true,
      skills: [requiredSkill, { ...optionalSkill, enabled: false }],
      commands: [globalCommand],
    });
  });

  it('uploads into the selected project from an older chat and opens the saved skill as existing', async () => {
    const onSelectSkill = vi.fn();
    const tab = { tabId: 'old', agentDir: '/old', apiGet: vi.fn().mockResolvedValue({ success: true, skills: [], commands: [] }),
      apiPost: vi.fn().mockResolvedValue({ success: true, folderName: 'uploaded' }), apiPut: vi.fn(), apiDelete: vi.fn() };
    render(<TabApiContext.Provider value={tab}>
      <SkillsCommandsList scope="project" agentDir="/selected" onSelectSkill={onSelectSkill} onSelectCommand={vi.fn()} />
    </TabApiContext.Provider>);
    fireEvent.click((await screen.findAllByRole('button', { name: /新建/ }))[0]!);
    const file = new File(['# Skill'], 'uploaded.md');
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } });
    await waitFor(() => expect(onSelectSkill).toHaveBeenCalledWith('uploaded', 'project'));
    expect(tab.apiGet).toHaveBeenCalledWith('/api/project-capabilities?agentDir=%2Fselected');
    expect(tab.apiPost).toHaveBeenCalledWith('/api/skill/upload', expect.objectContaining({ scope: 'project', agentDir: '/selected' }));
  });

  it('keeps the same cards on refresh and discards an older result', async () => {
    const props = { scope: 'project' as const, agentDir: '/workspace', onSelectSkill: vi.fn(), onSelectCommand: vi.fn() };
    const { rerender } = render(<SkillsCommandsList {...props} refreshKey={0} />);
    const skill = await screen.findByText('review');
    const command = screen.getByText('/ship');
    const pending: ((value: { success: true; skills: SkillItem[]; commands: CommandItem[] }) => void)[] = [];
    apiMocks.get.mockImplementation(() => new Promise(resolve => pending.push(resolve)));

    rerender(<SkillsCommandsList {...props} refreshKey={1} />);
    rerender(<SkillsCommandsList {...props} refreshKey={2} />);
    expect(screen.getByText('review')).toBe(skill);
    expect(screen.getByText('/ship')).toBe(command);

    await act(async () => pending[1]({ success: true, skills: [optionalSkill], commands: [globalCommand] }));
    await act(async () => pending[0]({ success: true, skills: [], commands: [] }));
    expect(screen.getByText('review')).toBe(skill);
    expect(screen.getByText('/ship')).toBe(command);
  });

  it('loads project and global cards once, hides required switches, and persists an exact toggle', async () => {
    const onSelectSkill = vi.fn();
    render(
      <SkillsCommandsList
        scope="project"
        agentDir="/workspace"
        onSelectSkill={onSelectSkill}
        onSelectCommand={vi.fn()}
      />,
    );

    const reviewTitle = await screen.findByText('review');
    // Pressing a transformed title changes the containing block of its full-row hit area.
    expect(reviewTitle).toHaveClass('after:absolute', 'after:inset-0', 'transform-none!');
    const requiredCard = screen.getByText('myagents-cli').closest('.group');
    const reviewCard = reviewTitle.closest('.group');
    expect(apiMocks.get).toHaveBeenCalledTimes(1);
    expect(apiMocks.get).toHaveBeenCalledWith('/api/project-capabilities?agentDir=%2Fworkspace');
    expect(requiredCard?.querySelector('[role="switch"]')).toBeNull();
    expect(reviewCard?.querySelector('[role="switch"]')).not.toBeNull();
    fireEvent.click(screen.getByText('系统技能'));
    const requiredTitle = screen.getByRole('button', { name: 'myagents-cli' });
    expect(screen.getByRole('button', { name: '/ship' })).toHaveAttribute('title', 'ship · MyAgents');
    expect(screen.getByText('项目专属')).toBeInTheDocument();
    expect(screen.getByText('斜杠命令')).toBeInTheDocument();
    fireEvent.click(requiredTitle);
    expect(onSelectSkill).toHaveBeenCalledWith('myagents-cli', 'user');

    fireEvent.click(reviewCard!.querySelector('[role="switch"]')!);

    expect(onSelectSkill).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(apiMocks.post).toHaveBeenCalledWith(
      '/api/project-capability/toggle',
      {
        capabilityId: 'project:skill:review',
        enabled: false,
        agentDir: '/workspace',
      },
    ));
    await waitFor(() => expect(reviewCard!.querySelector('[role="switch"]')).toHaveAttribute('aria-checked', 'false'));
  });

  it('restores the last authoritative value when save and refresh both fail', async () => {
    apiMocks.get
      .mockResolvedValueOnce({
        success: true,
        skills: [requiredSkill, optionalSkill],
        commands: [globalCommand],
      })
      .mockRejectedValueOnce(new Error('refresh unavailable'));
    apiMocks.post.mockRejectedValueOnce(new Error('save unavailable'));
    render(
      <SkillsCommandsList
        scope="project"
        agentDir="/workspace"
        onSelectSkill={vi.fn()}
        onSelectCommand={vi.fn()}
      />,
    );

    const reviewCard = (await screen.findByText('review')).closest('.group')!;
    const toggle = reviewCard.querySelector('[role="switch"]')!;
    fireEvent.click(toggle);

    await waitFor(() => expect(apiMocks.post).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
  });
});
