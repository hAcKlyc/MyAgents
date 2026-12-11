import { renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { apiFetch } from '@/api/apiFetch';
import { useRuntimeModelCatalog } from './useRuntimeModelCatalog';

vi.mock('@/api/apiFetch', () => ({ apiFetch: vi.fn() }));

it('keeps the same CLI directory through reopen and failed refresh, then clears it when the installation changes', async () => {
  const api = vi.mocked(apiFetch);
  const models = [{ value: 'old-model' }];
  let finish!: (response: Response) => void;
  api.mockResolvedValueOnce(Response.json({ models }))
    .mockRejectedValueOnce(new Error('temporary failure'))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));

  const { result, rerender } = renderHook(
    ({ open, revision }) => useRuntimeModelCatalog('codex', open, 'system-cli', revision),
    { initialProps: { open: false, revision: 'install-a' } },
  );
  expect(api).not.toHaveBeenCalled();
  rerender({ open: true, revision: 'install-a' });
  await waitFor(() => expect(result.current.models).toEqual(models));
  const firstSignal = api.mock.calls[0][1]?.signal;
  rerender({ open: false, revision: 'install-a' });
  expect(firstSignal?.aborted).toBe(true);
  rerender({ open: true, revision: 'install-a' });
  await waitFor(() => expect(result.current.error).toBe(true));
  expect(result.current.models).toEqual(models);

  rerender({ open: true, revision: 'install-b' });
  expect(result.current.models).toEqual([]);
  expect(result.current.loading).toBe(true);
  expect(api.mock.lastCall?.[0]).toContain('inventoryRevision=install-b');
  finish(Response.json({ models: [{ value: 'new-model' }] }));
  await waitFor(() => expect(result.current.models).toEqual([{ value: 'new-model' }]));
});

it('surfaces structured errorCode, degraded ACP warningCode, and sends refresh=1 only on explicit retry', async () => {
  const api = vi.mocked(apiFetch);
  api.mockReset();
  api
    .mockResolvedValueOnce(Response.json(
      { error: 'region blocked', errorCode: 'account_ineligible_location' },
      { status: 500 },
    ))
    .mockResolvedValueOnce(Response.json({
      models: [{ value: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
      degraded: true,
      warningCode: 'account_ineligible_location',
      warning: 'region blocked',
    }))
    .mockResolvedValueOnce(Response.json({
      models: [{ value: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
    }));

  const { result, rerender } = renderHook(
    ({ revision }) => useRuntimeModelCatalog('antigravity', true, 'system-cli', revision, { allowFallback: true }),
    { initialProps: { revision: 'rev-1' } },
  );

  await waitFor(() => expect(result.current.error).toBe(true));
  expect(result.current.errorDetail).toEqual({
    code: 'account_ineligible_location',
    message: 'region blocked',
  });
  expect(result.current.degradedWarning).toBeNull();
  expect(api.mock.calls[0]?.[0]).toBe('/api/runtime/models?type=antigravity&inventoryRevision=rev-1&fallback=1');

  result.current.retry();
  await waitFor(() => expect(result.current.degradedWarning?.code).toBe('account_ineligible_location'));
  expect(result.current.error).toBe(false);
  expect(result.current.models).toEqual([{ value: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }]);
  expect(api.mock.calls[1]?.[0]).toBe('/api/runtime/models?type=antigravity&inventoryRevision=rev-1&refresh=1&fallback=1');

  rerender({ revision: 'rev-2' });
  await waitFor(() => expect(result.current.degradedWarning).toBeNull());
  expect(api.mock.calls[2]?.[0]).toBe('/api/runtime/models?type=antigravity&inventoryRevision=rev-2&fallback=1');
});

it.each(['auth_required', 'network_error'])('clears previous fallback models after a hard %s error', async (errorCode) => {
  const api = vi.mocked(apiFetch);
  api.mockReset();
  api
    .mockResolvedValueOnce(Response.json({
      models: [{ value: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
      degraded: true,
      warningCode: 'account_ineligible_location',
    }))
    .mockResolvedValueOnce(Response.json(
      { error: 'The live query failed', errorCode },
      { status: 500 },
    ));

  const { result } = renderHook(
    () => useRuntimeModelCatalog('antigravity', true, 'system-cli', 'rev-1', { allowFallback: true }),
  );

  await waitFor(() => expect(result.current.models).toHaveLength(1));
  result.current.retry();
  await waitFor(() => expect(result.current.errorDetail?.code).toBe(errorCode));
  expect(result.current.models).toEqual([]);
  expect(result.current.degradedWarning).toBeNull();
});
