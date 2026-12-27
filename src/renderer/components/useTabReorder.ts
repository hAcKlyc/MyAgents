import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { TAB_BAR_GAP_PX } from './tabBarLayout';
import { isTabPress, trackTabPointer } from './tabPointerSensor';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import type { Tab } from '@/types/tab';

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const isLiftKey = (key: string) => key === ' ' || key === 'Enter';

type Gesture = {
  nodes: HTMLElement[];
  width: number;
  pressedItem?: HTMLElement;
  revealOnRelease?: boolean;
  cancel: () => void;
};

function revealTab(item: Element) {
  item.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
}

// The strip has one row of equal-width tabs. Preview their displacement locally
// and leave the workspace order, ownership and persistence untouched
// until drop. A new title or unread indicator does not invalidate the geometry.
export function useTabReorder(tabs: readonly Tab[], onReorder: (from: string, to: string) => void) {
  const { t } = useTranslation('app');
  const [announcement, setAnnouncement] = useState('');
  const gesture = useRef<Gesture | null>(null);
  const commit = useRef(onReorder);
  useLayoutEffect(() => {
    commit.current = onReorder;
    const active = gesture.current;
    if (active && (active.nodes.length !== tabs.length ||
      active.nodes.some((node, i) => node.dataset.tabId !== tabs[i].id))) active.cancel();
  }, [tabs, onReorder]);
  useLayoutEffect(() => () => gesture.current?.cancel(), []);

  function begin(track: HTMLElement, item: HTMLElement, press?: globalThis.PointerEvent) {
    const nodes = Array.from(track.querySelectorAll<HTMLElement>('[data-tab-id]'));
    const from = nodes.indexOf(item);
    if (from < 0 || nodes.length < 2 || gesture.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    const capture = { signal, capture: true };
    const startScroll = track.scrollLeft;
    const width = track.clientWidth;
    let to = from;
    let step = 0;

    function lift() {
      // Stop any earlier reveal before edge scrolling takes over.
      if (press && track.scrollWidth > width) track.scrollLeft = startScroll;
      step = item.getBoundingClientRect().width + TAB_BAR_GAP_PX;
      item.dataset.dragging = '';
      track.dataset.reordering = '';
    }

    function preview(delta: number) {
      const dx = clamp(delta, -from * step, (nodes.length - 1 - from) * step);
      item.style.transform = `translateX(${dx}px)`;
      const next = from + Math.sign(dx) * Math.round(Math.abs(dx) / step);
      if (next === to) return;
      to = next;
      nodes.forEach((node, index) => {
        if (index === from) return;
        const shift = index > from && index <= to ? -step : index < from && index >= to ? step : 0;
        node.style.transform = shift ? `translateX(${shift}px)` : '';
      });
    }

    // A fast drop may beat edge scrolling. Reveal the final slot, even if the
    // active tab ID stayed the same and the usual focus effect won't run.
    function revealTarget() {
      const left = to * step;
      const right = left + step - TAB_BAR_GAP_PX;
      if (width && track.scrollWidth > width) {
        track.scrollLeft = clamp(track.scrollLeft, right - width, left);
      }
    }

    function finish(drop: boolean) {
      if (signal.aborted) return;
      const reveal = gesture.current?.revealOnRelease;
      gesture.current = null;
      controller.abort();
      if (!step) {
        if (reveal && item.isConnected) revealTab(item);
        return;
      }
      delete track.dataset.reordering;
      delete item.dataset.dragging;
      for (const node of nodes) node.style.removeProperty('transform');
      if (drop) revealTarget();
      else {
        track.scrollLeft = startScroll;
        if (reveal && item.isConnected) revealTab(item);
      }
      if (!press) setAnnouncement('');
      if (drop && from !== to) commit.current(tabs[from].id, tabs[to].id);
    }

    const cancel = () => finish(false);
    gesture.current = { nodes, width, cancel, pressedItem: press ? item : undefined };
    window.addEventListener('blur', cancel, { signal });
    window.addEventListener('resize', cancel, { signal });
    document.addEventListener('visibilitychange', cancel, { signal });
    window.addEventListener('keydown', event => {
      if (isImeComposingEvent(event)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      } else if (!press && !event.metaKey && !event.altKey && !event.ctrlKey) {
        if (isLiftKey(event.key)) {
          event.preventDefault();
          if (!event.repeat) finish(true);
        } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          preview((to - from + (event.key === 'ArrowLeft' ? -1 : 1)) * step);
          revealTarget();
          announce();
        }
      }
    }, capture);

    function announce() {
      setAnnouncement(t('tabs.reorderPosition', { position: to + 1, total: nodes.length }));
    }

    if (!press) {
      lift();
      announce();
      item.addEventListener('focusout', cancel, { signal });
      window.addEventListener('pointerdown', cancel, capture);
      return;
    }

    trackTabPointer(press, { item, track, startScroll, signal, lift, preview, finish });
  }

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || !isTabPress(event)) return;
    const target = event.target as Element;
    const item = target.closest<HTMLElement>('[data-tab-id]');
    if (item) begin(event.currentTarget, item, event.nativeEvent);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey ||
        event.altKey || !isLiftKey(event.key) || isImeComposingEvent(event)) return;
    const target = event.target as HTMLElement;
    const item = target.closest<HTMLElement>('[data-tab-id]');
    if (!item || !target.matches('[role="button"]')) return;
    event.preventDefault();
    begin(event.currentTarget, item);
  }

  const checkWidth = useCallback((width: number) => {
    const active = gesture.current;
    if (active && active.width !== width) active.cancel();
  }, []);

  // Selection happens on press. Starting a smooth scroll now would race
  // pointer movement in WebKit, even if cancelled on the first drag frame.
  const revealSelection = useCallback((item: Element) => {
    const active = gesture.current;
    if (active?.pressedItem === item) {
      active.revealOnRelease = true;
      return;
    }
    if (active?.pressedItem) {
      active.revealOnRelease = false;
      active.cancel();
    }
    revealTab(item);
  }, []);

  return { onPointerDown, onKeyDown, announcement, checkWidth, revealSelection };
}
