import type { DispatchGuard } from '../session-core/turn-queue';

/** Recheck live activity after authority lookup and immediately before promotion. */
export function createMemoryUpdateDispatchGuard(
  authority: DispatchGuard,
  hasRecentActivity: () => boolean,
  onDeferred: () => void,
): DispatchGuard {
  const check = async (authorize: DispatchGuard): ReturnType<DispatchGuard> => {
    const authorized = await authorize();
    if (!authorized.accepted) return authorized;
    if (hasRecentActivity()) {
      onDeferred();
      return { accepted: false, code: 'session_busy', error: 'Session recently active' };
    }
    return authorized;
  };
  const guard: DispatchGuard = () => check(authority);
  const late = authority.recheckBeforeAdmission;
  if (late) guard.recheckBeforeAdmission = () => check(late);
  guard.cancel = () => authority.cancel?.();
  return guard;
}
