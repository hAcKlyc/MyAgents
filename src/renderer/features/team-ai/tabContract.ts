import type { TabBase } from '@/tab-workspace/contracts';
import type { TeamPeerFilter } from './model';

export interface TeamAiOpenRequest {
  projectId: string;
  filter?: TeamPeerFilter;
  /** Synchronous acknowledgement, so a full tab bar leaves Settings open. */
  opened?: boolean;
}

export type TeamAiTab = TabBase<'teamai'> & { projectId?: string; filter?: TeamPeerFilter };
