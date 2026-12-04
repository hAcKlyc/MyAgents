import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CUSTOM_EVENTS } from '../../shared/constants';
import type { AppConfig } from '@/config/types';
import { getPlatformHiddenProviderIds } from '@/utils/desktopPlatform';
import { openExternal } from '@/utils/openExternal';
import { i18n } from '@/i18n';
import type { RuntimeDetections } from '@/../shared/types/runtime';
import RuntimeSelector from './RuntimeSelector';

vi.mock('@/utils/desktopPlatform', () => ({ getPlatformHiddenProviderIds: vi.fn(() => []) }));
vi.mock('@/utils/openExternal', () => ({ openExternal: vi.fn().mockResolvedValue(undefined) }));
const usable = { status: 'installed', usable: true } as const;
const signedIn = { status: 'valid', authMethod: 'chatgpt' } as const;
const ready = { managedCodexProviderDevGate: true, managedCodexRuntimeInstall: usable, managedCodexAuth: signedIn };

const detections: RuntimeDetections = {
  antigravity: { installed: true },
  builtin: { installed: true },
  dsh: { installed: true, version: '0.0.0' },
  'claude-code': { installed: true, version: '1.0.0' },
  codex: { installed: true, version: '1.0.0' },
};

describe('RuntimeSelector i18n', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en-US');
  });

  it('renders launcher menu chrome in English', async () => {
    const user = userEvent.setup();
    render(
      <RuntimeSelector
        value="codex"
        detections={{ ...detections, dsh: { installed: false } }}
        onChange={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    await user.click(screen.getByTitle('Runtime: Codex CLI'));

    expect(screen.getByText('Runtime')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Settings/ })).toBeInTheDocument();
    expect(screen.getByText('Not installed')).toBeInTheDocument();
  });

  it.each(['launcher', 'panel'] as const)('groups DeepSeek Harness in the %s menu without an experimental badge', async (variant) => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <RuntimeSelector
        value="builtin"
        detections={{
          ...detections,
          dsh: { installed: true, version: '0.0.0', readiness: 'unverified-dev-runtime' },
        }}
        onChange={onChange}
        variant={variant}
      />,
    );

    await user.click(variant === 'launcher'
      ? screen.getByTitle('Runtime: MyAgents (Claude Agent SDK)')
      : screen.getByRole('button', { name: 'MyAgents (Claude Agent SDK)' }));
    expect(screen.getByText('Built-in Agent runtimes')).toBeInTheDocument();
    expect(screen.getByText('Locally installed Agent CLIs')).toBeInTheDocument();
    expect(screen.getAllByText('MyAgents (DeepSeek Harness)').length).toBeGreaterThan(0);
    expect(screen.queryByText('Experimental')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /MyAgents \(DeepSeek Harness\)/ }));
    expect(onChange).toHaveBeenCalledWith('dsh');
  });

  it.each(['launcher', 'panel'] as const)('explains both runtime groups in the %s menu', async (variant) => {
    const user = userEvent.setup();
    render(
      <RuntimeSelector
        value="builtin"
        detections={detections}
        onChange={vi.fn()}
        variant={variant}
      />,
    );

    await user.click(variant === 'launcher'
      ? screen.getByTitle('Runtime: MyAgents (Claude Agent SDK)')
      : screen.getByRole('button', { name: 'MyAgents (Claude Agent SDK)' }));

    const integratedHelp = screen.getByRole('button', { name: /Built-in Agent runtimes: Built-in Agent runtimes/ });
    const externalHelp = screen.getByRole('button', { name: /Locally installed Agent CLIs: Other Agent runtimes/ });
    await user.hover(integratedHelp);
    expect(screen.getByRole('tooltip')).toHaveTextContent('You can manage all their settings in MyAgents.');
    await user.unhover(integratedHelp);
    await user.hover(externalHelp);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Manage their settings and updates in the corresponding app.');
  });

  it('names the external CLI group in the Chinese Launcher menu', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    render(<RuntimeSelector value="builtin" detections={detections} onChange={vi.fn()} />);

    await user.click(screen.getByTitle('Runtime: MyAgents (Claude Agent SDK)'));

    expect(screen.getByText('本机已安装的 Agent CLI')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /安装指引/ })).not.toBeInTheDocument();
  });

  it('opens the correct official installation guide for each disabled local CLI', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<RuntimeSelector value="builtin" detections={{
      ...detections,
      'claude-code': { installed: false },
      antigravity: { installed: false },
      codex: { installed: false },
    }} onChange={onChange} />);
    const trigger = screen.getByTitle('Runtime: MyAgents (Claude Agent SDK)');
    const guides = [
      ['Claude Code CLI', 'https://code.claude.com/docs/en/setup#install-claude-code'],
      ['Antigravity CLI', 'https://antigravity.google/docs/getting-started?tab=cli'],
      ['Codex CLI', 'https://learn.chatgpt.com/docs/codex/cli'],
    ] as const;

    await user.click(trigger);
    expect(screen.getAllByText('安装指引')).toHaveLength(3);
    for (const [name, url] of guides) {
      const row = screen.getByTitle(name);
      expect(row).toBeDisabled();
      const link = screen.getByRole('link', { name: `${name} 安装指引` });
      expect(row.parentElement).toContainElement(link);
      expect(link).toHaveAttribute('href', url);
      if (name === 'Codex CLI') {
        for (let step = 0; step < 10 && document.activeElement !== link; step++) await user.tab();
        expect(link).toHaveFocus();
        await user.tab();
        expect(link).not.toHaveFocus();
        await user.tab({ shift: true });
        expect(link).toHaveFocus();
        await user.keyboard('{Enter}');
        expect(trigger).toHaveFocus();
      } else {
        await user.click(link);
      }
      expect(openExternal).toHaveBeenLastCalledWith(url);
      expect(trigger).toHaveAttribute('aria-expanded', 'false');
      await user.click(trigger);
    }
    expect(openExternal).toHaveBeenCalledTimes(3);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('distinguishes Antigravity detection progress and allows re-detection after a failure', async () => {
    const user = userEvent.setup();
    const retry = vi.fn();
    const missing = { ...detections, antigravity: { installed: false } };
    const view = render(<RuntimeSelector value="builtin" detections={missing} onChange={vi.fn()} detecting onDetectAgain={retry} />);
    await user.click(screen.getByTitle('Runtime: MyAgents (Claude Agent SDK)'));
    expect(screen.getByTitle('Antigravity CLI')).toBeDisabled();
    expect(screen.getByTitle('Antigravity CLI')).toHaveTextContent('Detecting…');
    expect(screen.queryByRole('link', { name: /Installation guide/ })).not.toBeInTheDocument();
    view.rerender(<RuntimeSelector value="builtin" detections={missing} onChange={vi.fn()} detectionFailed onDetectAgain={retry} />);
    expect(screen.getByTitle('Antigravity CLI')).toBeDisabled();
    expect(screen.getByTitle('Antigravity CLI')).toHaveTextContent('Detection failed');
    expect(screen.queryByRole('link', { name: /Installation guide/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Detect again' }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it('only offers a guide for a missing CLI when another is installed but incompatible', async () => {
    const user = userEvent.setup();
    render(<RuntimeSelector value="builtin" detections={{
      ...detections,
      antigravity: { installed: true, reason: 'protocol-mismatch' },
      codex: { installed: false },
    }} onChange={vi.fn()} />);
    await user.click(screen.getByTitle('Runtime: MyAgents (Claude Agent SDK)'));

    expect(screen.getByTitle('Antigravity CLI')).toBeDisabled();
    expect(screen.getAllByRole('link')).toEqual([screen.getByRole('link', { name: 'Installation guide for Codex CLI' })]);
  });

  it('does not expose Runtimes excluded by a custom distribution', async () => {
    const user = userEvent.setup();
    render(
      <RuntimeSelector
        value="dsh"
        detections={detections}
        onChange={vi.fn()}
        distributionPolicy={{
          schemaVersion: 1,
          allowedIntegratedRuntimes: ['dsh'],
          allowedExternalRuntimes: [],
          defaultIntegratedRuntime: 'dsh',
          selectorAvailability: 'always',
        }}
      />,
    );

    await user.click(screen.getByTitle('Runtime: MyAgents (DeepSeek Harness)'));
    expect(screen.getAllByRole('button', { name: /MyAgents \(DeepSeek Harness\)/ })).toHaveLength(2);
    expect(screen.getByText('Built-in Agent runtimes')).toBeInTheDocument();
    expect(screen.queryByText('MyAgents (Claude Agent SDK)')).not.toBeInTheDocument();
    expect(screen.queryByText('Codex CLI')).not.toBeInTheDocument();
  });

  it('selects a usable managed install during an update independently of the system CLI', async () => {
    const user = userEvent.setup();
    const change = vi.fn();
    render(<RuntimeSelector value="codex" managedCodexConfig={{ ...ready, managedCodexRuntimeInstall: { status: 'downloading', usable: true } }}
      detections={detections} onChange={change} />);
    await user.click(screen.getByTitle('Runtime: Codex CLI'));
    expect(screen.getByRole('button', { name: 'Codex CLI' })).toHaveAttribute('aria-pressed', 'true');
    const managed = screen.getByRole('button', { name: 'MyAgents (Codex)' });
    expect(managed).toHaveAttribute('aria-pressed', 'false');
    await user.click(managed);
    expect(change).toHaveBeenCalledExactlyOnceWith('managed-codex');
  });

  it.each([
    ['Download', {}],
    ['Downloading', { managedCodexRuntimeInstall: { status: 'downloading' } }],
    ['Sign in', { managedCodexRuntimeInstall: usable }],
    ['Signing in', { managedCodexRuntimeInstall: usable, managedCodexAuth: { status: 'logging-in' } }],
    ['Enable', { ...ready, disabledProviderIds: ['codex-sub'] }],
  ] satisfies Array<[string, Partial<AppConfig>]>)('offers %s on the disabled row and opens the subscription card', async (action, config) => {
    const user = userEvent.setup();
    const change = vi.fn();
    const open = vi.fn();
    window.addEventListener(CUSTOM_EVENTS.OPEN_SETTINGS, open, { once: true });
    render(<RuntimeSelector value="builtin" managedCodexConfig={{ managedCodexProviderDevGate: true, ...config }}
      detections={detections} onChange={change} />);
    await user.click(screen.getByTitle('Runtime: MyAgents (Claude Agent SDK)'));
    const managed = screen.getByRole('button', { name: 'MyAgents (Codex)' });
    expect(managed).toBeDisabled();
    const cta = screen.getByRole('button', { name: action });
    expect(cta.parentElement).toBe(managed.parentElement);
    await user.click(cta);
    expect(change).not.toHaveBeenCalled();
    expect(open.mock.calls[0][0].detail).toEqual({ section: 'providers', providerId: 'codex-sub' });
  });

  it('hides the managed entry on an unsupported platform or the integrated-default picker', async () => {
    const user = userEvent.setup();
    vi.mocked(getPlatformHiddenProviderIds).mockReturnValue(['codex-sub']);
    const view = render(<RuntimeSelector value="builtin" managedCodexConfig={ready} detections={detections} onChange={vi.fn()} />);
    await user.click(screen.getByTitle('Runtime: MyAgents (Claude Agent SDK)'));
    expect(screen.queryByText('MyAgents (Codex)')).not.toBeInTheDocument();
    vi.mocked(getPlatformHiddenProviderIds).mockReturnValue([]);
    view.rerender(<RuntimeSelector value="builtin" managedCodexConfig={ready} detections={detections} integratedOnly onChange={vi.fn()} />);
    expect(screen.queryByText('MyAgents (Codex)')).not.toBeInTheDocument();
  });

  it('records an explicit choice even when it matches the displayed default', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<RuntimeSelector value="builtin" detections={detections} onChange={onChange} variant="panel" />);
    await user.click(screen.getByRole('button', { name: 'MyAgents (Claude Agent SDK)' }));
    await user.click(screen.getAllByRole('button', { name: 'MyAgents (Claude Agent SDK)' })[1]!);
    expect(onChange).toHaveBeenCalledExactlyOnceWith('builtin');
  });
});
