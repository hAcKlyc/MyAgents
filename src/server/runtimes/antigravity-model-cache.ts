import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { RuntimeModelInfo } from '../../shared/types/runtime';
import { withFileLock } from '../utils/file-lock';
import { getHomeDirOrNull } from '../utils/platform';

const CACHE_FILE_VERSION = 1;
const CACHE_LOCK_TIMEOUT_MS = 2_000;
const CACHE_LOCK_STALE_MS = 15_000;
export const ANTIGRAVITY_MODEL_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_FUTURE_CLOCK_SKEW_MS = 60_000;
const MAX_CACHE_BYTES = 512 * 1024;

interface AntigravityModelCacheFile {
  version: typeof CACHE_FILE_VERSION;
  binaryFingerprint: string;
  updatedAt: number;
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
    return `${resolvedPath}|${info.size}|${Math.trunc(info.mtimeMs)}`;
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

function writeFileAtomicSynced(targetPath: string, content: string): void {
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, 'w', 0o600);
    writeSync(fd, content, 0, 'utf-8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, targetPath);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw error;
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
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size === 0 || info.size > MAX_CACHE_BYTES) return null;
    const raw = await readFile(path, 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const file = parsed as Partial<AntigravityModelCacheFile>;
    if (file.version !== CACHE_FILE_VERSION) return null;
    if (file.binaryFingerprint !== params.binaryFingerprint) return null;
    const now = params.now ?? Date.now();
    const ttlMs = params.ttlMs ?? ANTIGRAVITY_MODEL_CACHE_TTL_MS;
    if (
      typeof file.updatedAt !== 'number' ||
      !Number.isFinite(file.updatedAt) ||
      now - file.updatedAt > ttlMs ||
      file.updatedAt - now > MAX_FUTURE_CLOCK_SKEW_MS
    ) {
      return null;
    }
    if (!Array.isArray(file.models)) return null;
    const models = file.models
      .map(sanitizeCachedModel)
      .filter((item): item is RuntimeModelInfo => item !== null);
    return models.length > 0 ? models : null;
  } catch {
    return null;
  }
}

export async function writeAntigravityModelCache(params: {
  binaryFingerprint: string;
  models: readonly RuntimeModelInfo[];
  cachePath?: string;
  now?: number;
}): Promise<void> {
  const path = resolveAntigravityModelCachePath(params.cachePath);
  if (!path || !params.binaryFingerprint) return;
  const sanitized = params.models
    .map(sanitizeCachedModel)
    .filter((item): item is RuntimeModelInfo => item !== null);
  if (sanitized.length === 0) return;

  try {
    mkdirSync(dirname(path), { recursive: true });
    await withFileLock(
      {
        lockPath: `${path}.lock`,
        timeoutMs: CACHE_LOCK_TIMEOUT_MS,
        staleMs: CACHE_LOCK_STALE_MS,
      },
      async () => {
        const payload: AntigravityModelCacheFile = {
          version: CACHE_FILE_VERSION,
          binaryFingerprint: params.binaryFingerprint,
          updatedAt: params.now ?? Date.now(),
          models: sanitized,
        };
        writeFileAtomicSynced(path, JSON.stringify(payload, null, 2));
      },
    );
  } catch {
    // Best-effort cache write: never disrupt ACP session binding or live queries.
  }
}

export async function clearAntigravityModelCache(cachePath?: string): Promise<void> {
  const path = resolveAntigravityModelCachePath(cachePath);
  if (!path) return;
  try {
    mkdirSync(dirname(path), { recursive: true });
    await withFileLock(
      {
        lockPath: `${path}.lock`,
        timeoutMs: CACHE_LOCK_TIMEOUT_MS,
        staleMs: CACHE_LOCK_STALE_MS,
      },
      async () => {
        rmSync(path, { force: true });
      },
    );
  } catch {
    // Best-effort cache invalidation.
  }
}
