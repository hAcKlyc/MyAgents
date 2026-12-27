import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import type { AppConfig, Project } from '@/config/types';
import type { RuntimeDetections } from '../../../../shared/types/runtime';
import OnboardingDialog from './OnboardingDialog';
import { guideWorkspace, initialChoice, localOptions } from './runtimeSelection';

const store = vi.hoisted(() => ({
  config: {
    defaultWorkspaceProjectId: 'work',
    defaultWorkspacePath: '/work',
    agents: [
      { id: 'personal', runtime: 'builtin' },
      { id: 'business', runtime: 'builtin' },
    ],
  },
  projects: [
    { id: 'mino', name: 'Mino', path: '/mino', agentId: 'personal' },
    { id: 'work', name: 'Demo', path: '/work', agentId: 'business' },
  ],
  patch: vi.fn(),
  open: vi.fn(),
  close: vi.fn(),
  retry: vi.fn(),
  load: vi.fn(),
}));

vi.mock('@/hooks/useConfig', () => ({ useConfig: () => store }));
vi.mock('@/config/configService', () => ({
  loadAppConfig: () => store.load(),
  loadProjects: async () => store.projects,
}));
vi.mock('@/config/services/agentConfigService', () => ({
  patchAgentConfig: store.patch,
  getAgentById: (config: AppConfig, id: string) => config.agents?.find((a) => a.id === id),
}));

function inventory(mask: number): RuntimeDetections {
  return {
    builtin: { installed: true },
    dsh: { installed: false },
    'claude-code': { installed: !!(mask & 1) },
    antigravity: { installed: !!(mask & 2) },
    codex: { installed: !!(mask & 4) },
  };
}

function dialog(mask = 0, detecting = false, failed = false) {
  return (
    <OnboardingDialog
      welcome
      selectedProjectId="mino"
      detection={{ detections: inventory(mask), detecting, detectionFailed: failed, retry: store.retry }}
      onClose={store.close}
      openSettings={store.open}
    />
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  await i18n.changeLanguage('zh-CN');
  store.patch.mockResolvedValue({ id: 'business' });
  store.load.mockResolvedValue(store.config);
  store.open.mockResolvedValue(true);
});

