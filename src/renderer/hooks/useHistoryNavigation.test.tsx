import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { CUSTOM_EVENTS } from '../../shared/constants';
import type { ChatScrollController, ScrollToMessageOptions } from './useChatScrollController';
import { paintHistoryLocation } from './useChatSearch';
import { useHistoryNavigation } from './useHistoryNavigation';

vi.mock('./useChatSearch', () => ({ paintHistoryLocation: vi.fn(() => () => {}) }));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

function navigate() {
  vi.useFakeTimers();
  const scrollToMessage = vi.fn((_id: string, _options: ScrollToMessageOptions) => () => true);
  const scroller = document.createElement('div');
  const controller = {
    scrollerRef: { current: scroller }, virtuosoRef: { current: { scrollToIndex: vi.fn() } },
    scrollToMessage, pauseAutoScroll: vi.fn(),
  } as unknown as ChatScrollController;
  renderHook(() => useHistoryNavigation({
    sessionId: 'source', active: true, loading: false,
    controller, messages: [{ id: 'target' }], setReader: vi.fn(),
    canLoadHistoryPage: () => true, loadOlderMessages: vi.fn(), onFailure: vi.fn(),
  }));
  act(() => {
    window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.HISTORY_NAVIGATION, {
      detail: { sessionId: 'source', messageId: 'target', terms: ['history'] }, cancelable: true,
    }));
  });
  expect(scrollToMessage).toHaveBeenCalledOnce();
  return scrollToMessage.mock.calls[0][1].onIndexSettled!;
}

it('does not cancel index measurement by painting the first mounted frame', () => {
  const settle = navigate();
  act(() => vi.advanceTimersByTime(200));
  expect(paintHistoryLocation).not.toHaveBeenCalled();
  act(() => {
    settle(true);
    vi.advanceTimersToNextFrame();
  });
  expect(paintHistoryLocation).toHaveBeenCalledExactlyOnceWith(
    expect.any(HTMLElement), 'target', ['history'], expect.any(Function),
  );
});

it('leaves the reader in control if they scroll before measurement finishes', () => {
  const settle = navigate();
  act(() => {
    window.dispatchEvent(new WheelEvent('wheel'));
    settle(true);
    vi.advanceTimersToNextFrame();
  });
  expect(paintHistoryLocation).not.toHaveBeenCalled();
});

it.each(['connected', 'wheel', 'timeout'])('waits for paging readiness before requesting a cold search target: %s', outcome => {
  vi.useFakeTimers();
  let ready = false;
  const controller = { scrollerRef: { current: document.createElement('div') } } as unknown as ChatScrollController;
  const loadOlderMessages = vi.fn(async () => {});
  const onFailure = vi.fn();
  renderHook(() => useHistoryNavigation({
    sessionId: 'cold', active: true, loading: false,
    controller, messages: [{ id: 'latest' }], setReader: vi.fn(),
    canLoadHistoryPage: () => ready, loadOlderMessages, onFailure,
  }));
  act(() => {
    window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.HISTORY_NAVIGATION, {
      detail: { sessionId: 'cold', messageId: 'older' }, cancelable: true,
    }));
    vi.advanceTimersByTime(500);
  });
  expect(loadOlderMessages).not.toHaveBeenCalled();
  expect(onFailure).not.toHaveBeenCalled();
  act(() => {
    if (outcome === 'wheel') window.dispatchEvent(new WheelEvent('wheel'));
    if (outcome === 'timeout') vi.advanceTimersByTime(12500);
    ready = true;
    vi.advanceTimersToNextFrame();
  });
  if (outcome === 'connected') {
    expect(loadOlderMessages).toHaveBeenCalledExactlyOnceWith({
      window: { cursor: 'around', id: 'older', accept: expect.any(Function) },
    });
  } else {
    expect(loadOlderMessages).not.toHaveBeenCalled();
    expect(onFailure).toHaveBeenCalledTimes(outcome === 'timeout' ? 1 : 0);
  }
});
