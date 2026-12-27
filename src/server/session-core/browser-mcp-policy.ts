import {
  hasBrowserSelectionConflict,
  isReservedBuiltinBrowserMcpId,
  MANAGED_BROWSER_MCP_ID,
  STANDARD_PLAYWRIGHT_MCP_ID,
} from '../../shared/browserTools';
import type { McpServerDefinition } from '../../shared/config-types';
import type { McpEffectiveServerSnapshot } from '../../shared/mcpEffectiveState';

/** Preserve intent outside projection. A conflict suppresses both presets. */
export function browserSafeServers(servers: readonly McpServerDefinition[]): McpServerDefinition[] {
  return hasBrowserSelectionConflict(servers.map(server => server.id))
    ? servers.filter(server => !isReservedBuiltinBrowserMcpId(server.id))
    : [...servers];
}

export function usesBrowserHost(servers: readonly McpServerDefinition[]): boolean {
  return browserSafeServers(servers).some(server =>
    server.id === MANAGED_BROWSER_MCP_ID && server.command === '__browser_host__');
}

/** Skip the browser in turn readiness only. Its own readiness is still observed. */
export function isBrowserPreset(server: McpServerDefinition): boolean {
  return server.id === MANAGED_BROWSER_MCP_ID && server.command === '__browser_host__'
    || server.id === STANDARD_PLAYWRIGHT_MCP_ID && server.isBuiltin === true && server.type === 'stdio';
}

// A cold browser-only startup wave may yield to the ordinary late-install path.
export const BROWSER_DISCOVERY_BUDGET_MS = 300;

/** A selected-set change is not evidence that a native client has released its old server. */
export function markRetiringBrowserServers(
  servers: McpEffectiveServerSnapshot[],
  selected: readonly string[] | null | undefined,
): McpEffectiveServerSnapshot[] {
  if (!selected) return servers;
  const conflict = hasBrowserSelectionConflict(selected);
  return servers.map(server => {
    if (!isReservedBuiltinBrowserMcpId(server.id)) return server;
    if (!conflict && selected.includes(server.id)) {
      if (server.errorCode !== 'MCP_DISABLE_PENDING') return server;
      const restored = { ...server, desired: true };
      delete restored.errorCode;
      return restored;
    }
    if (server.state === 'stopped' || server.state === 'disabled' || server.state === 'failed') return server;
    return { ...server, desired: false, errorCode: 'MCP_DISABLE_PENDING' };
  });
}
