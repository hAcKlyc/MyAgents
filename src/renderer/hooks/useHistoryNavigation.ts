import { useEffect, useLayoutEffect, useRef } from 'react';
import { CUSTOM_EVENTS } from '../../shared/constants';
import { readWindow, type HistoryReturn } from '@/components/search/history';
import type { ChatScrollController } from './useChatScrollController';
import { paintHistoryLocation } from './useChatSearch';

import type { ChatHistoryWindow, LoadOlderMessagesOptions } from '@/context/TabContext';

interface Navigation {
  sessionId?: string | null;
  active: boolean;
  loading: boolean;
  controller: ChatScrollController;
  messages: readonly { id: string }[];
  setReader: (page: ChatHistoryWindow | undefined) => void;
  canLoadHistoryPage: () => boolean;
  loadOlderMessages: (options?: LoadOlderMessagesOptions) => Promise<void>;
  onFailure: () => void;
}

export function useHistoryNavigation(input: Navigation) {
  const { sessionId, active } = input;
  const latest = useRef(input);
  useLayoutEffect(() => { latest.current = input; });

  useEffect(() => {
    if (!active || !sessionId) return;
    let cancel = () => {};
    function receive(event: Event) {
      const intent = (event as CustomEvent<HistoryReturn>).detail;
      const id = intent?.messageId;
      if (event.defaultPrevented || !id || intent.sessionId !== sessionId) return;
      event.preventDefault();
      cancel();
      const abort = new AbortController();
      let frame = 0;
      let clear: undefined | (() => void);
      cancel = () => {
        abort.abort();
        window.cancelAnimationFrame(frame);
        clear?.();
      };
      const fail = () => {
        if (abort.signal.aborted) return;
        cancel();
        latest.current.onFailure();
      };
      for (const type of ['wheel', 'pointerdown', 'keydown', 'touchstart']) {
        window.addEventListener(type, cancel, { signal: abort.signal, capture: true, once: true });
      }
      const deadline = performance.now() + 12000;
      let requested = false;
      let valid: undefined | (() => boolean);
      let readyAt = 0;
      const navigate = () => {
        if (abort.signal.aborted) return;
        const state = latest.current;
        const scroll = state.controller;
        const element = scroll.scrollerRef.current;
        if (!state.active || state.sessionId !== sessionId) return cancel();
        if (performance.now() > deadline) return fail();
        const again = () => {
          if (!abort.signal.aborted) frame = window.requestAnimationFrame(navigate);
        };
        if (state.loading || scroll.isViewportRecoveryFenced || !element || !state.messages.length) return again();
        if (valid && !valid()) return cancel();
        if (!valid && !state.messages.some((m) => m.id === id)) {
          if (requested || !state.canLoadHistoryPage()) return again();
          requested = true;
          let accepted = false;
          void state
            .loadOlderMessages({
              window: {
                cursor: 'around',
                id,
                accept: (page) => {
                  if (abort.signal.aborted || page.sessionId !== sessionId || !page.rows.some((row) => row.id === id))
                    return;
                  accepted = true;
                  scroll.pauseAutoScroll();
                  state.setReader(page);
                },
              },
            })
            .then(() => (accepted ? again() : fail()), fail);
          return;
        }
        if (!valid) {
          // A newly mounted window can still move as preceding rows are measured.
          // Painting immediately would cancel Virtuoso's own index correction.
          if (!scroll.virtuosoRef.current) return again();
          valid = scroll.scrollToMessage(id, {
            align: 'center',
            behavior: 'auto',
            onIndexSettled: () => {
              readyAt = performance.now();
              again();
            },
          });
          if (!valid) again();
          return;
        }
        clear = paintHistoryLocation(element, id, intent.terms ?? [], scroll.pauseAutoScroll);
        if (clear) abort.abort();
        else if (performance.now() - readyAt < 1500) again();
        else fail();
      };
      if (!intent.fingerprint) return navigate();
      void readWindow({ sessionId: intent.sessionId, around: id, evidence: intent.evidence }).then((data) => {
        void readWindow({ sessionId: intent.sessionId, version: data.version, release: true }).catch(() => {});
        if (!data.rows.some((row) => row.id === id && row.fingerprint === intent.fingerprint)) return fail();
        navigate();
      }, fail);
    }
    window.addEventListener(CUSTOM_EVENTS.HISTORY_NAVIGATION, receive);
    window.dispatchEvent(new Event('myagents:chat-history-ready'));
    return () => {
      window.removeEventListener(CUSTOM_EVENTS.HISTORY_NAVIGATION, receive);
      cancel();
    };
  }, [active, sessionId]);
}
