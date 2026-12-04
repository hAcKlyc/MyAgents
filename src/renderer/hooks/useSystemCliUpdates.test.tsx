import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import RuntimeSelector from '@/components/RuntimeSelector';
import { ToastProvider } from '@/components/Toast';
import type { RuntimeDetections } from '../../shared/types/runtime';
import { useSystemCliUpdates, type SystemCli } from './useSystemCliUpdates';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@/utils/desktopPlatform', () => ({ getPlatformHiddenProviderIds: () => [] }));

const detections: RuntimeDetections = {
  builtin: { installed: true },
  dsh: { installed: false },
  'claude-code': { installed: true, path: '/installed/claude' },
  antigravity: { installed: true, path: '/installed/agy' },
  codex: { installed: true, path: '/installed/codex' },
};

function Menu({ retry, onChange }: { retry: () => void; onChange: () => void }) {
  const systemCliUpdates = useSystemCliUpdates(detections, false, retry);
  return <RuntimeSelector value="builtin" detections={detections} onChange={onChange} systemCliUpdates={systemCliUpdates} />;
}

describe('Launcher CLI updates', () => {
  beforeEach(async () => {
    vi.mocked(invoke).mockReset();
    await i18n.changeLanguage('en-US');
  });

  it.each([
    ['claude-code', 'Claude Code CLI', { status: 'latest' }, 'Claude Code CLI is up to date'],
    ['antigravity', 'Antigravity CLI', { status: 'updated', detail: '1.5.24' }, 'Updated Antigravity CLI to 1.5.24'],
    ['codex', 'Codex CLI', { status: 'unchanged' }, 'Codex CLI check complete. Version unchanged.'],
    ['codex', 'Codex CLI', { status: 'terminal-required', detail: 'codex-npm-target' }, 'The selected launcher does not match npm’s global installation folder.'],
  ] as const)('handles %s without selecting the runtime, even after closing the menu', async (cli, name, outcome, toast) => {
    let complete: (value: unknown) => void = () => { throw new Error('No pending update'); };
    vi.mocked(invoke).mockImplementation(command => {
      if (command === 'cmd_system_cli_versions') {
        return Promise.resolve({ [cli]: { path: detections[cli].path, version: '1.5.19', observation: 'observed' } });
      }
      return new Promise(resolve => { complete = resolve; });
    });
    const user = userEvent.setup();
    const retry = vi.fn();
    const onChange = vi.fn();
    render(<ToastProvider><Menu retry={retry} onChange={onChange} /></ToastProvider>);

    expect(invoke).not.toHaveBeenCalled();
    const trigger = screen.getByTitle('Runtime: MyAgents (Claude Agent SDK)');
    await user.click(trigger);
    const action = await screen.findByRole('button', { name: `Check for ${name} updates` });
    expect(action).toHaveTextContent('1.5.19');
    expect(action).toHaveAccessibleDescription('1.5.19');
    action.focus();
    await user.keyboard('{Enter}');
    expect(invoke).toHaveBeenLastCalledWith('cmd_update_system_cli', { cli, observation: 'observed' });
    expect(action).toBeDisabled();
    expect(action).toHaveTextContent('Checking for updates…');
    expect(onChange).not.toHaveBeenCalled();

    await user.click(trigger);
    expect(screen.queryByRole('button', { name: `Check for ${name} updates` })).not.toBeInTheDocument();
    await act(async () => { complete(outcome); });
    expect(await screen.findByRole('status')).toHaveTextContent(toast);
    expect(retry).toHaveBeenCalledTimes(outcome.status === 'terminal-required' ? 0 : 1);
  });

  it('displays the original installation readback even while redetection remains pending', async () => {
    const installation = { path: '/installed/codex', version: '0.171.0', observation: 'before' };
    vi.mocked(invoke).mockImplementation(command => {
      if (command === 'cmd_system_cli_versions') return Promise.resolve({ codex: installation });
      return Promise.resolve({
        status: 'failed', detail: 'network',
        installation: { ...installation, version: '0.174.0', observation: 'after' },
      });
    });
    function RefreshingMenu() {
      const [detecting, setDetecting] = useState(false);
      const updates = useSystemCliUpdates(detections, detecting, () => setDetecting(true));
      return <RuntimeSelector value="builtin" detections={detections} detecting={detecting} onChange={vi.fn()} systemCliUpdates={updates} />;
    }

    const user = userEvent.setup();
    render(<ToastProvider><RefreshingMenu /></ToastProvider>);
    await user.click(screen.getByTitle('Runtime: MyAgents (Claude Agent SDK)'));
    const action = await screen.findByRole('button', { name: 'Check for Codex CLI updates' });
    await user.click(action);
    expect(await screen.findByText('0.174.0')).toBeInTheDocument();
    expect(await screen.findByRole('status')).toHaveTextContent('The original launcher reports version 0.174.0.');
  });

  it('discards a version from another installation and leaves the runtime selectable', async () => {
    const cli: SystemCli = 'codex';
    vi.mocked(invoke).mockResolvedValue({ [cli]: { path: '/different/codex', version: '8.0.0', observation: 'different' } });
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<ToastProvider><Menu retry={vi.fn()} onChange={onChange} /></ToastProvider>);
    await user.click(screen.getByTitle('Runtime: MyAgents (Claude Agent SDK)'));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('cmd_system_cli_versions'));
    expect(screen.queryByText('8.0.0')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Codex CLI' }));
    expect(onChange).toHaveBeenCalledWith(cli);
  });
});
