import type { ChatTab, LauncherTab } from '@/types/tab';

/** A terminated Session leaves only the Tab identity. Reconstructing a
 * launcher drops all Chat-only state, including activity and unread flags. */
export function resetTabToLauncher(tab: ChatTab): LauncherTab {
  return {
    id: tab.id,
    view: 'launcher',
    title: 'New Tab',
  };
}
