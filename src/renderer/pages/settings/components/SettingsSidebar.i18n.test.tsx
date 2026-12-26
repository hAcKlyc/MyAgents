import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { SettingsSection } from '../settingsSections';
import { SettingsSidebar } from './SettingsSidebar';

function SidebarProbe(props: {
  developerUnlocked?: boolean;
  floatingBallDevGate?: boolean;
  showDevTools?: boolean;
  onShowLogs?: () => void;
}) {
  const [section, setSection] = useState<SettingsSection>('general');
  return (
    <SettingsSidebar
      activeSection={section}
      setActiveSection={setSection}
      showDevTools
      onShowLogs={() => {}}
      {...props}
    />
  );
}

describe('SettingsSidebar i18n', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en-US');
  });
  afterEach(() => vi.unstubAllGlobals());

  it('groups settings in the product-defined order and keeps the active page accessible', () => {
    render(<SidebarProbe />);

    expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument();
    const navigation = within(screen.getByRole('navigation', { name: 'Settings' }));
    const groups = navigation.getAllByRole('group');
    expect(groups.map(group => within(group).getAllByRole('button').map(button => button.textContent))).toEqual([
      ['Model Providers', 'Usage'],
      ['General', 'Shortcuts', 'Desktop Pet'],
      ['Channels', 'Network Proxy', 'External Calls'],
      ['About & Help'],
    ]);
    expect(navigation.getByRole('button', { current: 'page' })).toHaveTextContent('General');
    fireEvent.click(navigation.getByRole('button', { name: 'Channels' }));
    expect(navigation.getByRole('button', { current: 'page' })).toHaveTextContent('Channels');
  });

  it('localizes group labels and keeps the developer page in More after unlocking it', async () => {
    await i18n.changeLanguage('zh-CN');
    render(<SidebarProbe developerUnlocked />);

    const groups = screen.getAllByRole('group');
    expect(groups.map(group => within(group).getByRole('heading').textContent))
      .toEqual(['模型与服务', '应用偏好', '连接与集成', '更多']);
    expect(within(groups[2]).getByRole('button', { name: '消息渠道' })).toBeInTheDocument();
    expect(within(groups[3]).getAllByRole('button').map(button => button.textContent))
      .toEqual(['关于与帮助', '开发者']);
  });

  it('keeps desktop pet, developer and logs visibility independent', () => {
    const onShowLogs = vi.fn();
    const { rerender } = render(<SidebarProbe floatingBallDevGate={false} onShowLogs={onShowLogs} />);
    expect(screen.queryByRole('button', { name: 'Desktop Pet' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Developer' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByTitle('View Rust logs'));
    expect(onShowLogs).toHaveBeenCalledOnce();

    rerender(<SidebarProbe showDevTools={false} developerUnlocked />);
    expect(screen.queryByRole('button', { name: 'Logs' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Developer' })).toBeInTheDocument();
  });

  it('collapses on narrow tabs, restores focus and retains the selected page when widened', () => {
    let resize: (width: number) => void;
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) {
        resize = width => callback([{ contentRect: { width } } as ResizeObserverEntry], this);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    render(<SidebarProbe />);
    act(() => resize(720));
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
    const trigger = screen.getByRole('button', { name: /Settings.*General/ });
    fireEvent.click(trigger);
    const current = screen.getByRole('button', { current: 'page' });
    expect(current).toHaveFocus();
    fireEvent.keyDown(current, { key: 'Escape' });
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'Usage' }));
    expect(trigger).toHaveTextContent('Usage');
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();

    act(() => resize(1100));
    expect(screen.getByRole('button', { current: 'page' })).toHaveTextContent('Usage');
    expect(trigger).not.toBeInTheDocument();
  });
});
