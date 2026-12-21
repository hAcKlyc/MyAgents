import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { SidebarSessionActivity } from '@/api/tauriClient';
import type { Task } from '../../../shared/types/task';
import { useSidebarActivity } from './useSidebarActivity';
import { projectTaskAttention, useTaskAttention } from './useTaskAttention';

const mocks = vi.hoisted(() => ({
  list: vi.fn<() => Promise<Task[]>>(),
  fetch: vi.fn<() => Promise<SidebarSessionActivity[]>>(),
  events: new Map<string, () => void>(),
}));
vi.mock('@/api/taskCenter', () => ({ taskCenterAvailable: () => true, taskList: mocks.list }));
vi.mock('@/api/tauriClient', () => ({ getSidebarSessionActivity: mocks.fetch }));
vi.mock('@/utils/browserMock', () => ({ isTauriEnvironment: () => true }));
vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: (name: string, callback: () => void, signal: AbortSignal) => {
    mocks.events.set(name, callback);
    signal.addEventListener('abort', () => mocks.events.delete(name));
  },
}));

afterEach(() => {
  vi.useRealTimers();
  mocks.fetch.mockReset();
});

it('discards a poll superseded by completion and clears observers while collapsed', async () => {
  vi.useFakeTimers();
  let resolve!: (rows: SidebarSessionActivity[]) => void;
  const live: SidebarSessionActivity[] = [{ sessionId: 's', activity: 'running' }];
  mocks.fetch.mockImplementationOnce(() => new Promise(done => { resolve = done; }))
    .mockResolvedValueOnce([]).mockResolvedValueOnce(live).mockResolvedValue([]);
  const view = renderHook((visible: boolean) => useSidebarActivity(visible), { initialProps: true });
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
  mocks.events.get('session:background-complete')!();
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
  await act(async () => resolve(live));
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  expect(view.result.current).toEqual([]);
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(view.result.current).toEqual(live);
  view.rerender(false);
  expect(mocks.events.size).toBe(0);
  await act(async () => vi.advanceTimersByTimeAsync(4000));
  expect(mocks.fetch).toHaveBeenCalledTimes(3);
  view.rerender(true);
  expect(view.result.current).toEqual([]);
  await act(async () => vi.advanceTimersByTimeAsync(0));
  view.unmount();
});

it('maps enabled plans to the bound session and excludes immediate, inactive and managed work', () => {
  const plan = { status: 'running', executionMode: 'recurring', sessionIds: ['first', 'latest'] };
  const result = projectTaskAttention([
    { ...plan, runMode: 'new-session', preselectedSessionId: 'first' },
    { ...plan, runMode: 'single-session', preselectedSessionId: 'bound' },
    { ...plan, runMode: 'single-session', sessionIds: ['legacy', 'old'] },
    { ...plan, executionMode: 'scheduled', dispatchAt: 2000, sessionIds: ['future'] },
    { ...plan, executionMode: 'scheduled', sessionIds: ['missing'] },
    { ...plan, executionMode: 'once', sessionIds: ['once'] },
    { ...plan, executionMode: 'loop', sessionIds: ['loop'] },
    { ...plan, managedKind: 'memory_molt', sessionIds: ['managed'] },
    { ...plan, status: 'blocked', sessionIds: ['blocked'] },
    { ...plan, status: 'done', sessionIds: ['done'] },
  ] as Task[]);
  expect(result).toEqual({ count: 1, scheduled: new Set(['latest', 'bound', 'legacy', 'future']) });
});

it('moves the clock immediately on admission or rebinding before a task finishes', async () => {
  const plan = { status: 'running', executionMode: 'recurring', runMode: 'new-session', sessionIds: ['previous'] } as Task;
  mocks.list.mockResolvedValueOnce([plan])
    .mockResolvedValueOnce([{ ...plan, sessionIds: ['previous', 'active'] }])
    .mockResolvedValueOnce([{ ...plan, runMode: 'single-session', preselectedSessionId: 'rebound' }]);
  const view = renderHook(useTaskAttention);
  await act(async () => {});
  expect(view.result.current.scheduled).toEqual(new Set(['previous']));
  await act(async () => mocks.events.get('task:session-appended')!());
  expect(view.result.current.scheduled).toEqual(new Set(['active']));
  await act(async () => mocks.events.get('task:session-rebound')!());
  expect(view.result.current.scheduled).toEqual(new Set(['rebound']));
  view.unmount();
});
