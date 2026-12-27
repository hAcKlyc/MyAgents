import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import {
  failure,
  type Assignment,
  type ThreadCommand,
  type ThreadConfig,
  type ThreadReply,
  type ToolOperation,
  type WorkerAction,
  type WorkerConfig,
  type WorkerResult,
} from './worker-protocol';

type Pending = {
  operationId?: string;
  timer: ReturnType<typeof setTimeout>;
  complete?: (response: WorkerResult) => void;
  closing: boolean;
};

function within<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** FIFO at the group boundary. One ordinary request per assignment is
 * admitted by the caller, so a large screenshot cannot monopolize the group. */
export class HeavyOperations {
  private active = 0;
  private queue = new Map<Allocation, (granted: boolean) => void>();

  async acquire(owner: Allocation, timeoutMs: number): Promise<boolean> {
    if (this.active < 2) {
      this.active++;
      return true;
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.cancel(owner), timeoutMs);
      this.queue.set(owner, (granted) => {
        clearTimeout(timer);
        this.queue.delete(owner);
        resolve(granted);
      });
    });
  }

  cancel(owner: Allocation) {
    this.queue.get(owner)?.(false);
  }
  release() {
    const next = this.queue.values().next().value;
    if (next) next(true);
    else this.active--;
  }
}

export class Allocation {
  readonly connection = randomUUID();
  private readonly cleanup = Promise.withResolvers<boolean>();
  private connected = false;
  private thread?: Worker;
  private readonly live = new Int32Array(new SharedArrayBuffer(4));
  private readonly pending = new Map<number, Pending>();
  private serial = 0;
  private activeId?: string;
  private controlBusy = false;
  private state: WorkerResult = { ok: true, pageState: 'closed' };
  private closing?: Promise<WorkerResult>;

  constructor(
    readonly assignment: Assignment,
    private readonly config: WorkerConfig,
    private readonly endpoint: string,
    private readonly heavy: HeavyOperations,
    private readonly unhealthy: () => void,
  ) {}

  onConnect() {
    this.connected = true;
  }
  onRelease(confirmed: boolean) {
    this.cleanup.resolve(confirmed);
  }

  private start() {
    const { productSessionId, workspacePath, assignmentId, diagnostic } = this.assignment;
    const { workerId, managementPort, token, headless } = this.config;
    const data: ThreadConfig = {
      productSessionId,
      workspacePath,
      assignmentId,
      diagnostic,
      workerId,
      managementPort,
      token,
      headless,
      endpoint: this.endpoint,
      connection: this.connection,
      live: this.live.buffer,
    };
    const thread = new Worker(new URL(import.meta.url), { workerData: data, stdout: true, stderr: true });
    thread.stdout.resume();
    thread.stderr.resume();
    this.thread = thread;
    thread.on('message', (reply: ThreadReply) => this.onReply(reply));
    thread.once('error', () => {
      void this.stop(true);
    });
    thread.once('exit', () => {
      void this.stop(true);
    });
  }

  private onReply({ id, response, suspended }: ThreadReply) {
    const request = this.pending.get(id);
    if (!this.closing) {
      const lateFailure = request && !request.complete && (!response.ok || response.result?.isError);
      this.state = {
        ok: true,
        pageState: response.pageState ?? this.state.pageState,
        pageEpoch: response.pageEpoch ?? this.state.pageEpoch,
        saveState: response.saveState ?? this.state.saveState,
        outcomeUnknown: lateFailure || response.outcomeUnknown || this.state.outcomeUnknown,
      };
    }
    if (!request || (this.closing && !request.closing)) return;
    if (!suspended) {
      clearTimeout(request.timer);
      this.pending.delete(id);
    }
    request.complete?.(response);
    request.complete = undefined;
  }

  private call(input: { operation: ToolOperation } | { action: WorkerAction }, timeoutMs: number) {
    const id = ++this.serial;
    return new Promise<WorkerResult>((resolve) => {
      const timer = setTimeout(() => {
        if ('action' in input && input.action === 'close') {
          this.pending.delete(id);
          resolve(failure('BROWSER_CLOSE_TIMEOUT', 'lost'));
        } else {
          void this.stop(true, 'BROWSER_TIMEOUT');
        }
      }, timeoutMs);
      this.pending.set(id, {
        complete: resolve,
        timer,
        closing: 'action' in input && input.action === 'close',
        operationId: 'operation' in input ? input.operation.operationId : undefined,
      });
      try {
        this.thread!.postMessage({ id, ...input } satisfies ThreadCommand);
      } catch {
        void this.stop(true);
      }
    });
  }

