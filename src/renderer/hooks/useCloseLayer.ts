/**
 * useCloseLayer — register a closeable layer for Cmd+W dismissal.
 *
 * Usage (one line per overlay):
 *   useCloseLayer(() => { onClose(); return true; }, 200);
 *
 * The second argument is the component's CSS z-index, which doubles as
 * the dismissal priority.  Higher z-index = dismissed first.
 *
 * Returning `false` from the handler passes through to the next layer
 * (useful for focus-aware panels like the split-pane editor / terminal).
 * For layers opting into deferNavigation, the returned predicate indicates
 * whether this layer currently owns form shortcuts.
 */

import { useCallback, useEffect, useRef } from 'react';
import { useOverlayOwnerActive } from '@/context/OverlayOwnerActiveContext';
import { isTopmostNavigationGuard, registerCloseLayer } from '@/utils/closeLayer';

export function useCloseLayer(handler: () => boolean, zIndex: number, options?: { deferNavigation: boolean }): () => boolean {
    const deferNavigation = options?.deferNavigation ?? false;
    const ownerActive = useOverlayOwnerActive();
    const handlerRef = useRef(handler);
    useEffect(() => { handlerRef.current = handler; });

    const invoke = useCallback(() => handlerRef.current(), []);
    useEffect(() => {
        if (!ownerActive) return;
        return registerCloseLayer(invoke, zIndex, deferNavigation);
    }, [ownerActive, invoke, zIndex, deferNavigation]);

    // Check at keydown, including portals owned by another active surface.
    return useCallback(() => isTopmostNavigationGuard(invoke), [invoke]);
}
