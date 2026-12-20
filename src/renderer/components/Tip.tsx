import { useEffect, useRef, useState } from 'react';

import { useOverlayOwnerActive } from '@/context/OverlayOwnerActiveContext';
import { Popover, type PopoverPlacement } from './ui/Popover';

/** Lightweight portaled tooltip — appears instantly on hover, no timers.
 *  The bubble is mounted only while visible and uses the shared Popover owner,
 *  so scroll containers cannot clip it and Floating UI can flip/shift it at
 *  viewport edges. `position="top"` (default) shows above; `"bottom"` shows
 *  below; `"right"` vertically centers beside rail controls.
 *  `align="center"` (default) centers; `"end"` aligns to the right edge.
 *  `disabled` suppresses the tooltip while the trigger owns an open Popover.
 *  `shortcut` adds a muted second line (e.g. "⌘ + Enter") rendered below
 *  the main label. Use for actions with a keyboard accelerator worth
 *  teaching — keep it to a short inline string, no raw JSX. */

function tipPlacement(
  position: 'top' | 'bottom' | 'right',
  align: 'center' | 'end',
): PopoverPlacement {
  if (position === 'right') return 'right';
  if (align === 'end') return `${position}-end`;
  return position;
}

export default function Tip({
  label,
  shortcut,
  children,
  position = 'top',
  align = 'center',
  disabled = false,
  showWhen,
  className = '',
  wrap = false,
}: {
  label: string;
  shortcut?: string;
  children: React.ReactNode;
  position?: 'top' | 'bottom' | 'right';
  align?: 'center' | 'end';
  disabled?: boolean;
  /** Optional on-demand test, e.g. whether the label is clipped. */
  showWhen?: () => boolean;
  className?: string;
  wrap?: boolean;
}) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const coveredAt = useRef<{ x: number; y: number } | null>(null);
  const [hovered, setHovered] = useState(false);
  const [focusedWithin, setFocusedWithin] = useState(false);
  const [activated, setActivated] = useState(false);
  const ownerActive = useOverlayOwnerActive();
  const enabled = ownerActive && !disabled;
  const visible = hovered || focusedWithin;
  const canShow = () => enabled && (showWhen?.() ?? true);
  const dismiss = () => {
    setHovered(false);
    setFocusedWithin(false);
  };

  const activate = () => {
    dismiss();
    setActivated(true);
  };

  // A menu can also return focus *after* it unmounts. Only a new keyboard
  // navigation should re-arm focus hints before that return. No timeout: the
  // popup can stay open for arbitrarily long.
  useEffect(() => {
    if (!activated || !enabled) return;
    const doc = anchorRef.current?.ownerDocument;
    const navigate = (event: KeyboardEvent) => {
      if (event.key === 'Tab' || event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') {
        setActivated(false);
      }
    };
    doc?.addEventListener('keydown', navigate, true);
    return () => doc?.removeEventListener('keydown', navigate, true);
  }, [activated, enabled]);

  // A hidden owner or open popup ends the interaction. Never replay the
  // previous hover/focus when the owner becomes available again.
  if (!enabled && visible) dismiss();

  return (
    <span
      ref={anchorRef}
      className={`relative inline-flex ${className}`}
      onMouseEnter={(event) => {
        // WebKit synthesizes leave/enter at the same point when a modal
        // covers and uncovers a stationary pointer. Consume just that pair.
        const point = coveredAt.current;
        coveredAt.current = null;
        if (point && point.x === event.clientX && point.y === event.clientY) return;
        if (!canShow()) return;
        setHovered(true);
        setActivated(false);
      }}
      onMouseLeave={({ clientX, clientY }) => {
        coveredAt.current = (!enabled || activated) && (clientX || clientY)
          ? { x: clientX, y: clientY }
          : null;
        setHovered(false);
      }}
      // Activation consumes the hint, even if the child stops bubbling or
      // hides/reparents its surface. Keep native focus for keyboard users.
      onPointerDownCapture={activate}
      onClickCapture={activate}
      onContextMenuCapture={activate}
      onFocusCapture={(event) => {
        // A closing popup may focus its trigger before React commits the close.
        if (!event.currentTarget.contains(event.target)) return;
        if (!activated && canShow()) setFocusedWithin(true);
        setActivated(false);
      }}
      onBlurCapture={(event) => {
        const nextTarget = event.relatedTarget;
        if (!(nextTarget instanceof Node) || !event.currentTarget.contains(nextTarget)) {
          setFocusedWithin(false);
        }
      }}
    >
      {children}
      {enabled && visible && (
        <Popover
          open
          onClose={dismiss}
          anchorRef={anchorRef}
          placement={tipPlacement(position, align)}
          offset={position === 'right' ? 12 : 6}
          closeOnOutsideClick={false}
          closeOnEscape={false}
          zIndex={280}
          unstyled
          className="pointer-events-none"
        >
          <span
            role="tooltip"
            className={`block ${wrap ? "max-w-[min(32rem,calc(100vw-2rem))] whitespace-normal break-all" : "whitespace-nowrap"} rounded-md bg-[var(--button-dark-bg)]/90 px-2.5 py-1.5 text-xs leading-tight text-[var(--button-dark-text)]`}
          >
            {label}
            {shortcut && (
              <span className="mt-0.5 block text-xs text-[var(--button-dark-text)]/70">
                {shortcut}
              </span>
            )}
          </span>
        </Popover>
      )}
    </span>
  );
}
