import type { RuntimeSource, RuntimeType } from '../../shared/types/runtime';
import { elapsedMs, emitPerfTrace, nowMs } from '../utils/perf-trace';

interface InFlightModelQuery<T = unknown> {
  controller: AbortController;
  promise: Promise<T>;
  subscribers: number;
  settled: boolean;
}

const inFlightModelQueries = new Map<string, InFlightModelQuery<unknown>>();
// The app-wide Antigravity discovery catalog is separate from each live ACP session.
const antigravityCatalogTtlMs = 60_000;
let antigravityCatalog: { scope: string; value: unknown; expiresAt: number } | undefined;
let antigravityCatalogGeneration = 0;

function modelQueryKey(runtimeType: RuntimeType, runtimeSource?: RuntimeSource): string {
  return `${runtimeType}:${runtimeSource ?? 'system-cli'}`;
}

function modelCountOf(result: unknown): number {
  if (Array.isArray(result)) return result.length;
  if (result && typeof result === 'object' && Array.isArray((result as { models?: unknown }).models)) {
    return (result as { models: unknown[] }).models.length;
  }
  return 0;
}

export async function queryRuntimeModelsSingleFlight<T = unknown[]>(
  runtimeType: RuntimeType,
  queryer: (signal: AbortSignal) => Promise<T>,
  runtimeSource?: RuntimeSource,
  signal?: AbortSignal,
  cacheScope?: string,
  options?: { forceRefresh?: boolean },
): Promise<T> {
  if (runtimeType === 'builtin') return [] as unknown as T;
  if (signal?.aborted) throw signal.reason ?? new Error('Runtime model query aborted');

  const scope = cacheScope ?? (process.env.MYAGENTS_SIDECAR_ROLE === 'global' ? 'global' : undefined);
  const cacheAntigravityCatalog = runtimeType === 'antigravity' && scope !== undefined;
  const key = JSON.stringify([modelQueryKey(runtimeType, runtimeSource), scope]);
  if (options?.forceRefresh) {
    if (cacheAntigravityCatalog) {
      antigravityCatalogGeneration += 1;
      if (antigravityCatalog?.scope === scope) {
        antigravityCatalog = undefined;
      }
    }
    // Detach any pre-existing in-flight query so an explicit retry truly probes
    // fresh CLI state instead of joining a stale attempt; existing subscribers
    // on the detached entry still settle normally.
    inFlightModelQueries.delete(key);
  }
  if (
    !options?.forceRefresh &&
    cacheAntigravityCatalog &&
    antigravityCatalog?.scope === scope &&
    Date.now() < antigravityCatalog.expiresAt
  ) {
    emitPerfTrace({ trace: 'runtime', phase: 'model_list_cache_hit', runtime: runtimeType, status: 'ok' });
    return antigravityCatalog.value as T;
  }

  const existing = inFlightModelQueries.get(key);
  if (existing) {
    emitPerfTrace({
      trace: 'runtime',
      phase: 'model_list_join',
      runtime: runtimeType,
      detail: { source: runtimeSource ?? 'system-cli' },
      status: 'ok',
    });
    return subscribeToModelQuery(key, existing, signal) as Promise<T>;
  }

  const start = nowMs();
  emitPerfTrace({
    trace: 'runtime',
    phase: 'model_list_start',
    runtime: runtimeType,
    detail: { source: runtimeSource ?? 'system-cli' },
  });

  const queryGeneration = antigravityCatalogGeneration;
  const controller = new AbortController();
  const entry: InFlightModelQuery<T> = {
    controller,
    subscribers: 0,
    settled: false,
    promise: (async () => {
    try {
      const result = await queryer(controller.signal);
      controller.signal.throwIfAborted();
      const count = modelCountOf(result);
      if (cacheAntigravityCatalog && count > 0 && queryGeneration === antigravityCatalogGeneration) {
        antigravityCatalog = { scope, value: result, expiresAt: Date.now() + antigravityCatalogTtlMs };
      }
      emitPerfTrace({
        trace: 'runtime',
        phase: 'model_list_done',
        runtime: runtimeType,
        detail: { source: runtimeSource ?? 'system-cli' },
        durationMs: elapsedMs(start),
        count,
        status: 'ok',
      });
      return result;
    } catch (error) {
      emitPerfTrace({
        trace: 'runtime',
        phase: 'model_list_done',
        runtime: runtimeType,
        detail: { source: runtimeSource ?? 'system-cli' },
        durationMs: elapsedMs(start),
        status: 'error',
      });
      throw error;
    }
    })(),
  };

  inFlightModelQueries.set(key, entry);
  void entry.promise.then(
    () => {
      entry.settled = true;
      if (inFlightModelQueries.get(key) === entry) inFlightModelQueries.delete(key);
    },
    () => {
      entry.settled = true;
      if (inFlightModelQueries.get(key) === entry) inFlightModelQueries.delete(key);
    },
  );
  return subscribeToModelQuery(key, entry, signal);
}

function subscribeToModelQuery<T>(
  key: string,
  entry: InFlightModelQuery<T>,
  signal?: AbortSignal,
): Promise<T> {
  entry.subscribers += 1;
  return new Promise<T>((resolve, reject) => {
    let active = true;
    const release = (): void => {
      if (!active) return;
      active = false;
      entry.subscribers -= 1;
      if (entry.subscribers === 0 && !entry.settled && !entry.controller.signal.aborted) {
        if (inFlightModelQueries.get(key) === entry) inFlightModelQueries.delete(key);
        entry.controller.abort(new Error('Runtime model query cancelled by all subscribers'));
      }
    };
    const onAbort = (): void => {
      release();
      reject(signal?.reason ?? new Error('Runtime model query aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    void entry.promise.then(
      value => {
        if (!active) return;
        signal?.removeEventListener('abort', onAbort);
        release();
        resolve(value);
      },
      error => {
        if (!active) return;
        signal?.removeEventListener('abort', onAbort);
        release();
        reject(error);
      },
    );
  });
}

export function __resetRuntimeModelSingleFlightForTest(): void {
  for (const entry of inFlightModelQueries.values()) {
    entry.controller.abort(new Error('Runtime model query state reset'));
  }
  inFlightModelQueries.clear();
  antigravityCatalog = undefined;
  antigravityCatalogGeneration = 0;
}
