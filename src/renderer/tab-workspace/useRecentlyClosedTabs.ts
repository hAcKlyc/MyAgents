import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createNewTab, generateTabId, MAX_TABS, type Tab } from '@/types/tab';
import { restoreResourceIdentity } from '@/utils/tabPersistence';
import { builtinTabModules } from './builtinComposition';
import { hydrateRegisteredTab, serializeRegisteredTab } from './registry';

const UNDO_WINDOW = 5 * 60_000;

type Entry = { tab: Tab; index: number; expires: number };
type Layout = { tabs: Tab[]; activeTabId: string | null };
export type RecentPlanner = (current: readonly Tab[], validated: readonly Tab[]) =>
  { tabs: Tab[]; activeTabId: string } | null;

export function reopenKey(tab: Tab) {
  return restoreResourceIdentity(tab) ?? (tab.view === 'launcher' ? tab.id : tab.view);
}

// Project through the resource codecs so a reopen can never replay a first
// message, a navigation command, an old recording snapshot or a Sidecar owner.
function snapshot(tab: Tab): Tab | null {
  const projection = serializeRegisteredTab(builtinTabModules, tab);
  if (projection) {
    const saved = hydrateRegisteredTab<Tab, typeof builtinTabModules>(builtinTabModules, projection.value);
    if (saved) return saved;
  }
  if (tab.view === 'chat') return { ...createNewTab(), launcherWorkspacePath: tab.agentDir };
  if (tab.view === 'record') return null;
  if (tab.view === 'launcher' || tab.view === 'teamai') return tab;
  return { id: tab.id, title: tab.title, view: tab.view };
}

export function useRecentlyClosedTabs(tabs: readonly Tab[]) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [restoring, setRestoring] = useState(false);
  const inFlight = useRef(false);
  // While a manual history open is still acquiring its owner, suppress
  // the duplicate action but keep the original deadline in case it rolls back.
  const available = entries.filter(item => !tabs.some(tab => reopenKey(tab) === reopenKey(item.tab)));
  const latest = useRef(available);
  useLayoutEffect(() => { latest.current = available; }, [available]);

  const remember = useCallback((closed: Tab, index: number) => {
    const tab = snapshot(closed);
    if (!tab) return;
    const entry = { tab, index, expires: Date.now() + UNDO_WINDOW };
    setEntries(previous => [entry, ...previous.filter(item => reopenKey(item.tab) !== reopenKey(entry.tab))]);
  }, []);

  // A manual reopen consumes the old entry even if the user subsequently
  // navigates away in the same tab. Optimistic restores settle separately.
  useLayoutEffect(() => {
    if (!entries.length) return;
    const open = new Set(tabs.filter(tab =>
      tab.view !== 'chat' || tab.sidecarConfigDisposition !== 'pending').map(reopenKey));
    const remaining = entries.filter(item => !open.has(reopenKey(item.tab)));
    if (remaining.length !== entries.length) setEntries(remaining);
  }, [entries, tabs]);

  useEffect(() => {
    const oldest = entries.at(-1);
    if (!oldest) return;
    const expire = () => {
      // Eligibility is fixed at click time. Keep entry identities until the
      // pending validation settles, including when the window regains focus.
      if (inFlight.current) return;
      const now = Date.now();
      setEntries(current => current.filter(item => item.expires > now));
    };
    const timer = window.setTimeout(expire, Math.max(0, oldest.expires - Date.now()));
    window.addEventListener('focus', expire);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', expire);
    };
  }, [entries]);

  const reopen = useCallback(async (
    restore: (candidate: Layout, plan: RecentPlanner) => Promise<Layout | null>,
  ) => {
    if (inFlight.current) return;
    const now = Date.now();
    const attempts = new Map(latest.current.filter(item => item.expires > now)
      .map(item => [generateTabId(), item]));
    if (!attempts.size) return;
    inFlight.current = true;
    setRestoring(true);
    const candidates = Array.from(attempts, ([id, item]) => ({ ...item.tab, id }));
    const consumed = new Set<Entry>();
    try {
      const remaining = await restore({ tabs: candidates, activeTabId: candidates[0].id }, (current, validated) => {
        const merged = [...current];
        const open = new Set(current.map(reopenKey));
        let activeTabId: string | undefined;
        // Invert the actual detach sequence. Each index refers to the layout
        // just before that removal, including asynchronously approved closes.
        for (const tab of validated) {
          if (merged.length >= MAX_TABS) break;
          const item = attempts.get(tab.id);
          if (!item || !latest.current.includes(item) || open.has(reopenKey(tab))) continue;
          merged.splice(item.index, 0, tab);
          open.add(reopenKey(tab));
          activeTabId ??= tab.id;
        }
        return activeTabId ? { tabs: merged, activeTabId } : null;
      });
      const retry = new Set(remaining?.tabs.map(tab => tab.id));
      for (const [id, item] of attempts) {
        if (!retry.has(id)) consumed.add(item);
      }
    } finally {
      const finishedAt = Date.now();
      setEntries(current => current.filter(item => item.expires > finishedAt && !consumed.has(item)));
      inFlight.current = false;
      setRestoring(false);
    }
  }, []);

  return { remember, reopen, count: restoring ? 0 : available.length };
}
