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
