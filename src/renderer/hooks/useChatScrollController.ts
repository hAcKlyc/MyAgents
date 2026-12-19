import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { useVirtuosoScroll } from '@/hooks/useVirtuosoScroll';
import type { RowLayoutChangeReason } from '@/context/ChatRowLayoutContext';
import { chatIndexOffset, readChatViewport } from '@/utils/chatScrollGeometry';
import type { Message as MessageType } from '@/types/chat';
import type { MainWindowPresentation } from '@/utils/mainWindowPresentation';

import { captureReadingAnchor, readingAnchorDelta, type ChatReadingAnchor } from '@/utils/chatReadingAnchor';

export interface ScrollAnchorSnapshot {
  reading?: ChatReadingAnchor;
  messageId: string;
  offsetFromViewportTop: number;
  label: string;
}

export interface ScrollToMessageOptions {
  align?: 'start' | 'center' | 'end';
  behavior?: 'smooth' | 'auto';
  /** Refine a mounted row only after Virtuoso has measured its predecessors. */
  onIndexSettled?: (reached: boolean) => void;
}

export interface ChatScrollController {
  virtuosoRef: ReturnType<typeof useVirtuosoScroll>['virtuosoRef'];
  scrollerRef: ReturnType<typeof useVirtuosoScroll>['scrollerRef'];
  footerRef: ReturnType<typeof useVirtuosoScroll>['footerRef'];
  followEnabledRef: ReturnType<typeof useVirtuosoScroll>['followEnabledRef'];
  attachScroller: ReturnType<typeof useVirtuosoScroll>['attachScroller'];
  scrollToBottom: ReturnType<typeof useVirtuosoScroll>['scrollToBottom'];
  pauseAutoScroll: ReturnType<typeof useVirtuosoScroll>['pauseAutoScroll'];
  handleAtBottomChange: ReturnType<typeof useVirtuosoScroll>['handleAtBottomChange'];
  onViewportAdmissionChanged: (admitted: boolean, presentationGeneration: number) => void;
  onItemsRendered: () => void;
  isViewportRecoveryFenced: boolean;
  /** Returned predicate fences a caller's delayed range/tool refinement. */
  scrollToMessage: (messageId: string, options?: ScrollToMessageOptions) => (() => boolean) | undefined;
  scrollToQuery: (messageId: string) => void;
  scrollToTool: (toolId: string, hostMessageId?: string) => void;
  captureAnchor: (label: string) => ScrollAnchorSnapshot | null;
  restoreAnchorAfterNextCommit: (anchor: ScrollAnchorSnapshot) => void;
  onRowLayoutChanged: (messageId: string, reason: RowLayoutChangeReason) => void;
}

export interface UseChatScrollControllerOptions {
  messages: readonly MessageType[];
  messageIndices?: ReadonlyMap<string, number>;
  isActive: boolean;
  windowPresentation?: MainWindowPresentation;
  sessionId?: string | null;
}

interface ViewportContinuitySnapshot {
  id: number;
  sessionId: string | null;
  follow: boolean;
  anchor: ScrollAnchorSnapshot | null;
  presentationGeneration: number;
}

type PendingAnchorRestore = {
  anchor: ScrollAnchorSnapshot;
  presentationGeneration: number;
} & (
  | { source: 'layout'; pending: boolean }
  | { source: 'continuity'; id: number; pending: boolean; requestedIndex?: number }
  | { source: 'query'; requestedIndex?: number; indexSettled?: boolean }
);

interface TrustedViewportAnchor {
  correctedTop?: number;
  sessionId: string | null;
  anchor: ScrollAnchorSnapshot;
}

const MESSAGE_SCOPE_SELECTOR = '[data-chat-search-scope][data-message-id]';
const NEARBY_QUERY_SCROLL_MS = 180;
const DEFAULT_WINDOW_PRESENTATION: MainWindowPresentation = {
  surfaceAvailable: true,
  generation: 0,
};

