import { randomUUID } from 'node:crypto';
import type { WorkerResult } from './worker-protocol';
import { managementApi } from '../utils/management-api-client';

export type BrowserAssignment = {
  assignmentId: string;
  workerId: string;
  port: number;
  token: string;
  productSessionId: string;
  workspacePath: string;
  headless: boolean;
};
export type WorkerReply = WorkerResult;
export type WorkerRequest = 'execute' | 'control' | 'cancel';
export interface WorkerClient {
  acquire(
    sessionId: string,
    headless: boolean,
    signal: AbortSignal,
    diagnostic?: boolean,
  ): Promise<BrowserAssignment>;
  send(
    target: BrowserAssignment,
    request: WorkerRequest,
    data: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<WorkerReply>;
  release(target: BrowserAssignment): Promise<boolean>;
}

const endpoint = '/api/browser/worker/';
const sidecarId = () => process.env.MYAGENTS_SIDECAR_ID;
const release = async (target: Record<string, unknown>) => {
  const result = await managementApi(
    endpoint + 'release',
    'POST',
    { sidecarId: sidecarId(), ...target },
    { timeoutMs: 6_500 },
  );
  return result.ok === true;
};

// The response can be lost before the Session learns its assignment ID.
// Rust accepts the original runtime ID for exactly this cancellation.
export class UnconfirmedBrowserAcquire extends Error {
  constructor(readonly cancelReservation: () => Promise<boolean>) {
    super('Browser acquisition unconfirmed');
    this.name = 'BROWSER_BUSY';
  }
}

export const workerClient: WorkerClient = {
  async acquire(productSessionId, headless, signal, diagnostic = false) {
    const runtimeId = randomUUID();
    const owner = {
      runtimeId,
      ...(diagnostic ? { diagnostic: true } : { productSessionId }),
    };
    const r = await managementApi(
      endpoint + 'acquire',
      'POST',
      {
        sidecarId: sidecarId(),
        ...owner,
        headless,
        timeoutMs: 10_000,
      },
      { timeoutMs: 10_500, parentSignal: signal },
    );
    if (
      !r.ok ||
      signal.aborted ||
      typeof r.port !== 'number' ||
      !Number.isInteger(r.port) ||
      r.port < 1 ||
      r.port > 65535 ||
      typeof r.token !== 'string' ||
      !r.token ||
      typeof r.assignmentId !== 'string' ||
      typeof r.workerId !== 'string' ||
      typeof r.workspacePath !== 'string' ||
      typeof r.productSessionId !== 'string' ||
      (!diagnostic && r.productSessionId !== productSessionId) ||
      r.headless !== headless
    ) {
      if (signal.aborted || r.ok || r.code === 'transport_outcome_unknown') {
        if (!diagnostic)
          throw new UnconfirmedBrowserAcquire(() => release(owner));
        // Rust also expires unclaimed diagnostic reservations independently.
        void release(owner).catch(() => false);
      }
      const error = new Error('Browser assignment unavailable');
      error.name =
        typeof r.code === 'string' && /^browser_[a-z_]+$/i.test(r.code)
          ? r.code.toUpperCase()
          : 'BROWSER_RESOURCE_NOT_READY';
      throw error;
    }
    return r as BrowserAssignment;
  },
  async send(target, request, data, signal) {
    const response = await fetch(`http://127.0.0.1:${target.port}/${request}`, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${target.token}`,
      },
      body: JSON.stringify({ ...data, assignmentId: target.assignmentId }),
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Worker response missing');
    const bytes: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 1024 * 1024) {
        await reader.cancel();
        throw new Error('Worker result too large');
      }
      bytes.push(value);
    }
    const reply: WorkerReply = JSON.parse(
      Buffer.concat(bytes).toString('utf8'),
    );
    if (typeof reply?.ok !== 'boolean')
      throw new Error('Invalid worker result');
    return reply;
  },
  release(target) {
    return release({
      assignmentId: target.assignmentId,
      productSessionId: target.productSessionId,
    });
  },
};
