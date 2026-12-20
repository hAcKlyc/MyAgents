import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getSessionGeneration, isTauri } from '@/api/tauriClient';
import type { ChatTab } from './tabContract';
import { CHAT_TAB_HIBERNATION_IDLE_MS, isPendingSessionId } from '../../../shared/constants';
import type { Tab } from '@/types/tab';

type ParkState = NonNullable<ChatTab['parking']>;
type Target = ChatTab & { sessionId: string };
interface Inputs {
  tabs: readonly Tab[];
  activeId: string;
  rendererId: string | null;
  focusRevision: { current: number };
  getTabs: () => readonly Tab[];
  transitioning: (tab: Target) => boolean;
  setParking: (tab: Target, state?: ParkState) => void;
  ensure: (tabId: string, sessionId: string, dir: string) => Promise<boolean>;
}

export function useChatTabHibernation(input: Inputs) {
  const latest = useRef(input);
  useLayoutEffect(() => { latest.current = input; });
  const idle = useRef(new Map<string, { sid: string; since: number; lastAttempt: number }>());
  useEffect(() => {
    const seen = new Set<string>();
    for (const tab of input.tabs) {
      if (tab.view !== 'chat' || !tab.sessionId || isPendingSessionId(tab.sessionId)
        || tab.id === input.activeId || tab.isGenerating || !tab.idleForParking
        || tab.sidecarConfigDisposition === 'pending') continue;
      seen.add(tab.id);
      if (idle.current.get(tab.id)?.sid !== tab.sessionId) {
        idle.current.set(tab.id, { sid: tab.sessionId, since: Date.now(), lastAttempt: 0 });
      }
    }
    for (const id of idle.current.keys()) if (!seen.has(id)) idle.current.delete(id);
  }, [input.tabs, input.activeId]);

  const wake = useCallback(async (tabId: string) => {
    const { getTabs, setParking, ensure } = latest.current;
    const tab = getTabs().find(t => t.id === tabId);
    if (tab?.view !== 'chat' || !tab.sessionId) return false;
    if (tab.parking?.phase !== 'parked') return !tab.parking || tab.parking.ownerReady === true;
    const target = { ...tab, sessionId: tab.sessionId };
    setParking(target, { phase: 'waking' });
    const ok = await ensure(tab.id, target.sessionId, target.agentDir);
    setParking(target, ok ? { phase: 'waking', ownerReady: true } : { phase: 'parked', failed: true });
    return ok;
  }, []);
  useEffect(() => {
    const tab = input.tabs.find(t => t.id === input.activeId);
    if (tab?.view === 'chat' && tab.parking?.phase === 'parked' && !tab.parking.failed) void wake(tab.id);
  }, [input.tabs, input.activeId, wake]);

  useEffect(() => {
    if (!isTauri()) return;
    let stopped = false;
    let checking = false;
    const tick = async () => {
      if (checking) return;
      checking = true;
      try {
        const { getTabs, rendererId, focusRevision, transitioning, setParking } = latest.current;
        if (!rendererId) return;
        const candidate = Array.from(idle.current.entries())
          .filter(([, item]) => Date.now() - item.since >= CHAT_TAB_HIBERNATION_IDLE_MS)
          .sort(([, a], [, b]) => a.lastAttempt - b.lastAttempt)
          .find(([id]) => {
            const tab = getTabs().find(t => t.id === id);
            return tab?.view === 'chat' && !!tab.sessionId && !tab.parking
              && !transitioning({ ...tab, sessionId: tab.sessionId });
          });
        if (!candidate) return;
        const [id, clock] = candidate;
        clock.lastAttempt = Date.now();
        const revision = focusRevision.current;
        const generation = await getSessionGeneration(clock.sid);
        const tab = getTabs().find(t => t.id === id);
        if (stopped || generation === null || revision !== focusRevision.current || idle.current.get(id) !== clock
          || tab?.view !== 'chat' || tab.sessionId !== clock.sid || tab.parking || !tab.idleForParking) return;
        const target = { ...tab, sessionId: clock.sid };
        if (transitioning(target)) return;
        setParking(target, { phase: 'parking' });
        try {
          const result = await invoke<'parked' | 'declined' | 'busy' | { idleSince: number }>('cmd_hibernate_tab_sidecar', {
            rendererId, sessionId: target.sessionId, tabId: id, expectedGeneration: generation, focusRevision: revision,
          });
          if (result === 'busy') clock.since = Date.now();
          else if (typeof result === 'object') clock.since = Math.max(clock.since, result.idleSince);
          if (!stopped) setParking(target, result === 'parked' ? { phase: 'parked' } : undefined);
        } catch {
          // A lost acknowledgement may follow a successful retirement. Rejoin
          // only the original generation, otherwise let focus ensure the owner.
          const current = await getSessionGeneration(target.sessionId);
          if (!stopped) setParking(target, current === generation ? undefined : { phase: 'parked' });
        }
      } finally { checking = false; }
    };
    const timer = window.setInterval(() => { void tick(); }, 30_000);
    return () => { stopped = true; window.clearInterval(timer); };
  }, []);
  return wake;
}
