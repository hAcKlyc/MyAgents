import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PRESET_PROVIDERS } from '@/config/types';
import { i18n } from '@/i18n';
import NewChatSplitButton from './NewChatSplitButton';

const harness = vi.hoisted(() => ({ dshReady: true, showProvider: true }));
vi.mock('@/config/useConfigData', () => ({
  useConfigData: () => ({
    config: {
      managedCodexProviderDevGate: true, managedCodexRuntimeInstall: { status: 'installed', usable: true },
      managedCodexAuth: { status: 'valid', authMethod: 'chatgpt' },
    },
    providers: harness.showProvider ? PRESET_PROVIDERS.filter(provider => provider.id === 'deepseek') : [],
    apiKeys: { deepseek: 'test-fixture' }, providerVerifyStatus: {},
  }),
}));
vi.mock('@/hooks/useRuntimeDetections', () => ({
  useRuntimeDetections: () => ({ detections: {
    builtin: { installed: true }, dsh: { installed: true, readiness: harness.dshReady ? 'ready' : 'unavailable' },
    codex: { installed: true }, antigravity: { installed: false }, 'claude-code': { installed: false },
  } }),
}));

describe('NewChatSplitButton', () => {
  beforeEach(async () => { await i18n.changeLanguage('en-US'); harness.dshReady = true; harness.showProvider = true; });

  it('offers immediate runtime actions without marking the current runtime as selected', () => {
    const onNew = vi.fn().mockResolvedValue(true);
    const onSelect = vi.fn();
    render(<NewChatSplitButton current="codex" compact={false} onNew={onNew} onSelect={onSelect} />);
    fireEvent.click(screen.getByText('New chat'));
    expect(onNew).toHaveBeenCalledOnce();
    const toggle = screen.getByRole('button', { name: 'Choose a runtime to start a new chat' });
    fireEvent.click(toggle);
    const currentRuntime = screen.getByTitle('Codex CLI');
    expect(currentRuntime).not.toHaveAttribute('aria-pressed');
    expect(currentRuntime).not.toHaveClass('bg-[var(--accent-warm-subtle)]');
    expect(screen.getByTitle('MyAgents (Codex)')).not.toHaveAttribute('aria-pressed');
    fireEvent.click(screen.getByTitle('MyAgents (Codex)'));
    expect(onSelect).toHaveBeenLastCalledWith({
      runtime: 'codex', runtimeSource: 'managed-provider', providerId: 'codex-sub', model: undefined,
    }, false);
    fireEvent.click(toggle);
    fireEvent.click(screen.getByTitle('Codex CLI'));
    expect(onSelect).toHaveBeenLastCalledWith({ runtime: 'codex', runtimeSource: 'system-cli' }, false);
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onNew).toHaveBeenCalledOnce();
  });

  it('offers a mode for one menu opening and keeps the ordinary button independent', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const onNew = vi.fn().mockResolvedValue(true);
    const onSelect = vi.fn();
    render(<><NewChatSplitButton current="builtin" compact={false} canHandoff onNew={onNew} onSelect={onSelect} />
      <button type="button">外部按钮</button></>);
    const toggle = screen.getByRole('button', { name: '选择运行环境创建新对话' });
    fireEvent.click(toggle);
    expect(screen.getByText('选择运行环境创建新对话')).toHaveClass('text-base', 'font-semibold');
    expect(screen.getByRole('radiogroup', { name: '新对话的开场方式' })).toHaveTextContent(/^空白对话接续当前会话$/);
    const blank = () => screen.getByRole('radio', { name: '空白对话' });
    const handoff = () => screen.getByRole('radio', { name: '接续当前会话' });
    const helpText = '选择接续当前会话后，新对话中的 AI 会先读取当前会话的上下文，再接着处理。';
    const help = screen.getByRole('button', { name: helpText });
    expect(screen.queryByText(helpText)).not.toBeInTheDocument();
    await user.hover(help);
    expect(screen.getByRole('tooltip')).toHaveTextContent(helpText);
    await user.unhover(help);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    await user.click(help);
    expect(blank()).toBeChecked();
    expect(onSelect).not.toHaveBeenCalled();
    blank().focus();
    await user.keyboard('{ArrowRight}');
    expect(handoff()).toBeChecked();
    await user.keyboard('{ArrowLeft}');
    expect(blank()).toBeChecked();
    await user.click(screen.getByText('接续当前会话'));
    expect(handoff()).toBeChecked();
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTitle('Codex CLI'));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith({ runtime: 'codex', runtimeSource: 'system-cli' }, true);

    fireEvent.click(toggle);
    expect(blank()).toBeChecked();
    fireEvent.click(handoff());
    fireEvent.keyDown(handoff(), { key: 'Escape' });
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(blank()).toBeChecked();
    fireEvent.click(handoff());
    fireEvent.mouseDown(screen.getByText('外部按钮'));
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(blank()).toBeChecked();
    fireEvent.click(handoff());
    fireEvent.click(screen.getByText('新对话'));
    expect(onNew).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it('keeps runtimes available when the source has no readable Session ID', () => {
    const onSelect = vi.fn();
    render(<NewChatSplitButton current="builtin" compact onNew={vi.fn()} onSelect={onSelect} />);
    fireEvent.click(screen.getByRole('button', { name: 'Choose a runtime to start a new chat' }));
    expect(screen.getByRole('radio', { name: 'Blank chat' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Continue from this chat' })).toBeDisabled();
    fireEvent.click(screen.getByTitle('Codex CLI'));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith({ runtime: 'codex', runtimeSource: 'system-cli' }, false);
  });

  it('requires an available compatible provider/model pair for the integrated DSH runtime', () => {
    harness.showProvider = false;
    const onSelect = vi.fn();
    render(<NewChatSplitButton current="builtin" compact onNew={vi.fn()} onSelect={onSelect} />);
    fireEvent.click(screen.getByRole('button', { name: 'Choose a runtime to start a new chat' }));
    expect(screen.getByTitle('MyAgents (DeepSeek Harness)')).toBeDisabled();
    expect(screen.getByTitle('MyAgents (DeepSeek Harness)')).toHaveTextContent('Configure a compatible provider and model');
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('shows the DSH readiness reason without launching an incompatible session', () => {
    harness.dshReady = false;
    const onSelect = vi.fn();
    render(<NewChatSplitButton current="builtin" compact onNew={vi.fn()} onSelect={onSelect} />);
    fireEvent.click(screen.getByRole('button', { name: 'Choose a runtime to start a new chat' }));
    expect(screen.getByText('Runtime is not ready')).toBeInTheDocument();
    const option = screen.getByTitle('MyAgents (DeepSeek Harness)');
    expect(option).toBeDisabled();
    fireEvent.click(option);
    expect(onSelect).not.toHaveBeenCalled();
  });
});
