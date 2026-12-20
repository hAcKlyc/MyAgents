import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import TabBar from './TabBar';
import type { Tab } from '@/types/tab';

function pointer(target: Element | Document, type: string, x: number, init: PointerEventInit = {}) {
  const event = new MouseEvent(type, {
    bubbles: true, cancelable: true, clientX: x, buttons: type === 'pointerup' ? 0 : 1, ...init,
  });
  Object.defineProperties(event, {
    isPrimary: { value: init.isPrimary ?? true },
    pointerId: { value: init.pointerId ?? 1 },
  });
  fireEvent(target, event);
}

function setup() {
  const tabs: Tab[] = ['a', 'b', 'c'].map(id => ({ id, title: id, view: 'launcher' }));
  const props = {
    tabs, activeTabId: 'a', onSelectTab: vi.fn(), onCloseTab: vi.fn(), onReorderTabs: vi.fn(),
    onNewTab: vi.fn(), onCloseGroup: vi.fn(), canCloseInBulk: () => true,
    onReopenTabs: vi.fn(), recentlyClosedCount: 0,
  };
  const view = render(<TabBar {...props} />);
  const track = screen.getByLabelText('打开的标签页');
  const items = Array.from(track.querySelectorAll<HTMLElement>('[data-tab-id]'));
  for (const item of items) {
    item.getBoundingClientRect = () => new DOMRect(0, 0, 98, 32);
  }
  track.getBoundingClientRect = () => new DOMRect(0, 0, 298, 32);
  const [first, second, last] = items;
  const handle = first.querySelector<HTMLElement>('[role="button"]')!;
  return { ...view, props, track, first, second, last, handle, reorder: props.onReorderTabs };
}

const paint = () => act(() => { vi.advanceTimersByTime(17); });

