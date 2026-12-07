import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { agentRuntimePreferenceForRuntime } from '../../shared/integrated-runtimes/identity';
import type { WorkerAgentConfig } from '../../shared/workerAgents';
import WorkerAgentModal from './WorkerAgentModal';

const save = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@/config/services/agentConfigService', () => ({ saveWorkspaceWorker: save }));
vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: {}, providers: [], managedCodexRuntimeModels: [], managedCodexModelCatalogStatus: 'idle',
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

it('limits typed and pasted descriptions before saving the local draft', async () => {
  const worker: WorkerAgentConfig = {
    id: 'research', name: 'Research', runtime: 'builtin',
    runtimePreference: agentRuntimePreferenceForRuntime('builtin'), permissionMode: 'fullAgency',
    providerId: 'deepseek', createdAt: '2026-12-08', updatedAt: '2026-12-08',
  };
  const onClose = vi.fn();
  render(<WorkerAgentModal projectId="project" agentId="agent" worker={worker} workers={[worker]} onClose={onClose} />);
  const description = screen.getAllByRole('textbox')[1];
  fireEvent.change(description, { target: { value: '工'.repeat(49) + '👩‍💻作' } });
  expect(description).toHaveValue('工'.repeat(49) + '👩‍💻');
  fireEvent.submit(screen.getByRole('dialog'));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(save).toHaveBeenCalledWith('project', 'agent', 'research',
    expect.objectContaining({ description: '工'.repeat(49) + '👩‍💻', permissionMode: 'fullAgency' }));
});
