import type { TabBase } from '@/tab-workspace/contracts';

export interface LauncherTab extends TabBase<'launcher'> {
  /** Runtime-only projection of the selected workspace. */
  launcherWorkspacePath?: string | null;
  /** Only the untouched boot launcher can give its slot to a restored tab.
   * It may already have a workspace from automatic default selection. */
  replaceOnRestore?: boolean;
}
