export { projectProvidersForRuntime, isProviderModelCompatibleWithRuntime } from '../../shared/runtimeProviderProjection';

/** An interrupted v2 migration may leave a retired managed provider/model pair on Project. */
export function ordinaryProviderDefaults<T extends { providerId?: string | null }>(defaults?: T | null): T | undefined {
  return defaults?.providerId === 'codex-sub' ? undefined : defaults ?? undefined;
}
