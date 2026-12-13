/**
 * Close-Layer Registry — centralized Cmd+W dismissal stack.
 *
 * Overlays / panels call `register()` on mount and the returned cleanup on unmount.
 * `dismissTopmost()` walks the registry (highest zIndex first, LIFO within the same
 * zIndex) and invokes the first handler that returns `true`.
 *
 * Priority equals the component's CSS z-index — no separate priority enum.
 */

type CloseHandler = () => boolean;

interface Layer {
    id: number;
    handler: CloseHandler;
    zIndex: number;
    deferNavigation: boolean;
}

const layers: Layer[] = [];
let nextId = 0;

const navigationListeners = new Set<() => void>();

// Pending routes stay with their original owner. Closing a form (including
// a dirty confirmation) is always the user's decision, never the router's.
export function navigationDeferred(): boolean {
    return layers.some(layer => layer.deferNavigation);
}

export function subscribeNavigationGuard(listener: () => void): () => void {
    navigationListeners.add(listener);
    return () => { navigationListeners.delete(listener); };
}

/**
 * Register a closeable layer.
 * @param handler — return `true` if the layer was closed, `false` to pass through.
 * @param zIndex  — the component's CSS z-index (determines dismissal priority).
 * @returns unregister function (call on unmount).
 */
export function registerCloseLayer(handler: CloseHandler, zIndex: number, deferNavigation = false): () => void {
    const id = nextId++;
    layers.push({ id, handler, zIndex, deferNavigation });
    if (deferNavigation) navigationListeners.forEach(notify => notify());
    return () => {
        const idx = layers.findIndex(l => l.id === id);
        if (idx === -1) return;
        layers.splice(idx, 1);
        if (deferNavigation) navigationListeners.forEach(notify => notify());
    };
}

function dismissalOrder(): Layer[] {
    return layers.slice().sort((a, b) => b.zIndex - a.zIndex || b.id - a.id);
}

// Only active forms and confirmations opt in. Other close handlers can
// remain registered while hidden and must not be called to probe visibility.
export function isTopmostNavigationGuard(handler: CloseHandler): boolean {
    return dismissalOrder().find(layer => layer.deferNavigation)?.handler === handler;
}

/**
 * Dismiss the topmost closeable layer.
 * @returns `true` if a layer handled the close, `false` if nothing to close.
 */
export function dismissTopmost(): boolean {
    for (const layer of dismissalOrder()) {
        try { if (layer.handler()) return true; }
        catch (e) { console.warn('[closeLayer] handler error:', e); }
    }
    return false;
}

/**
 * Check whether any overlay layer (zIndex > 0) is currently registered.
 * Used by BrowserPanel to detect overlays and hide the native Webview.
 */
export function hasOverlayLayer(): boolean {
    return layers.some(l => l.zIndex > 0);
}
