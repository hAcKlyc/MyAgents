import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve, relative, isAbsolute, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type {
  BrowserAction,
  BrowserSessionState,
} from '../../shared/browserSession';
import { emitPerfTrace } from '../utils/perf-trace';
import type { VerifiedBrowserCapability } from './capability-client';
import {
  BrowserEffects,
  type BrowserExecution,
  type BrowserTerminal,
  type MarkerWriter,
} from './execution';
import {
  UnconfirmedBrowserAcquire,
  type BrowserAssignment,
  type WorkerClient,
  type WorkerReply,
} from './worker-client';

export interface BrowserExecutionDependencies {
  client: WorkerClient;
  authorize(binding: VerifiedBrowserCapability): BrowserExecution;
  marker: MarkerWriter;
  stillSelected?(target: BrowserAssignment): boolean;
}
type Call = {
  connection: string;
  requestSignal: AbortSignal;
  args: Record<string, unknown>;
  name: string;
  owner: BrowserExecution;
  binding: VerifiedBrowserCapability;
  cancel: AbortController;
  expires: number;
  operationId: string;
  settle: (value: CallToolResult) => void;
  generation: number;
  startedAt?: number;
  dispatchedAt?: number;
  pageEpoch?: string;
};
const REATTACH_MS = 15_000;
const RESPONSE_RESERVE = 1000;
const pureReads = new Set([
  'browser_snapshot',
  'browser_console_messages',
  'browser_network_requests',
  'browser_take_screenshot',
]);
const isModalAnswer = (name: string) =>
  name === 'browser_handle_dialog' || name === 'browser_file_upload';

const guidance: Record<string, string> = {
  BROWSER_STALE_REFERENCE:
    'The target changed. Request a fresh snapshot and use only its references.',
  BROWSER_CAPACITY_BUSY:
    'No browser slot available. Continue independent work.',
  BROWSER_DISABLED:
    'Browser selection or authorization changed. Continue independent work.',
  BROWSER_PAGE_LOST:
    'The original page is gone. Do not apply old actions to a new page.',
  BROWSER_PAGE_NOT_OPEN:
    'The browser did not open. Navigate to the intended page before using other page tools.',
  BROWSER_BUSY: 'Browser is busy. Continue independent work.',
  BROWSER_CLEANUP_PENDING:
    'The previous browser is still closing. Continue independent work.',
  BROWSER_HANDOFF_BLOCKED:
    'Manual control is pending. Do not start another browser action.',
  BROWSER_MANUAL:
    'The user controls this browser. Wait for handback before acting.',
  BROWSER_MODE_CONFLICT:
    'Close this browser before changing window mode. Unsaved form data will be lost.',
  BROWSER_CANCELLED: 'The operation was cancelled before dispatch.',
  BROWSER_NOT_EXECUTED:
    'The browser operation did not start. Continue independent work.',
  BROWSER_DELIVERY_UNCONFIRMED:
    'The previous action returned a result, but its delivery was not confirmed. Do not repeat it. Inspect the current page to verify.',
  BROWSER_OUTCOME_UNKNOWN:
    'The action or its delivery is unconfirmed. Do not repeat it. Verify the result or end this step.',
  BROWSER_FILE_ACCESS_DENIED: 'File outside the authorized workspace.',
  BROWSER_RESOURCE_NOT_READY:
    'Check browser installation in Skills and tools. Continue independent work.',
  BROWSER_RESOURCE_NOT_INSTALLED:
    'Browser resources are not installed. Continue independent work. Installation is available in Tools.',
  BROWSER_RESOURCE_UNSUPPORTED:
    'This platform does not support the managed browser. Continue independent work.',
  BROWSER_CHECKPOINT_FAILED:
    'The page closed, but not all login changes could be saved.',
  BROWSER_STALE_TARGET: 'The page changed. Read it again before acting.',
  BROWSER_INTERRUPTED:
    'Reading was interrupted. Inspect the current page before continuing.',
};
export function toolFailure(code: string): CallToolResult {
  const key = /^BROWSER_[A-Z_]{1,68}$/.test(code)
    ? code
    : 'BROWSER_NOT_EXECUTED';
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text:
          key +
          ' ' +
          (guidance[key] ?? 'Browser unavailable. Continue independent work.'),
      },
    ],
  };
}

