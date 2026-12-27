import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setSidecarPort } from '../utils/sidecar-port';
import {
  acquireBrowserCapability as acquire,
  verifyBrowserCapability as verify,
  retireBrowserRuntime as retire,
  adoptBrowserProductSession as adopt,
} from './capability-client';

describe('Browser runtime projections', () => {
  beforeEach(() => {
    vi.stubEnv('MYAGENTS_SIDECAR_ID', 'pending-a');
    setSidecarPort(41002);
  });
  afterEach(() => {
    retire(undefined, true);
    setSidecarPort(0);
    vi.unstubAllEnvs();
  });
  it('shares a local projection only for the lifetime of its runtime', async () => {
    const a = await acquire();
    expect(a.url).toBe('http://127.0.0.1:41002/mcp/playwright');
    expect(await acquire()).toEqual(a);
    await adopt('real-product');
    expect(await verify(a.token)).toMatchObject({
      productSessionId: 'real-product',
    });
    retire(a);
    const b = await acquire();
    retire(a, true);
    expect(b.token).not.toBe(a.token);
    await expect(verify(a.token)).rejects.toThrow();
    expect((await verify(b.token)).productSessionId).toBe('real-product');
    await adopt('different');
    await expect(verify(b.token)).rejects.toThrow();
  });
  it('never issues a capability for an unbound or Global Sidecar', async () => {
    await expect(acquire(AbortSignal.abort())).rejects.toThrow();
    vi.stubEnv('MYAGENTS_SIDECAR_ID', '__global__');
    await expect(acquire()).rejects.toThrow();
    vi.stubEnv('MYAGENTS_SIDECAR_ID', '');
    await expect(acquire()).rejects.toThrow();
    setSidecarPort(0);
    vi.stubEnv('MYAGENTS_SIDECAR_ID', 'session');
    await expect(acquire()).rejects.toThrow();
  });
});
