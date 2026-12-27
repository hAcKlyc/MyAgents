import { hasBrowserSelectionConflict, isReservedBuiltinBrowserMcpId } from '../../shared/browserTools';
import { getEnabledMcpServerIds, loadCurrentConfig } from './admin-config';

// A Session can outlive its last Tab. Cached definitions prove selection, not
// current global authorization. Never grant from the .bak recovery copy.
export function authorizedBrowserProjection<T extends { id: string }>(servers: T[]): T[] {
  if (!servers.some(server => isReservedBuiltinBrowserMcpId(server.id))) return servers;
  let enabled: readonly string[] = [];
  if (!hasBrowserSelectionConflict(servers.map(server => server.id))) {
    try {
      enabled = getEnabledMcpServerIds(loadCurrentConfig());
    } catch {
      // A missing or unreadable authority disables only the browser presets.
    }
  }
  return servers.filter(server => !isReservedBuiltinBrowserMcpId(server.id) || enabled.includes(server.id));
}
