import { act, fireEvent, render } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { BrandSection } from '@/components/launcher';
import Launcher from './Launcher';

const mocks = vi.hoisted(() => ({
  input: undefined as ComponentProps<typeof BrandSection> | undefined,
  patch: vi.fn(), warning: vi.fn(), info: vi.fn(), error: vi.fn(), success: vi.fn(), create: vi.fn(),
  workspace: { id: 'project', path: '/workspace', agentId: 'agent' },
  agent: { id: 'agent', runtime: 'codex', runtimeConfig: { model: 'sol', codexServiceTier: 'priority' }, mcpEnabledServers: [] as string[],
    providerId: undefined as string | undefined, reasoningEffort: undefined as string | undefined },
  gateway: { id: 'gateway', type: 'api', isBuiltin: false, apiProtocol: 'openai', primaryModel: 'main',
    config: { baseUrl: 'https://gateway.example.test' }, models: [{ model: 'main' },
      { model: 'limited', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }] },
  globalMcp: [] as string[],
}));
vi.mock('@/components/launcher', () => ({
  BrandSection: (props: ComponentProps<typeof BrandSection>) => { mocks.input = props; return null; },
}));
vi.mock('@/hooks/useConfig', () => {
  // Keep the original disk projection even after a successful write.
  const value = {
    projects: [mocks.workspace], providers: [mocks.gateway], apiKeys: {}, providerVerifyStatus: {},
    config: { agents: [mocks.agent], defaultPermissionMode: 'auto', mcpEnabledServers: mocks.globalMcp },
    updateConfig: vi.fn().mockResolvedValue(undefined), patchProject: vi.fn(), touchProject: vi.fn().mockResolvedValue(undefined),
  };
  return { useConfig: () => value };
});
vi.mock('@/hooks/useSystemCliUpdates', () => ({ useSystemCliUpdates: () => ({}) }));
vi.mock('@/hooks/useRuntimeDetections', () => ({ useRuntimeDetections: () => ({ detections: { dsh: { readiness: 'ready' } } }) }));
vi.mock('@/hooks/useRuntimeModelCatalog', () => ({ useRuntimeModelCatalog: () => ({ models: [{ value: 'slow', displayName: 'Slow', serviceTiers: [] }] }) }));
vi.mock('@/hooks/useBrowserResourceReady', () => ({ useBrowserResourceReady: () => true }));
vi.mock('@/components/Toast', () => ({ useToast: () => mocks }));
vi.mock('@/api/cronTaskClient', () => ({ createAndStartCronTask: mocks.create }));
vi.mock('@/config/services/agentConfigService', () => ({
  patchAgentConfig: mocks.patch, getAgentById: () => mocks.agent, patchAgentProjectConfig: vi.fn(),
}));
vi.mock('@/config/configService', async () => ({
  pairBuiltinSelection: (await import('@/config/services/providerService')).pairBuiltinSelection,
  getAllMcpServers: async () => [], getEnabledMcpServerIds: async () => [],
  isImageUnderstandingSelectionAvailable: () => false, resolveProvider: (id: string) => id === 'gateway' ? mocks.gateway : undefined,
}));

it.each([
  { action: 'reset', previous: 'max', expected: 'default', model: 'main' },
  { action: 'model change', previous: 'max', expected: 'default', model: 'limited' },
  { action: 'max selection', previous: 'default', expected: 'max', model: 'main' },
])('carries the DSH effort into the first turn after a $action before config refresh', async ({ action, previous, expected, model }) => {
  const launch = vi.fn().mockResolvedValue(true);
  Object.assign(mocks.agent, { runtime: 'dsh', providerId: 'gateway', reasoningEffort: previous });
  try {
    render(<Launcher selectedWorkspacePath="/workspace" isActive={false} onLaunchProject={launch}
      onStartRecording={vi.fn()} onOpenRecord={vi.fn()} onOpenNewAgentPanel={vi.fn()} />);
    expect(mocks.input?.reasoningEffort).toBe(previous);
    await act(async () => {
      if (action === 'model change') mocks.input?.onModelChange?.(model);
      else mocks.input?.onReasoningEffortChange?.(expected);
    });
    expect(mocks.input?.reasoningEffort).toBe(expected);
    await act(async () => { await mocks.input?.onSend('now'); });
    expect(launch).toHaveBeenCalledWith(mocks.workspace, expect.objectContaining({
      reasoningEffort: expected, builtinSelection: { providerId: 'gateway', model },
    }), expect.anything());
  } finally {
    Object.assign(mocks.agent, { runtime: 'codex', providerId: undefined, reasoningEffort: undefined });
  }
});

