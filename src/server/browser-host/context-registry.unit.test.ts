import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { Browser, BrowserContext, Page } from 'playwright';

import {
  BrowserContextRegistry,
  type BrowserContextRegistryDependencies,
} from './context-registry';

const EMPTY_STATE = { cookies: [], origins: [] };

function binding(session: string) {
  return {
    productSessionId: session,
    workspacePath: `/workspace/${session}`,
  };
}

function fakeContext(): BrowserContext {
  const events = new EventEmitter();
  return Object.assign(events, {
    once: vi.fn(events.once.bind(events)),
    close: vi.fn(async () => {
      events.emit('close');
    }),
    pages: vi.fn(() => []),
    newPage: vi.fn(),
    route: vi.fn(),
    unroute: vi.fn(),
    addCookies: vi.fn(async () => {}),
    cookies: vi.fn(async () => []),
    storageState: vi.fn(async () => EMPTY_STATE),
  }) as unknown as BrowserContext;
}

function harness(
  contexts: BrowserContext[],
  overrides: Partial<BrowserContextRegistryDependencies> = {},
) {
  const queue = [...contexts];
  const browser = {
    isConnected: vi.fn(() => true),
    newContext: vi.fn(async () => queue.shift()!),
    once: vi.fn(),
    close: vi.fn(async () => {}),
  } as unknown as Browser;
  const connect = vi.fn(async () => browser);
  const checkpointIdentity = vi.fn(async (
    _session: string,
    _base: unknown,
    _observed: unknown,
    state: typeof EMPTY_STATE,
  ) => ({ revision: 2, state, conflictCount: 0 }));
  const registry = new BrowserContextRegistry({
    readIdentity: vi.fn(async () => ({ revision: 1, state: EMPTY_STATE })),
    checkpointIdentity,
    connectBrowser: connect,
    ...overrides,
  });
  return { registry, browser, connect, checkpointIdentity };
}

function fakePage(name: string): Page {
  return {
    url: vi.fn(() => name),
    on: vi.fn(),
    once: vi.fn(),
    addListener: vi.fn(),
    off: vi.fn(),
    removeListener: vi.fn(),
  } as unknown as Page;
}