describe('horizontal tab reorder', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Element.prototype.scrollIntoView = vi.fn();
  });
  afterEach(() => vi.useRealTimers());

  it('ignores released WebKit moves, tap drift and vertical swipes, then admits a fresh drag', () => {
    const { first, reorder } = setup();
    for (const init of [{ buttons: 0 }, { clientY: 28 }]) {
      pointer(first, 'pointerdown', 10);
      pointer(document, 'pointermove', 31, init);
      pointer(document, 'pointermove', 115);
      pointer(document, 'pointerup', 115);
    }
    pointer(first, 'pointerdown', 10);
    pointer(document, 'pointermove', 19);
    pointer(document, 'pointerup', 19);
    expect(reorder).not.toHaveBeenCalled();
    pointer(first, 'pointerdown', 10);
    pointer(document, 'pointermove', 115);
    pointer(document, 'pointerup', 195);
    paint();
    expect(reorder).toHaveBeenCalledExactlyOnceWith('a', 'c');
    expect(first.style.transform).toBe('');
  });

  it('tracks captured native drags when even the initial press reports zero buttons', () => {
    const { first, reorder } = setup();
    pointer(first, 'pointerdown', 10, { buttons: 0 });
    pointer(document, 'pointermove', 102, { buttons: 0 });
    paint();
    expect(first).toHaveAttribute('data-dragging');
    expect(reorder).not.toHaveBeenCalled();
    pointer(document, 'pointerup', 112);
    expect(reorder).toHaveBeenCalledExactlyOnceWith('a', 'b');
    pointer(first, 'pointerdown', 10, { buttons: 0 });
    pointer(document, 'pointermove', 208, { buttons: 0 });
    pointer(first, 'lostpointercapture', 208, { buttons: 0 });
    pointer(document, 'pointerup', 208);
    expect(reorder).toHaveBeenCalledTimes(1);
  });

  it('previews the threshold-crossing move on the horizontal axis, clamps both ends and commits once', () => {
    const { first, second, last, reorder } = setup();
    pointer(second, 'pointerdown', 150);
    pointer(document, 'pointermove', 215, { clientY: 24 });
    paint();
    expect(second.style.transform).toBe('translateX(65px)');
    expect(last.style.transform).toBe('translateX(-100px)');
    pointer(document, 'pointermove', -500);
    paint();
    expect(second.style.transform).toBe('translateX(-100px)');
    expect(first.style.transform).toBe('translateX(100px)');
    expect(last.style.transform).toBe('');
    expect(reorder).not.toHaveBeenCalled();
    pointer(document, 'pointerup', -500);
    expect(reorder).toHaveBeenCalledExactlyOnceWith('b', 'a');
    expect(first.style.transform).toBe('');
  });

  it('ignores other pointers and uses the final held position when the button state clears', () => {
    const { first, reorder } = setup();
    pointer(first, 'pointerdown', 10);
    pointer(document, 'pointermove', 104);
    pointer(document, 'pointerup', 244, { pointerId: 2 });
    pointer(document, 'pointercancel', 244, { pointerId: 2 });
    expect(reorder).not.toHaveBeenCalled();
    pointer(document, 'pointermove', 244, { buttons: 0 });
    pointer(document, 'pointerup', 244);
    expect(reorder).toHaveBeenCalledExactlyOnceWith('a', 'b');
  });

  it.each(['blur', 'resize', 'pointercancel', 'lostpointercapture', 'Escape', 'unmount'])(
    'cancels on %s and cleans up pending frames', reason => {
      const { first, reorder, unmount } = setup();
      pointer(first, 'pointerdown', 15);
      pointer(document, 'pointermove', 130);
      paint();
      expect(first).toHaveAttribute('data-dragging');
      pointer(document, 'pointermove', 220);
      if (reason === 'unmount') unmount();
      else if (reason === 'Escape') fireEvent.keyDown(document, { key: 'Escape' });
      else if (reason === 'blur' || reason === 'resize') fireEvent(window, new Event(reason));
      else pointer(first, reason, 130);
      paint();
      pointer(document, 'pointerup', 220);
      expect(reorder).not.toHaveBeenCalled();
      expect(first).not.toHaveAttribute('data-dragging');
      expect(first.style.transform).toBe('');
    },
  );

  it('keeps previews on status updates but cancels when the tab order changes', () => {
    const { first, props, rerender, reorder } = setup();
    pointer(first, 'pointerdown', 10);
    pointer(document, 'pointermove', 112);
    paint();
    rerender(<TabBar {...props} tabs={props.tabs.map(tab => ({ ...tab, title: 'changed' }))} />);
    expect(first.style.transform).toBe('translateX(102px)');
    rerender(<TabBar {...props} tabs={[...props.tabs].reverse()} />);
    pointer(document, 'pointerup', 112);
    expect(first.style.transform).toBe('');
    expect(reorder).not.toHaveBeenCalled();
  });

  it('includes track scrolling in the target and does not swallow the next close click', () => {
    const { first, last, track, reorder, props } = setup();
    pointer(first, 'pointerdown', 10);
    pointer(document, 'pointermove', 95);
    track.scrollLeft = 100;
    pointer(document, 'pointerup', 95);
    expect(reorder).toHaveBeenCalledExactlyOnceWith('a', 'c');
    fireEvent.click(last.querySelector('button')!);
    expect(props.onCloseTab).toHaveBeenCalledWith('c');
  });

  it('reveals the destination of a fast drop beyond either edge before the first frame', () => {
    const { first, last, track, reorder } = setup();
    Object.defineProperty(track, 'clientWidth', { configurable: true, value: 150 });
    Object.defineProperty(track, 'scrollWidth', { configurable: true, value: 298 });
    pointer(first, 'pointerdown', 20);
    pointer(document, 'pointermove', 265);
    pointer(document, 'pointerup', 265);
    expect(reorder).toHaveBeenLastCalledWith('a', 'c');
    expect(track.scrollLeft).toBe(148);
    pointer(last, 'pointerdown', 100);
    pointer(document, 'pointermove', -150);
    pointer(document, 'pointerup', -150);
    expect(reorder).toHaveBeenLastCalledWith('c', 'a');
    expect(track.scrollLeft).toBe(0);
  });

  it('transfers focus away from a previously focused close button when selecting a tab', () => {
    const { first, second, props } = setup();
    first.querySelector('button')!.focus();
    const title = second.querySelector<HTMLElement>('[role="button"]')!;
    fireEvent.mouseDown(title, { button: 0 });
    expect(title).toHaveFocus();
    expect(props.onSelectTab).toHaveBeenCalledWith('b');
  });

  it('scrolls at the edge without more pointer events and restores the viewport on cancellation', () => {
    const { first, track, reorder } = setup();
    track.getBoundingClientRect = () => new DOMRect(0, 0, 150, 32);
    pointer(first, 'pointerdown', 20);
    pointer(document, 'pointermove', 148);
    paint();
    const firstScroll = track.scrollLeft;
    expect(firstScroll).toBeGreaterThan(0);
    paint();
    expect(track.scrollLeft).toBeGreaterThan(firstScroll);
    fireEvent.keyDown(document, { key: 'Escape' });
    paint();
    expect(track.scrollLeft).toBe(0);
    expect(reorder).not.toHaveBeenCalled();
  });

  it('cancels when a change to the sidebar invalidates the measured tab width', () => {
    const { first, track, reorder } = setup();
    pointer(first, 'pointerdown', 20);
    pointer(document, 'pointermove', 148);
    Object.defineProperty(track, 'clientWidth', { configurable: true, value: 250 });
    fireEvent.scroll(track);
    pointer(document, 'pointerup', 148);
    expect(reorder).not.toHaveBeenCalled();
  });

  it('leaves right clicks, non-primary presses and close buttons alone', () => {
    const { first, reorder } = setup();
    for (const [target, init] of [[first, { button: 2 }], [first, { isPrimary: false }], [first.querySelector('button')!, {}]] as const) {
      pointer(target, 'pointerdown', 10, init);
      pointer(document, 'pointermove', 112);
      pointer(document, 'pointerup', 112);
    }
    expect(reorder).not.toHaveBeenCalled();
  });

  it('supports arrow-key preview, cancellation and confirmation on the focused handle', () => {
    const { handle, first, reorder } = setup();
    handle.focus();
    fireEvent.keyDown(handle, { key: ' ' });
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(first.style.transform).toBe('translateX(100px)');
    expect(screen.getByRole('status')).toHaveTextContent('第 2 个');
    fireEvent.keyDown(handle, { key: 'Escape' });
    expect(reorder).not.toHaveBeenCalled();
    fireEvent.keyDown(handle, { key: 'Enter' });
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    fireEvent.keyDown(handle, { key: 'Enter' });
    expect(reorder).toHaveBeenCalledExactlyOnceWith('a', 'b');
    expect(first).not.toHaveAttribute('data-dragging');
  });
});
