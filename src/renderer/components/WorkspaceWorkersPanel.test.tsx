import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import type { SessionMetadata } from '@/api/sessionClient';
import type { WorkerAgentConfig } from '../../shared/workerAgents';
import { ToastProvider } from './Toast';
import WorkspaceWorkersPanel from './WorkspaceWorkersPanel';

vi.mock('@/hooks/useConfig', () => ({ useConfig: () => ({ providers: [], refreshConfig: vi.fn() }) }));
vi.mock('@/config/services/agentConfigService', () => ({ saveWorkspaceWorker: vi.fn() }));
const store = vi.hoisted(() => ({ snapshot: undefined as { sessions: SessionMetadata[] } | undefined }));
vi.mock('@/hooks/taskCenterStore', async importOriginal => {
  const actual = await importOriginal<typeof import('@/hooks/taskCenterStore')>();
  return { ...actual, getSnapshot: () => store.snapshot ?? actual.getSnapshot() };
});

afterEach(() => { store.snapshot = undefined; });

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

it('shows the five most recently active tasks in the worker card', async () => {
  await i18n.changeLanguage('zh-CN');
  store.snapshot = {
    sessions: [2, 4, 1, 6, 3, 7, 5].map(day => ({
      id: `task-${day}`, title: `Task ${day}`, projectId: 'project', agentDir: '/workspace',
      createdAt: '2026-12-01', lastActiveAt: `2026-12-0${day}`,
      workerOrigin: { workerId: worker.id, workerName: worker.name, configVersion: 'test' },
    })),
  };
  const onOpenSession = vi.fn(async () => true);
  render(
    <ToastProvider>
      <WorkspaceWorkersPanel agentId="agent" projectId="project" agentDir="/workspace"
        workers={[worker]} expanded onToggle={vi.fn()} onOpenSession={onOpenSession} />
    </ToastProvider>,
  );

  fireEvent.click(screen.getByText(worker.name));
  const title = await screen.findByText('最近任务');
  const rows = [...title.parentElement!.querySelectorAll('button')];
  expect(rows.map(row => row.querySelector('span')?.textContent)).toEqual(['Task 7', 'Task 6', 'Task 5', 'Task 4', 'Task 3']);
  fireEvent.click(rows[0]);
  expect(onOpenSession).toHaveBeenCalledWith('task-7', 'project');
});

it('uses all nine bundled avatars and keeps a worker’s avatar after renaming', () => {
  const workers = Array.from({ length: 9 }, (_, index) => ({
    ...worker, id: `worker-${index}`, name: `Worker ${index}`,
  }));
  const panel = (items: WorkerAgentConfig[]) => (
    <ToastProvider>
      <WorkspaceWorkersPanel agentId="agent" projectId="project" agentDir="/workspace"
        workers={items} expanded onToggle={vi.fn()} />
    </ToastProvider>
  );
  const { container, rerender } = render(panel(workers));
  const avatars = () => [...container.querySelectorAll('img')].map(image => image.getAttribute('src'));
  const initial = avatars();
  expect(new Set(initial).size).toBe(9);

  rerender(panel(workers.map(item => ({ ...item, name: `Renamed ${item.name}` }))));
  expect(avatars()).toEqual(initial);
});
