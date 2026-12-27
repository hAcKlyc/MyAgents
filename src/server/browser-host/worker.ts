import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { chromium } from 'playwright';
import { Allocation, HeavyOperations } from './worker-allocation';
import { runExecutionThread } from './worker-execution';
import {
  failure,
  type Assignment,
  type ThreadConfig,
  type WorkerConfig,
  type WorkerResult,
} from './worker-protocol';

function authorized(req: IncomingMessage, token: string) {
  const actual = Buffer.from(req.headers.authorization ?? '');
  const expected = Buffer.from('Bearer ' + token);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
function required(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096;
}
function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 4 * 1024 * 1024) throw new Error('PAYLOAD_TOO_LARGE');
    chunks.push(chunk);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  if (!record(value)) throw new Error('INVALID_REQUEST');
  return value;
}

async function start(config: WorkerConfig) {
  // Node may resolve a parent npm installation in a partial dev build.
  // Fail before spawning an unmanaged, detached browser in that case.
  if (Reflect.get(globalThis, Symbol.for('myagents.browser.managed-launcher')) !== 1) {
    throw new Error('BROWSER_CONTROL_RUNTIME_MISSING');
  }
  if (
    !required(config.workerId) ||
    !required(config.token) ||
    !isAbsolute(config.executablePath) ||
    typeof config.headless !== 'boolean' ||
    !Number.isInteger(config.managementPort) ||
    config.managementPort < 1 ||
    config.managementPort > 65535
  )
    throw new Error('INVALID_CONFIG');

  const assignments = new Map<string, Allocation>();
  const sockets = new Map<string, Allocation>();
  const heavy = new HeavyOperations();
  let draining = false;
  let emergency = false;
  let lastContact = performance.now();
  const exitGuard = () => {
    if (config.managedProcessGroup === true && process.platform !== 'win32') {
      try {
        process.kill(-process.pid, 'SIGKILL');
      } catch {
        /* group may have already exited */
      }
    }
    process.exit(1);
  };
  const unavailable = () => {
    if (draining || emergency) return;
    emergency = true;
    setTimeout(exitGuard, 250).unref();
  };
  Reflect.set(globalThis, Symbol.for('myagents.browser.worker'), {
    managedGroup: config.managedProcessGroup === true,
    opened(id: string, connection: string) {
      const owner = Array.from(assignments.values()).find((slot) => slot.connection === connection);
      if (owner) {
        sockets.set(id, owner);
        owner.onConnect();
      }
    },
    released(id: string, confirmed: boolean) {
      sockets.get(id)?.onRelease(confirmed);
      sockets.delete(id);
    },
  });

  let shutdown: Promise<WorkerResult> | undefined;
  const browserReady = chromium.launchServer({
    executablePath: config.executablePath,
    host: '127.0.0.1',
    port: 0,
    headless: config.headless,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    timeout: 10_000,
  });
  const drain = () => {
    if (shutdown) return shutdown;
    draining = true;
    setTimeout(exitGuard, 5_000).unref();
    shutdown = (async () => {
      await Promise.allSettled(Array.from(assignments.values(), (slot) => slot.stop()));
      const browser = await browserReady;
      await browser.close();
      return { ok: true };
    })();
    return shutdown;
  };
  const stop = () => {
    void drain().then(() => process.exit(0), exitGuard);
  };
  process.stdin.once('end', stop);
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  if (process.stdin.readableEnded) stop();

  const browser = await browserReady;
  if (draining) return;
  browser.once('close', unavailable);

  async function handle(req: IncomingMessage): Promise<WorkerResult> {
    if (req.headers.origin || !req.headers.host?.startsWith('127.0.0.1:')) return failure('FORBIDDEN');
    if (req.method !== 'POST' && !(req.method === 'GET' && req.url === '/health'))
      return failure('INVALID_REQUEST');
    const admin = authorized(req, config.token);
    if (admin) lastContact = performance.now();
    if (admin && req.url === '/health')
      return emergency || draining ? failure('WORKER_UNAVAILABLE') : { ok: true };
    if (admin && req.url === '/drain') return drain();
    const data = await body(req);
    if (draining || emergency) return failure('WORKER_DRAINING');
    const { assignmentId, productSessionId, workspacePath, token, diagnostic, operationId, action, name } =
      data;
    if (!required(assignmentId)) return failure('INVALID_REQUEST');
    const slot = assignments.get(assignmentId);
    if (admin && req.url === '/assign') {
      if (
        !required(productSessionId) ||
        !required(workspacePath) ||
        !isAbsolute(workspacePath) ||
        !required(token) ||
        (diagnostic !== undefined && typeof diagnostic !== 'boolean')
      )
        return failure('INVALID_REQUEST');
      const assignment: Assignment = { assignmentId, productSessionId, workspacePath, token, diagnostic };
      if (slot)
        return JSON.stringify(slot.assignment) === JSON.stringify(assignment)
          ? { ok: true }
          : failure('ASSIGNMENT_CONFLICT');
      if (assignments.size >= 5) return failure('CAPACITY_BUSY');
      if ([...assignments.values()].some((owner) => owner.assignment.productSessionId === productSessionId)) {
        return failure('ASSIGNMENT_CONFLICT');
      }
      assignments.set(
        assignmentId,
        new Allocation(assignment, config, browser.wsEndpoint(), heavy, unavailable),
      );
      return { ok: true };
    }
    if (admin && req.url === '/retire') {
      if (!slot) return { ok: true };
      const result = await slot.stop();
      if (result.ok && assignments.get(assignmentId) === slot) assignments.delete(assignmentId);
      return result;
    }
    if (!slot || !authorized(req, slot.assignment.token)) return failure('ASSIGNMENT_REVOKED');
    if (req.url === '/cancel' && required(operationId)) return slot.cancel(operationId);
    if (performance.now() - lastContact > 30_000) return failure('WORKER_UNAVAILABLE');
    const timeoutMs = Number.isFinite(data.timeoutMs) ? Math.min(Number(data.timeoutMs), 60_000) : 5_000;
    if (timeoutMs <= 0) return failure('BROWSER_TIMEOUT');
    if (
      req.url === '/control' &&
      (action === 'locate' || action === 'takeover' || action === 'resume' || action === 'status')
    ) {
      return slot.control(action, timeoutMs);
    }
    if (req.url === '/execute' && required(operationId) && required(name) && record(data.arguments)) {
      const pageEpoch = typeof data.pageEpoch === 'string' ? data.pageEpoch : undefined;
      return slot.execute({ operationId, name, pageEpoch, arguments: data.arguments, timeoutMs });
    }
    return failure('INVALID_REQUEST');
  }

  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (req, res) => {
    void handle(req)
      .catch(() => failure('INVALID_REQUEST'))
      .then((result) => {
        if (draining && req.url === '/drain') res.once('finish', stop);
        if (res.destroyed) return;
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(result));
      });
  });
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (address && typeof address === 'object')
      process.stdout.write(JSON.stringify({ port: address.port }) + '\n');
  });
}

if (isMainThread) {
  const lines = createInterface({ input: process.stdin });
  const guard = setTimeout(() => process.exit(1), 10_000);
  lines.once('line', (line) => {
    clearTimeout(guard);
    void Promise.resolve()
      .then(() => start(JSON.parse(line) as WorkerConfig))
      .catch(() => process.exit(1));
  });
} else {
  void runExecutionThread(parentPort!, workerData as ThreadConfig).catch(() => process.exit(1));
}
