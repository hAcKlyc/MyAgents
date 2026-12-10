import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearAntigravityModelCache,
  computeAntigravityBinaryFingerprint,
  readAntigravityModelCache,
  resolveAntigravityModelCachePath,
  writeAntigravityModelCache,
} from './antigravity-model-cache';

describe('antigravity-model-cache', () => {
  let tempDir: string | undefined;

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it('does not touch user home cache by default during vitest runs', () => {
    expect(resolveAntigravityModelCachePath()).toBeNull();
    expect(resolveAntigravityModelCachePath('/tmp/custom-cache.json')).toBe('/tmp/custom-cache.json');
  });

  it('persists session-neutral models keyed by binary fingerprint and invalidates on mismatch, expiry, or clear', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'myagents-agy-cache-'));
    const cachePath = join(tempDir, 'cache', 'antigravity-acp-models.json');
    const binaryPath = join(tempDir, 'agy');
    await writeFile(binaryPath, '#!/bin/sh\necho v1\n');
    const fingerprint = await computeAntigravityBinaryFingerprint(binaryPath);
    expect(fingerprint).toBeTruthy();

    await writeAntigravityModelCache({
      binaryFingerprint: fingerprint!,
      cachePath,
      now: 1_000,
      models: [
        {
          value: 'gemini-4-neon',
          displayName: 'Gemini 4 Neon',
          isDefault: true,
          isCurrent: true,
          currentReasoningEffort: 'high',
          defaultReasoningEffort: 'high',
          supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'High' }],
        },
      ],
    });

    const cached = await readAntigravityModelCache({
      binaryFingerprint: fingerprint!,
      cachePath,
      now: 2_000,
    });
    expect(cached).toEqual([
      {
        value: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon',
        isDefault: true,
        defaultReasoningEffort: 'high',
        supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'High' }],
      },
    ]);

    // Mismatched fingerprint (e.g. upgraded binary) misses cache.
    await writeFile(binaryPath, '#!/bin/sh\necho v2-longer-binary\n');
    const updatedFingerprint = await computeAntigravityBinaryFingerprint(binaryPath);
    expect(updatedFingerprint).not.toBe(fingerprint);
    expect(
      await readAntigravityModelCache({
        binaryFingerprint: updatedFingerprint!,
        cachePath,
        now: 2_000,
      }),
    ).toBeNull();

    // Expired TTL misses cache.
    expect(
      await readAntigravityModelCache({
        binaryFingerprint: fingerprint!,
        cachePath,
        now: 100_000,
        ttlMs: 10_000,
      }),
    ).toBeNull();

    // Explicit clear removes cache.
    await clearAntigravityModelCache(cachePath);
    expect(
      await readAntigravityModelCache({
        binaryFingerprint: fingerprint!,
        cachePath,
        now: 2_000,
      }),
    ).toBeNull();
  });

  it('ignores corrupted cache JSON without throwing', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'myagents-agy-cache-corrupt-'));
    const cachePath = join(tempDir, 'antigravity-acp-models.json');
    await writeFile(cachePath, '{not-valid-json');
    expect(
      await readAntigravityModelCache({
        binaryFingerprint: '/bin/agy|10|100',
        cachePath,
      }),
    ).toBeNull();
  });

  it('serializes concurrent writes cleanly via withFileLock without corruption', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'myagents-agy-cache-concurrent-'));
    const cachePath = join(tempDir, 'cache', 'antigravity-acp-models.json');
    const binaryPath = join(tempDir, 'agy');
    await writeFile(binaryPath, '#!/bin/sh\necho concurrent\n');
    const fingerprint = (await computeAntigravityBinaryFingerprint(binaryPath))!;

    const writers = Array.from({ length: 6 }, (_, index) =>
      writeAntigravityModelCache({
        binaryFingerprint: fingerprint,
        cachePath,
        now: 10_000 + index,
        models: [
          { value: `model-${index}`, displayName: `Model ${index}`, isDefault: true },
        ],
      }),
    );

    await expect(Promise.all(writers)).resolves.toHaveLength(6);
    const cached = await readAntigravityModelCache({
      binaryFingerprint: fingerprint,
      cachePath,
      now: 11_000,
    });
    expect(cached).toHaveLength(1);
    expect(cached?.[0]?.value).toMatch(/^model-[0-5]$/);
  });
});