describe('first-run runtime selection', () => {
  it('uses display order for every CLI combination, excluding incompatible tools', () => {
    const expected = [
      'builtin',
      'claude-code',
      'antigravity',
      'claude-code',
      'codex',
      'claude-code',
      'antigravity',
      'claude-code',
    ];
    expect(localOptions).toEqual(['claude-code', 'antigravity', 'codex']);
    expected.forEach((name, mask) => {
      expect(initialChoice(null, inventory(mask), null, false, false)).toBe(name);
    });
    const detections = inventory(5);
    detections['claude-code'].reason = 'protocol-mismatch';
    expect(initialChoice(null, detections, null, false, false)).toBe('codex');
    expect(initialChoice(null, detections, 'claude-code', false, false)).toBeNull();
    expect(initialChoice(null, detections, null, false, true)).toBe('builtin');
  });

  it('resolves legacy default paths and never falls back from an unavailable explicit ID to Mino', () => {
    const cfg = store.config as unknown as AppConfig;
    const projects = store.projects as Project[];
    expect(guideWorkspace({ ...cfg, defaultWorkspaceProjectId: undefined }, projects)?.agentId).toBe(
      'business',
    );
    expect(
      guideWorkspace({ ...cfg, defaultWorkspaceProjectId: undefined, defaultWorkspacePath: '/gone' }, projects),
    ).toBeNull();
    expect(guideWorkspace({ ...cfg, defaultWorkspaceProjectId: 'deleted' }, projects)).toBeNull();
    expect(guideWorkspace(cfg, [projects[0], { ...projects[1], purpose: 'team-ai' }])).toBeNull();
  });

  it('writes the default workspace only on confirmation, even when another workspace is selected', async () => {
    const user = userEvent.setup();
    render(dialog(4));
    await user.click(screen.getByText('下一步'));
    expect(screen.getByRole('heading')).toHaveTextContent('Demo');
    expect(screen.getByRole('radio', { name: 'Codex CLI' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Claude Code CLI' })).toBeDisabled();
    expect(store.patch).not.toHaveBeenCalled();
    await user.click(screen.getByText('使用 Codex CLI 开始'));
    await waitFor(() => expect(store.close).toHaveBeenCalledOnce());
    expect(store.patch).toHaveBeenCalledWith('business', { runtime: 'codex' }, { matchesTarget: expect.any(Function) });
    const { matchesTarget } = store.patch.mock.calls[0][2];
    expect(matchesTarget(store.config, store.projects)).toBe(true);
    expect(matchesTarget(store.config, [store.projects[0], { ...store.projects[1], purpose: 'team-ai' }])).toBe(false);
    expect(matchesTarget({ ...store.config, defaultWorkspaceProjectId: 'mino' }, store.projects)).toBe(false);
    expect(store.open).not.toHaveBeenCalled();
  });

  it('requires an explicit choice before replacing managed Codex with the system CLI', () => {
    const managed = guideWorkspace(
      {
        ...store.config,
        agents: [
          {
            id: 'business',
            runtime: 'codex',
            runtimePreference: { family: 'managed-provider', id: 'managed-codex' },
          },
        ],
      } as unknown as AppConfig,
      store.projects as Project[],
    );
    expect(managed?.managed).toBe(true);
    expect(initialChoice(managed, inventory(4), null, false, false)).toBeNull();
    expect(initialChoice(managed, inventory(4), 'codex', false, false)).toBe('codex');
  });

  it('offers built-in setup on timeout and ignores a late result until a rescan', () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(dialog(0, true));
      fireEvent.click(screen.getByText('下一步'));
      expect(screen.getByRole('button', { name: '检测中…' })).toBeDisabled();
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      rerender(dialog(4));
      expect(screen.getAllByText('检测超时')).toHaveLength(3);
      expect(screen.getByRole('button', { name: '打开模型供应商设置' })).toBeEnabled();
      fireEvent.click(screen.getByText('重试'));
      rerender(dialog(4, true));
      rerender(dialog(4));
      expect(screen.getByRole('radio', { name: 'Codex CLI' })).toBeChecked();
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves a manual choice through a late probe and back navigation, then ends at providers', async () => {
    const user = userEvent.setup();
    const { rerender } = render(dialog(0, true));
    await user.click(screen.getByText('下一步'));
    expect(screen.getAllByRole('radio')).toHaveLength(4);
    expect(screen.queryByText(/Agent SDK/)).toBeNull();
    await user.click(screen.getByLabelText('配置 API Key 或登录已有订阅账号'));
    rerender(dialog(7));
    await user.click(screen.getByText('上一步'));
    await user.click(screen.getByText('下一步'));
    expect(screen.getByLabelText('配置 API Key 或登录已有订阅账号')).toBeChecked();
    await user.click(screen.getByText('打开模型供应商设置'));
    await waitFor(() => expect(store.close).toHaveBeenCalledOnce());
    expect(store.open).toHaveBeenCalledWith('providers');
    expect(store.patch).not.toHaveBeenCalled();
  });

  it('blocks stale workspaces, retains choice on write failure and allows retry', async () => {
    const user = userEvent.setup();
    store.load.mockResolvedValueOnce({ ...store.config, defaultWorkspaceProjectId: 'mino' });
    render(dialog(4));
    await user.click(screen.getByText('下一步'));
    await user.click(screen.getByText('使用 Codex CLI 开始'));
    expect(await screen.findByRole('alert')).toHaveTextContent('重新确认');
    expect(store.patch).not.toHaveBeenCalled();
    store.patch.mockRejectedValueOnce(new Error('locked'));
    await user.click(screen.getByText('使用 Codex CLI 开始'));
    expect(await screen.findByRole('alert')).toHaveTextContent('保存失败');
    expect(store.close).not.toHaveBeenCalled();
    await user.click(screen.getByText('使用 Codex CLI 开始'));
    await waitFor(() => expect(store.close).toHaveBeenCalledOnce());
  });

  it('warns and clears a manual choice if the default workspace changes during setup', async () => {
    const user = userEvent.setup();
    const { rerender } = render(dialog(4));
    await user.click(screen.getByText('下一步'));
    await user.click(screen.getByLabelText('配置 API Key 或登录已有订阅账号'));
    const previous = store.config;
    try {
      store.config = { ...previous, defaultWorkspaceProjectId: 'mino', defaultWorkspacePath: '/mino' };
      rerender(dialog(4));
      expect(screen.getByRole('alert')).toHaveTextContent('重新确认');
      expect(screen.getByRole('radio', { name: 'Codex CLI' })).toBeChecked();
      expect(store.patch).not.toHaveBeenCalled();
    } finally {
      store.config = previous;
    }
  });

  it('can switch an existing CLI back to the built-in runtime and retry a rejected settings open', async () => {
    const user = userEvent.setup();
    const previous = store.config;
    try {
      store.config = { ...previous, agents: [{ id: 'business', runtime: 'codex' }] };
      store.load.mockResolvedValue(store.config);
      store.open.mockResolvedValueOnce(false);
      render(dialog(7));
      await user.click(screen.getByText('下一步'));
      expect(screen.getByRole('radio', { name: 'Codex CLI' })).toBeChecked();
      await user.click(screen.getByLabelText('配置 API Key 或登录已有订阅账号'));
      await user.click(screen.getByText('打开模型供应商设置'));
      expect(await screen.findByRole('alert')).toHaveTextContent('无法打开设置');
      expect(store.patch).toHaveBeenCalledWith('business', { runtime: 'builtin' }, { matchesTarget: expect.any(Function) });
      expect(store.close).not.toHaveBeenCalled();
      await user.click(screen.getByText('打开模型供应商设置'));
      await waitFor(() => expect(store.close).toHaveBeenCalledOnce());
      expect(store.open).toHaveBeenLastCalledWith('providers');
    } finally {
      store.config = previous;
    }
  });

  it('offers a rescan after a failed probe and can dismiss without writing', async () => {
    render(dialog(0, false, true));
    fireEvent.click(screen.getByText('下一步'));
    fireEvent.click(screen.getByText('重试'));
    expect(store.retry).toHaveBeenCalledOnce();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(store.close).toHaveBeenCalledOnce();
    expect(store.patch).not.toHaveBeenCalled();
  });
});
