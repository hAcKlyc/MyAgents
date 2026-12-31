import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Provider } from '@/config/types';
import { agentRuntimePreferenceForRuntime } from '../../shared/integrated-runtimes/identity';
import type { RuntimeModelInfo } from '../../shared/types/runtime';
import type { WorkerAgentConfig } from '../../shared/workerAgents';
import WorkerAgentModal from './WorkerAgentModal';

const save = vi.hoisted(() => vi.fn(async () => undefined));
const providers = [{
  id: 'deepseek', name: 'DeepSeek', vendor: 'DeepSeek', cloudProvider: 'DeepSeek',
  type: 'api', primaryModel: 'flash', isBuiltin: false, config: {},
  models: [{ model: 'flash', modelName: 'Flash', modelSeries: 'deepseek' }],
}, {
  id: 'other', name: 'Other Provider', vendor: 'Other', cloudProvider: 'Other',
  type: 'api', apiProtocol: 'openai', primaryModel: 'other-default', isBuiltin: false, config: {},
  models: [{ model: 'other-pro', modelName: 'Other Pro', modelSeries: 'other' }],
}] satisfies Provider[];

const managedModels = [{
  value: 'codex-first', displayName: 'First Codex', isDefault: true,
  supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
}, {
  value: 'codex-other', displayName: 'Other Codex',
  supportedReasoningEfforts: [{ reasoningEffort: 'medium' }],
}] satisfies RuntimeModelInfo[];

vi.mock('@/config/services/agentConfigService', () => ({ saveWorkspaceWorker: save }));
vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: {}, providers, managedCodexRuntimeModels: managedModels, managedCodexModelCatalogStatus: 'idle',
    refreshProviders: vi.fn(), refreshConfig: vi.fn(),
  }),
}));
vi.mock('@/hooks/useRuntimeDetections', () => ({
  useRuntimeDetections: () => ({
    detections: {
      builtin: { installed: true },
      dsh: { installed: true },
      'claude-code': { installed: false },
      codex: { installed: false },
      antigravity: { installed: false },
    },
  }),
}));

beforeEach(() => save.mockClear());

it.each([
  { providerId: 'other', model: 'other-pro', saved: undefined, choice: 'max', expected: 'max' },
  { providerId: 'deepseek', model: 'flash', saved: 'max', choice: '默认', expected: undefined },
])('validates the configured DSH worker effort on $providerId', async ({ providerId, model, saved, choice, expected }) => {
  const worker: WorkerAgentConfig = {
    id: 'work', name: 'Research', runtime: 'dsh', runtimePreference: agentRuntimePreferenceForRuntime('dsh'),
    permissionMode: 'workspace-autonomous', providerId, model, reasoningEffort: saved,
    createdAt: '2026-12-08', updatedAt: '2026-12-08',
  };
  render(<WorkerAgentModal projectId="project" agentId="agent" worker={worker} workers={[worker]} onClose={vi.fn()} />);
  if (saved) {
    expect(screen.getByRole('alert')).toHaveTextContent('当前模型不支持');
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    fireEvent.submit(screen.getByRole('dialog'));
    expect(save).not.toHaveBeenCalled();
  }
  fireEvent.click(screen.getByRole('button', { name: '推理强度' }));
  fireEvent.click(await screen.findByText(choice));
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith('project', 'agent', 'work',
    expect.objectContaining({ providerId, model, reasoningEffort: expected })));
});

it('limits typed and pasted descriptions before saving the local draft', async () => {
  const worker: WorkerAgentConfig = {
    id: 'research', name: 'Research', runtime: 'builtin',
    runtimePreference: agentRuntimePreferenceForRuntime('builtin'), permissionMode: 'fullAgency',
    providerId: 'deepseek', createdAt: '2026-12-08', updatedAt: '2026-12-08',
  };
  const onClose = vi.fn();
  render(<WorkerAgentModal projectId="project" agentId="agent" worker={worker} workers={[worker]} onClose={onClose} />);
  expect(screen.getByRole('button', { name: '选择模型' })).toBeInTheDocument();
  const description = screen.getByPlaceholderText('说说什么时候适合调用这个 Agent');
  fireEvent.change(description, { target: { value: '工'.repeat(49) + '👩‍💻作' } });
  expect(description).toHaveValue('工'.repeat(49) + '👩‍💻');
  fireEvent.submit(screen.getByRole('dialog'));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(save).toHaveBeenCalledWith('project', 'agent', 'research',
    { ...worker, description: '工'.repeat(49) + '👩‍💻' });
});

