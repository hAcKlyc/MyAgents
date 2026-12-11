import type { RuntimeModelInfo, RuntimeSource, RuntimeType } from '../../shared/types/runtime';
import { elapsedMs, emitPerfTrace, nowMs } from '../utils/perf-trace';
import { isRuntimeModelQueryError } from './types';

interface InFlightModelQuery {
  controller: AbortController;
  promise: Promise<RuntimeModelInfo[]>;
  subscribers: number;
  settled: boolean;
}

const inFlightModelQueries = new Map<string, InFlightModelQuery>();
// The app-wide Antigravity discovery catalog is separate from each live ACP session.
const antigravityCatalogTtlMs = 60_000;
let antigravityCatalog: { scope: string; models: RuntimeModelInfo[]; expiresAt: number } | undefined;
let antigravityCatalogGeneration = 0;

function modelQueryKey(runtimeType: RuntimeType, runtimeSource?: RuntimeSource): string {
  return `${runtimeType}:${runtimeSource ?? 'system-cli'}`;
}

export async function queryRuntimeModelsSingleFlight(
  runtimeType: RuntimeType,
  queryer: (signal: AbortSignal) => Promise<RuntimeModelInfo[]>,
  runtimeSource?: RuntimeSource,
  signal?: AbortSignal,
  cacheScope?: string,
  options?: { forceRefresh?: boolean },
): Promise<RuntimeModelInfo[]> {
  if (runtimeType === 'builtin') return [];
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
    return antigravityCatalog.models;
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
    return subscribeToModelQuery(key, existing, signal);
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
  const entry: InFlightModelQuery = {
    controller,
    subscribers: 0,
    settled: false,
    promise: (async () => {
    try {
      const models = await queryer(controller.signal);
      controller.signal.throwIfAborted();
      if (cacheAntigravityCatalog && models.length > 0 && queryGeneration === antigravityCatalogGeneration) {
        antigravityCatalog = { scope, models, expiresAt: Date.now() + antigravityCatalogTtlMs };
      }
      emitPerfTrace({
        trace: 'runtime',
        phase: 'model_list_done',
        runtime: runtimeType,
        detail: { source: runtimeSource ?? 'system-cli' },
        durationMs: elapsedMs(start),
        count: models.length,
        status: 'ok',
      });
      return models;
    } catch (error) {
      if (
        runtimeType === 'antigravity' &&
        queryGeneration === antigravityCatalogGeneration &&
        isRuntimeModelQueryError(error) && error.errorCode === 'auth_required'
      ) {
        antigravityCatalog = undefined;
        antigravityCatalogGeneration += 1;
      }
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

function subscribeToModelQuery(
  key: string,
  entry: InFlightModelQuery,
  signal?: AbortSignal,
): Promise<RuntimeModelInfo[]> {
  entry.subscribers += 1;
  return new Promise<RuntimeModelInfo[]>((resolve, reject) => {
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
