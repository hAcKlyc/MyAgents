import { act, fireEvent, render, screen } from '@testing-library/react';
import { useEffect, useState, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { AgentConfig, ChannelType } from '../../../../shared/types/agent';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { dismissTopmost } from '@/utils/closeLayer';
import AgentChannelsSection from './AgentChannelsSection';

vi.mock('@/components/OverlayBackdrop', () => ({
  default: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div data-testid="overlay" className={className}>{children}</div>
  ),
}));

vi.mock('../channels/ChannelPlatformSelect', () => ({
  default: ({ onSelect }: { onSelect: (platform: ChannelType) => void }) => (
    <div>
      <span>platform-picker</span>
      <button type="button" onClick={() => onSelect('dingtalk')}>pick-dingtalk</button>
    </div>
  ),
}));

vi.mock('../channels/ChannelWizard', () => ({
  default: ({ platform, onCancel, onComplete }: {
    platform: ChannelType;
    onCancel: () => void;
    onComplete: (channelId: string) => void;
  }) => (
    <div>
      <span>wizard-{platform}</span>
      <button type="button" onClick={onCancel}>wizard-cancel</button>
      <button type="button" onClick={() => onComplete('channel-1')}>wizard-complete</button>
    </div>
  ),
}));

vi.mock('../channels/ChannelDetailView', () => ({
  default: ({ channelId }: { channelId: string }) => <div>detail-{channelId}</div>,
}));

const agent: AgentConfig = {
  id: 'agent-1',
  name: 'Agent',
  enabled: false,
  permissionMode: 'auto',
  channels: [],
};

function ParentOverlayHarness({ initialAddPlatform }: { initialAddPlatform?: ChannelType }) {
  const [open, setOpen] = useState(true);
  useCloseLayer(() => false, 300);
  useCloseLayer(() => {
    setOpen(false);
    return true;
  }, 200);
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !dismissTopmost()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, []);

  if (!open) return null;
  return (
    <div data-testid="parent-overlay">
      <AgentChannelsSection
        agent={agent}
        onAgentChanged={vi.fn()}
        initialAddPlatform={initialAddPlatform}
        onInitialAddPlatformConsumed={vi.fn()}
      />
    </div>
  );
}

describe('AgentChannelsSection direct entry', () => {
  it('returns a registry deep link to Channels but keeps normal Add navigation intact', () => {
    const onConsumed = vi.fn();
    render(
      <AgentChannelsSection
        agent={agent}
        onAgentChanged={vi.fn()}
        initialAddPlatform="telegram"
        onInitialAddPlatformConsumed={onConsumed}
      />,
    );

    expect(screen.getByText('wizard-telegram')).toBeInTheDocument();
    expect(screen.getByTestId('overlay')).toHaveClass('z-[210]');
    expect(onConsumed).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('platform-picker')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'wizard-cancel' }));
    expect(screen.queryByText('wizard-telegram')).not.toBeInTheDocument();
    expect(screen.queryByText('platform-picker')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /添加渠道|Add channel/u }));
    expect(screen.getByText('platform-picker')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'pick-dingtalk' }));
    expect(screen.getByText('wizard-dingtalk')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'wizard-cancel' }));
    expect(screen.getByText('platform-picker')).toBeInTheDocument();
  });

  it('does not reopen a consumed registry intent after the section remounts', () => {
    const first = render(
      <AgentChannelsSection
        agent={agent}
        onAgentChanged={vi.fn()}
        initialAddPlatform="telegram"
        onInitialAddPlatformConsumed={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'wizard-cancel' }));
    first.unmount();

    render(
      <AgentChannelsSection
        agent={agent}
        onAgentChanged={vi.fn()}
      />,
    );

    expect(screen.queryByText('wizard-telegram')).not.toBeInTheDocument();
    expect(screen.queryByText('platform-picker')).not.toBeInTheDocument();
  });

  it('owns a higher close layer than its parent overlay', () => {
    render(<ParentOverlayHarness initialAddPlatform="telegram" />);

    act(() => {
      expect(dismissTopmost()).toBe(true);
    });

    expect(screen.getByTestId('parent-overlay')).toBeInTheDocument();
    expect(screen.queryByText('wizard-telegram')).not.toBeInTheDocument();

    act(() => {
      expect(dismissTopmost()).toBe(true);
    });
    expect(screen.queryByTestId('parent-overlay')).not.toBeInTheDocument();
  });

  it('lets Escape close the channel overlay before its parent', () => {
    render(<ParentOverlayHarness initialAddPlatform="telegram" />);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByTestId('parent-overlay')).toBeInTheDocument();
    expect(screen.queryByText('wizard-telegram')).not.toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('parent-overlay')).not.toBeInTheDocument();
  });
});

describe('AgentChannelsSection overview', () => {
  it('opens the same platform picker from the illustrated empty state', () => {
    render(<AgentChannelsSection agent={agent} onAgentChanged={vi.fn()} />);
    const empty = screen.getByRole('button', { name: /点击添加.*企业微信.*飞书.*Telegram.*聊天机器人/u });
    expect(empty).toHaveAttribute('aria-haspopup', 'dialog');
    expect(empty.querySelectorAll('img')).toHaveLength(3);
    fireEvent.click(screen.getByText('飞书'));
    expect(screen.getByText('platform-picker')).toBeInTheDocument();
  });

  it('exposes a single detail link for each channel regardless of its connection or enabled state', () => {
    const onAgentChanged = vi.fn();
    render(<AgentChannelsSection
      agent={{ ...agent, channels: [
        { id: 'a', type: 'telegram', enabled: true, name: 'Assistant' },
        { id: 'b', type: 'telegram', enabled: false, name: 'Archive' },
      ], primarySessionImBindings: [{ channelId: 'a', sessionKey: 'chat' }] }}
      status={{ agentId: agent.id, agentName: agent.name, enabled: true, channels: [{
        channelId: 'a', channelType: 'telegram', status: 'online', lastMessageAt: new Date().toISOString(),
        uptimeSeconds: 20, activeSessions: [], restartCount: 0, bufferedMessages: 0,
      }] }}
      showBindings onAgentChanged={onAgentChanged}
    />);
    const active = screen.getByRole('button', { name: /Assistant.*已绑定主对话.*在线.*最近收发/u });
    const stopped = screen.getByRole('button', { name: /Archive.*独立私聊.*已停止/u });
    expect(screen.queryByRole('button', { name: /^(启动|停止|Start|Stop)$/u })).not.toBeInTheDocument();
    expect(stopped).not.toHaveTextContent('最近收发');
    fireEvent.click(active);
    expect(screen.getByRole('dialog')).toHaveTextContent('detail-a');
    expect(onAgentChanged).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(stopped);
    expect(screen.getByRole('dialog')).toHaveTextContent('detail-b');
  });
});
