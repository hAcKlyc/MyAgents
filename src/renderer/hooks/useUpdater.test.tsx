import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useUpdater } from './useUpdater';

const mocks = vi.hoisted(() => ({ platform: 'linux-x86_64', invoke: vi.fn(), listen: vi.fn(), relaunch: vi.fn(), track: vi.fn() }));
vi.mock('@/identity/deviceIdentity', () => ({ getPlatform: () => mocks.platform }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn(async () => '0.4.17') }));
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: mocks.relaunch }));
vi.mock('@/utils/tauriListen', () => ({ listenWithCleanup: mocks.listen }));
vi.mock('@/utils/browserMock', () => ({ isTauriEnvironment: () => true }));
vi.mock('@/utils/debug', () => ({ isDebugMode: () => false }));
vi.mock('@/analytics', () => ({ track: mocks.track }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

it('Linux deb never checks, downloads, subscribes, or restarts for an update', async () => {
  mocks.platform = 'linux-x86_64';
  vi.useFakeTimers();
  const { result, unmount } = renderHook(() => useUpdater());
  await act(async () => {
    await vi.advanceTimersByTimeAsync(31 * 60 * 1000);
    await result.current.inspectUpdate();
    expect(await result.current.checkForUpdate()).toBe('error');
    expect(await result.current.restartAndUpdate()).toBe('blocked');
  });
  expect(mocks.invoke).not.toHaveBeenCalled();
  expect(mocks.listen).not.toHaveBeenCalled();
  expect(mocks.relaunch).not.toHaveBeenCalled();
  expect(result.current.updateReady).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  unmount();
});

it('ends a failed transfer when a periodic check confirms the feed was rolled back', async () => {
  vi.useFakeTimers();
  mocks.platform = 'windows-x86_64';
  const idle = { revision: 0, ready: null, transfer: null };
  const failed = { revision: 1, ready: null, transfer: { version: '0.6.2', stage: 'failed' } };
  mocks.invoke.mockResolvedValueOnce(idle).mockResolvedValueOnce(failed).mockResolvedValueOnce({ ...idle, revision: 2 });
  const { result, unmount } = renderHook(() => useUpdater());
  await act(async () => {});
  await act(async () => { expect(await result.current.checkForUpdate()).toBe('error'); });
  expect(result.current.failedVersion).toBe('0.6.2');
  await act(async () => { await vi.advanceTimersByTimeAsync(30 * 60 * 1000); });
  expect(result.current.failedVersion).toBeNull();
  expect(result.current.availability.kind).toBe('current');
  expect(result.current.checking).toBe(false);
  unmount();
});

it('returns ready to About after a manual download has landed', async () => {
  mocks.platform = 'darwin-aarch64';
  mocks.invoke.mockResolvedValueOnce({ revision: 0, ready: null, transfer: null })
    .mockResolvedValueOnce({ revision: 2, ready: '0.6.2', transfer: null });
  const { result, unmount } = renderHook(() => useUpdater());
  await act(async () => {});
  await act(async () => { expect(await result.current.checkForUpdate()).toBe('ready'); });
  expect(result.current.updateReady).toBe(true);
  unmount();
});

it.each(['darwin-aarch64', 'windows-x86_64'])('keeps background updates on %s', async platform => {
  mocks.platform = platform;
  mocks.invoke.mockResolvedValue({ revision: 0, ready: null, transfer: null });
  vi.useFakeTimers();
  const { unmount } = renderHook(() => useUpdater());
  await act(async () => { await vi.advanceTimersByTimeAsync(31 * 60 * 1000); });
  expect(mocks.invoke).toHaveBeenCalledWith('check_and_download_update');
  expect(mocks.listen).toHaveBeenCalled();
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it('does not log the expected development updater rejection as an error', async () => {
  mocks.platform = 'darwin-aarch64';
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'check_and_download_update') throw 'UPDATER_DISABLED_IN_DEVELOPMENT';
    return null;
  });
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.useFakeTimers();
  const { unmount } = renderHook(() => useUpdater());
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(31 * 60 * 1000); });
    expect(error).not.toHaveBeenCalled();
  } finally { unmount(); error.mockRestore(); mocks.invoke.mockReset(); }
});