export async function authorizedUploadPaths(
  root: string,
  paths: unknown,
): Promise<string[] | undefined> {
  if (paths === undefined) return;
  if (
    !Array.isArray(paths) ||
    paths.length > 256 ||
    paths.some((path) => typeof path !== 'string')
  )
    throw new Error('Invalid files');
  const base = await realpath(root);
  return Promise.all(
    paths.map(async (path: string) => {
      const actual = await realpath(resolve(base, path));
      const diff = relative(base, actual);
      if (diff === '..' || diff.startsWith('..' + sep) || isAbsolute(diff))
        throw new Error('Invalid root');
      return actual;
    }),
  );
}

export class SessionBrowser {
  private readonly effects: BrowserEffects;
  private assignment?: BrowserAssignment;
  private generation = 0;
  private state: BrowserSessionState = {
    sessionId: '',
    revision: 0,
    headless: false,
    page: 'idle',
    active: false,
  };
  private readonly queue: Call[] = [];
  private running?: Call;
  private modalAnswer?: Call;
  private modalWait?: { call: Call; finish: (unknown: boolean) => void };
  private reconnect?: ReturnType<typeof setTimeout>;
  private closing?: Promise<boolean>;
  private retiring?: () => Promise<boolean>;
  private cleanupTimer?: ReturnType<typeof setTimeout>;
  private paused = false;
  private readonly owners = new Set<string>();
  private disposed = false;
  private openedBefore = false;
  private pageEpoch?: string;
  private activeRoot?: string;
  private pageOwner?: BrowserExecution;
  private endedDuringHandoff?: BrowserAssignment;
  private pageCheck?: ReturnType<typeof setTimeout>;
  private readonly delivered = new WeakMap<AbortSignal, BrowserExecution>();

  constructor(private deps: BrowserExecutionDependencies) {
    this.effects = new BrowserEffects(
      deps.marker,
      (owner) => this.unconfirmed(owner),
      (terminal) => this.finishBackgroundTurn(terminal),
    );
  }
  private finishBackgroundTurn(terminal: BrowserTerminal) {
    // A periodic Task may keep both the Sidecar and MCP connection between
    // runs. Retire only a page opened by this run, never a user's existing
    // form, a manual handoff, another turn's page or the outer connection.
    const owner = this.pageOwner;
    if (
      !owner ||
      !this.assignment ||
      this.manual ||
      owner.sessionId !== terminal.sessionId ||
      owner.turnId !== terminal.turnId ||
      owner.root !== this.activeRoot ||
      this.queue.some((item) => item.owner.turnId !== owner.turnId)
    )
      return;
    const unfinished =
      this.state.unknown ||
      this.state.deliveryUnconfirmed ||
      this.paused ||
      this.modalWait ||
      terminal.status !== 'complete';
    if (
      terminal.turnOwner?.kind !== 'task' &&
      !(terminal.turnOwner?.kind === 'goal' && unfinished)
    )
      return;
    if (this.running || this.modalWait || this.modalAnswer)
      this.set({ unknown: true });
    if (this.paused) {
      // The handoff acknowledgement may be in flight or lost. Only an
      // observed non-manual page can be returned to the pool.
      this.endedDuringHandoff = this.assignment;
      if (this.state.reason === 'BROWSER_HANDOFF_BLOCKED')
        void this.control('status');
      return;
    }
    void this.release('idle');
  }
  private set(patch: Partial<BrowserSessionState>) {
    this.state = { ...this.state, ...patch, revision: this.state.revision + 1 };
  }
  status() {
    return { ...this.state };
  }
  get manual() {
    return this.state.page === 'manual';
  }

  isBusinessConnection(connection: string) {
    return this.owners.has(connection);
  }
  private hold(connection: string) {
    clearTimeout(this.reconnect);
    this.owners.add(connection);
  }
  detach(connection: string) {
    this.effects.disconnected(connection);
    if (!this.owners.delete(connection)) return;
    if (this.modalWait?.call.connection === connection) {
      this.set({ unknown: true });
      void this.release('lost');
      return;
    }
    this.scheduleRelease();
  }
  private scheduleRelease() {
    if (
      this.owners.size ||
      this.running ||
      this.manual ||
      !this.assignment ||
      this.disposed
    )
      return;
    const expected = this.assignment;
    clearTimeout(this.reconnect);
    this.reconnect = setTimeout(() => {
      if (this.assignment === expected && !this.owners.size && !this.manual)
        void this.release('lost');
    }, REATTACH_MS);
    this.reconnect.unref();
  }

  // The user can close a window while its Tab is hidden. UI polling is
  // optional, so the owning Session must also retire vanished pages.
  private monitorPage() {
    clearTimeout(this.pageCheck);
    if (!this.assignment || this.disposed) return;
    const target = this.assignment;
    this.pageCheck = setTimeout(() => {
      if (target === this.assignment && !this.disposed)
        void this.control('status');
    }, 10_000);
    this.pageCheck.unref();
  }

