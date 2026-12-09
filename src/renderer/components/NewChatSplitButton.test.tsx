import { fireEvent, render, screen } from '@testing-library/react';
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

  it('keeps the ordinary action separate and submits exact Managed and system Codex choices', () => {
    const onNew = vi.fn().mockResolvedValue(true);
    const onSelect = vi.fn();
    render(<NewChatSplitButton current="codex" compact={false} onNew={onNew} onSelect={onSelect} />);
    fireEvent.click(screen.getByText('New chat'));
    expect(onNew).toHaveBeenCalledOnce();
    const toggle = screen.getByRole('button', { name: 'Start a new chat with another runtime' });
    fireEvent.click(toggle);
    expect(screen.getByTitle('Codex CLI')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByTitle('MyAgents (Codex)'));
    expect(onSelect).toHaveBeenLastCalledWith({
      runtime: 'codex', runtimeSource: 'managed-provider', providerId: 'codex-sub', model: undefined,
    }, false);
    fireEvent.click(toggle);
    fireEvent.click(screen.getByTitle('Codex CLI'));
    expect(onSelect).toHaveBeenLastCalledWith({ runtime: 'codex', runtimeSource: 'system-cli' }, false);
  });

  it('offers handoff for one menu opening and keeps the ordinary button independent', async () => {
    await i18n.changeLanguage('zh-CN');
    const onNew = vi.fn().mockResolvedValue(true);
    const onSelect = vi.fn();
    render(<><NewChatSplitButton current="builtin" compact={false} canHandoff onNew={onNew} onSelect={onSelect} />
      <button type="button">外部按钮</button></>);
    const toggle = screen.getByRole('button', { name: '选择其他运行环境新建对话' });
    fireEvent.click(toggle);
    expect(screen.getByText('选择其他运行环境新建对话')).toHaveClass('text-base', 'font-semibold');
    const help = '勾选后，新对话中的 AI 会先读取当前会话的上下文，再接着处理。';
    fireEvent.mouseEnter(screen.getByRole('button', { name: help }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent(help);
    const checkbox = () => screen.getByRole('checkbox', { name: '交接当前会话' });
    expect(checkbox()).not.toBeChecked();
    fireEvent.click(checkbox());
    expect(checkbox()).toBeChecked();
    fireEvent.click(screen.getByTitle('Codex CLI'));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith({ runtime: 'codex', runtimeSource: 'system-cli' }, true);

    fireEvent.click(toggle);
    expect(checkbox()).not.toBeChecked();
    fireEvent.click(checkbox());
    fireEvent.keyDown(checkbox(), { key: 'Escape' });
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(checkbox()).not.toBeChecked();
    fireEvent.click(checkbox());
    fireEvent.mouseDown(screen.getByText('外部按钮'));
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(checkbox()).not.toBeChecked();
    fireEvent.click(checkbox());
    fireEvent.click(screen.getByText('新对话'));
    expect(onNew).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it('keeps runtimes available when the source has no readable Session ID', () => {
    const onSelect = vi.fn();
    render(<NewChatSplitButton current="builtin" compact onNew={vi.fn()} onSelect={onSelect} />);
    fireEvent.click(screen.getByRole('button', { name: 'Start a new chat with another runtime' }));
    expect(screen.getByRole('checkbox')).toBeDisabled();
    fireEvent.click(screen.getByTitle('Codex CLI'));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith({ runtime: 'codex', runtimeSource: 'system-cli' }, false);
  });

  it('requires an available compatible provider/model pair for the integrated DSH runtime', () => {
    harness.showProvider = false;
    const onSelect = vi.fn();
    render(<NewChatSplitButton current="builtin" compact onNew={vi.fn()} onSelect={onSelect} />);
    fireEvent.click(screen.getByRole('button', { name: 'Start a new chat with another runtime' }));
    expect(screen.getByTitle('MyAgents (DeepSeek Harness)')).toBeDisabled();
    expect(screen.getByTitle('MyAgents (DeepSeek Harness)')).toHaveTextContent('Configure a compatible provider and model');
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('shows the DSH readiness reason without launching an incompatible session', () => {
    harness.dshReady = false;
    const onSelect = vi.fn();
    render(<NewChatSplitButton current="builtin" compact onNew={vi.fn()} onSelect={onSelect} />);
    fireEvent.click(screen.getByRole('button', { name: 'Start a new chat with another runtime' }));
    expect(screen.getByText('Runtime is not ready')).toBeInTheDocument();
    const option = screen.getByTitle('MyAgents (DeepSeek Harness)');
    expect(option).toBeDisabled();
    fireEvent.click(option);
    expect(onSelect).not.toHaveBeenCalled();
  });
});
