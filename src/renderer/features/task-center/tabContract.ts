import type { TabBase } from '@/tab-workspace/contracts';
import type { PendingAppRoute } from '@/../shared/appRoute';

export interface TaskCenterSearchIntent {
  generation: number;
  autofocusSearch: true;
  consumed?: boolean;
}

export interface TaskCenterTab extends TabBase<'taskcenter'> {
  target?: ListTarget;
  filteredWorkspacePath?: string;
  searchIntent?: TaskCenterSearchIntent;
  routeIntent?: PendingAppRoute;
  currentSessionId?: string | null;
}

export interface ListTarget {
  id: string;
  generation: number;
}

export interface RecordsTab extends TabBase<'records'> {
  target?: ListTarget;
  currentSessionId?: string | null;
}
