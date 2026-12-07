import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Provider } from '@/config/types';
import { agentRuntimePreferenceForRuntime } from '../../shared/integrated-runtimes/identity';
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

vi.mock('@/config/services/agentConfigService', () => ({ saveWorkspaceWorker: save }));
vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: {}, providers, managedCodexRuntimeModels: [], managedCodexModelCatalogStatus: 'idle',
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
  const description = screen.getByPlaceholderText('说说什么时候适合调用这个 Agent');
  fireEvent.change(description, { target: { value: '工'.repeat(49) + '👩‍💻作' } });
  expect(description).toHaveValue('工'.repeat(49) + '👩‍💻');
  fireEvent.submit(screen.getByRole('dialog'));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(save).toHaveBeenCalledWith('project', 'agent', 'research',
    expect.objectContaining({ description: '工'.repeat(49) + '👩‍💻', permissionMode: 'fullAgency' }));
});

it('chooses the provider and model together and can return to the provider default', async () => {
  render(<WorkerAgentModal projectId="project" agentId="agent" workers={[]} onClose={vi.fn()} />);
  fireEvent.change(screen.getByPlaceholderText('给他起个小名'), { target: { value: 'Research' } });
  fireEvent.click(screen.getByRole('button', { name: '选择供应商与模型' }));
  fireEvent.click((await screen.findByText('Other Provider')).closest('button')!);
  fireEvent.click((await screen.findByText('Other Pro')).closest('button')!);
  const model = screen.getByRole('button', { name: 'Other Provider / Other Pro' });
  expect(model).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(model);
  fireEvent.click((await screen.findByText('默认模型')).closest('button')!);
  expect(screen.getByRole('button', { name: 'Other Provider / 默认模型' })).toBeInTheDocument();

  fireEvent.submit(screen.getByRole('dialog'));
  await waitFor(() => expect(save).toHaveBeenCalledWith('project', 'agent', undefined,
    expect.objectContaining({ name: 'Research', providerId: 'other', model: undefined, permissionMode: 'fullAgency' })));
});
