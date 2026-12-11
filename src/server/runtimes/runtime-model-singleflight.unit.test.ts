import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeModelInfo } from '../../shared/types/runtime';
import { RuntimeModelQueryError } from './types';

import {
  __resetRuntimeModelSingleFlightForTest,
  queryRuntimeModelsSingleFlight,
} from './runtime-model-singleflight';

function rows(...values: string[]): RuntimeModelInfo[] {
  return values.map(value => ({ value, displayName: value }));
}

describe('runtime model query single-flight', () => {
  beforeEach(() => {
    __resetRuntimeModelSingleFlightForTest();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('reuses only successful Global Sidecar catalogs and expires them independently of Session discovery', async () => {
    vi.useFakeTimers();
    vi.stubEnv('MYAGENTS_SIDECAR_ROLE', 'global');
    const models = rows('gemini-fixture');
    const queryer = vi.fn<() => Promise<RuntimeModelInfo[]>>()
      .mockResolvedValue(models)
      .mockResolvedValueOnce([]);
    await expect(queryRuntimeModelsSingleFlight('antigravity', queryer)).resolves.toEqual([]);
    await expect(queryRuntimeModelsSingleFlight('antigravity', queryer)).resolves.toEqual(models);
    await expect(queryRuntimeModelsSingleFlight('antigravity', queryer)).resolves.toEqual(models);
    expect(queryer).toHaveBeenCalledTimes(2);

    vi.stubEnv('MYAGENTS_SIDECAR_ROLE', 'session');
    await queryRuntimeModelsSingleFlight('antigravity', queryer);
    expect(queryer).toHaveBeenCalledTimes(3);

    vi.stubEnv('MYAGENTS_SIDECAR_ROLE', 'global');
    await vi.advanceTimersByTimeAsync(60_000);
    await queryRuntimeModelsSingleFlight('antigravity', queryer);
    expect(queryer).toHaveBeenCalledTimes(4);
  });

  it('expires the unbound catalog when the installation or owning generation changes', async () => {
    vi.stubEnv('MYAGENTS_SIDECAR_ROLE', 'session');
    const query = vi.fn().mockResolvedValueOnce(rows('old')).mockResolvedValueOnce(rows('updated')).mockResolvedValueOnce(rows('new session'));
    const discover = (scope: string) => queryRuntimeModelsSingleFlight('antigravity', query, 'system-cli', undefined, scope);
    await expect(discover('session-a:1:binary-a')).resolves.toEqual(rows('old'));
    await expect(discover('session-a:1:binary-a')).resolves.toEqual(rows('old'));
    await expect(discover('session-a:1:binary-b')).resolves.toEqual(rows('updated'));
    await expect(discover('session-b:2:binary-b')).resolves.toEqual(rows('new session'));
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('deduplicates concurrent queries for the same runtime', async () => {
    let release!: (value: RuntimeModelInfo[]) => void;
    const queryer = vi.fn(() => new Promise<RuntimeModelInfo[]>((resolve) => { release = resolve; }));

    const a = queryRuntimeModelsSingleFlight('codex', queryer);
    const b = queryRuntimeModelsSingleFlight('codex', queryer);

    release([{ value: 'gpt', displayName: 'GPT' }]);

    await expect(Promise.all([a, b])).resolves.toEqual([
      [{ value: 'gpt', displayName: 'GPT' }],
      [{ value: 'gpt', displayName: 'GPT' }],
    ]);
    expect(queryer).toHaveBeenCalledTimes(1);
  });

  it('keeps system-cli and managed-provider model queries independent', async () => {
    let releaseSystem!: (value: RuntimeModelInfo[]) => void;
    let releaseManaged!: (value: RuntimeModelInfo[]) => void;
    const systemQueryer = vi.fn(() => new Promise<RuntimeModelInfo[]>((resolve) => { releaseSystem = resolve; }));
    const managedQueryer = vi.fn(() => new Promise<RuntimeModelInfo[]>((resolve) => { releaseManaged = resolve; }));

    const system = queryRuntimeModelsSingleFlight('codex', systemQueryer, 'system-cli');
    const managed = queryRuntimeModelsSingleFlight('codex', managedQueryer, 'managed-provider');

    releaseSystem(rows('system-gpt'));
    releaseManaged(rows('managed-gpt'));

    await expect(Promise.all([system, managed])).resolves.toEqual([
      rows('system-gpt'),
      rows('managed-gpt'),
    ]);
    expect(systemQueryer).toHaveBeenCalledTimes(1);
    expect(managedQueryer).toHaveBeenCalledTimes(1);
  });

  it('clears in-flight state after rejection', async () => {
    const queryer = vi.fn<() => Promise<RuntimeModelInfo[]>>()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(rows('ok'));

    await expect(queryRuntimeModelsSingleFlight('claude-code', queryer)).rejects.toThrow('boom');
    await expect(queryRuntimeModelsSingleFlight('claude-code', queryer)).resolves.toEqual(rows('ok'));
    expect(queryer).toHaveBeenCalledTimes(2);
  });

  it('does not single-flight builtin runtime', async () => {
    const queryer = vi.fn(async () => rows('should-not-run'));

    await expect(queryRuntimeModelsSingleFlight('builtin', queryer)).resolves.toEqual([]);
    expect(queryer).not.toHaveBeenCalled();
  });

  it('aborts the owned query only after every subscriber has cancelled', async () => {
    const first = new AbortController();
    const second = new AbortController();
    let ownerSignal!: AbortSignal;
    const queryer = vi.fn((signal: AbortSignal) => new Promise<RuntimeModelInfo[]>((_, reject) => {
      ownerSignal = signal;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));

    const a = queryRuntimeModelsSingleFlight('claude-code', queryer, undefined, first.signal);
    const b = queryRuntimeModelsSingleFlight('claude-code', queryer, undefined, second.signal);
    first.abort(new Error('first cancelled'));

    await expect(a).rejects.toThrow('first cancelled');
    expect(ownerSignal.aborted).toBe(false);

    second.abort(new Error('second cancelled'));
    await expect(b).rejects.toThrow('second cancelled');
    expect(ownerSignal.aborted).toBe(true);
    expect(queryer).toHaveBeenCalledTimes(1);
  });
});

it('starts a fresh query when the last subscriber cancelled before the old RPC settled', async () => {
  const controller = new AbortController();
  let finish!: (value: RuntimeModelInfo[]) => void;
  const first = queryRuntimeModelsSingleFlight('codex', () => new Promise(resolve => { finish = resolve; }), undefined, controller.signal);
  controller.abort(new Error('closed'));
  const retry = queryRuntimeModelsSingleFlight('codex', async () => rows('new'));
  await expect(first).rejects.toThrow('closed');
  await expect(retry).resolves.toEqual(rows('new'));
  finish(rows('stale'));
});

it('bypasses the Antigravity TTL cache when forceRefresh is set', async () => {
  const query = vi.fn()
    .mockResolvedValueOnce(rows('cached-a'))
    .mockResolvedValueOnce(rows('live-a'));

  await expect(queryRuntimeModelsSingleFlight('antigravity', query, 'system-cli', undefined, 'rev-1'))
    .resolves.toEqual(rows('cached-a'));
  await expect(queryRuntimeModelsSingleFlight('antigravity', query, 'system-cli', undefined, 'rev-1'))
    .resolves.toEqual(rows('cached-a'));
  expect(query).toHaveBeenCalledTimes(1);

  await expect(queryRuntimeModelsSingleFlight('antigravity', query, 'system-cli', undefined, 'rev-1', { forceRefresh: true }))
    .resolves.toEqual(rows('live-a'));
  expect(query).toHaveBeenCalledTimes(2);
});

it('detaches a stale in-flight query on refresh and prevents late overwrite', async () => {
  const stale = Promise.withResolvers<RuntimeModelInfo[]>();
  const stalePromise = queryRuntimeModelsSingleFlight('antigravity', () => stale.promise, 'system-cli', undefined, 'rev-race');
  await expect(queryRuntimeModelsSingleFlight(
    'antigravity', async () => rows('fresh'), 'system-cli', undefined, 'rev-race', { forceRefresh: true },
  )).resolves.toEqual(rows('fresh'));

  stale.resolve(rows('stale'));
  await expect(stalePromise).resolves.toEqual(rows('stale'));
  const unexpected = vi.fn(async () => rows('should-not-run'));
  await expect(queryRuntimeModelsSingleFlight('antigravity', unexpected, 'system-cli', undefined, 'rev-race'))
    .resolves.toEqual(rows('fresh'));
  expect(unexpected).not.toHaveBeenCalled();
});

it('invalidates the in-memory live catalog when a different scope detects an authentication failure', async () => {
  const query = vi.fn(async () => rows('first')).mockResolvedValueOnce(rows('cached'));
  await expect(queryRuntimeModelsSingleFlight('antigravity', query, 'system-cli', undefined, 'rev-auth'))
    .resolves.toEqual(rows('cached'));
  const auth = new RuntimeModelQueryError('Please sign in', 'auth_required');
  await expect(queryRuntimeModelsSingleFlight(
    'antigravity', async () => { throw auth; }, 'system-cli', undefined, 'global',
  )).rejects.toBe(auth);
  await expect(queryRuntimeModelsSingleFlight('antigravity', query, 'system-cli', undefined, 'rev-auth'))
    .resolves.toEqual(rows('first'));
  expect(query).toHaveBeenCalledTimes(2);
});
