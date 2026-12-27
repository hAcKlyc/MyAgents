import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import AgentFunctionSettings, { NewAgentRuntimeSetting } from './AgentFunctionSettings';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

describe('Agent function settings', () => {
  beforeEach(() => {
    vi.mocked(invoke).mockClear().mockResolvedValue({
      builtin: { installed: true }, dsh: { installed: true },
      antigravity: { installed: true },
      'claude-code': { installed: true }, codex: { installed: true },
    });
  });

  it('offers only the two integrated runtimes for new workspaces', async () => {
    const user = userEvent.setup();
    const updateConfig = vi.fn().mockResolvedValue(undefined);
    render(<NewAgentRuntimeSetting config={{}} updateConfig={updateConfig} />);
    expect(screen.getByText('仅用于新建工作区，已有工作区和对话不变。关闭开发者模式后仍生效。')).toBeInTheDocument();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('cmd_detect_runtimes', { force: false }));
    expect(updateConfig).not.toHaveBeenCalled();
    const trigger = screen.getByRole('button', { name: 'MyAgents (Claude Agent SDK)' });
    await user.click(trigger);
    const options = screen.getAllByRole('button', { name: /^MyAgents \(/ }).filter(item => item !== trigger);
    expect(options.map(item => item.textContent)).toEqual(['MyAgents (Claude Agent SDK)', 'MyAgents (DeepSeek Harness)']);
    expect(options.map(item => item.getAttribute('aria-pressed'))).toEqual(['true', 'false']);
    expect(screen.queryByText('Codex CLI')).not.toBeInTheDocument();
    expect(screen.queryByText('Claude Code CLI')).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(updateConfig).not.toHaveBeenCalled();
    await user.click(trigger);
    await user.click(screen.getByRole('button', { name: /MyAgents \(DeepSeek Harness\)/ }));
    expect(updateConfig).toHaveBeenCalledExactlyOnceWith({ newAgentIntegratedRuntime: 'dsh' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('distinguishes a pending or failed runtime check from an uninstalled runtime', async () => {
    const user = userEvent.setup();
    let rejectDetection!: (error: Error) => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise((_, reject) => { rejectDetection = reject; }));
    const updateConfig = vi.fn();
    render(<NewAgentRuntimeSetting config={{}} updateConfig={updateConfig} />);
    await user.click(screen.getByRole('button', { name: 'MyAgents (Claude Agent SDK)' }));
    expect(screen.getByText('正在检测…')).toBeInTheDocument();
    rejectDetection(new Error('unavailable'));
    expect(await screen.findByText('检测失败')).toBeInTheDocument();
    expect(screen.queryByText('未安装')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /MyAgents \(DeepSeek Harness\)/ })).toBeDisabled();
    expect(updateConfig).not.toHaveBeenCalled();
  });

  it('keeps the queue control independent of the default runtime', async () => {
    const user = userEvent.setup();
    const updateConfig = vi.fn().mockResolvedValue(undefined);
    render(<AgentFunctionSettings config={{ chatQueueResponseMode: 'realtime' }} updateConfig={updateConfig} />);
    expect(screen.queryByText('默认运行环境')).not.toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalled();
    expect(screen.getByText('仅影响你手动发送的消息')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '尽快发送' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: '本轮结束后' }));
    expect(updateConfig).toHaveBeenCalledExactlyOnceWith({ chatQueueResponseMode: 'turn' });
  });
});