it('coalesces checks, ignores stale results and never installs the replacement on an old confirmation', async () => {
  mocks.platform = 'darwin-aarch64';
  const pending = { revision: 0, ready: null, transfer: null };
  const events = new Map<string, (event: { payload: unknown }) => void>();
  mocks.listen.mockImplementation((name, fn) => { events.set(name, fn); });
  let finish!: (version: string | null) => void;
  let downloaded!: (result: unknown) => void;
  mocks.invoke.mockImplementation(async command => {
    if (command === 'available_update_version') return new Promise(resolve => { finish = resolve; });
    if (command === 'check_and_download_update') return new Promise(resolve => { downloaded = resolve; });
    return pending;
  });
  const { result, unmount } = renderHook(() => useUpdater());
  await act(async () => {});
  act(() => { void result.current.inspectUpdate(); void result.current.inspectUpdate(); });
  expect(mocks.invoke.mock.calls.filter(([name]) => name === 'available_update_version')).toHaveLength(1);
  expect(mocks.invoke).not.toHaveBeenCalledWith('check_and_download_update');
  act(() => { void result.current.checkForUpdate(); void result.current.checkForUpdate(); });
  expect(mocks.invoke.mock.calls.filter(([name]) => name === 'check_and_download_update')).toHaveLength(1);
  const emit = (name: string, revision: number, transfer: unknown, ready: string | null = null) =>
    act(() => events.get('updater:' + name)!({ payload: { revision, ready, transfer } }));
  emit('download-started', 1, { stage: 'downloading', version: '0.6.2', percent: null });
  expect(result.current.progress.read()).toBeNull();
  emit('download-progress', 2, { stage: 'downloading', version: '0.6.2', percent: 43 });
  await act(async () => { finish(null); });
  expect(result.current.progress.read()).toBe(43);
  expect(result.current.downloading).toBe(true);
  emit('download-progress', 3, { stage: 'preparing', version: '0.6.2' });
  expect(result.current.verifying).toBe(true);
  expect(result.current.updateReady).toBe(false);
  emit('ready-to-restart', 4, null, '0.6.2');
  await act(async () => { downloaded(pending); });
  expect(result.current.updateReady).toBe(true);
  emit('download-started', 5, { stage: 'downloading', version: '0.6.3', percent: null }, '0.6.2');
  expect(result.current.updateReady).toBe(false);
  expect(result.current.progress.read()).toBeNull();
  emit('ready-to-restart', 6, null, '0.6.3');
  emit('download-failed', 5, { stage: 'failed', version: '0.6.3' });
  expect(await result.current.restartAndUpdate('0.6.2')).toBe('target-changed');
  expect(mocks.invoke).not.toHaveBeenCalledWith('install_pending_update', expect.any(Object));
  await act(async () => { await result.current.restartAndUpdate('0.6.3'); });
  expect(mocks.invoke).toHaveBeenCalledWith('install_pending_update', { expectedVersion: '0.6.3' });
  unmount();
});

it('throttles repeated periodic up_to_date checks to once per day while reporting state changes', async () => {
  mocks.platform = 'darwin-aarch64';
  mocks.track.mockClear();
  localStorage.clear();
  let rev = 1;
  let nextStatus: { revision: number; ready: string | null; transfer: null } = {
    revision: rev,
    ready: null,
    transfer: null,
  };
  mocks.invoke.mockImplementation(async command => {
    if (command === 'check_pending_update') return { revision: 0, ready: null, transfer: null };
    if (command === 'check_and_download_update') return nextStatus;
    return { revision: 0, ready: null, transfer: null };
  });
  vi.useFakeTimers();
  // Keep the first four checks on one local day, then cross midnight.
  vi.setSystemTime(new Date(2026, 2, 7, 21, 45));
  const { unmount } = renderHook(() => useUpdater());
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(31 * 60 * 1000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(30 * 60 * 1000); });
    const periodicUpToDate = mocks.track.mock.calls.filter(
      ([name, params]) => name === 'update_check' && params?.outcome === 'up_to_date' && params?.trigger === 'periodic',
    );
    expect(periodicUpToDate).toHaveLength(1);

    nextStatus = { revision: ++rev, ready: '0.6.5', transfer: null };
    await act(async () => { await vi.advanceTimersByTimeAsync(30 * 60 * 1000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(30 * 60 * 1000); });
    const periodicReady = () => mocks.track.mock.calls.filter(
      ([name, params]) => name === 'update_check' && params?.outcome === 'ready' && params?.trigger === 'periodic',
    );
    expect(periodicReady()).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(60 * 60 * 1000); });
    expect(periodicReady()).toHaveLength(2);
  } finally {
    unmount();
    vi.useRealTimers();
    mocks.invoke.mockReset();
  }
});
