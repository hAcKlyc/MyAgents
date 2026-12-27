import type {
  Browser,
  BrowserContext,
  Page,
} from 'playwright';

import type { Assignment } from './worker-protocol';
import {
  type BrowserIdentitySnapshot,
  type BrowserIdentityState,
} from './identity-client';
import { compileBrowserRuntimeSettings } from './runtime-settings';

type BrowserCookie = Parameters<BrowserContext['addCookies']>[0][number];

const CHECKPOINT_DEBOUNCE_MS = 750;
type ContextBinding = Pick<Assignment, 'productSessionId' | 'workspacePath'>;
const CONTEXT_CLOSE_TIMEOUT_MS = 4_000;

interface ContextEntry {
  context: BrowserContext;
  identity: BrowserIdentitySnapshot;
  observedIdentityState: BrowserIdentityState;
  checkpointPromise: Promise<void> | null;
  checkpointRequested: boolean;
  checkpointTimer: ReturnType<typeof setTimeout> | null;
  closePromise: Promise<void> | null;
  finalizePromise: Promise<void> | null;
}

/** The MCP backend owns its listeners and routes. Only the execution thread
 * may retire the real Context after checkpointing. Session handles reconnects. */
type Listener = (...args: unknown[]) => unknown;
type Emitter = {
  on?: (event: string | symbol, listener: Listener) => unknown;
  once?: (event: string | symbol, listener: Listener) => unknown;
  addListener?: (event: string | symbol, listener: Listener) => unknown;
  off?: (event: string | symbol, listener: Listener) => unknown;
  removeListener?: (event: string | symbol, listener: Listener) => unknown;
};