describe('BrowserContextRegistry', () => {
  it.each(['checkpoint', 'close'] as const)('captures a %s requested exactly at commit settlement', async action => {
    const context = fakeContext();
    let value = 'before';
    vi.mocked(context.cookies).mockImplementation(async () => [{ name: 'sid', value, domain: 'example.test', path: '/' }] as never);
    const commit = Promise.withResolvers<Awaited<ReturnType<BrowserContextRegistryDependencies['checkpointIdentity']>>>();
    const snapshots: string[] = [];
    let firstResult!: Awaited<ReturnType<BrowserContextRegistryDependencies['checkpointIdentity']>>;
    const checkpointIdentity = vi.fn<BrowserContextRegistryDependencies['checkpointIdentity']>((_id, _base, _observed, state) => {
      snapshots.push(String(state.cookies[0].value));
      const result = { revision: snapshots.length + 1, state, conflictCount: 0 };
      if (snapshots.length !== 1) return Promise.resolve(result);
      firstResult = result;
      return commit.promise;
    });
    const { registry } = harness([context], { checkpointIdentity });
    await registry.getContext(binding('a'));
    const saving = registry.checkpoint('a');
    await vi.waitFor(() => expect(checkpointIdentity).toHaveBeenCalledOnce());
    // Registered after the Registry's await: runs between its continuation
    // completing and any external promise.finally bookkeeping.
    const following = commit.promise.then(() => {
      value = 'after';
      return action === 'close' ? registry.closeSessionContext('a') : registry.checkpoint('a');
    });
    commit.resolve(firstResult);
    await Promise.all([saving, following]);
    expect(snapshots).toEqual(['before', 'after']);
    await registry.shutdown();
  });

  it('drops listeners and reads the live pages when a tab closes between MCP borrows', async () => {
    const selected = Object.assign(new EventEmitter(), { url: () => 'selected' });
    const live = Object.assign(new EventEmitter(), { url: () => 'live' });
    let pages = [selected, live];
    const context = fakeContext();
    vi.mocked(context.pages).mockImplementation(() => pages as unknown as Page[]);
    const { registry } = harness([context]);
    const first = await registry.getContext(binding('a'));
    first.pages()[0].on('console', vi.fn());
    await first.close();
    expect(selected.eventNames()).toEqual([]);
    pages = [live];
    selected.emit('close');
    await Promise.resolve();
    expect((await registry.getContext(binding('a'))).pages().map(page => page.url())).toEqual(['live']);
    await registry.shutdown();
  });

  it.each(['checkpoint', 'close', 'shutdown'] as const)('captures a fresh snapshot requested during an older commit on %s', async action => {
    const context = fakeContext();
    let value = 'before-login';
    vi.mocked(context.cookies).mockImplementation(async () => [{ name: 'sid', value, domain: 'example.test', path: '/' }] as never);
    const commit = Promise.withResolvers<void>();
    const snapshots: string[] = [];
    const checkpointIdentity = vi.fn(async (_id, _base, _observed, state) => {
      snapshots.push(state.cookies[0].value);
      if (snapshots.length === 1) await commit.promise;
      return { revision: snapshots.length + 1, state, conflictCount: 0 };
    });
    const { registry } = harness([context], { checkpointIdentity });
    await registry.getContext(binding('a'));
    const initial = registry.checkpoint('a');
    await vi.waitFor(() => expect(snapshots).toEqual(['before-login']));
    value = 'after-login';
    const final = action === 'checkpoint' ? registry.checkpoint('a')
      : action === 'close' ? registry.closeSessionContext('a') : registry.shutdown();
    commit.resolve();
    await Promise.all([initial, final]);
    expect(snapshots).toEqual(['before-login', 'after-login']);
    await registry.shutdown();
  });

  it('coalesces scheduled saves and samples only after the latest change', async () => {
    vi.useFakeTimers();
    try {
      const { registry, checkpointIdentity } = harness([fakeContext()]);
      await registry.getContext(binding('a'));
      registry.scheduleCheckpoint('a');
      await vi.advanceTimersByTimeAsync(500);
      registry.scheduleCheckpoint('a');
      await vi.advanceTimersByTimeAsync(500);
      expect(checkpointIdentity).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(250);
      expect(checkpointIdentity).toHaveBeenCalledOnce();
      expect(checkpointIdentity).toHaveBeenCalledWith('a', expect.anything(), expect.anything(), EMPTY_STATE);
      await registry.shutdown();
    } finally { vi.useRealTimers(); }
  });

  it('releases closed-page listeners while another page stays live', async () => {
    const page = Object.assign(new EventEmitter(), { url: () => 'closed' });
    const live = Object.assign(new EventEmitter(), { url: () => 'live' });
    let pages = [page, live];
    const context = fakeContext();
    vi.mocked(context.pages).mockImplementation(() => pages as unknown as Page[]);
    const { registry } = harness([context]);
    const borrowed = await registry.getContext(binding('a'));
    const [wrapped] = borrowed.pages();
    const closed = vi.fn();
    const once = vi.fn();
    wrapped.on('close', closed);
    wrapped.on('console', vi.fn());
    wrapped.once('load', once);
    page.emit('load');
    page.emit('load');
    expect(once).toHaveBeenCalledOnce();
    pages = [live];
    page.emit('close');
    await Promise.resolve();
    expect(closed).toHaveBeenCalledOnce();
    expect(page.eventNames()).toEqual([]);
    expect((await registry.getContext(binding('a'))).pages().map(p => p.url())).toEqual(['live']);
    await borrowed.close();
    await registry.shutdown();
  });

  it('shares one managed Chromium process and isolates one Context per Product Session', async () => {
    const { registry, browser, connect } = harness([
      fakeContext(),
      fakeContext(),
      fakeContext(),
    ]);

    const [a, sameA, b, c] = await Promise.all([
      registry.getContext(binding('a')),
      registry.getContext(binding('a')),
      registry.getContext(binding('b')),
      registry.getContext(binding('c')),
    ]);

    // Each MCP backend has an independent cleanup proxy while both proxies
    // borrow the same Product Session-owned Context.
    expect(a).not.toBe(sameA);
    expect(new Set([a, sameA, b, c]).size).toBe(4);
    expect(connect).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledWith(expect.any(AbortSignal));
    expect(browser.newContext).toHaveBeenCalledTimes(3);
  });

  it('hydrates and checkpoints only cookies without Playwright storage pages', async () => {
    const cookie = {
      name: 'session',
      value: 'cookie-value',
      domain: '.example.com',
      path: '/',
      expires: -1,
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
    };
    const identityState = {
      cookies: [cookie],
      origins: [{
        origin: 'https://www.sina.com.cn',
        localStorage: [{ name: 'historical', value: 'state' }],
        indexedDB: [],
      }],
    };
    const context = fakeContext();
    vi.mocked(context.cookies).mockResolvedValue([cookie] as never);
    const { registry, browser, checkpointIdentity } = harness([context], {
      readIdentity: vi.fn(async () => ({ revision: 1, state: identityState })),
    });

    await registry.getContext(binding('a'));
    await registry.checkpoint('a');

    expect(vi.mocked(browser.newContext).mock.calls[0]?.[0]).not.toHaveProperty('storageState');
    expect(context.addCookies).toHaveBeenCalledWith([cookie]);
    expect(context.storageState).not.toHaveBeenCalled();
    expect(context.cookies).toHaveBeenCalledOnce();
    expect(checkpointIdentity).toHaveBeenCalledWith(
      'a',
      { revision: 1, state: identityState },
      identityState,
      { cookies: [cookie], origins: [] },
    );
  });

  it('cancels only an in-flight resource wait and permits a later retry', async () => {
    const context = fakeContext();
    const browser = {
      isConnected: vi.fn(() => true),
      newContext: vi.fn(async () => context),
      once: vi.fn(),
      close: vi.fn(async () => {}),
    } as unknown as Browser;
    const resolveResource = vi.fn()
      .mockImplementationOnce((signal?: AbortSignal) => new Promise(
        (_resolve, reject) => signal?.addEventListener(
          'abort',
          () => reject(new Error('BROWSER_RESOURCE_WAIT_CANCELLED')),
          { once: true },
        ),
      ))
      .mockResolvedValueOnce({ revision: 'chromium-1212', executablePath: '/managed/chromium' });
    const connect = vi.fn(async () => browser);
    const registry = new BrowserContextRegistry({
      readIdentity: vi.fn(async () => ({ revision: 1, state: EMPTY_STATE })),
      checkpointIdentity: vi.fn(async (_session, _base, _observed, state) => ({
        revision: 2,
        state,
        conflictCount: 0,
      })),
      connectBrowser: async signal => { await resolveResource(signal); return connect(); },
    });

    const controller = new AbortController();
    const waiting = registry.getContext(binding('a'), controller.signal);
    await vi.waitFor(() => expect(resolveResource).toHaveBeenCalledOnce());
    controller.abort();
    await expect(waiting).rejects.toThrow('BROWSER_RESOURCE_WAIT_CANCELLED');
    await expect(registry.getContext(binding('a'))).resolves.toBeDefined();
    expect(connect).toHaveBeenCalledOnce();
  });

  it('leaves reconnect timing to Session and checkpoints only on explicit retirement', async () => {
    vi.useFakeTimers();
    try {
      const context = fakeContext();
      const { registry, browser, checkpointIdentity } = harness([context]);
      const borrowed = await registry.getContext(binding('a'));
      await borrowed.close();
      await vi.advanceTimersByTimeAsync(45_000);
      expect(context.close).not.toHaveBeenCalled();
      expect(checkpointIdentity).not.toHaveBeenCalled();
      await registry.shutdown();
      expect(checkpointIdentity).toHaveBeenCalledOnce();
      expect(context.close).toHaveBeenCalledOnce();
      expect(browser.close).toHaveBeenCalledOnce();
      await expect(registry.getContext(binding('a'))).rejects.toThrow('BROWSER_CONTEXT_CANCELLED');
    } finally { vi.useRealTimers(); }
  });

  it('reconciles one unknown checkpoint result before destructive close', async () => {
    const context = fakeContext();
    const checkpointIdentity = vi.fn()
      .mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValueOnce({ revision: 2, state: EMPTY_STATE, conflictCount: 0 });
    const { registry } = harness([context], { checkpointIdentity });

    await registry.getContext(binding('a'));
    await expect(registry.closeSessionContext('a')).resolves.toBeUndefined();
    expect(checkpointIdentity).toHaveBeenCalledTimes(2);
    expect(context.close).toHaveBeenCalledOnce();
  });

  it('retires the exact Context when both identity checkpoint attempts fail', async () => {
    const context = fakeContext();
    const checkpointIdentity = vi.fn().mockRejectedValue(new Error('identity store unavailable'));
    const onContextClosed = vi.fn();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { registry, browser } = harness([context], { checkpointIdentity, onContextClosed });

    await registry.getContext(binding('a'));
    await expect(registry.closeSessionContext('a')).resolves.toBeUndefined();

    expect(checkpointIdentity).toHaveBeenCalledTimes(2);
    expect(context.close).toHaveBeenCalledOnce();
    expect(onContextClosed).toHaveBeenCalledOnce();
    expect(browser.close).toHaveBeenCalledOnce();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining(
      'checkpoint=failed phase=destructive-close',
    ));
  });

  it('reports Context close as the terminal failure when checkpoint and close both fail', async () => {
    const context = fakeContext();
    vi.mocked(context.close).mockRejectedValue(new Error('native close failed'));
    const checkpointIdentity = vi.fn().mockRejectedValue(new Error('identity store unavailable'));
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { registry, browser } = harness([context], { checkpointIdentity });

    await registry.getContext(binding('a'));
    await expect(registry.closeSessionContext('a')).rejects.toMatchObject({
      name: 'BROWSER_CONTEXT_CLOSE_FAILED',
    });

    expect(checkpointIdentity).toHaveBeenCalledTimes(2);
    expect(context.close).toHaveBeenCalledOnce();
    expect(browser.close).not.toHaveBeenCalled();
    await expect(registry.getContext(binding('a'))).resolves.toBeDefined();
    expect(warning.mock.calls.flat().join(' ')).toContain(
      'checkpoint=failed phase=destructive-close',
    );
    expect(warning.mock.calls.flat().join(' ')).toContain('context=close-failed');
  });

  it('cancels a queued checkpoint after close even if the identity service is down', async () => {
    vi.useFakeTimers();
    try {
      const context = fakeContext();
      const checkpointIdentity = vi.fn().mockRejectedValue(new Error('identity store unavailable'));
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { registry } = harness([context], { checkpointIdentity });

      await registry.getContext(binding('a'));
      registry.scheduleCheckpoint('a');
      await registry.closeSessionContext('a');
      await vi.advanceTimersByTimeAsync(45_000);

      expect(checkpointIdentity).toHaveBeenCalledTimes(2);
      expect(context.close).toHaveBeenCalledOnce();
      warning.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it('deduplicates concurrent close while checkpoint failure degrades to diagnostics', async () => {
    const context = fakeContext();
    const checkpointIdentity = vi.fn().mockRejectedValue(new Error('identity store unavailable'));
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { registry } = harness([context], { checkpointIdentity });

    await registry.getContext(binding('a'));
    await Promise.all([
      registry.closeSessionContext('a'),
      registry.closeSessionContext('a'),
    ]);

    expect(checkpointIdentity).toHaveBeenCalledTimes(2);
    expect(context.close).toHaveBeenCalledOnce();
    warning.mockRestore();
  });

  it('lets shutdown finish when identity persistence fails but Context close succeeds', async () => {
    const context = fakeContext();
    const checkpointIdentity = vi.fn().mockRejectedValue(new Error('identity store unavailable'));
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { registry } = harness([context], { checkpointIdentity });

    await registry.getContext(binding('a'));
    await expect(registry.shutdown()).resolves.toBeUndefined();
    expect(context.close).toHaveBeenCalledOnce();
    warning.mockRestore();
  });

  it('does not replay a CAS-rejected local identity value at the next unchanged checkpoint', async () => {
    const staleState = {
      cookies: [{ name: 'session', value: 'stale', domain: 'example.com', path: '/' }],
      origins: [],
    };
    const winningState = {
      cookies: [{ name: 'session', value: 'newer', domain: 'example.com', path: '/' }],
      origins: [],
    };
    const context = fakeContext();
    vi.mocked(context.cookies).mockResolvedValue(staleState.cookies as never);
    const browser = {
      isConnected: vi.fn(() => true),
      newContext: vi.fn(async () => context),
      once: vi.fn(),
      close: vi.fn(async () => {}),
    } as unknown as Browser;
    const checkpointIdentity = vi.fn()
      .mockResolvedValueOnce({ revision: 2, state: winningState, conflictCount: 1 })
      .mockResolvedValueOnce({ revision: 2, state: winningState, conflictCount: 0 });
    const registry = new BrowserContextRegistry({
      readIdentity: vi.fn(async () => ({ revision: 1, state: EMPTY_STATE })),
      checkpointIdentity,
      connectBrowser: async () => browser,
    });

    await registry.getContext(binding('a'));
    await registry.checkpoint('a');
    await registry.checkpoint('a');

    expect(checkpointIdentity).toHaveBeenNthCalledWith(
      2,
      'a',
      { revision: 2, state: winningState },
      staleState,
      staleState,
    );
  });

  it('retires a storage-only backend when the underlying Context disconnects', async () => {
    const context = fakeContext();
    const onContextClosed = vi.fn();
    const { registry } = harness([context], { onContextClosed });

    await registry.getContext(binding('a'));
    await context.close();
    await vi.waitFor(() => expect(onContextClosed).toHaveBeenCalledWith('a'));
  });

  it('keeps Playwright page order and cleans up routes when a borrow ends', async () => {
    const pages = [fakePage('a'), fakePage('b'), fakePage('c')];
    const context = fakeContext();
    vi.mocked(context.pages).mockImplementation(() => pages);
    const { registry } = harness([context]);
    const first = await registry.getContext(binding('a'));
    const handler = vi.fn();
    await first.route('**/*', handler);
    expect(first.pages().map(page => page.url())).toEqual(['a', 'b', 'c']);
    await first.close();
    await first.close();
    expect(context.unroute).toHaveBeenCalledExactlyOnceWith('**/*', handler);
    pages.splice(1, 1);
    const next = await registry.getContext(binding('a'));
    expect(next.pages().map(page => page.url())).toEqual(['a', 'c']);
    await registry.shutdown();
  });

  it('joins simultaneous Context creation and releases only the active borrow listeners', async () => {
    const context = fakeContext();
    const { registry, browser } = harness([context]);
    const [first, second] = await Promise.all([registry.getContext(binding('a')), registry.getContext(binding('a'))]);
    expect(browser.newContext).toHaveBeenCalledOnce();
    const ended = vi.fn();
    const active = vi.fn();
    first.on('page', ended);
    second.on('page', active);
    await first.close();
    (context as unknown as EventEmitter).emit('page', fakePage('live'));
    expect(ended).not.toHaveBeenCalled();
    expect(active).toHaveBeenCalledOnce();
    await second.close();
    await registry.shutdown();
    expect(context.close).toHaveBeenCalledOnce();
  });

  it('surfaces Context close failure without dropping the live owner', async () => {
    const context = fakeContext();
    vi.mocked(context.close).mockRejectedValue(new Error('close failed'));
    const { registry, browser } = harness([context]);

    await registry.getContext(binding('a'));
    await expect(registry.closeSessionContext('a')).rejects.toMatchObject({
      name: 'BROWSER_CONTEXT_CLOSE_FAILED',
    });
    expect(browser.close).not.toHaveBeenCalled();
    await expect(registry.getContext(binding('a'))).resolves.toBeDefined();
  });
});
