import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/api/apiFetch';
import { runtimeModelCatalogPath } from '@/utils/runtimeModelCatalog';
import type { RuntimeModelInfo, RuntimeSource } from '../../shared/types/runtime';

type CatalogRuntime = 'codex' | 'antigravity' | 'claude-code';
interface CatalogState {
  revision: string;
  request: number;
  models: RuntimeModelInfo[];
  status: 'ready' | 'error';
}

const EMPTY_CATALOG: RuntimeModelInfo[] = [];

/** CLI discovery for the Launcher and saved Agent defaults. Chat reads its own Session. */
export function useRuntimeModelCatalog(runtime: CatalogRuntime | undefined, enabled = true,
  source: RuntimeSource = 'system-cli', revision = '') {
  const [catalogs, setCatalogs] = useState<Record<string, CatalogState>>({});
  const [request, setRequest] = useState(0);
  const retry = useCallback(() => setRequest(value => value + 1), []);
  const key = runtime ? runtime + '/' + source : '';
  useEffect(() => {
    if (!runtime || !enabled) return;
    const controller = new AbortController();
    void apiFetch(runtimeModelCatalogPath(runtime, source, revision), { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data: { models: RuntimeModelInfo[] } = await response.json();
        if (!controller.signal.aborted) setCatalogs(previous => ({
          ...previous, [key]: { revision, request, models: data.models, status: 'ready' },
        }));
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setCatalogs(previous => ({
          ...previous,
          [key]: { revision, request, status: 'error',
            models: previous[key]?.revision === revision ? previous[key].models : EMPTY_CATALOG },
        }));
      });
    return () => controller.abort();
  }, [runtime, enabled, request, source, revision, key]);
  const catalog = catalogs[key]?.revision === revision ? catalogs[key] : undefined;
  return {
    models: catalog?.models ?? EMPTY_CATALOG,
    loading: !!runtime && enabled && catalog?.request !== request,
    error: catalog?.request === request && catalog.status === 'error',
    retry,
  };
}
