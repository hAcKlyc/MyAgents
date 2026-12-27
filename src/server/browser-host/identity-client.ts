export interface BrowserIdentityState {
  cookies: Array<Record<string, unknown>>;
  origins: Array<Record<string, unknown>>;
}

export interface BrowserIdentitySnapshot {
  revision: number;
  state: BrowserIdentityState;
  recovery?: 'corrupt-current' | 'corrupt-legacy';
}

export interface BrowserIdentityCheckpointResult extends BrowserIdentitySnapshot {
  conflictCount: number;
}

function parseState(value: unknown): BrowserIdentityState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Browser Identity Store returned malformed state');
  }
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.cookies) || !Array.isArray(raw.origins)) {
    throw new Error('Browser Identity Store returned malformed state');
  }
  return {
    cookies: raw.cookies as Array<Record<string, unknown>>,
    origins: raw.origins as Array<Record<string, unknown>>,
  };
}

export interface BrowserWorkerIdentity {
  managementPort: number;
  workerId: string;
  token: string;
  assignmentId: string;
  diagnostic?: boolean;
}

/** The worker has only the authority of this allocation, never the CLI credential. */
export function workerIdentityClient(binding: BrowserWorkerIdentity) {
  const request = async (
    action: 'read' | 'checkpoint',
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ) => {
    const deadline = AbortSignal.timeout(1_500);
    const response = await fetch(
      `http://127.0.0.1:${binding.managementPort}/api/browser/identity/${action}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${binding.token}` },
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        body: JSON.stringify({ ...body, workerId: binding.workerId, assignmentId: binding.assignmentId }),
      },
    );
    if (!response.ok) throw new Error('BROWSER_IDENTITY_UNAVAILABLE');
    const result = (await response.json()) as Record<string, unknown>;
    if (
      result.ok !== true ||
      typeof result.revision !== 'number' ||
      !Number.isSafeInteger(result.revision) ||
      result.revision < 0
    )
      throw new Error('BROWSER_IDENTITY_INVALID');
    const recovery: BrowserIdentitySnapshot['recovery'] =
      result.recovery === 'corrupt-current' || result.recovery === 'corrupt-legacy'
        ? result.recovery
        : undefined;
    return {
      revision: result.revision,
      state: parseState(result.state),
      conflictCount: result.conflictCount,
      recovery,
    };
  };
  let partial = false;
  return {
    async readIdentity(signal?: AbortSignal): Promise<BrowserIdentitySnapshot> {
      if (binding.diagnostic) return { revision: 0, state: { cookies: [], origins: [] } };
      const { revision, state, recovery } = await request('read', {}, signal);
      partial = Boolean(recovery);
      return { revision, state, recovery };
    },
    async checkpointIdentity(
      productSessionId: string,
      base: BrowserIdentitySnapshot,
      observedBaseState: BrowserIdentityState,
      state: BrowserIdentityState,
      signal?: AbortSignal,
    ): Promise<BrowserIdentityCheckpointResult> {
      if (binding.diagnostic || JSON.stringify(observedBaseState.cookies) === JSON.stringify(state.cookies)) {
        return { ...base, conflictCount: partial ? 1 : 0 };
      }
      const result = await request(
        'checkpoint',
        {
          productSessionId,
          baseRevision: base.revision,
          baseState: base.state,
          observedBaseState,
          state,
        },
        signal,
      );
      if (
        typeof result.conflictCount !== 'number' ||
        !Number.isSafeInteger(result.conflictCount) ||
        result.conflictCount < 0
      )
        throw new Error('BROWSER_IDENTITY_INVALID');
      partial = result.conflictCount > 0;
      return { ...result, conflictCount: result.conflictCount };
    },
  };
}
