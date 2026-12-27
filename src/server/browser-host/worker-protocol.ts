import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { BrowserWorkerIdentity } from './identity-client';

export interface WorkerConfig {
  workerId: string;
  token: string;
  managementPort: number;
  executablePath: string;
  headless: boolean;
  managedProcessGroup?: boolean;
}

export interface Assignment {
  assignmentId: string;
  token: string;
  productSessionId: string;
  workspacePath: string;
  diagnostic?: boolean;
}

export interface ThreadConfig extends BrowserWorkerIdentity {
  endpoint: string;
  connection: string;
  productSessionId: string;
  workspacePath: string;
  headless: boolean;
  live: SharedArrayBuffer;
}

export interface ToolOperation {
  pageEpoch?: string;
  operationId: string;
  name: string;
  arguments: Record<string, unknown>;
  timeoutMs: number;
}

export type WorkerAction = 'locate' | 'status' | 'takeover' | 'resume' | 'close';
export type ThreadCommand = { id: number; operation: ToolOperation } | { id: number; action: WorkerAction };
export interface WorkerResult {
  pageEpoch?: string;
  ok: boolean;
  result?: CallToolResult;
  code?: string;
  error?: string;
  pageState?: 'open' | 'closed' | 'lost' | 'manual' | 'modal';
  saveState?: 'saved' | 'partial' | 'failed';
  outcomeUnknown?: boolean;
}

export interface ThreadReply {
  id: number;
  response: WorkerResult;
  // A dialog response ends the HTTP wait, while the original action is
  // still suspended and subject to its original deadline.
  suspended?: boolean;
}

export function failure(
  code: string,
  pageState?: WorkerResult['pageState'],
  outcomeUnknown?: boolean,
): WorkerResult {
  return { ok: false, code, error: code, pageState, outcomeUnknown };
}