  private get suspended() {
    return Array.from(this.pending.values()).some((value) => !value.complete);
  }

  async execute(op: ToolOperation): Promise<WorkerResult> {
    if (this.closing) return failure('PAGE_LOST', 'lost');
    // During manual control Session rejects agent calls. Its user-initiated
    // close still needs the final checkpoint status before retirement.
    if (op.name === 'browser_close') return this.stop(Boolean(this.pending.size));
    if (this.state.pageState === 'manual') return failure('WAITING_FOR_USER', 'manual');
    const answering = op.name === 'browser_handle_dialog' || op.name === 'browser_file_upload';
    if (this.suspended && !answering) return failure('MODAL_PENDING', 'modal');
    if (this.activeId || this.controlBusy) return failure('CAPACITY_BUSY');
    if (!answering) this.state.outcomeUnknown = undefined;
    this.activeId = op.operationId;
    const started = performance.now();
    const heavy = [
      'browser_snapshot',
      'browser_take_screenshot',
      'browser_network_requests',
      'browser_console_messages',
    ].includes(op.name);
    let granted = false;
    try {
      if (heavy) {
        granted = await this.heavy.acquire(this, op.timeoutMs);
        if (!granted) return failure('CAPACITY_BUSY');
      }
      if (this.closing || this.activeId !== op.operationId) return failure('BROWSER_CANCELLED');
      const remaining = op.timeoutMs - (performance.now() - started);
      if (remaining <= 0) return failure('CAPACITY_BUSY');
      if (!this.thread) this.start();
      return await this.call({ operation: op }, remaining);
    } finally {
      if (granted) this.heavy.release();
      if (this.activeId === op.operationId) this.activeId = undefined;
    }
  }

  async control(action: Exclude<WorkerAction, 'close'>, timeoutMs: number): Promise<WorkerResult> {
    if (this.closing) return failure('PAGE_LOST', 'lost');
    if (action === 'status') return this.suspended ? { ...this.state, pageState: 'modal' } : this.state;
    if (!this.thread) return failure('PAGE_LOST', 'closed');
    if (this.suspended || this.state.pageState === 'modal') return failure('MODAL_PENDING', 'modal');
    if (this.controlBusy || this.activeId) return failure('CAPACITY_BUSY');
    this.controlBusy = true;
    try {
      return await this.call({ action }, timeoutMs);
    } finally {
      this.controlBusy = false;
    }
  }

  async cancel(operationId: string): Promise<WorkerResult> {
    if (Array.from(this.pending.values()).some((p) => p.operationId === operationId)) {
      const result = await this.stop(true, 'BROWSER_CANCELLED');
      return { ...result, outcomeUnknown: true };
    }
    if (this.activeId === operationId) {
      this.activeId = undefined;
      this.heavy.cancel(this);
    }
    return this.state;
  }

  stop(force = false, code = 'PAGE_LOST'): Promise<WorkerResult> {
    if (this.closing) return this.closing;
    Atomics.store(this.live, 0, 1);
    this.heavy.cancel(this);
    const thread = this.thread;
    this.closing = (async () => {
      let result: WorkerResult = {
        ok: true,
        pageState: 'closed',
        result: { content: [{ type: 'text', text: 'Browser closed.' }] },
      };
      if (thread) {
        if (!force && !this.pending.size) result = await this.call({ action: 'close' }, 3_300);
        else result = { ok: true, pageState: 'lost', outcomeUnknown: true };
        // A killed thread cannot acknowledge Context.close. Wait for the
        // BrowserServer's own per-connection cleanup, not just the JS exit.
        const exited = await within(
          thread.terminate().then(
            () => true,
            () => false,
          ),
          800,
          false,
        );
        const released = !this.connected || (await within(this.cleanup.promise, 1_400, false));
        if (!exited || !released) {
          this.unhealthy();
          result = failure('BROWSER_CLEANUP_UNCONFIRMED', 'lost', true);
        } else if (!result.ok) {
          // A failed final checkpoint or close RPC does not invalidate the
          // server's independent confirmation that the Context is gone.
          result = { ok: true, pageState: 'closed', saveState: 'failed' };
        }
      }
      for (const task of this.pending.values()) {
        clearTimeout(task.timer);
        task.complete?.(failure(code, 'lost', Boolean(task.operationId)));
      }
      this.pending.clear();
      this.thread = undefined;
      return result;
    })();
    return this.closing;
  }
}
