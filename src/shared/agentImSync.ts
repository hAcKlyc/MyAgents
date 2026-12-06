export const AGENT_IM_SYNC_FIELDS = ['runtime', 'model', 'effort', 'mcp', 'plugins', 'official'] as const;
export type AgentImSyncField = typeof AGENT_IM_SYNC_FIELDS[number];

export interface AgentImSyncResult {
  total: number;
  replacements: number;
  channelIds: string[];
  includesPrimarySession: boolean;
  preview?: Record<string, unknown>;
  saved: number;
  deferred: number;
  runtimePending: number;
  replaced: number;
  failed: number;
  unreadableChannels: number;
}
