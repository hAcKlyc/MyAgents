export const TAB_POINTER_SENSOR_OPTIONS = {
  minHorizontalDistance: 16,
  maxVerticalDrift: 6,
  verticalCancelDistance: 18,
  horizontalDominanceRatio: 1.4,
};

export function isTabPress(event: { button: number; ctrlKey: boolean; target: EventTarget | null }) {
  return event.button === 0 && !(event.ctrlKey && navigator.platform.toLowerCase().includes('mac'))
    && event.target instanceof Element && !event.target.closest('button');
}

export function isPrimaryPointerButtonPressed(buttons: number) {
  return (buttons & 1) === 1;
}

// Trackpad taps often drift a few pixels. Keep the gesture pending until
// horizontal intent is clear, or give it up entirely for vertical movement.
export function getTabPointerDragDecision(delta: { x: number; y: number }) {
  const dx = Math.abs(delta.x);
  const dy = Math.abs(delta.y);
  const options = TAB_POINTER_SENSOR_OPTIONS;
  if (dy >= options.verticalCancelDistance && dy >= dx) return 'cancel';
  if (dx < options.minHorizontalDistance) return 'pending';
  return dy <= options.maxVerticalDrift || dx >= dy * options.horizontalDominanceRatio
    ? 'start' : 'pending';
}

interface TabPointerDrag {
  item: HTMLElement;
  track: HTMLElement;
  startScroll: number;
  signal: AbortSignal;
  lift: () => void;
  preview: (delta: number) => void;
  finish: (drop: boolean) => void;
}

export function trackTabPointer(
  press: PointerEvent,
  { item, track, startScroll, signal, lift, preview, finish }: TabPointerDrag,
) {
  const { pointerId, clientX: startX, clientY: startY } = press;
  const capture = { signal, capture: true };
  let sawPrimary = isPrimaryPointerButtonPressed(press.buttons);
  let x = startX;
  let bounds: DOMRect | undefined;
  let frame = 0;
  let previousFrame = 0;

  // Ramp up over the last 40px of the strip to a maximum of 700px/s.
  // Continue scheduling while the strip is actually moving.
  function paint(now: number) {
    frame = 0;
    if (!bounds) return;
    const edge = Math.min(40, bounds.width / 4);
    const before = track.scrollLeft;
    if (edge > 0) {
      const distance = x - Math.max(bounds.left + edge, Math.min(bounds.right - edge, x));
      const elapsed = previousFrame ? Math.min(32, now - previousFrame) : 16;
      previousFrame = now;
      const speed = Math.min(1, Math.abs(distance) / edge) * 0.7;
      if (speed) track.scrollLeft += Math.sign(distance) * Math.ceil(speed * elapsed);
    }
    const scroll = track.scrollLeft;
    preview(x - startX + scroll - startScroll);
    if (scroll !== before) schedule();
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(paint);
  }

  function drop() {
    // A fast release can arrive before the pending animation frame.
    if (bounds) preview(x - startX + track.scrollLeft - startScroll);
    finish(true);
  }

  try {
    item.setPointerCapture?.(pointerId);
  } catch {
    // The pointer may already be gone by the time the main thread handles the press.
    finish(false);
    return;
  }
  signal.addEventListener('abort', () => {
    cancelAnimationFrame(frame);
    if (item.hasPointerCapture?.(pointerId)) item.releasePointerCapture(pointerId);
  }, { once: true });

  const cancel = (event: PointerEvent) => {
    if (event.pointerId === pointerId) finish(false);
  };
  // A fresh primary press supersedes a missing release. A late mouseup or
  // click can cancel a stale gesture but must never supply a drop position.
  window.addEventListener('pointerdown', event => {
    if (event.isPrimary && event.button === 0 && event.pointerType === press.pointerType) finish(false);
  }, capture);
  if (press.pointerType === 'mouse') {
    const endClick = (event: MouseEvent) => {
      if (event.button !== 0 || (event.type === 'click' && event.detail === 0)) return;
      if ('pointerType' in event && event.pointerType && event.pointerType !== 'mouse') return;
      finish(false);
    };
    window.addEventListener('mouseup', endClick, capture);
    window.addEventListener('click', endClick, capture);
    if (press.buttons === 0) {
      // On macOS WebKit the button mask can be zero for both a trackpad tap
      // and a native drag. Capture only routes events. In this one case the
      // companion mousemove still identifies a left drag (which=1) vs hover.
      window.addEventListener('mousemove', event => {
        if (sawPrimary || event.target !== item) return;
        if (!item.hasPointerCapture?.(pointerId)) return finish(false);
        if (event.which !== 1 || event.buttons !== 0) return drop();
        move(event);
      }, capture);
    }
  }
  item.addEventListener('lostpointercapture', cancel, { signal });
  window.addEventListener('pointercancel', cancel, capture);
  function move(event: MouseEvent) {
    x = event.clientX;
    if (!bounds) {
      const intent = getTabPointerDragDecision({ x: x - startX, y: event.clientY - startY });
      if (intent === 'cancel') return finish(false);
      if (intent === 'pending') return;
      bounds = track.getBoundingClientRect();
      lift();
      track.addEventListener('scroll', schedule, { signal });
    }
    schedule();
  }
  window.addEventListener('pointermove', event => {
    if (event.pointerId !== pointerId) return;
    // WebKit can deliver a final move after release. Never promote that move
    // into a new drag or use its coordinates as a drop position.
    if (isPrimaryPointerButtonPressed(event.buttons)) sawPrimary = true;
    else if (sawPrimary || event.buttons !== 0) return drop();
    else if (!item.hasPointerCapture?.(pointerId)) return finish(false);
    else if (press.pointerType === 'mouse') return;
    move(event);
  }, capture);
  window.addEventListener('pointerup', event => {
    if (event.pointerId !== pointerId) return;
    x = event.clientX;
    drop();
  }, capture);
}