it.each(['myagents-browser', 'playwright'])('keeps a browser conflict at Session birth with only %s enabled globally', async id => {
  const launch = vi.fn().mockResolvedValue(true);
  mocks.agent.runtime = 'builtin';
  mocks.agent.mcpEnabledServers = ['myagents-browser', 'custom-off', 'playwright', 'custom-on'];
  mocks.globalMcp.push(id, 'custom-on');
  try {
    render(<Launcher selectedWorkspacePath="/workspace" isActive={false} onLaunchProject={launch}
      onStartRecording={vi.fn()} onOpenRecord={vi.fn()} onOpenNewAgentPanel={vi.fn()} />);
    await act(async () => { await mocks.input?.onSend('now'); });
    expect(launch).toHaveBeenCalledWith(mocks.workspace, expect.objectContaining({
      mcpEnabledServers: ['myagents-browser', 'playwright', 'custom-on'],
    }), expect.anything());
  } finally {
    mocks.agent.runtime = 'codex';
    mocks.agent.mcpEnabledServers = [];
    mocks.globalMcp.length = 0;
  }
});

it('distinguishes automatic workspace resolution from editing a launcher before restore', () => {
  const interaction = vi.fn();
  const select = vi.fn();
  const { getByRole } = render(<Launcher isActive={false} onLaunchProject={vi.fn()}
    onInteraction={interaction} onWorkspaceSelectionChange={select}
    onStartRecording={vi.fn()} onOpenRecord={vi.fn()} onOpenNewAgentPanel={vi.fn()} />);
  expect(select).toHaveBeenCalledWith('/workspace');
  expect(interaction).not.toHaveBeenCalled();
  fireEvent.input(getByRole('main'));
  expect(interaction).toHaveBeenCalledOnce();
  mocks.input?.onFilesDropped?.();
  expect(interaction).toHaveBeenCalledTimes(2);
});

it.each(['rejected', 'stopped', 'started'])('consumes a standalone schedule only after creation (%s)', async outcome => {
  mocks.create.mockClear();
  mocks.error.mockClear();
  if (outcome === 'rejected') mocks.create.mockRejectedValueOnce(new Error('write failed'));
  else mocks.create.mockResolvedValueOnce({ task: { id: 'created' }, error: outcome === 'stopped' ? 'scheduler failed' : null });
  const launch = vi.fn();
  render(<Launcher selectedWorkspacePath="/workspace" isActive={false} onLaunchProject={launch}
    onStartRecording={vi.fn()} onOpenRecord={vi.fn()} onOpenNewAgentPanel={vi.fn()} />);
  const images = [{ id: 'photo', file: new File([], 'one.png'), preview: 'data:image/png;base64,AAAA' }];
  await act(async () => {
    const accepted = await mocks.input?.onSend('scheduled', images, {
      taskKind: 'cron', executionTarget: 'new_task', schedule: { kind: 'every', minutes: 10 },
      intervalMinutes: 10, runMode: 'new_session', endConditions: { aiCanExit: true }, notifyEnabled: false,
    });
    expect(accepted).toBe(outcome !== 'rejected');
  });
  expect(mocks.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: 'scheduled', runMode: 'new_session', images }));
  expect(mocks.error).toHaveBeenCalledTimes(outcome === 'started' ? 0 : 1);
  expect(launch).not.toHaveBeenCalled();
});

describe('Launcher Codex speed handoff', () => {
  it('warns if a model change resets speed for this launch but fails to save the defaults', async () => {
    mocks.agent.runtimeConfig.codexServiceTier = 'priority';
    mocks.patch.mockRejectedValueOnce(new Error('disk error'));
    const launch = vi.fn().mockResolvedValue(true);
    render(<Launcher selectedWorkspacePath="/workspace" isActive={false} onLaunchProject={launch}
      onStartRecording={vi.fn()} onOpenRecord={vi.fn()} onOpenNewAgentPanel={vi.fn()} />);
    await act(async () => { mocks.input?.onModelChange?.('slow'); });
    expect(mocks.warning).toHaveBeenCalledOnce();
    expect(mocks.info).not.toHaveBeenCalled();
    await act(async () => { await mocks.input?.onSend('now'); });
    expect(launch).toHaveBeenCalledWith(mocks.workspace, expect.objectContaining({
      codexServiceTier: 'default', runtimeModel: 'slow',
    }), expect.anything());
  });

  it.each([
    ['priority', 'default', true], ['default', 'priority', true], ['default', 'priority', false],
  ] as const)('sends immediately after %s → %s (saved %s) before config refresh', async (previous, selected, saved) => {
    mocks.agent.runtimeConfig.codexServiceTier = previous;
    if (!saved) mocks.patch.mockRejectedValueOnce(new Error('disk error'));
    const launch = vi.fn().mockResolvedValue(true);
    render(<Launcher selectedWorkspacePath="/workspace" isActive={false} onLaunchProject={launch}
      onStartRecording={vi.fn()} onOpenRecord={vi.fn()} onOpenNewAgentPanel={vi.fn()} />);
    expect(mocks.input?.codexServiceTier).toBe(previous);
    await act(async () => { await mocks.input?.onCodexServiceTierChange?.(selected); });
    await act(async () => { await mocks.input?.onSend('now'); });
    expect(launch).toHaveBeenCalledWith(mocks.workspace, expect.objectContaining({
      codexServiceTier: saved ? selected : previous, runtimeModel: 'sol',
    }), expect.anything());
  });
});
