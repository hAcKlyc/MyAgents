import { useEffect, useMemo, useState } from 'react';
import { getSessions, type SessionMetadata } from '@/api/sessionClient';
import { useOverlayOwnerActive } from '@/context/OverlayOwnerActiveContext';
import { deletedSessionKeys, subscribePassive } from '@/hooks/taskCenterStore';

const EMPTY: SessionMetadata[] = [];

/** A kept-mounted tab must revalidate links on return, even if the task
 * retains exactly the same historical IDs after a session was deleted. */
export function useTaskSessionLinks(ids: string[] | undefined, refreshKey: unknown) {
  const active = useOverlayOwnerActive();
  const idsKey = JSON.stringify(ids);
  const request = useMemo(() => active && idsKey !== '[]'
    ? { idsKey, refreshKey } : null, [active, idsKey, refreshKey]);
  const [result, setResult] = useState<{
    request: NonNullable<typeof request>;
    sessions: SessionMetadata[] | null;
  }>();

  useEffect(() => {
    if (!request) return;
    let cancelled = false;
    // Keep observed removals for this query. A later metadata refresh prunes
    // the store's tombstones, possibly before our original read resolves.
    const removed = new Set(deletedSessionKeys());
    let sessions: SessionMetadata[] = EMPTY;
    const unsubscribe = subscribePassive(() => {
      const count = removed.size;
      for (const id of deletedSessionKeys()) removed.add(id);
      if (removed.size === count || !sessions.some(s => removed.has(s.id))) return;
      sessions = sessions.filter(s => !removed.has(s.id));
      setResult({ request, sessions });
    });
    // Rows only need the displayed IDs. The drawer also resolves conversations
    // linked from comments, which may not be in the execution history.
    const pending = request.idsKey === undefined
      ? getSessions() : getSessions(undefined, JSON.parse(request.idsKey));
    void pending.then(data => {
      if (cancelled) return;
      sessions = data.filter(s => !removed.has(s.id));
      setResult({ request, sessions });
    }).catch(error => {
      if (cancelled) return;
      console.warn('[task-center] Failed to resolve linked conversations', error);
      setResult({ request, sessions: null });
    });
    return () => { cancelled = true; unsubscribe(); };
  }, [request]);

  const current = result?.request === request ? result : undefined;
  return { sessions: current?.sessions ?? EMPTY, failed: current?.sessions === null, loading: !!request && !current };
}