  private release(
    page: 'lost' | 'idle',
    cancelling?: Promise<unknown>,
  ): Promise<boolean> {
    clearTimeout(this.reconnect);
    clearTimeout(this.pageCheck);
    this.pageEpoch = undefined;
    if (this.closing) return this.closing;
    const target = this.assignment;
    this.assignment = undefined;
    this.pageOwner = undefined;
    this.endedDuringHandoff = undefined;
    this.owners.clear();
    this.paused = false;
    this.generation++;
    this.modalWait?.finish(true);
    this.modalWait = undefined;
    this.dropQueue('BROWSER_PAGE_LOST');
    this.set({
      page,
      reason: undefined,
      lastSuccessAt: undefined,
      instance: undefined,
      headless: page === 'lost' && this.state.headless,
    });
    if (!target) return this.retire(this.retiring);
    return this.retire(async () => {
      if (cancelling) await cancelling;
      return this.deps.client.release(target);
    });
  }

  // No other page may use this Session's slot until Rust confirms release.
  // A lost acknowledgement is safe to retry with the exact assignment ID.
  private retire(cleanup?: () => Promise<boolean>): Promise<boolean> {
    if (!cleanup) return Promise.resolve(true);
    if (this.closing) return this.closing;
    clearTimeout(this.cleanupTimer);
    this.retiring = cleanup;
    this.closing = cleanup()
      .catch(() => false)
      .then((ok) => {
        if (ok) {
          this.retiring = undefined;
          if (this.state.reason === 'BROWSER_CLEANUP_PENDING')
            this.set({ reason: undefined });
        } else {
          this.set({ reason: 'BROWSER_CLEANUP_PENDING' });
          if (!this.disposed) {
            this.cleanupTimer = setTimeout(
              () => void this.retire(cleanup),
              5000,
            );
            this.cleanupTimer.unref();
          }
        }
        return ok;
      })
      .finally(() => {
        this.closing = undefined;
      });
    return this.closing;
  }

  private dropQueue(code: string, root?: string) {
    for (const item of this.queue.splice(0)) {
      if (root !== undefined && item.owner.root !== root) this.queue.push(item);
      else item.settle(toolFailure(code));
    }
  }