function isDirectRowToggle(reason: RowLayoutChangeReason): boolean {
  return reason === 'process-row-expand'
    || reason === 'process-row-collapse'
    || reason === 'user-message-expand'
    || reason === 'block-group-expand'
    || reason === 'expandable-container-expand'
    || reason === 'expandable-container-collapse';
}

function escapeCssIdentifier(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/"/g, '\\"');
}

function findMessageScope(root: HTMLElement, messageId: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(
    `[data-chat-search-scope][data-message-id="${escapeCssIdentifier(messageId)}"]`,
  );
}

function clampScrollTop(scroller: HTMLElement, top: number): number {
  return Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, top));
}

function getNearbyQueryTop(scroller: HTMLElement, messageId: string): number | null {
  const target = findMessageScope(scroller, messageId)?.getBoundingClientRect();
  if (!target || target.height <= 0) return null;
  const viewport = readChatViewport(scroller);
  const offset = target.top - viewport.top;
  if (Math.abs(offset) > viewport.height) return null;
  return clampScrollTop(scroller, scroller.scrollTop + offset);
}

function getVisibleMessageScopes(scroller: HTMLElement): HTMLElement[] {
  const scrollerRect = readChatViewport(scroller);
  return Array.from(scroller.querySelectorAll<HTMLElement>(MESSAGE_SCOPE_SELECTOR))
    .filter((el) => {
      const rect = el.getBoundingClientRect();
      return rect.bottom > scrollerRect.top + 1 && rect.top < scrollerRect.bottom - 1;
    })
    .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
}

function getToolHostMessageId(messages: readonly MessageType[], toolId: string): string | null {
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    const found = message.content.some(block =>
      (block.type === 'tool_use' || block.type === 'server_tool_use') && block.tool?.id === toolId
    );
    if (found) return message.id;
  }
  return null;
}

