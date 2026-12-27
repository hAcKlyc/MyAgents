import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import AgentFunctionSettings from './AgentFunctionSettings';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

describe('Agent function settings', () => {
  beforeEach(() => {
    vi.mocked(invoke).mockResolvedValue({
      builtin: { installed: true }, dsh: { installed: true },
      antigravity: { installed: true },
      'claude-code': { installed: true }, codex: { installed: true },
    });
  });

  it('groups default environment before queue mode and offers only the two Integrated runtimes', async () => {
    const user = userEvent.setup();
    const updateConfig = vi.fn().mockResolvedValue(undefined);
    render(<AgentFunctionSettings config={{}} updateConfig={updateConfig} />);
    expect(screen.getByText('Agent 行为')).toBeInTheDocument();
    expect(screen.getByText('默认运行环境').compareDocumentPosition(screen.getByText('AI 工作时发送新消息')))
      .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.getByText('仅用于未指定运行环境的 Agent 新对话，已有会话不变。')).toBeInTheDocument();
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
    expect(updateConfig).toHaveBeenCalledExactlyOnceWith({ defaultIntegratedRuntime: 'dsh' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('distinguishes a pending or failed runtime check from an uninstalled runtime', async () => {
    const user = userEvent.setup();
    let rejectDetection!: (error: Error) => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise((_, reject) => { rejectDetection = reject; }));
    const updateConfig = vi.fn();
    render(<AgentFunctionSettings config={{}} updateConfig={updateConfig} />);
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
    render(<AgentFunctionSettings config={{ defaultIntegratedRuntime: 'dsh', chatQueueResponseMode: 'realtime' }} updateConfig={updateConfig} />);
    expect(screen.getByRole('button', { name: 'MyAgents (DeepSeek Harness)' })).toBeInTheDocument();
    expect(screen.getByText('仅影响你手动发送的消息')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '尽快发送' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: '本轮结束后' }));
    expect(updateConfig).toHaveBeenCalledExactlyOnceWith({ chatQueueResponseMode: 'turn' });
  });
});