function borrowBrowserContext(context: BrowserContext): BrowserContext {
  const listeners: Array<{
    emitter: Emitter;
    event: string | symbol;
    original: Listener;
    installed: Listener;
  }> = [];
  const routes: Array<{ pattern: unknown; handler: unknown }> = [];
  const pageProxies = new WeakMap<Page, Page>();
  let cleaned = false;

  const removeTrackedListener = (
    emitter: Emitter,
    event: string | symbol,
    original: Listener,
  ): void => {
    for (let index = listeners.length - 1; index >= 0; index -= 1) {
      const tracked = listeners[index];
      if (tracked.emitter !== emitter || tracked.event !== event || tracked.original !== original) {
        continue;
      }
      emitter.removeListener?.(event, tracked.installed);
      listeners.splice(index, 1);
    }
  };

  const wrapEmitter = <T extends Emitter>(
    emitter: T,
    transformArgs?: (event: string | symbol, args: unknown[]) => unknown[],
  ): T => new Proxy(emitter, {
    get(target, property, receiver) {
      if (property === 'on' || property === 'once' || property === 'addListener') {
        return (event: string | symbol, listener: Listener) => {
          const installed: Listener = (...args) => {
            if (property === 'once') {
              const index = listeners.indexOf(tracked);
              if (index !== -1) listeners.splice(index, 1);
            }
            return listener(...(transformArgs?.(event, args) ?? args));
          };
          const tracked = { emitter: target, event, original: listener, installed };
          listeners.push(tracked);
          const method = target[property];
          method?.call(target, event, installed);
          return receiver;
        };
      }
      if (property === 'off' || property === 'removeListener') {
        return (event: string | symbol, listener: Listener) => {
          removeTrackedListener(target, event, listener);
          return receiver;
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const wrapPage = (page: Page): Page => {
    const existing = pageProxies.get(page);
    if (existing) return existing;
    const proxy = wrapEmitter(page as unknown as Emitter) as unknown as Page;
    pageProxies.set(page, proxy);
    proxy.once('close', () => {
      // Allow every upstream close listener to observe the event before
      // releasing this Page's borrow bookkeeping.
      queueMicrotask(() => {
        for (let index = listeners.length - 1; index >= 0; index -= 1) {
          const tracked = listeners[index];
          if (tracked.emitter !== (page as unknown as Emitter)) continue;
          tracked.emitter.removeListener?.(tracked.event, tracked.installed);
          listeners.splice(index, 1);
        }
        pageProxies.delete(page);
      });
    });
    return proxy;
  };

  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    for (const tracked of listeners.splice(0)) {
      tracked.emitter.removeListener?.(tracked.event, tracked.installed);
    }
    for (const route of routes.splice(0)) {
      await Promise.resolve(
        Reflect.apply(context.unroute, context, [route.pattern, route.handler]),
      ).catch(() => {});
    }
  };

  const borrowed = wrapEmitter(
    context as unknown as Emitter,
    (event, args) => event === 'page' && args[0]
      ? [wrapPage(args[0] as Page), ...args.slice(1)]
      : args,
  ) as unknown as BrowserContext;
  return new Proxy(borrowed, {
    get(target, property) {
      if (property === 'close') return cleanup;
      if (property === 'pages') return () => context.pages().map(wrapPage);
      if (property === 'newPage') {
        return async (...args: unknown[]) => wrapPage(
          await Reflect.apply(context.newPage, context, args) as Page,
        );
      }
      if (property === 'route') {
        return async (pattern: unknown, handler: unknown, options?: unknown) => {
          routes.push({ pattern, handler });
          return Reflect.apply(context.route, context, [pattern, handler, options]);
        };
      }
      if (property === 'unroute') {
        return async (pattern: unknown, handler?: unknown) => {
          for (let index = routes.length - 1; index >= 0; index -= 1) {
            if (routes[index].pattern === pattern
              && (handler === undefined || routes[index].handler === handler)) {
              routes.splice(index, 1);
            }
          }
          return Reflect.apply(context.unroute, context, [pattern, handler]);
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export interface BrowserContextRegistryDependencies {
  readIdentity(signal?: AbortSignal): Promise<BrowserIdentitySnapshot>;
  checkpointIdentity(
    productSessionId: string,
    base: BrowserIdentitySnapshot,
    observedBaseState: BrowserIdentityState,
    state: BrowserIdentityState,
    signal?: AbortSignal,
  ): Promise<BrowserIdentitySnapshot & { conflictCount: number }>;
  connectBrowser(signal?: AbortSignal): Promise<Browser>;
  onCheckpoint?(state: 'saved' | 'partial' | 'failed'): void;
  onContextClosed?(productSessionId: string): void;
}

export class BrowserContextRegistry {
  private readonly dependencies: BrowserContextRegistryDependencies;
  private readonly entries = new Map<string, ContextEntry>();
  private readonly contextPromises = new Map<string, Promise<BrowserContext>>();
  private readonly dispose = new AbortController();
  private browser: Browser | null = null;
  private browserPromise: Promise<Browser> | null = null;
  private shutdownPromise: Promise<void> | null = null;

  constructor(dependencies: BrowserContextRegistryDependencies) {
    this.dependencies = dependencies;
  }

  async getContext(binding: ContextBinding, signal?: AbortSignal): Promise<BrowserContext> {
    const { productSessionId } = binding;
    const combined = signal ? AbortSignal.any([signal, this.dispose.signal]) : this.dispose.signal;
    if (combined.aborted) throw new Error('BROWSER_CONTEXT_CANCELLED');
    const existing = this.entries.get(productSessionId);
    if (existing) return borrowBrowserContext(existing.context);
    let pending = this.contextPromises.get(productSessionId);
    if (!pending) {
      pending = this.createContext(binding, combined);
      this.contextPromises.set(productSessionId, pending);
    }
    try {
      const context = await pending;
      if (combined.aborted || this.entries.get(productSessionId)?.context !== context) {
        throw new Error('BROWSER_CONTEXT_CANCELLED');
      }
      return borrowBrowserContext(context);
    } finally {
      if (this.contextPromises.get(productSessionId) === pending) this.contextPromises.delete(productSessionId);
      if (!this.entries.has(productSessionId)) await this.closeSharedBrowserIfIdle();
    }
  }

  private async createContext(
    binding: ContextBinding,
    signal?: AbortSignal,
  ): Promise<BrowserContext> {
    if (signal?.aborted) throw new Error('BROWSER_CONTEXT_CANCELLED');
    const compiled = compileBrowserRuntimeSettings(
      binding.productSessionId,
      binding.workspacePath,
    );

    const identity = await this.dependencies.readIdentity(signal);
    if (identity.recovery) this.dependencies.onCheckpoint?.('partial');
    const browser = await this.getBrowser(signal);
    const context = await browser.newContext(compiled.contextOptions);
    try {
      if (identity.state.cookies.length > 0) {
        await context.addCookies(identity.state.cookies as BrowserCookie[]);
      }
    } catch (error) {
      await context.close().catch(() => {});
      throw error;
    }

    if (signal?.aborted) {
      await context.close();
      const cancelled = new Error('Browser Context creation was cancelled');
      cancelled.name = 'BROWSER_CONTEXT_CANCELLED';
      throw cancelled;
    }

    const entry: ContextEntry = {
      context,
      identity,
      observedIdentityState: identity.state,
      checkpointPromise: null,
      checkpointRequested: false,
      checkpointTimer: null,
      closePromise: null,
      finalizePromise: null,
    };
    this.entries.set(binding.productSessionId, entry);
    context.once('close', () => {
      // BrowserServer emits the Context close event before the client's
      // close RPC has resolved. Disconnecting here loses the acknowledgement.
      if (entry.closePromise) return;
      void this.finalizeClosedEntry(binding.productSessionId, entry).catch(error => {
        console.warn(
          `[browser-host] context=finalize-failed error=${error instanceof Error ? error.name : 'unknown'}`,
        );
      });
    });
    return context;
  }

  private async getBrowser(signal?: AbortSignal): Promise<Browser> {
    if (this.browser?.isConnected()) return this.browser;
    if (!this.browserPromise) {
      this.browserPromise = this.dependencies.connectBrowser(signal)
        .then(browser => {
          this.browser = browser;
          browser.once('disconnected', () => {
            if (this.browser === browser) {
              this.browser = null;
              this.browserPromise = null;
            }
          });
          return browser;
        })
        .catch(error => {
          this.browserPromise = null;
          throw error;
        });
    }
    return this.browserPromise;
  }

  scheduleCheckpoint(productSessionId: string): void {
    const entry = this.entries.get(productSessionId);
    if (!entry) return;
    if (entry.checkpointTimer) clearTimeout(entry.checkpointTimer);
    entry.checkpointTimer = setTimeout(() => {
      entry.checkpointTimer = null;
      void this.checkpoint(productSessionId).catch(error => {
        console.warn(
          `[browser-host] checkpoint=failed code=BROWSER_IDENTITY_CHECKPOINT_FAILED error=${error instanceof Error ? error.name : 'unknown'}`,
        );
      });
    }, CHECKPOINT_DEBOUNCE_MS);
    entry.checkpointTimer.unref?.();
  }

  async checkpoint(productSessionId: string): Promise<void> {
    const entry = this.entries.get(productSessionId);
    if (!entry) return;
    if (entry.checkpointTimer) {
      clearTimeout(entry.checkpointTimer);
      entry.checkpointTimer = null;
    }
    // A later trigger needs a snapshot taken after that trigger, including
    // final close. Coalesce triggers during a commit into one follow-up read.
    entry.checkpointRequested = true;
    if (entry.checkpointPromise) return entry.checkpointPromise;

    // Assign admission before executing even synchronously failing mocks/APIs.
    entry.checkpointPromise = Promise.resolve().then(async () => {
      try {
        do {
          entry.checkpointRequested = false;
          // `storageState()` materializes every non-visible Web Storage origin in
          // a real Playwright page. In headed Chromium that leaks as a temporary
          // tab cycling through historical sites. Managed Browser identity is
          // therefore deliberately cookie-only and uses page-free cookie APIs.
          const state: BrowserIdentityState = {
            cookies: await entry.context.cookies() as unknown as Array<Record<string, unknown>>,
            origins: [],
          };
          const result = await this.dependencies.checkpointIdentity(
            productSessionId,
            entry.identity,
            entry.observedIdentityState,
            state,
          );
          entry.identity = { revision: result.revision, state: result.state };
          // Diff future checkpoints against what this Context actually held, not
          // against a conflicting value another Session committed to the Store.
          entry.observedIdentityState = state;
          this.dependencies.onCheckpoint?.(result.conflictCount > 0 ? 'partial' : 'saved');
          console.info(
            `[browser-host] checkpoint=committed revision=${result.revision} conflictCount=${result.conflictCount}`,
          );
        } while (entry.checkpointRequested);
      } catch (error) {
        this.dependencies.onCheckpoint?.('failed');
        throw error;
      } finally {
        // Release ownership in the operation's continuation itself: an outer
        // .finally leaves a microtask gap where a new trigger can join a loop
        // that has already ended and silently lose its required snapshot.
        entry.checkpointPromise = null;
      }
    });
    return entry.checkpointPromise;
  }

  private async checkpointBeforeDestructiveClose(productSessionId: string): Promise<void> {
    try {
      await this.checkpoint(productSessionId);
    } catch {
      try {
        // A retry safely reconciles both transport outcomes: if the first
        // commit reached Rust, CAS returns the authoritative state; if it did
        // not, the same Context state is committed now.
        await this.checkpoint(productSessionId);
      } catch {
        const error = new Error('Browser identity checkpoint could not be confirmed');
        error.name = 'BROWSER_IDENTITY_CHECKPOINT_FAILED';
        throw error;
      }
    }
  }

  private finalizeClosedEntry(productSessionId: string, entry: ContextEntry): Promise<void> {
    if (entry.finalizePromise) return entry.finalizePromise;
    entry.finalizePromise = (async () => {
      if (this.entries.get(productSessionId) === entry) this.entries.delete(productSessionId);
      if (entry.checkpointTimer) {
        clearTimeout(entry.checkpointTimer);
        entry.checkpointTimer = null;
      }
      this.dependencies.onContextClosed?.(productSessionId);
      await this.closeSharedBrowserIfIdle();
    })();
    return entry.finalizePromise;
  }

  async closeSessionContext(productSessionId: string): Promise<void> {
    const entry = this.entries.get(productSessionId);
    if (!entry) return;
    if (entry.closePromise) return entry.closePromise;
    entry.closePromise = (async () => {
      let checkpointFailure: unknown;
      try {
        await this.checkpointBeforeDestructiveClose(productSessionId);
      } catch (error) {
        checkpointFailure = error;
        // Browser Identity owns persistence, not Context lifetime. Once the
        // Product Session has asked to retire this exact Context, an identity
        // outage is a bounded data-risk diagnostic and cannot veto close.
        console.warn(
          `[browser-host] checkpoint=failed phase=destructive-close code=BROWSER_IDENTITY_CHECKPOINT_FAILED error=${error instanceof Error ? error.name : 'unknown'}`,
        );
      }
      let closeTimeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          entry.context.close(),
          new Promise<never>((_resolve, reject) => {
            closeTimeout = setTimeout(
              () => reject(new Error('Browser Context close timed out')),
              CONTEXT_CLOSE_TIMEOUT_MS,
            );
            closeTimeout.unref?.();
          }),
        ]);
      } catch (closeFailure) {
        console.warn(
          `[browser-host] context=close-failed phase=destructive-close checkpoint=${checkpointFailure ? 'failed' : 'committed'} error=${closeFailure instanceof Error ? closeFailure.name : 'unknown'}`,
        );
        const error = new Error('The browser context could not be closed');
        error.name = 'BROWSER_CONTEXT_CLOSE_FAILED';
        throw error;
      } finally {
        if (closeTimeout) clearTimeout(closeTimeout);
      }
      await this.finalizeClosedEntry(productSessionId, entry);
    })().finally(() => {
      entry.closePromise = null;
    });
    return entry.closePromise;
  }

  private async closeSharedBrowserIfIdle(): Promise<void> {
    if (
      !this.browser
      || this.contextPromises.size > 0
      || this.entries.size > 0
    ) return;
    const browser = this.browser;
    this.browser = null;
    this.browserPromise = null;
    await browser.close().catch(() => {});
  }

  private async closeAll(): Promise<void> {
    const pendingContexts = [...this.contextPromises.values()];
    this.dispose.abort();
    await Promise.allSettled(pendingContexts);
    const closeResults = await Promise.allSettled(
      [...this.entries.keys()].map(sessionId => this.closeSessionContext(sessionId)),
    );
    const closeFailure = closeResults.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (closeFailure) throw closeFailure.reason;
    if (this.browser) await this.browser.close();
    this.browser = null;
    this.browserPromise = null;
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownPromise = this.closeAll();
    return this.shutdownPromise;
  }
}