  async control(
    action: BrowserAction,
    instance?: string,
  ): Promise<BrowserSessionState> {
    const target = this.assignment;
    if (action !== 'status' && instance !== this.state.instance)
      return { ...this.state, reason: 'BROWSER_STALE_TARGET' };
    if (
      target &&
      this.deps.stillSelected &&
      action !== 'stop' &&
      action !== 'close' &&
      this.state.page !== 'stopping'
    ) {
      let selected = false;
      try {
        selected = this.deps.stillSelected(target);
      } catch {
        /* An unreadable assignment cannot keep a background page alive. */
      }
      if (!selected) {
        const closed = await this.control('close', this.state.instance);
        return { ...closed, reason: 'BROWSER_DISABLED' };
      }
    }
    if (action === 'status') {
      this.monitorPage();
      if (
        target &&
        !this.running &&
        !this.modalWait &&
        !this.modalAnswer &&
        this.state.page !== 'stopping'
      ) {
        const revision = this.state.revision;
        const r = await this.deps.client
          .send(target, 'control', { action }, AbortSignal.timeout(1500))
          .catch(() => undefined);
        if (target === this.assignment && revision === this.state.revision) {
          if (!r) {
            // A single failed status probe is not evidence the page died.
            if (this.state.reason === 'BROWSER_RECONNECTING')
              void this.release('lost');
            else this.set({ reason: 'BROWSER_RECONNECTING' });
          } else if (
            !r.ok ||
            r.pageState === 'closed' ||
            r.pageState === 'lost'
          ) {
            void this.release('lost');
          } else if (
            this.paused &&
            this.state.page === 'manual' &&
            r.pageState === 'open' &&
            r.pageEpoch
          ) {
            // A completed handback can lose its reply. Worker publishes the
            // new epoch only after it has selected and read the active page.
            this.apply(r);
            this.resume(r);
          } else if (
            this.paused &&
            r.pageState === 'manual' &&
            this.state.page !== 'manual'
          ) {
            this.apply(r);
          } else if (
            this.endedDuringHandoff === target &&
            r.pageState === 'open'
          ) {
            void this.release('idle');
          } else if (
            this.state.reason === 'BROWSER_RECONNECTING' ||
            (r.saveState && r.saveState !== this.state.saved)
          ) {
            this.set({
              saved: r.saveState ?? this.state.saved,
              reason:
                this.state.reason === 'BROWSER_RECONNECTING'
                  ? undefined
                  : this.state.reason,
            });
          }
        }
      }
      return this.status();
    }
    if (action === 'stop' || action === 'close') {
      this.dropQueue('BROWSER_CANCELLED');
      if (this.running || this.modalAnswer) this.set({ page: 'stopping' });
      this.running?.cancel.abort(action);
      this.modalAnswer?.cancel.abort(action);
      if (this.modalWait) this.set({ unknown: true });
      if (
        action === 'close' &&
        target &&
        !this.running &&
        !this.modalWait &&
        !this.modalAnswer
      ) {
        this.paused = true;
        this.set({ page: 'stopping' });
        const reply = await this.deps.client
          .send(
            target,
            'execute',
            {
              name: 'browser_close',
              timeoutMs: 4200,
              arguments: {},
              operationId: randomUUID(),
            },
            AbortSignal.timeout(4500),
          )
          .catch(() => undefined);
        if (target !== this.assignment) return this.status();
        this.set({
          saved: reply?.saveState ?? (reply?.ok ? undefined : 'failed'),
        });
      }
      if (action === 'close') await this.release('idle');
      else if (this.modalWait) void this.release('lost');
      return this.status();
    }
    if (!target || target.headless || this.closing)
      return { ...this.state, reason: 'BROWSER_PAGE_LOST' };
    if (action === 'takeover') {
      this.paused = true;
      this.dropQueue('BROWSER_MANUAL');
      this.set({ page: 'stopping' });
    }
    const signal = AbortSignal.timeout(4500);
    try {
      if (action === 'takeover') {
        while (this.running || this.modalWait || this.modalAnswer)
          await delay(50, null, { signal });
      }
      if (target !== this.assignment) return this.status();
      const r = await this.deps.client.send(
        target,
        'control',
        { action, timeoutMs: 4000 },
        signal,
      );
      if (target !== this.assignment) return this.status();
      if (!r.ok && r.pageState === 'manual') {
        this.apply(r);
        return this.status();
      }
      if (!r.ok || (action === 'takeover' && r.pageState !== 'manual'))
        throw new Error('Control incomplete');
      this.apply(r);
      if (action === 'resume') this.resume(r);
    } catch {
      if (target === this.assignment) {
        if (action === 'takeover') {
          // A timeout does not transfer ownership or authorize closing
          // a live form. Stay paused until explicit takeover or close.
          this.set({
            page: this.modalWait ? 'modal' : 'open',
            reason: 'BROWSER_HANDOFF_BLOCKED',
          });
          if (this.endedDuringHandoff === target) void this.control('status');
        } else this.set({ reason: 'BROWSER_CONTROL_FAILED' });
      }
    }
    return this.status();
  }

  private resume(r: WorkerReply) {
    this.pageEpoch = r.pageEpoch;
    this.paused = false;
    this.generation++;
    this.scheduleRelease();
  }

  private apply(r: WorkerReply) {
    if (r.pageState === 'manual') this.endedDuringHandoff = undefined;
    const page = r.pageState === 'closed' ? 'idle' : r.pageState;
    this.set({
      ...(page && { page }),
      ...(r.saveState && { saved: r.saveState }),
      reason:
        this.paused &&
        this.state.reason === 'BROWSER_HANDOFF_BLOCKED' &&
        page !== 'manual'
          ? 'BROWSER_HANDOFF_BLOCKED'
          : r.result?.isError
            ? 'BROWSER_EXECUTION_FAILED'
            : r.ok
              ? undefined
              : r.code,
      ...((!r.ok || r.result?.isError) && { lastSuccessAt: undefined }),
      ...(r.outcomeUnknown && { unknown: true }),
    });
  }

  private uncertainCode(owner: BrowserExecution) {
    return owner.root === this.activeRoot &&
      this.state.deliveryUnconfirmed &&
      !this.state.unknown
      ? 'BROWSER_DELIVERY_UNCONFIRMED'
      : 'BROWSER_OUTCOME_UNKNOWN';
  }

