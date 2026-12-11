import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { RuntimeModelInfo } from '../../shared/types/runtime';
import { withFileLock } from '../utils/file-lock';
import { getHomeDirOrNull } from '../utils/platform';

const CACHE_FILE_VERSION = 2;
const CACHE_LOCK_TIMEOUT_MS = 2_000;
const CACHE_LOCK_STALE_MS = 15_000;
export const ANTIGRAVITY_MODEL_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_FUTURE_CLOCK_SKEW_MS = 60_000;
const MAX_CACHE_BYTES = 512 * 1024;

interface AntigravityModelCacheFile {
  version: typeof CACHE_FILE_VERSION;
  binaryFingerprint: string | null;
  observedAt: number;
  models: RuntimeModelInfo[];
}

export function resolveAntigravityModelCachePath(explicitPath?: string): string | null {
  if (explicitPath) return explicitPath;
  if (process.env.VITEST === 'true' || process.env.NODE_ENV === 'test') return null;
  const home = getHomeDirOrNull();
  if (!home) return null;
  return resolve(home, '.myagents', 'cache', 'antigravity-acp-models.json');
}

export async function computeAntigravityBinaryFingerprint(
  executablePath: string,
): Promise<string | null> {
  if (!executablePath) return null;
  try {
    const resolvedPath = await realpath(executablePath).catch(() => executablePath);
    const info = await stat(resolvedPath);
    if (!info.isFile()) return null;
    return `${resolvedPath}|${info.size}|${info.mtimeMs}`;
  } catch {
    return null;
  }
}

function sanitizeCachedModel(raw: unknown): RuntimeModelInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const value = typeof record.value === 'string' ? record.value.trim() : '';
  const displayName = typeof record.displayName === 'string' ? record.displayName.trim() : '';
  if (!value || !displayName) return null;

  const model: RuntimeModelInfo = { value, displayName };
  if (typeof record.description === 'string' && record.description.trim()) {
    model.description = record.description;
  }
  if (record.isDefault === true) {
    model.isDefault = true;
  }
  if (Array.isArray(record.supportedReasoningEfforts)) {
    const efforts = record.supportedReasoningEfforts
      .map((entry): { reasoningEffort: string; description?: string } | null => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
        const item = entry as Record<string, unknown>;
        const reasoningEffort = typeof item.reasoningEffort === 'string'
          ? item.reasoningEffort.trim()
          : '';
        if (!reasoningEffort) return null;
        return {
          reasoningEffort,
          ...(typeof item.description === 'string' && item.description.trim()
            ? { description: item.description.trim() }
            : {}),
        };
      })
      .filter((entry): entry is { reasoningEffort: string; description?: string } => entry !== null);
    if (efforts.length > 0) {
      model.supportedReasoningEfforts = efforts;
    }
  }
  if (typeof record.defaultReasoningEffort === 'string' && record.defaultReasoningEffort.trim()) {
    model.defaultReasoningEffort = record.defaultReasoningEffort.trim();
  }
  return model;
}

async function readCacheFile(path: string): Promise<AntigravityModelCacheFile | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size === 0 || info.size > MAX_CACHE_BYTES) return null;
    const file = JSON.parse(await readFile(path, 'utf-8')) as Partial<AntigravityModelCacheFile> | null;
    if (file?.version !== CACHE_FILE_VERSION || !Array.isArray(file.models)) return null;
    if (typeof file.observedAt !== 'number' || !Number.isFinite(file.observedAt)) return null;
    return file as AntigravityModelCacheFile;
  } catch {
    return null;
  }
}

export async function readAntigravityModelCache(params: {
  binaryFingerprint: string;
  cachePath?: string;
  now?: number;
  ttlMs?: number;
}): Promise<RuntimeModelInfo[] | null> {
  const path = resolveAntigravityModelCachePath(params.cachePath);
  if (!path || !params.binaryFingerprint) return null;
  const file = await readCacheFile(path);
  if (file?.binaryFingerprint !== params.binaryFingerprint) return null;
  const age = (params.now ?? Date.now()) - file.observedAt;
  if (age > (params.ttlMs ?? ANTIGRAVITY_MODEL_CACHE_TTL_MS) || age < -MAX_FUTURE_CLOCK_SKEW_MS) return null;
  const models = file.models
    .map(sanitizeCachedModel)
    .filter((model): model is RuntimeModelInfo => model !== null);
  return models.length > 0 ? models : null;
}

export async function writeAntigravityModelCache(params: {
  binaryFingerprint: string;
  models: readonly RuntimeModelInfo[];
  observedAt: number;
  cachePath?: string;
}): Promise<void> {
  const models = params.models
    .map(sanitizeCachedModel)
    .filter((model): model is RuntimeModelInfo => model !== null);
  if (!params.binaryFingerprint || models.length === 0) return;
  await storeObservation(params.cachePath, {
    version: CACHE_FILE_VERSION,
    binaryFingerprint: params.binaryFingerprint,
    observedAt: params.observedAt,
    models,
  });
}

export async function invalidateAntigravityModelCache(
  observedAt: number,
  cachePath?: string,
): Promise<void> {
  // Keep the observation in the same file so an earlier query in another
  // Sidecar cannot restore models after this authentication failure.
  await storeObservation(cachePath, {
    version: CACHE_FILE_VERSION,
    binaryFingerprint: null,
    observedAt,
    models: [],
  });
}

async function storeObservation(cachePath: string | undefined, next: AntigravityModelCacheFile): Promise<void> {
  const path = resolveAntigravityModelCachePath(cachePath);
  if (!path) return;
  try {
    await mkdir(dirname(path), { recursive: true });
    await withFileLock(
      { lockPath: `${path}.lock`, timeoutMs: CACHE_LOCK_TIMEOUT_MS, staleMs: CACHE_LOCK_STALE_MS },
      async () => {
        const previous = await readCacheFile(path);
        if (previous && previous.observedAt - Date.now() <= MAX_FUTURE_CLOCK_SKEW_MS) {
          if (previous.observedAt > next.observedAt) return;
          if (previous.observedAt === next.observedAt && previous.binaryFingerprint === null) return;
        }
        const tmp = `${path}.${randomUUID()}.tmp`;
        try {
          await writeFile(tmp, JSON.stringify(next), { mode: 0o600, flush: true });
          await rename(tmp, path);
        } catch (error) {
          await rm(tmp, { force: true }).catch(() => undefined);
          throw error;
        }
      },
    );
  } catch {
    // A model catalog is disposable. Its IO cannot fail a live query or session.
  }
}
