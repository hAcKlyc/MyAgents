import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { invoke } from '@tauri-apps/api/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '@/components/Toast';
import { NotificationSettings } from './NotificationSettings';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@/utils/browserMock', () => ({ isTauriEnvironment: () => true }));

describe('General notification settings', () => {
  const updateConfig = vi.fn();
  const view = (enabled: boolean, active = true) => (
    <ToastProvider>
      <NotificationSettings
        active={active}
        config={{ osNotifications: enabled, notificationSound: false, notificationBadge: true }}
        updateConfig={updateConfig}
      />
    </ToastProvider>
  );

  beforeEach(() => {
    updateConfig.mockReset().mockResolvedValue(undefined);
    vi.mocked(invoke).mockReset().mockResolvedValue('unknown');
  });

  it('only shows a confirmed denial, and refreshes without prompting on return', async () => {
    const user = userEvent.setup();
    const { rerender } = render(view(true, false));
    expect(invoke).not.toHaveBeenCalled();
    vi.mocked(invoke).mockResolvedValueOnce('denied');
    rerender(view(true));
    await user.click(await screen.findByRole('button', { name: '前往系统设置' }));
    expect(invoke).toHaveBeenCalledWith('cmd_open_notification_settings');
    vi.mocked(invoke).mockResolvedValueOnce('granted');
    fireEvent.focus(window);
    await waitFor(() => expect(screen.queryByText('系统通知权限未开启')).not.toBeInTheDocument());
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(invoke).not.toHaveBeenCalledWith('cmd_request_notification_permission');
    expect(updateConfig).not.toHaveBeenCalled();
  });

  it('does not let an older status read override the latest result', async () => {
    let resolveRead!: (status: string) => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise<string>(resolve => { resolveRead = resolve; }));
    render(view(true));
    await act(async () => { fireEvent.focus(window); });
    await act(async () => { resolveRead('denied'); });
    expect(screen.queryByText('系统通知权限未开启')).not.toBeInTheDocument();
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('requests access on explicit enable, retaining sound and badge preferences across toggles', async () => {
    const user = userEvent.setup();
    const { rerender } = render(view(false));
    expect(screen.queryByText('通知提示音')).not.toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalled();
    vi.mocked(invoke).mockResolvedValue('denied');
    const toggle = screen.getByRole('button', { name: '系统通知' });
    await user.click(toggle);
    expect(updateConfig).toHaveBeenCalledExactlyOnceWith({ osNotifications: true });
    expect(invoke).toHaveBeenCalledExactlyOnceWith('cmd_request_notification_permission');
    rerender(view(true));
    expect(await screen.findByText('系统通知权限未开启')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '通知提示音' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: '应用图标角标' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(toggle);
    expect(updateConfig).toHaveBeenLastCalledWith({ osNotifications: false });
    rerender(view(false));
    expect(screen.queryByText('应用图标角标')).not.toBeInTheDocument();
    expect(screen.queryByText('系统通知权限未开启')).not.toBeInTheDocument();
  });

  it('prevents duplicate writes and never requests permission if saving fails', async () => {
    let rejectSave!: (error: Error) => void;
    updateConfig.mockReturnValueOnce(new Promise<void>((_, reject) => { rejectSave = reject; }));
    render(view(false));
    const toggle = screen.getByRole('button', { name: '系统通知' });
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(updateConfig).toHaveBeenCalledTimes(1);
    await act(async () => { rejectSave(new Error('write failed')); });
    expect(await screen.findByText('设置失败，请重试')).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(invoke).not.toHaveBeenCalled();
  });
});
