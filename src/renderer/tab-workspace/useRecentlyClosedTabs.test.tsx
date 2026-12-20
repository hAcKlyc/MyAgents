import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Tab } from '@/types/tab';
import { useRecentlyClosedTabs } from './useRecentlyClosedTabs';

const tabs: Tab[] = [
  { view: 'settings', title: 'A', id: 'a' },
  { view: 'capabilities', title: 'B', id: 'b' },
  { view: 'launcher', title: 'C', id: 'c' },
  { view: 'launcher', title: 'D', id: 'd' },
];

describe('five-minute tab undo', () => {
  afterEach(() => vi.useRealTimers());

  it('expires individual closes at the exact deadline, including when the menu is left open', () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useRecentlyClosedTabs([]));
    act(() => result.current.remember(tabs[0], 0));
    expect(result.current.count).toBe(1);
    act(() => vi.advanceTimersByTime(120_000));
    act(() => tabs.slice(1).forEach(tab => result.current.remember(tab, 0)));
    expect(result.current.count).toBe(4);
    act(() => vi.advanceTimersByTime(179_999));
    expect(result.current.count).toBe(4);
    act(() => vi.advanceTimersByTime(1));
    expect(result.current.count).toBe(3);
    act(() => vi.advanceTimersByTime(120_000));
    expect(result.current.count).toBe(0);
  });

  it('honors a click just before expiry through slow validation without extending failed entries', async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useRecentlyClosedTabs([]));
    act(() => {
      result.current.remember(tabs[0], 0);
      result.current.remember(tabs[1], 0);
      vi.advanceTimersByTime(299_000);
    });
    let finish!: () => void;
    const validation = new Promise<void>(resolve => { finish = resolve; });
    let pending!: Promise<void>;
    let restored: Tab[] | undefined;
    act(() => {
      pending = result.current.reopen(async (candidate, plan) => {
        await validation;
        restored = plan([], [candidate.tabs[0]])?.tabs;
        return { tabs: [candidate.tabs[1]], activeTabId: null };
      });
    });
    act(() => {
      vi.advanceTimersByTime(2_000);
      window.dispatchEvent(new Event('focus'));
    });
    await act(async () => {
      finish();
      await pending;
    });
    expect(restored?.map(tab => tab.title)).toEqual(['B']);
    expect(result.current.count).toBe(0);
  });

  it('reverses actual close order and excludes commands, old owners and new closes during validation', async () => {
    const { result } = renderHook(() => useRecentlyClosedTabs([]));
    act(() => {
      result.current.remember({ view: 'space', id: 's', title: 'Space', navigationIntent: { generation: 1, route: { version: 1, name: 'space.home', params: {} } } }, 1);
      result.current.remember({ view: 'chat', id: 'c', title: 'C', sessionId: 'chat1', agentDir: '/test', initialMessage: { text: 'never resend' }, sidecarConfigDisposition: 'push' }, 0);
      result.current.remember({ view: 'record', id: 'r', recordId: 'r1', title: 'R', recordingStatus: 'paused' }, 0);
    });
    await act(async () => {
      await result.current.reopen(async (candidate, plan) => {
        result.current.remember(tabs[0], 0);
        const second = vi.fn();
        await result.current.reopen(second);
        expect(second).not.toHaveBeenCalled();
        const restored = plan([], candidate.tabs)!.tabs;
        expect(restored.map(tab => tab.title)).toEqual(['C', 'Space', 'R']);
        expect(restored[0]).not.toHaveProperty('initialMessage');
        expect(restored[0]).toMatchObject({ sidecarConfigDisposition: 'pending' });
        expect(restored[1]).not.toHaveProperty('navigationIntent');
        expect(restored[2]).not.toHaveProperty('recordingStatus');
        expect(restored.every(tab => !['c', 's', 'r'].includes(tab.id))).toBe(true);
        return null;
      });
    });
    expect(result.current.count).toBe(1);
  });

  it('does not bring back expired tabs if the renderer timer was suspended', async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useRecentlyClosedTabs([]));
    act(() => result.current.remember(tabs[0], 0));
    vi.setSystemTime(Date.now() + 300_000);
    const restore = vi.fn();
    await act(async () => result.current.reopen(restore));
    expect(restore).not.toHaveBeenCalled();
  });
});
