export const MCP_PREWARM_GRACE_MS = 10_000;
/** One final bounded truth read when dispatch observation starts after grace. */
export const MCP_STATUS_SNAPSHOT_TIMEOUT_MS = 1_000;

export type McpConnectionStatus =
  | 'connected'
  | 'failed'
  | 'needs-auth'
  | 'pending'
  | 'disabled';

export type McpServerStatusSnapshot = {
  name: string;
  status: McpConnectionStatus;
  error?: string;
};

export type McpPrewarmServerDetail = {
  id: string;
  status?: McpConnectionStatus;
  error?: string;
};

export type McpPrewarmClassification =
  | { state: 'ready' }
  | {
    state: 'pending';
    pendingServers: McpPrewarmServerDetail[];
    degradedServers: McpPrewarmServerDetail[];
  }
  | { state: 'degraded'; servers: McpPrewarmServerDetail[] };

export type McpPrewarmOutcome =
  | {
    state: 'ready';
    elapsedMs: number;
  }
  | {
    state: 'degraded';
    reason: 'terminal_status' | 'timeout' | 'status_read_failed';
    servers: McpPrewarmServerDetail[];
    elapsedMs: number;
  }
  | {
    state: 'owner_replaced';
    servers: McpPrewarmServerDetail[];
    elapsedMs: number;
  };

/**
 * Classify only the MCP ids installed by the current MyAgents-owned map.
 * Terminal failures are degraded, never a turn rejection. If any server is
 * still pending, it alone may consume the remaining absolute grace budget.
 */
export function classifyMcpPrewarmStatuses(
  requiredServerIds: readonly string[],
  statuses: readonly McpServerStatusSnapshot[],
): McpPrewarmClassification {
  if (requiredServerIds.length === 0) return { state: 'ready' };

  const byName = new Map(statuses.map(status => [status.name, status]));
  const pendingServers: McpPrewarmServerDetail[] = [];
  const degradedServers: McpPrewarmServerDetail[] = [];

  for (const id of requiredServerIds) {
    const status = byName.get(id);
    if (status?.status === 'connected') continue;
    const detail: McpPrewarmServerDetail = {
      id,
      ...(status ? { status: status.status } : {}),
      ...(status?.error ? { error: status.error } : {}),
    };
    // A newly installed server may not be present in the first SDK status
    // snapshot yet. Treat absence as startup-in-progress until the absolute
    // grace expires; only explicit terminal statuses may release early.
    if (!status || status.status === 'pending') pendingServers.push(detail);
    else degradedServers.push(detail);
  }

  if (pendingServers.length > 0) {
    return { state: 'pending', pendingServers, degradedServers };
  }
  if (degradedServers.length > 0) {
    return { state: 'degraded', servers: degradedServers };
  }
  return { state: 'ready' };
}

export function formatMcpPrewarmServers(servers: readonly McpPrewarmServerDetail[]): string {
  return servers.map(server => {
    const status = server.status ? `(${server.status})` : '(missing)';
    const error = server.error ? `:${server.error}` : '';
    return `${server.id}${status}${error}`;
  }).join(',') || '(none)';
}