it('chooses a concrete provider model and leaves reasoning at the default', async () => {
  render(<WorkerAgentModal projectId="project" agentId="agent" workers={[]} onClose={vi.fn()} />);
  fireEvent.change(screen.getByPlaceholderText('给他起个小名'), { target: { value: 'Research' } });
  expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: '选择模型' }));
  fireEvent.click((await screen.findByText('Other Provider')).closest('button')!);
  expect(screen.queryByText('默认模型')).not.toBeInTheDocument();
  fireEvent.click((await screen.findByText('Other Pro')).closest('button')!);
  expect(screen.getByRole('button', { name: 'Other Provider / Other Pro' })).toHaveAttribute('aria-expanded', 'false');
  expect(screen.getByRole('button', { name: '推理强度' })).toHaveTextContent('默认');

  fireEvent.submit(screen.getByRole('dialog'));
  await waitFor(() => expect(save).toHaveBeenCalledWith('project', 'agent', undefined,
    expect.objectContaining({ name: 'Research', providerId: 'other', model: 'other-pro', reasoningEffort: undefined })));
});

it('shows an unselected native model and adjusts effort only when the selected model requires it', async () => {
  const worker: WorkerAgentConfig = {
    id: 'coding', name: 'Coding', runtime: 'codex', runtimeSource: 'managed-provider',
    runtimePreference: agentRuntimePreferenceForRuntime('codex', 'managed-provider'),
    providerId: 'codex-sub', permissionMode: 'no-restrictions', reasoningEffort: 'high',
    createdAt: '2026-12-08', updatedAt: '2026-12-08',
  };
  render(<WorkerAgentModal projectId="project" agentId="agent" worker={worker} workers={[worker]} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: '选择模型' }));
  const firstModel = (await screen.findByText('First Codex')).closest('button')!;
  expect(firstModel).not.toHaveAttribute('aria-current', 'true');
  expect(screen.queryByText('默认模型')).not.toBeInTheDocument();
  fireEvent.click(firstModel);
  expect(screen.getByRole('button', { name: '推理强度' })).toHaveTextContent('high');

  fireEvent.click(screen.getByRole('button', { name: 'First Codex' }));
  fireEvent.click((await screen.findByText('Other Codex')).closest('button')!);
  expect(screen.getByRole('button', { name: '推理强度' })).toHaveTextContent('默认');
  fireEvent.submit(screen.getByRole('dialog'));
  await waitFor(() => expect(save).toHaveBeenCalledWith('project', 'agent', 'coding',
    expect.objectContaining({ model: 'codex-other', reasoningEffort: undefined })));
});

it('shows Antigravity location-ineligibility copy and degraded ACP cache notice while keeping models selectable', async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json(
      { error: 'region blocked', errorCode: 'account_ineligible_location' },
      { status: 500 },
    ))
    .mockResolvedValueOnce(Response.json({
      models: [
        { value: 'gemini-4-neon', displayName: 'Gemini 4 Neon', isDefault: true },
        { value: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' },
      ],
      degraded: true,
      warningCode: 'account_ineligible_location',
    }));
  try {
    const worker: WorkerAgentConfig = {
      id: 'agy-worker',
      name: 'AGY Worker',
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      runtimePreference: agentRuntimePreferenceForRuntime('antigravity'),
      permissionMode: 'dangerously-skip-permissions',
      reasoningEffort: 'high',
      createdAt: '2026-12-11',
      updatedAt: '2026-12-11',
    };
    render(<WorkerAgentModal projectId="project" agentId="agent" worker={worker} workers={[worker]} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '选择模型' }));

    expect(await screen.findByText(/当前 Google 账号归属地区暂不支持 Antigravity/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重新加载' }));

    expect(await screen.findByText(/实时刷新受限（账号归属地区不支持），当前展示上次可用的模型列表。/)).toBeInTheDocument();
    const cachedOption = (await screen.findByText('Claude Opus 5.5')).closest('button')!;
    expect(screen.getByRole('button', { name: '重新加载' }).closest('[data-model-list]')).toBeNull();
    fireEvent.click(cachedOption);
    expect(screen.getByRole('button', { name: 'Claude Opus 5.5' })).toBeInTheDocument();
    expect(fetchSpy.mock.calls[1]?.[0]).toContain('refresh=1&fallback=1');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith('project', 'agent', 'agy-worker',
      expect.objectContaining({ model: 'claude-opus-5-5', reasoningEffort: undefined })));
  } finally {
    fetchSpy.mockRestore();
  }
});
