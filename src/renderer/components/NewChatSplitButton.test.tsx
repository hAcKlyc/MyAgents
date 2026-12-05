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
    });
    fireEvent.click(toggle);
    fireEvent.click(screen.getByTitle('Codex CLI'));
    expect(onSelect).toHaveBeenLastCalledWith({ runtime: 'codex', runtimeSource: 'system-cli' });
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
