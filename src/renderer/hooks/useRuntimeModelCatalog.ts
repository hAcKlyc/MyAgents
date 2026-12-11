import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/api/apiFetch';
import {
  parseRuntimeModelCatalogError,
  runtimeModelCatalogPath,
} from '@/utils/runtimeModelCatalog';
import type {
  RuntimeModelCatalogFailure,
  RuntimeModelCatalogResult,
  RuntimeModelInfo,
  RuntimeSource,
} from '../../shared/types/runtime';

type CatalogRuntime = 'codex' | 'antigravity' | 'claude-code';
interface CatalogState {
  revision: string;
  request: number;
  models: RuntimeModelInfo[];
  status: 'ready' | 'error';
  errorDetail: RuntimeModelCatalogFailure | null;
  degradedWarning: RuntimeModelCatalogFailure | null;
}

const EMPTY_CATALOG: RuntimeModelInfo[] = [];

/** CLI discovery for the Launcher and saved Agent defaults. Chat reads its own Session. */
export function useRuntimeModelCatalog(runtime: CatalogRuntime | undefined, enabled = true,
  source: RuntimeSource = 'system-cli', revision = '', { allowFallback = false } = {}) {
  const [catalogs, setCatalogs] = useState<Record<string, CatalogState>>({});
  const [request, setRequest] = useState(0);
  const forceRefreshRef = useRef(false);
  const retry = useCallback(() => {
    forceRefreshRef.current = true;
    setRequest(value => value + 1);
  }, []);
  const key = runtime ? runtime + '/' + source : '';
  useEffect(() => {
    if (!runtime || !enabled) return;
    const controller = new AbortController();
    const refresh = forceRefreshRef.current;
    forceRefreshRef.current = false;
    const path = runtimeModelCatalogPath(
      runtime,
      source,
      revision,
      { refresh, allowFallback },
    );
    void apiFetch(path, { signal: controller.signal })
      .then(async response => {
        if (!response.ok) {
          const payload = await response.json().catch(() => null);
          const failure = parseRuntimeModelCatalogError(payload);
          const err = new Error(failure.message || `HTTP ${response.status}`) as Error & {
            catalogFailure?: RuntimeModelCatalogFailure;
          };
          err.catalogFailure = failure;
          throw err;
        }
        const data: RuntimeModelCatalogResult = await response.json();
        const degradedWarning = data.degraded
          ? parseRuntimeModelCatalogError(data)
          : null;
        if (!controller.signal.aborted) setCatalogs(previous => ({
          ...previous,
          [key]: {
            revision,
            request,
            models: data.models,
            status: 'ready',
            errorDetail: null,
            degradedWarning,
          },
        }));
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const catalogFailure =
          err && typeof err === 'object' && 'catalogFailure' in err
            ? (err as { catalogFailure?: RuntimeModelCatalogFailure }).catalogFailure ?? null
            : null;
        setCatalogs(previous => ({
          ...previous,
          [key]: {
            revision,
            request,
            status: 'error',
            errorDetail: catalogFailure,
            degradedWarning: null,
            models: catalogFailure?.code === 'auth_required' || previous[key]?.degradedWarning
              ? EMPTY_CATALOG
              : previous[key]?.revision === revision ? previous[key].models : EMPTY_CATALOG,
          },
        }));
      });
    return () => controller.abort();
  }, [runtime, enabled, request, source, revision, key, allowFallback]);
  const catalog = catalogs[key]?.revision === revision ? catalogs[key] : undefined;
  const isError = catalog?.request === request && catalog.status === 'error';
  return {
    models: catalog?.models ?? EMPTY_CATALOG,
    loading: !!runtime && enabled && catalog?.request !== request,
    error: isError,
    errorDetail: isError ? catalog.errorDetail : null,
    degradedWarning: catalog?.degradedWarning ?? null,
    retry,
  };
}
