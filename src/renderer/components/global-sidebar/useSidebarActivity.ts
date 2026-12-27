import { useEffect, useState } from 'react';
import { getSidebarSessionActivity, type SidebarSessionActivity } from '@/api/tauriClient';
import { isTauriEnvironment } from '@/utils/browserMock';
import { listenWithCleanup } from '@/utils/tauriListen';
import { shareEqualJson } from '../../../shared/shareEqualJson';

const EMPTY: SidebarSessionActivity[] = [];

/** Tabs have their own SSE. Observe work that can outlive them only while the tree is visible. */
export function useSidebarActivity(visible: boolean) {
  const [rows, setRows] = useState(EMPTY);
  useEffect(() => {
    if (!visible || !isTauriEnvironment()) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let busy = false;
    let pending = false;
    async function refresh() {
      clearTimeout(timer);
      if (signal.aborted) return;
      if (document.hidden) {
        setRows(EMPTY);
        return;
      }
      if (busy) { pending = true; return; }
      busy = true;
      do {
        pending = false;
        const snapshot = await getSidebarSessionActivity().catch(() => EMPTY);
        if (signal.aborted || document.hidden) break;
        if (!pending) {
          snapshot.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
          setRows(previous => shareEqualJson(previous, snapshot));
        }
      } while (pending);
      busy = false;
      if (!signal.aborted && !document.hidden) timer = setTimeout(refresh, 2000);
    }
    document.addEventListener('visibilitychange', refresh, { signal });
    for (const event of ['session:background-complete', 'task:session-appended', 'cron:execution-state-changed']) {
      void listenWithCleanup(event, refresh, signal);
    }
    void refresh();
    return () => {
      controller.abort();
      setRows(EMPTY);
      clearTimeout(timer);
    };
  }, [visible]);
  return visible ? rows : EMPTY;
}
