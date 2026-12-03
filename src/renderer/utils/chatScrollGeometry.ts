/** The committed chat tail can end before Virtuoso's synthetic extent. */
export function readChatBottom(scroller: HTMLElement, footer: HTMLElement | null): number {
  const nativeExtent = scroller.scrollHeight;
  if (!footer) return Math.max(0, nativeExtent - scroller.clientHeight);
  const viewportTop = scroller.getBoundingClientRect().top + scroller.clientTop;
  const contentEnd = footer.getBoundingClientRect().bottom - viewportTop + scroller.scrollTop;
  return Math.max(0, Math.min(nativeExtent, Math.ceil(contentEnd)) - scroller.clientHeight);
}
