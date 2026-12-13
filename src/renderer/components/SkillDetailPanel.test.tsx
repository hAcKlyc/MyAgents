import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { parseFullSkillContent } from '../../shared/slashCommands';
import type { SkillDetail } from '../../shared/skillsTypes';
import SkillDetailPanel from './SkillDetailPanel';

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

vi.mock('@/context/TabContext', () => ({
  useTabApiOptional: () => null,
}));

vi.mock('@/hooks/useWorkspaceFileService', () => ({
  useWorkspaceFileService: () => ({ openPathExternal: vi.fn() }),
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
  }),
}));

vi.mock('@/components/Markdown', () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock('@/components/MonacoEditor', () => ({
  default: () => <div data-testid="monaco-editor" />,
}));

function detail(overrides: Partial<SkillDetail> = {}): SkillDetail {
  return {
    name: 'review',
    folderName: 'review',
    path: '/workspace/.claude/skills/review/SKILL.md',
    scope: 'project',
    systemOwned: false,
    required: false,
    frontmatter: { name: 'review', description: 'Review changes' },
    body: '# Review',
    ...overrides,
  };
}

function renderPanel(name: string, scope: 'user' | 'project', startInEditMode = false) {
  return render(
    <SkillDetailPanel
      name={name}
      scope={scope}
      agentDir="/workspace"
      startInEditMode={startInEditMode}
      onBack={vi.fn()}
      onSaved={vi.fn()}
      onDeleted={vi.fn()}
    />,
  );
}

describe('SkillDetailPanel source and ownership controls', () => {
  beforeEach(() => {
    apiMocks.get.mockReset();
    apiMocks.post.mockReset();
    apiMocks.put.mockReset();
    apiMocks.delete.mockReset();
  });

  it('renders parsed YAML separately from Markdown and avoids duplicating a projected author', async () => {
    const parsed = parseFullSkillContent(`---
name: review
description: |
  第一行
  第二行
metadata:
  author: MyAgents
  version: 2
user-invocable: false
---
# Review`);
    apiMocks.get.mockResolvedValue({ success: true, skill: detail(parsed) });
    renderPanel('review', 'project');

    const meta = within(await screen.findByLabelText('技能元数据'));
    expect(meta.getByText('name').nextElementSibling).toHaveTextContent('review');
    expect(meta.getByText('description').nextElementSibling?.textContent).toBe('第一行\n第二行');
    expect(meta.getByText('metadata.version').nextElementSibling).toHaveTextContent('2');
    expect(meta.getAllByText('MyAgents')).toHaveLength(1);
    expect(meta.queryByText('user-invocable')).not.toBeInTheDocument();
    expect(meta.queryByText('# Review')).not.toBeInTheDocument();
    expect(screen.getByText('# Review')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /另外 1 个字段/ }));
    expect(meta.getByText('user-invocable').nextElementSibling).toHaveTextContent('false');
    fireEvent.click(screen.getByRole('button', { name: '收起其他字段' }));
    expect(meta.queryByText('user-invocable')).not.toBeInTheDocument();
  });

  it('shows newly saved metadata, without changing it for cancelled edits', async () => {
    apiMocks.get.mockResolvedValue({ success: true, skill: detail() });
    apiMocks.put.mockResolvedValue({ success: true });
    renderPanel('review', 'project');
    fireEvent.click(await screen.findByRole('button', { name: '编辑' }));
    expect(screen.queryByLabelText('技能元数据')).not.toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue('Review changes'), { target: { value: 'Latest description' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(within(await screen.findByLabelText('技能元数据')).getByText('Latest description')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    fireEvent.change(screen.getByDisplayValue('Latest description'), { target: { value: 'Not saved' } });
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.getByText('Latest description')).toBeVisible();
    expect(screen.queryByText('Not saved')).not.toBeInTheDocument();
  });

  it('does not synthesize fields for a skill without frontmatter', async () => {
    apiMocks.get.mockResolvedValue({ success: true, skill: detail({ frontmatter: {} }) });
    renderPanel('review', 'project');
    expect(await screen.findByText('# Review')).toBeVisible();
    expect(screen.queryByLabelText('技能元数据')).not.toBeInTheDocument();
  });

  it('labels an ordinary global Skill and keeps explicit editing available', async () => {
    const path = '/home/user/.myagents/skills/global-review/SKILL.md';
    apiMocks.get.mockResolvedValue({
      success: true,
      skill: detail({
        name: 'global-review',
        folderName: 'global-review',
        path,
        scope: 'user',
      }),
    });

    renderPanel('global-review', 'user');

    expect(await screen.findByText('全局')).toBeInTheDocument();
    expect(screen.getByTitle(path)).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    const advanced = screen.getByRole('button', { name: '高级设置' });
    expect(advanced).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(advanced);
    expect(advanced).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(screen.getByRole('button', { name: '编辑全局技能' }));
    expect(screen.getByText(/所有引用它的工作区/)).toBeInTheDocument();
    expect(screen.getByTestId('monaco-editor')).toBeInTheDocument();
  });

  it('keeps a physical project Skill editable without a global tag', async () => {
    const path = '/workspace/.claude/skills/review/SKILL.md';
    apiMocks.get.mockResolvedValue({ success: true, skill: detail({ path }) });

    renderPanel('review', 'project');

    expect(await screen.findByTitle(path)).toBeInTheDocument();
    expect(screen.queryByText('全局')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '编辑' })).toBeInTheDocument();
  });

  it('shows a global System Skill as read-only without edit or delete actions', async () => {
    apiMocks.get.mockResolvedValue({
      success: true,
      skill: detail({
        name: 'prompt-writer',
        folderName: 'prompt-writer',
        path: '/home/user/.myagents/skills/prompt-writer/SKILL.md',
        scope: 'user',
        systemOwned: true,
        required: false,
        frontmatter: { name: 'prompt-writer', description: 'Write prompts' },
      }),
    });

    renderPanel('prompt-writer', 'user', true);

    expect(await screen.findByText('系统')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /编辑/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /删除/ })).not.toBeInTheDocument();
  });

  it('ignores an older editable response after switching to a System Skill', async () => {
    let resolveOlder!: (response: { success: boolean; skill: SkillDetail }) => void;
    const olderResponse = new Promise<{ success: boolean; skill: SkillDetail }>((resolve) => {
      resolveOlder = resolve;
    });
    apiMocks.get.mockImplementation((path: string) => {
      if (path.includes('global-review')) return olderResponse;
      return Promise.resolve({
        success: true,
        skill: detail({
          name: 'prompt-writer',
          folderName: 'prompt-writer',
          path: '/home/user/.myagents/skills/prompt-writer/SKILL.md',
          scope: 'user',
          systemOwned: true,
          frontmatter: { name: 'prompt-writer', description: 'Write prompts' },
        }),
      });
    });

    const view = renderPanel('global-review', 'user');
    view.rerender(
      <SkillDetailPanel
        name="prompt-writer"
        scope="user"
        agentDir="/workspace"
        onBack={vi.fn()}
        onSaved={vi.fn()}
        onDeleted={vi.fn()}
      />,
    );

    expect(await screen.findByRole('heading', { name: 'prompt-writer' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /编辑/ })).not.toBeInTheDocument();

    await act(async () => {
      resolveOlder({
        success: true,
        skill: detail({
          name: 'global-review',
          folderName: 'global-review',
          path: '/home/user/.myagents/skills/global-review/SKILL.md',
          scope: 'user',
          frontmatter: { name: 'global-review', description: 'Review changes' },
        }),
      });
      await olderResponse;
    });

    expect(screen.getByRole('heading', { name: 'prompt-writer' })).toBeInTheDocument();
    expect(screen.queryByText('global-review')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /编辑/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /删除/ })).not.toBeInTheDocument();
  });
});
