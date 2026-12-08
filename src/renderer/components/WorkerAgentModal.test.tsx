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
  type: 'api', primaryModel: 'other-default', isBuiltin: false, config: {},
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
