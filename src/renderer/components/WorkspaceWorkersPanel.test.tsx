import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import type { WorkerAgentConfig } from '../../shared/workerAgents';
import { ToastProvider } from './Toast';
import WorkspaceWorkersPanel from './WorkspaceWorkersPanel';

vi.mock('@/hooks/useConfig', () => ({ useConfig: () => ({ providers: [], refreshConfig: vi.fn() }) }));
vi.mock('@/config/services/agentConfigService', () => ({ saveWorkspaceWorker: vi.fn() }));

const worker: WorkerAgentConfig = {
  id: 'worker', name: 'Research', runtime: 'builtin',
  runtimePreference: { family: 'integrated', id: 'claude-agent-sdk' },
  providerId: 'deepseek', permissionMode: 'fullAgency',
  createdAt: '2026-12-08', updatedAt: '2026-12-08',
};

it.each([
  ['zh-CN', 'Research 的更多操作', '删除'],
  ['en-US', 'More actions for Research', 'Delete'],
])('shows the Worker delete label in the menu and confirmation in %s', async (locale, more, remove) => {
  await i18n.changeLanguage(locale);
  render(
    <ToastProvider>
      <WorkspaceWorkersPanel agentId="agent" projectId="project" agentDir="/workspace"
        workers={[worker]} expanded onToggle={vi.fn()} />
    </ToastProvider>,
  );

  fireEvent.click(screen.getByRole('button', { name: more }));
  fireEvent.click(screen.getByRole('button', { name: remove }));
  expect(screen.getByRole('button', { name: remove })).toBeInTheDocument();
});
