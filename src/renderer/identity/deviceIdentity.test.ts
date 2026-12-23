import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.fn();
const getVersionMock = vi.fn();
const isTauriMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock('@tauri-apps/api/app', () => ({
  getVersion: (...args: unknown[]) => getVersionMock(...args),
}));

vi.mock('@/utils/browserMock', () => ({
  isTauriEnvironment: () => isTauriMock(),
}));

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => { map.delete(key); },
    setItem: (key: string, value: string) => { map.set(key, value); },
  };
}

describe('deviceIdentity', () => {
  let storage: Storage;

  beforeEach(() => {
    vi.resetModules();
    invokeMock.mockReset();
    getVersionMock.mockReset();
    isTauriMock.mockReset();
    storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not let an early sync getPlatform() poison preloadPlatform() with fallback arch', async () => {
    isTauriMock.mockReturnValue(true);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_get_platform') return 'darwin-aarch64';
      throw new Error(`unexpected cmd: ${cmd}`);
    });

    const mod = await import('./deviceIdentity');

    // Early synchronous call before initAnalytics() returns OS-accurate fallback
    expect(mod.getPlatform()).toBe('darwin-x86_64');
    // Subsequent preload MUST still query Rust and adopt authoritative value
    await mod.preloadPlatform();
    expect(invokeMock).toHaveBeenCalledWith('cmd_get_platform');
    expect(mod.getPlatform()).toBe('darwin-aarch64');
  });

  it('does not let an early sync getDeviceId() poison preloadDeviceId() with localStorage UUID', async () => {
    isTauriMock.mockReturnValue(true);
    storage.setItem('myagents_device_id', 'local-fallback-uuid');
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_get_device_id') return 'rust-authoritative-uuid';
      throw new Error(`unexpected cmd: ${cmd}`);
    });

    const mod = await import('./deviceIdentity');

    expect(mod.getDeviceId()).toBe('local-fallback-uuid');
    await mod.preloadDeviceId();
    expect(invokeMock).toHaveBeenCalledWith('cmd_get_device_id');
    expect(mod.getDeviceId()).toBe('rust-authoritative-uuid');
  });

  it('deduplicates concurrent preloadPlatform() and preloadDeviceId() calls', async () => {
    isTauriMock.mockReturnValue(true);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_get_platform') return 'darwin-aarch64';
      if (cmd === 'cmd_get_device_id') return 'rust-id-1';
      throw new Error(`unexpected cmd: ${cmd}`);
    });

    const mod = await import('./deviceIdentity');
    await Promise.all([
      mod.preloadPlatform(),
      mod.preloadPlatform(),
      mod.preloadDeviceId(),
      mod.preloadDeviceId(),
    ]);

    expect(invokeMock.mock.calls.filter(([c]) => c === 'cmd_get_platform')).toHaveLength(1);
    expect(invokeMock.mock.calls.filter(([c]) => c === 'cmd_get_device_id')).toHaveLength(1);
    expect(mod.getPlatform()).toBe('darwin-aarch64');
    expect(mod.getDeviceId()).toBe('rust-id-1');
  });

  it('allows retry when a transient Rust IPC call fails', async () => {
    isTauriMock.mockReturnValue(true);
    invokeMock
      .mockRejectedValueOnce(new Error('ipc temporarily unavailable'))
      .mockResolvedValueOnce('darwin-aarch64');

    const mod = await import('./deviceIdentity');
    await mod.preloadPlatform();
    expect(mod.getPlatform()).toBe('darwin-x86_64');

    await mod.preloadPlatform();
    expect(mod.getPlatform()).toBe('darwin-aarch64');
  });
});
