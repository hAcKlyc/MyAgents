import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentConfig, ChannelType } from '@/../shared/types/agent';
import type { Project } from '@/config/types';
import { i18n } from '@/i18n';
import { ConnectedAgentWorkspaces } from './ConnectedAgentWorkspaces';

function project(id: string, overrides: Partial<Project> = {}): Project {
  return {
    id, name: id, path: `/work/${id}`, agentId: `agent-${id}`,
    providerId: null, permissionMode: null, ...overrides,
  };
}

function agent(id: string, ...types: ChannelType[]): AgentConfig {
  return {
    id: `agent-${id}`, name: 'Agent', enabled: false, permissionMode: 'auto',
    channels: types.map((type, index) => ({ id: `${id}-${index}`, type, enabled: false })),
  };
}

describe('ConnectedAgentWorkspaces', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  it('groups stopped accounts by workspace, shows each brand once, and opens settings from the entire card', async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const personal = project('personal', { displayName: '个人助理', icon: 'rocket' });
    const team = project('team', { purpose: 'team-ai' });
    render(
      <ConnectedAgentWorkspaces
        projects={[personal, team]}
        agents={[
          agent('personal', 'openclaw:wecom-openclaw-plugin', 'openclaw:wecom', 'openclaw:openclaw-weixin'),
          agent('team', 'feishu', 'openclaw:openclaw-lark', 'telegram', 'telegram'),
        ]}
        defaultWorkspacePath={team.path}
        onOpenWorkspace={onOpen}
      />,
    );

    expect(screen.getByRole('heading', { name: '已连接聊天机器人的 Agent工作区' })).toBeInTheDocument();
    const cards = screen.getAllByRole('button');
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveAccessibleName('打开 team 的 Agent 设置');
    expect(cards[0]).toHaveAttribute('aria-description', 'Team AI · 飞书 · Telegram');
    expect(within(cards[0]).getAllByRole('img')).toHaveLength(2);
    expect(cards[1]).toHaveAccessibleName('打开 个人助理 的 Agent 设置');
    expect(cards[1].querySelector('[data-workspace-icon="rocket"]')).toBeInTheDocument();
    expect(within(cards[1]).getByAltText('微信')).toBeInTheDocument();

    await user.tab();
    await user.keyboard('{Enter}');
    expect(onOpen).toHaveBeenCalledWith(team);
    await user.click(within(cards[1]).getByAltText('企业微信'));
    expect(onOpen).toHaveBeenLastCalledWith(personal);
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('omits unavailable and ambiguous workspaces, including conflicts with hidden claims', () => {
    const { container } = render(
      <ConnectedAgentWorkspaces
        projects={[
          project('archived', { archivedAt: '2026-01-01' }),
          project('hidden', { hidden: true }),
          project('internal', { internal: true }),
          project('ambiguous'),
          project('other', { agentId: 'agent-ambiguous', hidden: true }),
          project('empty'),
        ]}
        agents={[
          agent('archived', 'telegram'), agent('hidden', 'telegram'), agent('internal', 'telegram'),
          agent('ambiguous', 'telegram'), agent('unlinked', 'telegram'), agent('empty'),
        ]}
        onOpenWorkspace={vi.fn()}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('tracks exact ownership across directory changes and hides the section when the last account is removed', async () => {
    const user = userEvent.setup();
    const original = project('sales');
    const moved = project('sales', { path: '/other/sales' });
    const legacy = { ...agent('legacy', 'telegram'), workspacePath: moved.path };
    const agents = [legacy, agent('sales', 'openclaw:custom')];
    const onOpen = vi.fn();
    const { rerender, container } = render(
      <ConnectedAgentWorkspaces projects={[original]} agents={agents} onOpenWorkspace={onOpen} />,
    );
    rerender(<ConnectedAgentWorkspaces projects={[moved]} agents={agents} onOpenWorkspace={onOpen} />);
    await user.click(screen.getByTitle('custom'));
    expect(onOpen).toHaveBeenCalledWith(moved);
    expect(screen.queryByAltText('Telegram')).not.toBeInTheDocument();
    rerender(<ConnectedAgentWorkspaces projects={[moved]} agents={[legacy, agent('sales')]} onOpenWorkspace={onOpen} />);
    expect(container).toBeEmptyDOMElement();
  });
});
