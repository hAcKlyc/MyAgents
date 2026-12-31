import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatTab } from './tabContract';
import { useChatTabHibernation } from './useChatTabHibernation';

const mocks = vi.hoisted(() => ({ generation: vi.fn(), invoke: vi.fn() }));
vi.mock('@/api/tauriClient', () => ({ isTauri: () => true, getSessionGeneration: mocks.generation }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));

const IDLE_MS = 30 * 60_000;
const TICK = 30_000;
const advance = (time: number) => act(() => vi.advanceTimersByTimeAsync(time));
function chat(id: string, overrides: Partial<ChatTab> = {}): ChatTab {
  return { view: 'chat', id, title: id, agentDir: '/workspace', sessionId: 'session-' + id,
    idleForParking: true, sidecarConfigDisposition: 'adopt', ...overrides };
}
function setup(initial: ChatTab[]) {
  let tabs = initial;
  const focusRevision = { current: 23 };
  const ensure = vi.fn(async (_id: string, _sid: string, _dir: string) => true);
  const getTabs = () => tabs;
  const setParking = vi.fn((target: ChatTab, parking?: ChatTab['parking']) => {
    tabs = tabs.map(t => t.id === target.id && t.sessionId === target.sessionId ? { ...t, parking } : t);
  });
  const inputs = { getTabs, setParking, rendererId: 'test-renderer', focusRevision, ensure, transitioning: () => false };
  const hook = renderHook(({ activeId }) => useChatTabHibernation({ ...inputs, tabs, activeId }),
    { initialProps: { activeId: 'active' } });
  const render = (activeId: string, nextTabs = tabs) => { tabs = nextTabs; hook.rerender({ activeId }); };
  return { ...hook, render, ensure, getTabs, focusRevision };
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-11-01T00:00:00Z") });
  mocks.generation.mockReset().mockResolvedValue(9);
  mocks.invoke.mockReset().mockResolvedValue('parked');
});
afterEach(() => vi.useRealTimers());

it('parks one published background tab per tick after 30 continuous idle minutes', async () => {
  setup([chat('active'), chat('pending', { sessionId: 'pending-test' }),
    chat('running', { isGenerating: true }), chat('a'), chat('b')]);
  await advance(IDLE_MS - TICK);
  expect(mocks.invoke).not.toHaveBeenCalled();
  await advance(TICK);
  expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('cmd_hibernate_tab_sidecar', {
    rendererId: 'test-renderer', sessionId: 'session-a', tabId: 'a', expectedGeneration: 9, focusRevision: 23,
  });
  await advance(TICK);
  expect(mocks.invoke.mock.calls[1][1].tabId).toBe('b');
  await advance(TICK);
  expect(mocks.invoke).toHaveBeenCalledTimes(2);
});

it('starts a new idle interval after work and after a native busy response', async () => {
  const t = setup([chat('a')]);
  await advance(IDLE_MS - TICK);
  t.render('active', [chat('a', { idleForParking: false })]);
  await advance(TICK);
  t.render('active', [chat('a')]);
  mocks.invoke.mockResolvedValueOnce('busy');
  await advance(IDLE_MS - TICK);
  expect(mocks.invoke).not.toHaveBeenCalled();
  await advance(TICK);
  expect(t.getTabs()[0].parking).toBeUndefined();
  await advance(IDLE_MS - TICK);
  expect(mocks.invoke).toHaveBeenCalledTimes(1);
  await advance(TICK);
  expect(t.getTabs()[0].parking?.phase).toBe('parked');
});

it('credits idle time already elapsed since native work settled in the background', async () => {
  const t = setup([chat('a')]);
  mocks.invoke.mockResolvedValueOnce({ idleSince: Date.now() + 2 * TICK });
  await advance(IDLE_MS);
  await advance(TICK);
  expect(mocks.invoke).toHaveBeenCalledTimes(1);
  await advance(TICK);
  expect(t.getTabs()[0].parking?.phase).toBe('parked');
});

it('drops a candidate when focus changes while Rust resolves its generation', async () => {
  const generation = Promise.withResolvers<number>();
  mocks.generation.mockReturnValueOnce(generation.promise);
  const t = setup([chat('a')]);
  await advance(IDLE_MS);
  t.focusRevision.current++;
  t.render('a');
  await act(async () => { generation.resolve(9); });
  expect(mocks.invoke).not.toHaveBeenCalled();
  expect(t.getTabs()[0].parking).toBeUndefined();
});

it('reports the result of explicit history navigation only after owner acquisition', async () => {
  const t = setup([chat('a', { parking: { phase: 'parking' } })]);
  await expect(t.result.current('a')).resolves.toBe(false);
  t.render('active', [chat('a', { parking: { phase: 'parked' } })]);
  t.ensure.mockResolvedValueOnce(false);
  await expect(t.result.current('a')).resolves.toBe(false);
  await expect(t.result.current('a')).resolves.toBe(true);
  await expect(t.result.current('a')).resolves.toBe(true);
  expect(t.ensure).toHaveBeenCalledTimes(2);
});

it('waits for a single owner acquisition and lets the user retry a failed wake', async () => {
  const t = setup([chat('a', { parking: { phase: 'parked' } })]);
  const first = Promise.withResolvers<boolean>();
  t.ensure.mockReturnValueOnce(first.promise);
  t.render('a');
  await act(async () => { await expect(t.result.current('a')).resolves.toBe(false); });
  expect(t.ensure).toHaveBeenCalledTimes(1);
  await act(async () => { first.resolve(false); });
  t.render('a');
  expect(t.getTabs()[0].parking).toEqual({ phase: 'parked', failed: true });
  expect(t.ensure).toHaveBeenCalledTimes(1);
  await act(async () => { await expect(t.result.current('a')).resolves.toBe(true); });
  expect(t.ensure).toHaveBeenCalledTimes(2);
  expect(t.getTabs()[0].parking).toEqual({ phase: 'waking', ownerReady: true });
});