  call(
    connection: string,
    binding: VerifiedBrowserCapability,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<CallToolResult> {
    if (this.disposed || signal.aborted)
      return Promise.resolve(toolFailure('BROWSER_CANCELLED'));
    const answer = !!this.modalWait && isModalAnswer(name);
    if ((this.manual || this.paused) && !answer)
      return Promise.resolve(toolFailure('BROWSER_MANUAL'));
    if ((this.queue.length >= 16 && !answer) || (answer && this.modalAnswer))
      return Promise.resolve(toolFailure('BROWSER_BUSY'));
    let owner: BrowserExecution;
    try {
      owner = this.deps.authorize(binding);
    } catch {
      return Promise.resolve(toolFailure('BROWSER_DISABLED'));
    }
    if (answer && this.modalWait) {
      const original = this.modalWait.call;
      if (
        original.owner.turnId !== owner.turnId ||
        original.owner.root !== owner.root ||
        original.connection !== connection
      )
        return Promise.resolve(toolFailure('BROWSER_STALE_TARGET'));
    }
    if (this.state.sessionId && this.state.sessionId !== owner.sessionId)
      return Promise.resolve(toolFailure('BROWSER_DISABLED'));
    if (
      name !== 'browser_close' &&
      (!pureReads.has(name) || args.filename !== undefined) &&
      this.effects.blocked(owner, connection)
    )
      return Promise.resolve(toolFailure(this.uncertainCode(owner)));
    if (this.modalWait && name === 'browser_close') {
      this.set({ unknown: true });
      this.modalAnswer?.cancel.abort();
      void this.release('idle');
      return Promise.resolve(toolFailure('BROWSER_OUTCOME_UNKNOWN'));
    }
    this.set({ sessionId: owner.sessionId });
    this.hold(connection);
    const budget =
      name === 'browser_run_code'
        ? 15_000
        : name === 'browser_navigate' || name === 'browser_wait_for'
          ? 58_000
          : 30_000;
    const queuedAt = performance.now();
    const initialPage = this.state.page;
    const first = !this.openedBefore && name !== 'browser_close';
    if (first) this.openedBefore = true;
    const cancel = new AbortController();
    const remember = () => {
      const owner = this.delivered.get(cancel.signal);
      if (owner) this.delivered.set(signal, owner);
    };
    return new Promise<CallToolResult>((resolveCall) => {
      let settled = false;
      const abort = () => cancel.abort();
      const timer = setTimeout(abort, budget - RESPONSE_RESERVE);
      timer.unref();
      const item: Call = {
        connection,
        requestSignal: signal,
        binding,
        owner,
        name,
        args,
        cancel,
        operationId: randomUUID(),
        expires: performance.now() + budget - RESPONSE_RESERVE,
        generation: this.generation,
        pageEpoch: this.pageEpoch,
        settle: (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          remember();
          resolveCall(result);
          // Local diagnostics only. Never include RPC IDs, arguments, paths,
          // browser responses or caller-provided names.
          const end = performance.now();
          emitPerfTrace({
            trace: 'runtime',
            phase: 'browser_operation',
            runtime: owner.runtime,
            status: result.isError
              ? end >= item.expires
                ? 'timeout'
                : 'error'
              : 'ok',
            durationMs: end - queuedAt,
            detail: {
              backend: 'managed',
              platform: process.platform,
              source: owner.runtimeSource,
              action:
                name === 'browser_close'
                  ? 'close'
                  : name === 'browser_navigate'
                    ? 'navigate'
                    : pureReads.has(name)
                      ? 'read'
                      : name === 'browser_run_code'
                        ? 'script'
                        : 'action',
              first,
              recovery: initialPage === 'lost',
              warm: initialPage === 'open',
              headless: this.state.headless,
              page: this.state.page,
              queuedMs: (item.startedAt ?? end) - queuedAt,
              prepareMs:
                item.startedAt === undefined
                  ? undefined
                  : (item.dispatchedAt ?? end) - item.startedAt,
              executeMs:
                item.dispatchedAt === undefined
                  ? undefined
                  : end - item.dispatchedAt,
              cancelled: cancel.signal.aborted,
              unknown: this.state.unknown ?? false,
            },
          });
        },
      };
      signal.addEventListener('abort', abort, { once: true });
      cancel.signal.addEventListener(
        'abort',
        () => {
          const index = this.queue.indexOf(item);
          if (index >= 0) this.queue.splice(index, 1);
          // A pending metadata write or release may not support cancellation.
          // End the caller's wait now. Keep execution serialized until the
          // outstanding work is fenced and a late return passes valid().
          if (item.dispatchedAt === undefined)
            item.settle(toolFailure('BROWSER_CANCELLED'));
          else if (this.delivered.has(cancel.signal)) {
            this.effects.uncertain(owner);
            this.dropQueue('BROWSER_OUTCOME_UNKNOWN');
            this.set({ unknown: true });
            item.settle(toolFailure('BROWSER_OUTCOME_UNKNOWN'));
          } else item.settle(toolFailure('BROWSER_INTERRUPTED'));
        },
        { once: true },
      );
      if (answer) {
        this.modalAnswer = item;
        void this.execute(item)
          .then(item.settle, () =>
            item.settle(toolFailure('BROWSER_INTERRUPTED')),
          )
          .finally(() => {
            this.modalAnswer = undefined;
          });
      } else {
        this.queue.push(item);
        this.pump();
      }
    });
  }
  private pump() {
    if (this.running || this.modalWait || this.disposed) return;
    if (this.paused) {
      this.scheduleRelease();
      return;
    }
    const item = this.queue.shift();
    if (!item) {
      this.scheduleRelease();
      return;
    }
    this.running = item;
    this.set({ active: true });
    void this.execute(item)
      .then(item.settle, () => item.settle(toolFailure('BROWSER_NOT_EXECUTED')))
      .finally(() => {
        this.running = undefined;
        this.set({
          active: false,
          ...(this.state.page === 'stopping' && !this.paused
            ? { page: this.assignment ? 'open' : 'idle' }
            : {}),
        });
        this.pump();
      });
  }
  private valid(item: Call) {
    if (
      this.disposed ||
      item.cancel.signal.aborted ||
      item.generation !== this.generation
    )
      return false;
    try {
      const current = this.deps.authorize(item.binding);
      return (
        current.sessionId === item.owner.sessionId &&
        current.workspacePath === item.owner.workspacePath &&
        current.turnId === item.owner.turnId &&
        current.root === item.owner.root
      );
    } catch {
      return false;
    }
  }

  private async execute(item: Call): Promise<CallToolResult> {
    item.startedAt = performance.now();
    const {
      name,
      owner,
      operationId,
      cancel: { signal },
    } = item;
    if (this.retiring && !this.closing) void this.retire(this.retiring);
    if (this.closing) {
      const closed = this.closing;
      await new Promise<void>((resolve) => {
        const stop = () => resolve();
        signal.addEventListener('abort', stop, { once: true });
        void closed.finally(() => {
          signal.removeEventListener('abort', stop);
          resolve();
        });
      });
    }
    if (signal.aborted) return toolFailure('BROWSER_CANCELLED');
    if (this.retiring) return toolFailure('BROWSER_CLEANUP_PENDING');
    if (!this.valid(item)) return toolFailure('BROWSER_STALE_TARGET');
    // A first script can open and replace a page before we learn any epoch.
    if (
      !item.pageEpoch &&
      this.pageEpoch &&
      name !== 'browser_snapshot' &&
      name !== 'browser_close'
    )
      return toolFailure('BROWSER_STALE_TARGET');
    if (this.activeRoot !== owner.root) {
      this.activeRoot = owner.root;
      this.set({ unknown: undefined, deliveryUnconfirmed: undefined });
    }
    if (name === 'browser_close' && !this.assignment) {
      if (this.state.page === 'lost') await this.release('idle');
      else if (this.state.headless) this.set({ headless: false, reason: undefined });
      return { content: [{ type: 'text', text: 'Browser closed.' }] };
    }
    const args = { ...item.args };
    const mode = args.headless;
    delete args.headless;
    if (
      mode !== undefined &&
      (name !== 'browser_navigate' ||
        typeof mode !== 'boolean' ||
        ((this.assignment || this.state.page === 'lost') &&
          mode !== this.state.headless))
    )
      return toolFailure('BROWSER_MODE_CONFLICT');
    const previous = this.state.page;
    const effect =
      name !== 'browser_close' &&
      (!pureReads.has(name) ||
        args.filename !== undefined ||
        previous !== 'open');
    if (effect && this.effects.blocked(owner, item.connection))
      return toolFailure(this.uncertainCode(owner));
    if (name === 'browser_file_upload') {
      try {
        args.paths = await authorizedUploadPaths(
          owner.workspacePath,
          args.paths,
        );
      } catch {
        return toolFailure('BROWSER_FILE_ACCESS_DENIED');
      }
    }
    if (!this.assignment) {
      if (this.state.page === 'lost' && name !== 'browser_navigate')
        return toolFailure('BROWSER_PAGE_LOST');
      // A failed first allocation has no page to inspect. An implicit
      // snapshot must not turn a requested background run into a visible one.
      // Before the first successful allocation an explicit mode may still change.
      if (this.state.headless && name !== 'browser_navigate')
        return toolFailure('BROWSER_PAGE_NOT_OPEN');
      const headless = mode === undefined ? this.state.headless : mode === true;
      this.set({ page: 'opening', headless, reason: undefined });
      try {
        const acquired = await this.deps.client.acquire(
          owner.sessionId,
          headless,
          signal,
        );
        if (
          !this.valid(item) ||
          acquired.productSessionId !== owner.sessionId ||
          resolve(acquired.workspacePath) !== resolve(owner.workspacePath)
        ) {
          await this.retire(() => this.deps.client.release(acquired));
          if (this.state.page === 'opening') this.set({ page: previous });
          return toolFailure('BROWSER_DISABLED');
        }
        this.assignment = acquired;
        this.pageOwner = owner;
        this.monitorPage();
        this.set({ instance: randomUUID(), lastSuccessAt: undefined });
      } catch (error) {
        if (error instanceof UnconfirmedBrowserAcquire)
          void this.retire(error.cancelReservation);
        const reason = signal.aborted
          ? 'BROWSER_CANCELLED'
          : error instanceof Error && /^BROWSER_[A-Z_]+$/.test(error.name)
            ? error.name
            : 'BROWSER_BUSY';
        if (this.state.page === 'opening') this.set({ page: previous, reason });
        return toolFailure(reason);
      }
    }
    const target = this.assignment;
    if (this.pageOwner?.root === owner.root) this.pageOwner = owner;
    const discardUnopened = () => {
      if (target !== this.assignment || this.state.page !== 'opening') return;
      // No page has been dispatched. Other connections queued their own
      // first request and do not belong to this cancelled caller.
      clearTimeout(this.pageCheck);
      this.assignment = undefined;
      this.pageOwner = undefined;
      this.set({
        page: previous,
        instance: undefined,
      });
      void this.retire(() => this.deps.client.release(target));
    };
    let finish: ((unknown: boolean) => void) | undefined;
    if (effect) {
      try {
        const commit = await this.effects.begin(owner);
        if (!commit) {
          discardUnopened();
          const reason = this.uncertainCode(owner);
          if (reason === 'BROWSER_OUTCOME_UNKNOWN') this.set({ unknown: true });
          return toolFailure(reason);
        }
        finish = commit;
      } catch {
        discardUnopened();
        this.set({ reason: 'BROWSER_NOT_EXECUTED' });
        return toolFailure('BROWSER_NOT_EXECUTED');
      }
    }
    if (
      !this.valid(item) ||
      target !== this.assignment ||
      performance.now() >= item.expires
    ) {
      finish?.(false);
      discardUnopened();
      return toolFailure('BROWSER_CANCELLED');
    }
    // Detach the interrupted page before the caller can submit a new input.
    // Both the cancel reply and the Rust release belong to the old assignment.
    const interrupt = () => {
      if (target !== this.assignment) return;
      const cancelling = this.deps.client
        .send(target, 'cancel', { operationId }, AbortSignal.timeout(500))
        .catch(() => {});
      void this.release(
        this.disposed || signal.reason === 'close' ? 'idle' : 'lost',
        cancelling,
      );
    };
    try {
      signal.addEventListener('abort', interrupt, { once: true });
      item.dispatchedAt = performance.now();
      if (effect) this.delivered.set(signal, owner);
      const r = await this.deps.client.send(
        target,
        'execute',
        {
          operationId,
          name,
          // Captured at queue admission. Scripts and clicks can change the
          // selected document even when the next operation has no ref.
          pageEpoch: item.pageEpoch,
          arguments: args,
          timeoutMs: Math.max(1, Math.floor(item.expires - performance.now())),
        },
        signal,
      );
      if (target !== this.assignment || signal.aborted)
        throw new Error('Interrupted');
      this.apply(r);
      // A completed action can lose its receipt even when the script
      // closed the last page or finished after a dialog was answered.
      const clipped = effect && r.ok && r.code === 'BROWSER_DELIVERY_UNCONFIRMED';
      if (effect && r.ok && !r.result?.isError && !clipped)
        this.effects.expect(owner, name, item.connection);
      // A site may commit a change before Playwright reports an exception.
      // Only Worker rejections before tool invocation prove no effect.
      const unknown =
        effect && (!!r.outcomeUnknown || (r.ok && !!r.result?.isError));
      if (r.ok && !r.result?.isError && r.pageEpoch)
        this.pageEpoch = r.pageEpoch;
      if (unknown) {
        this.set({ unknown: true });
        this.dropQueue('BROWSER_OUTCOME_UNKNOWN');
      } else if (clipped) {
        this.set({ deliveryUnconfirmed: true, lastSuccessAt: undefined });
        this.dropQueue('BROWSER_DELIVERY_UNCONFIRMED', owner.root);
      }
      if (r.pageState === 'modal' && !this.modalWait) {
        this.modalWait = { call: item, finish: finish ?? (() => {}) };
        finish = undefined;
        void this.awaitModal(target, item);
      }
      finish?.(unknown || clipped);
      finish = undefined;
      if (name === 'browser_close' || r.pageState === 'closed') {
        const released = await this.release('idle');
        if (!released && !clipped) return toolFailure('BROWSER_CLEANUP_PENDING');
        if (!clipped && (r.saveState === 'failed' || r.saveState === 'partial'))
          return toolFailure('BROWSER_CHECKPOINT_FAILED');
      } else if (
        r.pageState === 'lost' ||
        r.code === 'ASSIGNMENT_REVOKED' ||
        r.code === 'PAGE_LOST'
      ) {
        void this.release('lost');
      } else if (r.ok && !r.result?.isError && !clipped && r.pageState !== 'modal') {
        if (
          [
            'browser_navigate',
            'browser_navigate_back',
            'browser_tabs',
          ].includes(name)
        )
          this.generation++;
        this.set({ lastSuccessAt: Date.now() });
      }
      if (unknown) return toolFailure('BROWSER_OUTCOME_UNKNOWN');
      if (clipped) {
        const warning = toolFailure('BROWSER_DELIVERY_UNCONFIRMED');
        warning.content.push(...(r.result?.content ?? []));
        return warning;
      }
      if (!r.ok) discardUnopened();
      return (
        r.result ??
        toolFailure(
          r.pageState === 'lost'
            ? 'BROWSER_PAGE_LOST'
            : r.code === 'CAPACITY_BUSY'
              ? 'BROWSER_BUSY'
              : (r.code ?? 'BROWSER_INTERRUPTED'),
        )
      );
    } catch {
      finish?.(true);
      if (target === this.assignment) {
        if (effect) {
          this.set({ unknown: true });
          this.dropQueue('BROWSER_OUTCOME_UNKNOWN');
        }
        void this.release('lost');
      }
      return toolFailure(
        effect ? 'BROWSER_OUTCOME_UNKNOWN' : 'BROWSER_INTERRUPTED',
      );
    } finally {
      signal.removeEventListener('abort', interrupt);
    }
  }

  private async awaitModal(target: BrowserAssignment, item: Call) {
    try {
      while (target === this.assignment && performance.now() < item.expires) {
        await delay(120);
        if (target !== this.assignment) return;
        const reply = await this.deps.client.send(
          target,
          'control',
          { action: 'status' },
          AbortSignal.timeout(1200),
        );
        if (target !== this.assignment) return;
        if (
          !reply.ok ||
          reply.pageState === 'lost' ||
          reply.pageState === 'closed'
        )
          break;
        if (this.modalAnswer || reply.pageState !== 'open') continue;
        this.apply(reply);
        if (reply.pageEpoch) this.pageEpoch = reply.pageEpoch;
        this.modalWait?.finish(!!reply.outcomeUnknown);
        this.modalWait = undefined;
        this.pump();
        return;
      }
    } catch {
      /* Treat failure to establish completion as unknown. */
    }
    if (target === this.assignment) {
      this.set({ unknown: true });
      await this.release('lost');
    }
  }
  ownsModal(connection: string, signal: AbortSignal) {
    const item = this.modalWait?.call;
    // A read can suspend on a dialog too, without an effect delivery receipt.
    return item?.connection === connection && item.requestSignal === signal;
  }
  cancelModal(connection: string, signal: AbortSignal) {
    if (!this.ownsModal(connection, signal)) return;
    this.set({ unknown: true });
    void this.release('lost');
  }
  markDeliveryUnknown(signal: AbortSignal) {
    const execution = this.delivered.get(signal);
    if (!execution) return;
    this.effects.uncertain(execution);
    this.unconfirmed(execution);
  }
  private unconfirmed(execution: BrowserExecution) {
    if (this.activeRoot !== execution.root) return;
    if (this.modalWait || this.state.unknown) this.set({ unknown: true });
    else this.set({ deliveryUnconfirmed: true });
    // The old HTTP reply can close after a fresh input queued behind cleanup.
    // Only the originating execution lost its delivery acknowledgement.
    this.dropQueue(this.uncertainCode(execution), execution.root);
  }

  async shutdown() {
    this.disposed = true;
    clearTimeout(this.cleanupTimer);
    this.running?.cancel.abort();
    this.modalAnswer?.cancel.abort();
    await this.release('idle');
    this.effects.dispose();
  }
}
