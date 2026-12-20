import { createContext, useCallback, useContext, useLayoutEffect, useRef } from 'react';

import type { Tab } from '@/types/tab';

export type BulkCloseScope = 'others' | 'right';

export function bulkCloseTargets(tabs: readonly Tab[], targetId: string, scope: BulkCloseScope) {
  const index = tabs.findIndex(tab => tab.id === targetId);
  if (index < 0) return [];
  return scope === 'right' ? tabs.slice(index + 1) : tabs.filter(tab => tab.id !== targetId);
}

// Keep draft contents with their editor. App checks only live blockers, including
// those inside portals and in inactive tabs, before and after async admission.
type Blocker = () => boolean;
export type RegisterBulkCloseBlocker = (id: string, blocked: Blocker) => () => void;
export const BulkCloseContext = createContext<((blocked: Blocker) => () => void) | null>(null);

export function useBlockBulkClose(blocked: boolean | Blocker) {
  const register = useContext(BulkCloseContext);
  useLayoutEffect(() => {
    if (register && blocked) return register(typeof blocked === 'function' ? blocked : () => true);
  }, [blocked, register]);
}

export function useBulkCloseGuards() {
  const blockers = useRef(new Map<string, Set<Blocker>>());
  const register = useCallback<RegisterBulkCloseBlocker>((id, blocked) => {
    const group = blockers.current.get(id) ?? new Set<Blocker>();
    group.add(blocked);
    blockers.current.set(id, group);
    return () => {
      group.delete(blocked);
      if (!group.size) blockers.current.delete(id);
    };
  }, []);
  const canClose = useCallback((tab: Tab) => {
    if (tab.view === 'chat' && tab.initialMessage) return false;
    if (tab.view === 'record' && tab.recordingStatus &&
        ['preparing', 'recording', 'paused', 'stopping', 'finalizing'].includes(tab.recordingStatus)) return false;
    for (const blocked of blockers.current.get(tab.id) ?? []) {
      if (blocked()) return false;
    }
    return true;
  }, []);
  return { register, canClose };
}
