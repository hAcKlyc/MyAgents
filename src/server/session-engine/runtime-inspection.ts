import type { RuntimeSource, RuntimeType } from '../../shared/types/runtime';
import { isManagedCodexRuntimeInstalled } from '../runtimes/codex-command-context';
import { getExternalRuntime, isRuntimeSupported } from '../runtimes/factory';
export { queryRuntimeModels } from '../runtimes/external-session';

/** Ask the Session owner first; an installation-only probe never starts a Session. */
export async function inspectRuntime(runtime: RuntimeType) {
  const { getSessionEngine } = await import('./selector');
  const active = await getSessionEngine().inspectRuntime?.(runtime);
  if (active) return active;
  if (runtime === 'builtin') return null;
  return await (await getExternalRuntime(runtime)).inspectRuntime?.() ?? null;
}

/** Probe the exact selected installation without creating a session. */
export async function detectRuntimeInstallation(runtime: RuntimeType, source?: RuntimeSource): Promise<boolean> {
  if (runtime === 'builtin') return true;
  if (runtime === 'codex' && source === 'managed-provider') return isManagedCodexRuntimeInstalled();
  return isRuntimeSupported(runtime) && (await (await getExternalRuntime(runtime)).detect({ includeVersion: false })).installed;
}
