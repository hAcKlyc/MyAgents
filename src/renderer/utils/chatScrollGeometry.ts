/** The scroller paints behind the toolbar. Its wrapper bounds the readable
 * region for navigation, search and reading anchors. Keep native scroll
 * metrics for the tail: the header spacer and extra viewport height cancel. */
export function chatViewportElement(scroller: HTMLElement): HTMLElement {
  const parent = scroller.parentElement;
  return parent?.hasAttribute('data-chat-readable-viewport') ? parent : scroller;
}

export function readChatViewport(scroller: HTMLElement): DOMRect {
  return chatViewportElement(scroller).getBoundingClientRect();
}

/** Virtuoso includes its measured Header in index targets. */
export function chatIndexOffset(scroller: HTMLElement | null, align: 'start' | 'center' | 'end' = 'start') {
  if (!scroller || align === 'end') return {};
  const inset = readChatViewport(scroller).top - scroller.getBoundingClientRect().top;
  return inset ? { offset: align === 'center' ? -inset / 2 : -inset } : {};
}

/** The committed chat tail can end before Virtuoso's synthetic extent. */
export function readChatBottom(scroller: HTMLElement, footer: HTMLElement | null): number {
  const nativeExtent = scroller.scrollHeight;
  if (!footer) return Math.max(0, nativeExtent - scroller.clientHeight);
  const viewportTop = scroller.getBoundingClientRect().top + scroller.clientTop;
  const contentEnd = footer.getBoundingClientRect().bottom - viewportTop + scroller.scrollTop;
  return Math.max(0, Math.min(nativeExtent, Math.ceil(contentEnd)) - scroller.clientHeight);
}
