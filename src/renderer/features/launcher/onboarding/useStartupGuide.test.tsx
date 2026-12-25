import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useStartupGuide } from './useStartupGuide';

const state = vi.hoisted(() => ({
  config: {} as { firstRunGuidePending?: boolean },
  updateConfig: vi.fn().mockResolvedValue(undefined),
  isLoading: false,
  error: null,
}));
vi.mock('@/hooks/useConfig', () => ({ useConfig: () => state }));

const fresh = {
  attachment: { rendererId: 'app', replacement: false, previousTabOwners: [], freshProfile: true },
  activeTabId: 'initial',
  eligible: true,
  visible: true,
  blocked: false,
};

beforeEach(() => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  state.config = {};
  state.updateConfig.mockResolvedValue(undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

it('shows a new profile once, then only reopens when requested', async () => {
  const { result, rerender } = renderHook(useStartupGuide, { initialProps: fresh });
  await waitFor(() => expect(result.current.request?.tabId).toBe('initial'));
  act(() => {
    result.current.request?.onVisible();
    result.current.request?.close();
  });
  rerender({ ...fresh });
  expect(result.current.request).toBeUndefined();
  act(() => result.current.replay('initial'));
  expect(result.current.request?.tabId).toBe('initial');
  rerender({ ...fresh, activeTabId: 'elsewhere' });
  rerender(fresh);
  expect(result.current.request).toBeUndefined();
});

it('defers background launch and waits for navigation and update dialogs', async () => {
  const { result, rerender } = renderHook(useStartupGuide, {
    initialProps: { ...fresh, eligible: null, visible: false, blocked: true } as Parameters<
      typeof useStartupGuide
    >[0],
  });
  expect(result.current.request).toBeUndefined();
  expect(state.updateConfig).toHaveBeenCalledWith({ firstRunGuidePending: true });
  rerender({ ...fresh, blocked: true });
  expect(result.current.request).toBeUndefined();
  rerender(fresh);
  await waitFor(() => expect(result.current.request?.tabId).toBe('initial'));
  act(() => result.current.request?.onVisible());
  expect(state.updateConfig).toHaveBeenLastCalledWith({ firstRunGuidePending: false });
});

it('leaves upgrades and renderer replacement alone, and honors manual replay', async () => {
  const upgrade = { ...fresh, attachment: { ...fresh.attachment, freshProfile: false } };
  const { result, rerender } = renderHook(useStartupGuide, { initialProps: upgrade });
  expect(result.current.request).toBeUndefined();
  state.config.firstRunGuidePending = true;
  rerender({ ...upgrade, attachment: { ...upgrade.attachment, replacement: true } });
  await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  expect(result.current.request).toBeUndefined();
  expect(state.updateConfig).not.toHaveBeenCalled();
  act(() => result.current.replay('initial'));
  expect(result.current.request?.tabId).toBe('initial');
});

it('retires a deferred welcome when a deep link or draft already owns the window', () => {
  state.config.firstRunGuidePending = true;
  const { result, rerender } = renderHook(useStartupGuide, { initialProps: { ...fresh, eligible: false } });
  expect(state.updateConfig).toHaveBeenCalledWith({ firstRunGuidePending: false });
  rerender(fresh);
  expect(result.current.request).toBeUndefined();
});

it('cancels a pending lazy mount if the user starts typing before the dialog is visible', async () => {
  const { result, rerender } = renderHook(useStartupGuide, { initialProps: fresh });
  await waitFor(() => expect(result.current.request?.tabId).toBe('initial'));
  rerender({ ...fresh, eligible: false });
  expect(result.current.request).toBeUndefined();
  rerender(fresh);
  await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  expect(result.current.request).toBeUndefined();
});