export function useChatScrollController({
  messages,
  messageIndices,
  isActive,
  windowPresentation = DEFAULT_WINDOW_PRESENTATION,
  sessionId,
}: UseChatScrollControllerOptions): ChatScrollController {
  const userScrollIntentRef = useRef<() => void>(() => {});
  const forwardUserScrollIntent = useCallback(() => {
    userScrollIntentRef.current();
  }, []);
  const {
    virtuosoRef,
    scrollerRef,
    footerRef,
    followEnabledRef,
    attachScroller: attachVirtuosoScroller,
    scrollToBottom: performScrollToBottom,
    pauseAutoScroll: performPauseAutoScroll,
    handleAtBottomChange,
  } = useVirtuosoScroll({ onUserScrollIntent: forwardUserScrollIntent });
  const messagesRef = useRef(messages);
  // Ref mirror for stable imperative callbacks; handlers read this after commit.
  // eslint-disable-next-line react-hooks/refs
  messagesRef.current = messages;
  const isActiveRef = useRef(isActive);
  // eslint-disable-next-line react-hooks/refs
  isActiveRef.current = isActive;
  const sessionIdRef = useRef(sessionId ?? null);
  // eslint-disable-next-line react-hooks/refs
  sessionIdRef.current = sessionId ?? null;
  const pendingAnchorRef = useRef<PendingAnchorRestore | null>(null);
  const [anchorRestoreTick, setAnchorRestoreTick] = useState(0);
  // Admission is an epoch token, not a boolean. App may commit a newer native
  // generation before MessageList's layout effect publishes its false edge;
  // callbacks from the previously admitted generation must already fail closed
  // during that parent/child effect gap.
  const admittedPresentationGenerationRef = useRef<number | null>(null);
  const hasEverAdmittedRef = useRef(false);
  const presentationGenerationRef = useRef(windowPresentation.generation);
  // eslint-disable-next-line react-hooks/refs
  presentationGenerationRef.current = windowPresentation.generation;
  const continuitySequenceRef = useRef(0);
  // Index mounting and a caller's later precise range/tool scroll share one
  // navigation intent. New viewport input invalidates both parts.
  const navigationVersionRef = useRef(0);
  const continuitySnapshotRef = useRef<ViewportContinuitySnapshot | null>(null);
  const sizeObserver = useRef<ResizeObserver | null>(null);
  const observedRow = useRef<HTMLElement | null>(null);
  const lastTrustedAnchorRef = useRef<TrustedViewportAnchor | null>(null);
  const [recoveryFenceId, setRecoveryFenceId] = useState<number | null>(null);
  const isCurrentViewportAdmitted = useCallback(() => (
    admittedPresentationGenerationRef.current === presentationGenerationRef.current
  ), []);

  const cancelViewportNavigation = useCallback(() => {
    navigationVersionRef.current += 1;
    const continuity = continuitySnapshotRef.current;
    const pending = pendingAnchorRef.current?.source === 'continuity'
      ? pendingAnchorRef.current
      : null;
    const continuityId = continuity?.id ?? pending?.id ?? null;
    continuitySnapshotRef.current = null;
    pendingAnchorRef.current = null;
    lastTrustedAnchorRef.current = null;
    if (continuityId !== null) {
      setRecoveryFenceId(current => current === continuityId ? null : current);
    }
  }, []);
  // eslint-disable-next-line react-hooks/refs
  userScrollIntentRef.current = cancelViewportNavigation;
  const scrollToBottom = useCallback((behavior?: 'smooth' | 'auto') => {
    cancelViewportNavigation();
    performScrollToBottom(behavior);
  }, [cancelViewportNavigation, performScrollToBottom]);

  const pauseAutoScroll = useCallback(() => {
    cancelViewportNavigation();
    performPauseAutoScroll();
  }, [cancelViewportNavigation, performPauseAutoScroll]);

  const messageIndexById = useMemo(() => {
    if (messageIndices) return messageIndices;
    const map = new Map<string, number>();
    messages.forEach((message, index) => map.set(message.id, index));
    return map;
  }, [messages, messageIndices]);
  const messageIndexByIdRef = useRef(messageIndexById);
  // eslint-disable-next-line react-hooks/refs
  messageIndexByIdRef.current = messageIndexById;

  const readAnchor = useCallback((label: string): ScrollAnchorSnapshot | null => {
    const scroller = scrollerRef.current;
    if (!scroller) return null;
    const scopes = getVisibleMessageScopes(scroller);
    if (scopes.length === 0) return null;
    const viewport = readChatViewport(scroller);
    const scrollerTop = viewport.top;
    const crossing = scopes[0];
    const crossingRect = crossing.getBoundingClientRect();
    const reading = crossingRect.top < scrollerTop && crossingRect.height > viewport.height
      ? captureReadingAnchor(crossing, viewport) : undefined;
    const anchorEl = reading ? crossing : scopes.find(el => el.getBoundingClientRect().top >= scrollerTop - 1) ?? scopes[0];
    const messageId = anchorEl.getAttribute('data-message-id');
    if (!messageId) return null;
    return {
      messageId,
      ...(reading && { reading }),
      offsetFromViewportTop: anchorEl.getBoundingClientRect().top - scrollerTop,
      label,
    };
  }, [scrollerRef]);

  const captureAnchor = useCallback((label: string): ScrollAnchorSnapshot | null => {
    if (!isActiveRef.current || !isCurrentViewportAdmitted()) return null;
    return readAnchor(label);
  }, [isCurrentViewportAdmitted, readAnchor]);

  const rememberTrustedAnchor = useCallback((label: string) => {
    if (!isCurrentViewportAdmitted() || followEnabledRef.current !== false || pendingAnchorRef.current?.source === 'query') return;
    const trusted = lastTrustedAnchorRef.current;
    if (trusted?.anchor.reading && trusted.correctedTop === scrollerRef.current?.scrollTop &&
        trusted.sessionId === sessionIdRef.current) return;
    const anchor = readAnchor(label);
    if (!anchor) return;
    const scroller = scrollerRef.current;
    const row = anchor.reading && scroller ? findMessageScope(scroller, anchor.messageId) : null;
    if (row !== observedRow.current) {
      if (observedRow.current) sizeObserver.current?.unobserve(observedRow.current);
      if (row) sizeObserver.current?.observe(row);
      observedRow.current = row;
    }
    lastTrustedAnchorRef.current = {
      sessionId: sessionIdRef.current,
      anchor,
    };
  }, [followEnabledRef, isCurrentViewportAdmitted, readAnchor, scrollerRef]);

  const completePendingAnchor = useCallback((restoreIntent: PendingAnchorRestore) => {
    if (pendingAnchorRef.current === restoreIntent) {
      pendingAnchorRef.current = null;
    }
    if (restoreIntent.source === 'continuity') {
      continuitySnapshotRef.current = null;
      setRecoveryFenceId(current => current === restoreIntent.id ? null : current);
    }
  }, []);

  const restoreAnchor = useCallback((restoreIntent: PendingAnchorRestore) => {
    if (
      !isActiveRef.current || restoreIntent.presentationGeneration !== presentationGenerationRef.current
      || admittedPresentationGenerationRef.current !== restoreIntent.presentationGeneration
    ) return;
    const scroller = scrollerRef.current;
    const virtualizer = virtuosoRef.current;
    // Virtuoso can publish itemsRendered from its props layout effect before
    // reattaching its imperative handle. The parent commit can still issue the
    // request, provided this callback does not mark it as already sent.
    if (!scroller || !virtualizer) return;
    const { anchor } = restoreIntent;
    const restoreSessionId = sessionIdRef.current;
    const index = messageIndexByIdRef.current.get(anchor.messageId);
    if (index === undefined) {
      if (import.meta.env.DEV) {
        console.debug('[chat-scroll] Skipping deleted anchor', {
          sessionId: restoreSessionId,
          messageId: anchor.messageId,
          label: anchor.label,
        });
      }
      completePendingAnchor(restoreIntent);
      return;
    }

    const adjustOffset = () => {
      if (
        !isActiveRef.current
        || restoreIntent.presentationGeneration !== presentationGenerationRef.current
        || admittedPresentationGenerationRef.current !== restoreIntent.presentationGeneration
        || sessionIdRef.current !== restoreSessionId
        || pendingAnchorRef.current !== restoreIntent
      ) return;
      const scope = findMessageScope(scroller, anchor.messageId);
      if (!scope) return false;
      const scrollerTop = readChatViewport(scroller).top;
      const nextOffset = scope.getBoundingClientRect().top - scrollerTop;
      const internal = anchor.reading ? readingAnchorDelta(scope, anchor.reading, scrollerTop) : null;
      let delta = internal ?? nextOffset - anchor.offsetFromViewportTop;
      if (restoreIntent.source === 'query') {
        const top = scroller.scrollTop;
        delta = clampScrollTop(scroller, top + delta) - top;
      }
      // Continuity can finish from itemsRendered while its index request is
      // still live. Queries already waited for the virtualizer to settle.
      const finishMount = restoreIntent.source === 'continuity' && restoreIntent.requestedIndex !== undefined;
      if (finishMount || Math.abs(delta) >= 1) {
        const handle = virtuosoRef.current;
        if (!handle) return false;
        handle.scrollBy({ top: internal == null ? delta : Math.round(delta), behavior: 'auto' });
      }
      return true;
    };

    const settleMounted = () => {
      if (!adjustOffset()) return false;
      completePendingAnchor(restoreIntent);
      if (restoreIntent.source === 'query') rememberTrustedAnchor(anchor.label);
      else lastTrustedAnchorRef.current = { sessionId: restoreSessionId, anchor, correctedTop: scroller.scrollTop };
      return true;
    };

    if (restoreIntent.source === 'query' &&
        (restoreIntent.requestedIndex !== index || !restoreIntent.indexSettled)) {
      if (restoreIntent.requestedIndex === index) return;
      restoreIntent.requestedIndex = index;
      restoreIntent.indexSettled = false;
      // A mounted row can still move when the virtualizer measures earlier
      // rows. Wait for this index request's own measurement settlement.
      const location = {
        index,
        align: 'start' as const,
        ...chatIndexOffset(scroller),
        behavior: 'auto' as const,
        onIndexSettled: (reached: boolean) => {
          if (pendingAnchorRef.current !== restoreIntent || restoreIntent.requestedIndex !== index ||
              messageIndexByIdRef.current.get(anchor.messageId) !== index) return;
          restoreIntent.indexSettled = true;
          if (!settleMounted() && !reached) completePendingAnchor(restoreIntent);
        },
      };
      virtualizer.scrollToIndex(location);
      return;
    }

    if (settleMounted()) return;

    // Normal row-layout compensation only targets a currently visible row. If
    // it vanished, fail closed instead of exposing a start-aligned jump.
    if (restoreIntent.source === 'layout') {
      completePendingAnchor(restoreIntent);
      return;
    }

    // Recovery settles by ID from itemsRendered after mounting the target.
    if (restoreIntent.source === 'continuity' && restoreIntent.requestedIndex === undefined) {
      restoreIntent.requestedIndex = index;
      virtualizer.scrollToIndex({
        index,
        align: 'start',
        ...chatIndexOffset(scroller),
        behavior: 'auto',
      });
    }
  }, [completePendingAnchor, rememberTrustedAnchor, scrollerRef, virtuosoRef]);

  const restoreAnchorAfterNextCommit = useCallback((anchor: ScrollAnchorSnapshot) => {
    if (!isCurrentViewportAdmitted()) return;
    if (pendingAnchorRef.current && pendingAnchorRef.current.source !== 'layout') return;
    pendingAnchorRef.current = {
      anchor,
      pending: true,
      source: 'layout',
      presentationGeneration: presentationGenerationRef.current,
    };
    setAnchorRestoreTick(tick => tick + 1);
  }, [isCurrentViewportAdmitted]);

  const onViewportAdmissionChanged = useCallback((
    admitted: boolean,
    presentationGeneration: number,
  ) => {
    // A layout effect from an older presentation must not open or settle a
    // transaction after App has already advanced the native surface epoch.
    if (presentationGeneration !== presentationGenerationRef.current) return;

    if (!admitted) {
      if (admittedPresentationGenerationRef.current === null) {
        // A second suspension reason (for example inactive Tab followed by a
        // native minimize) keeps the original user intent but advances the
        // generation that must admit its eventual recovery.
        const existing = continuitySnapshotRef.current;
        if (existing && existing.presentationGeneration !== presentationGeneration) {
          continuitySnapshotRef.current = {
            ...existing,
            presentationGeneration,
          };
        }
        return;
      }
      navigationVersionRef.current += 1;
      admittedPresentationGenerationRef.current = null;
      // Revoking our callbacks is not enough: Virtuoso owns subscriptions and
      // native motion from an earlier index request. Stop those while retaining
      // follow/reading intent for the continuity snapshot below.
      virtuosoRef.current?.scrollBy({ top: 0, behavior: 'auto' });
      if (!hasEverAdmittedRef.current) return;
      pendingAnchorRef.current = null;
      const follow = followEnabledRef.current !== false;
      const trusted = lastTrustedAnchorRef.current;
      const id = ++continuitySequenceRef.current;
      continuitySnapshotRef.current = {
        id,
        sessionId: sessionIdRef.current,
        follow,
        anchor: follow || trusted?.sessionId !== sessionIdRef.current ? null : trusted.anchor,
        presentationGeneration,
      };
      setRecoveryFenceId(id);
      return;
    }

    if (admittedPresentationGenerationRef.current === presentationGeneration) return;
    admittedPresentationGenerationRef.current = presentationGeneration;
    hasEverAdmittedRef.current = true;
    const snapshot = continuitySnapshotRef.current;
    if (!snapshot) {
      rememberTrustedAnchor('viewport-admitted');
      return;
    }
    if (
      snapshot.sessionId !== sessionIdRef.current
      || snapshot.presentationGeneration !== presentationGeneration
    ) {
      continuitySnapshotRef.current = null;
      setRecoveryFenceId(current => current === snapshot.id ? null : current);
      return;
    }

    if (snapshot.follow) {
      followEnabledRef.current = true;
      continuitySnapshotRef.current = null;
      if (messagesRef.current.length > 0) performScrollToBottom('auto');
      setRecoveryFenceId(current => current === snapshot.id ? null : current);
      return;
    }

    followEnabledRef.current = false;
    if (!snapshot.anchor) {
      continuitySnapshotRef.current = null;
      setRecoveryFenceId(current => current === snapshot.id ? null : current);
      return;
    }

    pendingAnchorRef.current = {
      id: snapshot.id,
      anchor: snapshot.anchor,
      pending: true,
      source: 'continuity',
      presentationGeneration: snapshot.presentationGeneration,
    };
    setAnchorRestoreTick(tick => tick + 1);
  }, [followEnabledRef, performScrollToBottom, rememberTrustedAnchor, virtuosoRef]);

  useLayoutEffect(() => {
    // Capture the exact virtualizer before ref detachment/replacement. Cleanup
    // runs before the next Session's layout effects can start a new pin.
    const viewport = virtuosoRef.current;
    return () => viewport?.scrollBy({ top: 0, behavior: 'auto' });
  }, [sessionId, virtuosoRef]);

  const committedSessionIdRef = useRef(sessionId ?? null);
  useLayoutEffect(() => {
    const nextSessionId = sessionId ?? null;
    if (committedSessionIdRef.current === nextSessionId) return;
    committedSessionIdRef.current = nextSessionId;
    navigationVersionRef.current += 1;
    lastTrustedAnchorRef.current = null;
    const continuity = continuitySnapshotRef.current;
    continuitySnapshotRef.current = null;
    pendingAnchorRef.current = null;
    if (continuity) {
      setRecoveryFenceId(current => current === continuity.id ? null : current);
    }
  }, [sessionId]);

  useLayoutEffect(() => {
    const pending = pendingAnchorRef.current;
    if (!pending || pending.source === 'query' || !pending.pending) return;
    if (
      !isActiveRef.current
      || !isCurrentViewportAdmitted()
      || pending.presentationGeneration !== presentationGenerationRef.current
    ) return;
    pending.pending = false;
    restoreAnchor(pending);
  }, [anchorRestoreTick, isCurrentViewportAdmitted, restoreAnchor]);

  const onItemsRendered = useCallback(() => {
    const pending = pendingAnchorRef.current;
    if (!pending || pending.source === 'layout' || pending.requestedIndex === undefined) return;
    restoreAnchor(pending);
  }, [restoreAnchor]);

  useLayoutEffect(() => {
    const pending = pendingAnchorRef.current;
    if (pending?.source === 'query' && pending.requestedIndex !== undefined &&
        pending.requestedIndex !== messageIndexById.get(pending.anchor.messageId)) {
      restoreAnchor(pending);
    }
  }, [messageIndexById, restoreAnchor]);

  const scrollToQuery = useCallback((messageId: string) => {
    const scroller = scrollerRef.current;
    const initialIndex = messageIndexByIdRef.current.get(messageId);
    if (!isActiveRef.current || !isCurrentViewportAdmitted() || !scroller ||
        !virtuosoRef.current || initialIndex === undefined) return;
    const trusted = lastTrustedAnchorRef.current;
    const sessionId = sessionIdRef.current;
    let anchor = trusted?.sessionId === sessionId ? trusted.anchor : null;
    if (!anchor && pendingAnchorRef.current?.source !== 'query' && !continuitySnapshotRef.current) {
      anchor = readAnchor('before-query-navigation');
    }
    pauseAutoScroll();
    if (anchor) lastTrustedAnchorRef.current = { sessionId, anchor };
    const intent: PendingAnchorRestore = {
      anchor: { messageId, offsetFromViewportTop: 0, label: 'query-navigation' },
      source: 'query',
      presentationGeneration: presentationGenerationRef.current,
    };
    pendingAnchorRef.current = intent;
    const settleQuery = () => restoreAnchor(intent);
    const motionPreference = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const targetTop = motionPreference?.matches ? null : getNearbyQueryTop(scroller, messageId);
    const from = scroller.scrollTop;
    if (targetTop === null || Math.abs(targetTop - from) <= 1) {
      settleQuery();
      return;
    }

    // Use the same pending intent as exact index navigation. A wheel or a
    // newer click invalidates the next frame without stopping native motion,
    // which can consume the browser's first wheel input during a smooth scroll.
    const startedAt = performance.now();
    const advance = (now: number) => {
      if (pendingAnchorRef.current !== intent || intent.requestedIndex !== undefined ||
          !isActiveRef.current || !isCurrentViewportAdmitted() || scrollerRef.current !== scroller) return;
      const progress = Math.min(1, (now - startedAt) / NEARBY_QUERY_SCROLL_MS);
      if (progress === 1 || motionPreference?.matches || messageIndexByIdRef.current.get(messageId) !== initialIndex) {
        settleQuery();
        return;
      }
      const eased = 1 - (1 - progress) ** 3;
      virtuosoRef.current?.scrollTo({ top: from + (targetTop - from) * eased, behavior: 'auto' });
      requestAnimationFrame(advance);
    };
    requestAnimationFrame(advance);
  }, [isCurrentViewportAdmitted, pauseAutoScroll, readAnchor, restoreAnchor, scrollerRef, virtuosoRef]);

  const scrollToMessage = useCallback((messageId: string, options: ScrollToMessageOptions = {}) => {
    const index = messageIndexByIdRef.current.get(messageId);
    if (index === undefined) return;
    pauseAutoScroll();
    const version = navigationVersionRef.current;
    const generation = presentationGenerationRef.current;
    const navigationSessionId = sessionIdRef.current;
    const isCurrent = () => version === navigationVersionRef.current
      && generation === presentationGenerationRef.current
      && navigationSessionId === sessionIdRef.current
      && isActiveRef.current
      && isCurrentViewportAdmitted();
    const location = {
      index,
      behavior: options.behavior ?? 'smooth',
      align: options.align ?? 'start',
      ...chatIndexOffset(scrollerRef.current, options.align),
      onIndexSettled: options.onIndexSettled && ((reached: boolean) => {
        if (isCurrent()) options.onIndexSettled?.(reached);
      }),
    };
    virtuosoRef.current?.scrollToIndex(location);
    return isCurrent;
  }, [isCurrentViewportAdmitted, pauseAutoScroll, scrollerRef, virtuosoRef]);

  const scrollToTool = useCallback((toolId: string, hostMessageId?: string) => {
    const messageId = hostMessageId ?? getToolHostMessageId(messagesRef.current, toolId);
    if (!messageId) return;
    const isCurrentNavigation = scrollToMessage(messageId, { align: 'center', behavior: 'smooth' });

    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (!isCurrentNavigation?.()) return;
        const scroller = scrollerRef.current;
        const virtualizer = virtuosoRef.current;
        if (!scroller || !virtualizer) return;
        const el = scroller.querySelector<HTMLElement>(`[data-tool-id="${escapeCssIdentifier(toolId)}"]`);
        if (!el) return;
        // The pixel command retires the library's index stage. Clear only the
        // application anchors left behind while the tool row was mounting.
        cancelViewportNavigation();
        const target = el.getBoundingClientRect();
        const viewport = readChatViewport(scroller);
        virtualizer.scrollTo({
          top: scroller.scrollTop + target.top - viewport.top + (target.height - viewport.height) / 2,
          behavior: 'smooth',
        });
        el.classList.add('agent-status-flash');
        window.setTimeout(() => el.classList.remove('agent-status-flash'), 1500);
      });
    });
  }, [cancelViewportNavigation, scrollerRef, scrollToMessage, virtuosoRef]);

  const onRowLayoutChanged = useCallback((messageId: string, reason: RowLayoutChangeReason) => {
    if (!isActiveRef.current || !isCurrentViewportAdmitted()) return;
    // A click-driven disclosure must grow or shrink from the clicked row in normal
    // document flow. Restoring the first fully visible *message* is the wrong owner:
    // when the clicked row belongs to a message whose top is already above the
    // viewport, that anchor is a later message below the click. Preserving it makes
    // the disclosure expand upward and can leave WebKit's paint and hit-test geometry
    // on different scroll offsets. Virtuoso owns the row-size update; do not add a
    // second scroll correction for direct toggles.
    if (isDirectRowToggle(reason)) {
      pauseAutoScroll();
      return;
    }
    // Following geometry belongs to MessageList's measured alignment path.
    // The controller only compensates a reading anchor here.
    if (followEnabledRef.current || pendingAnchorRef.current?.source === 'query') return;
    if (!messageIndexByIdRef.current.has(messageId)) return;
    const trusted = lastTrustedAnchorRef.current;
    const anchor = trusted?.sessionId === sessionIdRef.current && trusted.anchor.reading
      ? trusted.anchor : captureAnchor(reason);
    if (!anchor) return;
    restoreAnchorAfterNextCommit(anchor);
  }, [captureAnchor, followEnabledRef, isCurrentViewportAdmitted, pauseAutoScroll, restoreAnchorAfterNextCommit]);

  const onViewportScroll = useCallback(() => {
    rememberTrustedAnchor('viewport-scroll');
  }, [rememberTrustedAnchor]);

  const handleViewportAtBottomChange = useCallback((atBottom: boolean) => {
    if (!isCurrentViewportAdmitted()) return;
    handleAtBottomChange(atBottom);
    if (!atBottom) rememberTrustedAnchor('at-bottom-change');
  }, [handleAtBottomChange, isCurrentViewportAdmitted, rememberTrustedAnchor]);

  const attachedScrollerRef = useRef<HTMLElement | null>(null);
  const attachScroller = useCallback((el: HTMLElement | Window | null) => {
    attachedScrollerRef.current?.removeEventListener('scroll', onViewportScroll);
    sizeObserver.current?.disconnect();
    observedRow.current = null;
    attachVirtuosoScroller(el);
    const next = el instanceof HTMLElement ? el : null;
    attachedScrollerRef.current = next;
    next?.addEventListener('scroll', onViewportScroll, { passive: true });
    if (next && typeof ResizeObserver !== 'undefined') {
      let width = next.clientWidth;
      const compensate = () => {
        const trusted = lastTrustedAnchorRef.current;
        if (trusted?.sessionId === sessionIdRef.current && trusted.anchor.reading && !followEnabledRef.current) {
          const row = observedRow.current;
          const delta = row && readingAnchorDelta(row, trusted.anchor.reading, readChatViewport(next).top);
          if (delta != null && Math.abs(delta) >= 1) restoreAnchorAfterNextCommit(trusted.anchor);
        }
      };
      sizeObserver.current = new ResizeObserver(entries => {
        if (next.clientWidth === width && !entries.some(entry => entry.target === observedRow.current)) return;
        width = next.clientWidth;
        compensate();
      });
      sizeObserver.current.observe(next);
    }
  }, [attachVirtuosoScroller, followEnabledRef, onViewportScroll, restoreAnchorAfterNextCommit]);

  useLayoutEffect(() => () => {
    navigationVersionRef.current += 1;
    attachedScrollerRef.current?.removeEventListener('scroll', onViewportScroll);
    sizeObserver.current?.disconnect();
  }, [onViewportScroll]);

  return {
    virtuosoRef,
    scrollerRef,
    footerRef,
    followEnabledRef,
    attachScroller,
    scrollToBottom,
    pauseAutoScroll,
    handleAtBottomChange: handleViewportAtBottomChange,
    onViewportAdmissionChanged,
    onItemsRendered,
    isViewportRecoveryFenced: recoveryFenceId !== null,
    scrollToMessage,
    scrollToQuery,
    scrollToTool,
    captureAnchor,
    restoreAnchorAfterNextCommit,
    onRowLayoutChanged,
  };
}
