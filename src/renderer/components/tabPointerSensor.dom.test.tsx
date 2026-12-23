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
    pointerType: { value: init.pointerType ?? 'mouse' },
  });
  fireEvent(target, event);
}

// In macOS WebKit a native left drag and a hover can both have buttons=0.
// Only the compatibility mousemove distinguishes the two in that case.
function webKitMove(target: Element, x: number, which: number) {
  pointer(target, 'pointermove', x, { buttons: 0 });
  const event = new MouseEvent('mousemove', { bubbles: true, clientX: x, buttons: 0 });
  Object.defineProperty(event, 'which', { value: which });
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
    let captured: number | undefined;
    item.setPointerCapture = id => { captured = id; };
    item.hasPointerCapture = id => captured === id;
    item.releasePointerCapture = () => { captured = undefined; };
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

  it.each(['next press', 'blur', 'pointer only'])('keeps a tap a selection while release is missing (%s)', mode => {
    const { first, second, props, rerender, track, reorder } = setup();
    pointer(second, 'pointerdown', 120, { buttons: 0 });
    fireEvent.mouseDown(second, { buttons: 0 });
    expect(props.onSelectTab).toHaveBeenCalledExactlyOnceWith('b');
    rerender(<TabBar {...props} activeTabId="b" />);
    // A captured tap can be followed by hover until the next click or blur,
    // with no pointerup at all. Release it on the first pixel of hover.
    for (const x of [121, 131, 144, 245]) {
      if (mode !== 'pointer only') webKitMove(second, x, 0);
      else pointer(second, 'pointermove', x, { buttons: 0 });
      paint();
      expect(track).not.toHaveAttribute('data-reordering');
      expect(second.style.transform).toBe('');
      if (mode !== 'pointer only') expect(second.hasPointerCapture(1)).toBe(false);
    }
    if (mode === 'blur') fireEvent.blur(window);
    if (mode === 'pointer only') pointer(second, 'pointerup', 245);
    pointer(first, 'pointerdown', 10, { buttons: 0 });
    fireEvent.mouseDown(first, { buttons: 0 });
    expect(props.onSelectTab).toHaveBeenLastCalledWith('a');
    pointer(first, 'pointerup', 10);
    expect(reorder).not.toHaveBeenCalled();
    expect(second.hasPointerCapture(1)).toBe(false);

    pointer(first, 'pointerdown', 10, { buttons: 0 });
    webKitMove(first, 110, 1);
    paint();
    expect(first).toHaveAttribute('data-dragging');
    pointer(first, 'pointerup', 110);
    expect(reorder).toHaveBeenCalledExactlyOnceWith('a', 'b');
  });

  it('tracks confirmed native drags when even the initial press reports zero buttons', () => {
    const { first, reorder } = setup();
    pointer(first, 'pointerdown', 10, { buttons: 0 });
    webKitMove(first, 102, 1);
    paint();
    expect(first).toHaveAttribute('data-dragging');
    expect(reorder).not.toHaveBeenCalled();
    pointer(document, 'pointerup', 112);
    expect(reorder).toHaveBeenCalledExactlyOnceWith('a', 'b');
    pointer(first, 'pointerdown', 10, { buttons: 0 });
    webKitMove(first, 208, 1);
    pointer(first, 'lostpointercapture', 208, { buttons: 0 });
    pointer(document, 'pointerup', 208);
    expect(reorder).toHaveBeenCalledTimes(1);
  });

  it('ends a native drag at its last held position when hover precedes release', () => {
    const { first, reorder } = setup();
    pointer(first, 'pointerdown', 10, { buttons: 0 });
    webKitMove(first, 110, 1);
    webKitMove(first, 225, 0);
    paint();
    expect(first).not.toHaveAttribute('data-dragging');
    expect(first.hasPointerCapture(1)).toBe(false);
    pointer(first, 'pointerup', 225);
    expect(reorder).toHaveBeenCalledExactlyOnceWith('a', 'b');
  });

  it('prefers a real primary mask once available after a zero-button press', () => {
    const { first, reorder } = setup();
    pointer(first, 'pointerdown', 10, { buttons: 0 });
    pointer(first, 'pointermove', 110);
    fireEvent.mouseMove(first, { clientX: 110, buttons: 1 });
    paint();
    expect(first).toHaveAttribute('data-dragging');
    webKitMove(first, 225, 1);
    pointer(first, 'pointerup', 225);
    expect(reorder).toHaveBeenCalledExactlyOnceWith('a', 'b');
  });

  it.each(['mouseup', 'click'])('ends an all-zero press on %s without waiting for a late pointerup', type => {
    const { first, reorder } = setup();
    pointer(first, 'pointerdown', 10, { buttons: 0 });
    fireEvent(document, new MouseEvent(type, { bubbles: true, button: 0, detail: 1 }));
    pointer(document, 'pointermove', 115, { buttons: 0 });
    paint();
    expect(first).not.toHaveAttribute('data-dragging');
    pointer(document, 'pointerup', 115);
    expect(reorder).not.toHaveBeenCalled();
    expect(first.hasPointerCapture(1)).toBe(false);
  });

  it('cancels stale previews on a new press and keeps the new gesture usable', () => {
    const { first, second, reorder } = setup();
    pointer(first, 'pointerdown', 10);
    pointer(document, 'pointermove', 115);
    paint();
    pointer(second, 'pointerdown', 115);
    expect(first).not.toHaveAttribute('data-dragging');
    pointer(document, 'pointermove', 215);
    pointer(document, 'pointerup', 215);
    expect(reorder).toHaveBeenCalledExactlyOnceWith('b', 'c');
  });

  it('does not lift without a live capture for an all-zero drag', () => {
    const { first, reorder } = setup();
    pointer(first, 'pointerdown', 10, { buttons: 0 });
    first.releasePointerCapture(1);
    webKitMove(first, 128, 1);
    pointer(document, 'pointerup', 128);
    expect(reorder).not.toHaveBeenCalled();
  });

  it('clears a lifted preview on mouseup without committing a late pointerup', () => {
    const { first, track, reorder } = setup();
    pointer(first, 'pointerdown', 10, { buttons: 0 });
    webKitMove(first, 110, 1);
    paint();
    expect(first).toHaveAttribute('data-dragging');
    fireEvent.mouseUp(document);
    pointer(document, 'pointerup', 220);
    paint();
    expect(track).not.toHaveAttribute('data-reordering');
    expect(first.style.transform).toBe('');
    expect(reorder).not.toHaveBeenCalled();
  });

  it('recovers after setPointerCapture throws and leaves selection alone', () => {
    const { first, second, reorder, props } = setup();
    first.setPointerCapture = () => { throw new DOMException('pointer left', 'NotFoundError'); };
    pointer(first, 'pointerdown', 10);
    fireEvent.mouseDown(first);
    expect(props.onSelectTab).toHaveBeenCalledWith('a');
    pointer(second, 'pointerdown', 115);
    pointer(document, 'pointermove', 215);
    pointer(document, 'pointerup', 215);
    expect(reorder).toHaveBeenCalledExactlyOnceWith('b', 'c');
  });

  it('ignores releases from other buttons and leaves touch gestures to their own pointer', () => {
    const { first, reorder } = setup();
    pointer(first, 'pointerdown', 10, { pointerType: 'touch', pointerId: 3 });
    fireEvent.mouseUp(document);
    fireEvent.click(document);
    pointer(document, 'pointermove', 120, { pointerType: 'touch', pointerId: 3 });
    pointer(document, 'pointerup', 120, { pointerType: 'touch', pointerId: 3 });
    pointer(first, 'pointerdown', 10);
    fireEvent.mouseUp(document, { button: 2 });
    fireEvent.click(document, { detail: 0 });
    pointer(document, 'pointermove', 120);
    pointer(document, 'pointerup', 120);
    expect(reorder).toHaveBeenCalledTimes(2);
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

  it.each(['click', 'drag', 'cancel', 'switch'])('waits for the pointer before revealing a selection (%s)', action => {
    const { second, props, rerender } = setup();
    const reveal = vi.mocked(Element.prototype.scrollIntoView);
    reveal.mockClear();
    pointer(second, 'pointerdown', 120);
    rerender(<TabBar {...props} activeTabId="b" />);
    expect(reveal).not.toHaveBeenCalled();
    if (action !== 'click') pointer(document, 'pointermove', 60);
    if (action === 'switch') rerender(<TabBar {...props} activeTabId="c" />);
    pointer(document, action === 'cancel' ? 'pointercancel' : 'pointerup', 60);
    expect(reveal).toHaveBeenCalledTimes(action === 'drag' ? 0 : 1);
    expect(props.onReorderTabs).toHaveBeenCalledTimes(action === 'drag' ? 1 : 0);
  });

  it('takes over a selection scroll on lift without changing the drag distance', () => {
    const { track, last, reorder } = setup();
    Object.defineProperty(track, 'scrollWidth', { configurable: true, value: 298 });
    Object.defineProperty(track, 'clientWidth', { configurable: true, value: 220 });
    track.scrollLeft = 26;
    pointer(last, 'pointerdown', 240);
    track.scrollLeft = 60;
    pointer(document, 'pointermove', 180);
    paint();
    expect(last.style.transform).toBe('translateX(-60px)');
    pointer(document, 'pointerup', 180);
    expect(reorder).toHaveBeenCalledExactlyOnceWith('c', 'b');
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
