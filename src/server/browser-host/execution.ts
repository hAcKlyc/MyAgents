import { createHash } from 'node:crypto';
import type { SessionCompletionTerminal } from '../../shared/sessionCompletion';
import type { SessionMessage } from '../../shared/types/session-message';
import type { TurnOwner } from '../session-core/turn-queue';

import type { RuntimeSource, RuntimeType } from '../../shared/types/runtime';

export type BrowserExecution = {
  runtime?: RuntimeType;
  runtimeSource?: RuntimeSource;
  sessionId: string;
  turnId: string;
  root: string;
  workspacePath: string;
};
export type MarkerWriter = (
  id: string,
  root: string,
  register: boolean,
) => Promise<boolean>;

export function browserRoot(
  turnId: string,
  owner?: TurnOwner,
  original?: string,
): string {
  // Goals span turns. For tasks the scheduler's persisted queue identifies one run.
  const key =
    owner?.kind === 'goal'
      ? ['goal', owner.id]
      : [owner?.kind ?? 'request', owner?.id, original ?? turnId];
  return createHash('sha256').update(JSON.stringify(key)).digest('hex');
}

// Rewind allocates a new queue item and DSH operation. Preserve the original
// Product source, never derive it from text, a client request ID or a tool ID.
type BrowserSource = Pick<
  SessionMessage,
  | 'role'
  | 'id'
  | 'metadata'
  | 'turnId'
  | 'runtimeOperationAnchor'
  | 'sdkInputUuid'
>;

export function storedBrowserRoot(
  message: BrowserSource,
  prefix?: readonly BrowserSource[],
): string {
  // A consumed steer belongs to the original Product turn. DSH recovery may
  // restore the native operation anchor before a Product turn ID exists.
  const anchor = message.runtimeOperationAnchor;
  const source =
    prefix?.find(
      (row) =>
        row.role === 'user' &&
        (anchor
          ? row.runtimeOperationAnchor?.runtimeSessionId ===
              anchor.runtimeSessionId &&
            row.runtimeOperationAnchor.clientOperationId ===
              anchor.clientOperationId
          : message.turnId && row.turnId === message.turnId),
    ) ?? message;
  return (
    source.metadata?.browserExecutionRoot ??
    browserRoot(
      source.runtimeOperationAnchor?.clientOperationId ??
        source.sdkInputUuid ??
        source.id,
    )
  );
}

export type BrowserTerminal = Pick<
  SessionCompletionTerminal,
  'sessionId' | 'turnId' | 'status' | 'turnOwner'
>;
type Pending = {
  execution: BrowserExecution;
  uncertain: boolean;
  active: number;
  awaiting: Map<string, { connections: Set<string>; count: number }>;
  received: Set<string>;
};
const observers = new Set<BrowserEffects>();
export function settleBrowserTurn(terminal: BrowserTerminal) {
  for (const observer of observers) observer.finish(terminal);
}

// A completed HTTP write is insufficient evidence of consumption. Only native
// tool result events for this product execution can retire outstanding calls.
export function observeBrowserReceipt(
  sessionId: string | null | undefined,
  turnId: string | null | undefined,
  toolId: string,
  name: unknown,
  failed: boolean,
) {
  if (
    !sessionId ||
    !turnId ||
    typeof name !== 'string' ||
    !name.startsWith('mcp__myagents-browser__')
  )
    return;
  for (const observer of observers)
    observer.receipt(
      sessionId,
      turnId,
      toolId,
      name.slice('mcp__myagents-browser__'.length),
      failed,
    );
}

export class BrowserEffects {
  private pending = new Map<string, Pending>();
  constructor(
    private write: MarkerWriter,
    private onMissingReceipt?: (owner: BrowserExecution) => void,
    private onTerminal?: (terminal: BrowserTerminal) => void,
  ) {
    observers.add(this);
  }

  expect(execution: BrowserExecution, name: string, connection = '') {
    const entry = this.pending.get(execution.root);
    if (!entry) return;
    let sources = entry.awaiting.get(name);
    if (!sources)
      entry.awaiting.set(
        name,
        (sources = { connections: new Set(), count: 0 }),
      );
    sources.connections.add(connection);
    sources.count++;
  }
  disconnected(connection: string) {
    for (const entry of this.pending.values()) {
      if (
        !entry.uncertain &&
        [...entry.awaiting.values()].some((sources) =>
          sources.connections.has(connection),
        )
      ) {
        entry.uncertain = true;
        this.onMissingReceipt?.(entry.execution);
      }
    }
  }
  receipt(
    sessionId: string,
    turnId: string,
    id: string,
    name: string,
    failed: boolean,
  ) {
    for (const entry of this.pending.values()) {
      if (
        entry.execution.sessionId !== sessionId ||
        entry.execution.turnId !== turnId ||
        entry.received.has(id)
      )
        continue;
      const sources = entry.awaiting.get(name);
      if (!sources?.count) continue;
      // Native receipts identify the tool, not its MCP connection. If
      // parallel calls cannot be distinguished, keep all possible sources
      // until the entire group has been accounted for.
      if (--sources.count === 0) entry.awaiting.delete(name);
      entry.received.add(id);
      if (failed && !entry.uncertain) {
        entry.uncertain = true;
        this.onMissingReceipt?.(entry.execution);
      }
    }
  }
  finish(terminal: BrowserTerminal) {
    for (const [root, entry] of this.pending) {
      if (
        entry.execution.sessionId !== terminal.sessionId ||
        entry.execution.turnId !== terminal.turnId
      )
        continue;
      this.pending.delete(root);
      if (!entry.uncertain && entry.awaiting.size)
        this.onMissingReceipt?.(entry.execution);
      // A lost, aborted or incomplete reply leaves the durable fence in place.
      if (
        !entry.uncertain &&
        !entry.active &&
        !entry.awaiting.size &&
        terminal.status === 'complete'
      ) {
        void this.write(terminal.sessionId, root, false).catch(() => {
          /* fail closed on restart */
        });
      }
    }
    this.onTerminal?.(terminal);
  }

  blocked(execution: BrowserExecution, connection?: string) {
    const entry = this.pending.get(execution.root);
    if (!entry) return false;
    // A native client can disappear after HTTP flush without sending DELETE.
    // A new connection must not continue an unacknowledged write.
    if (
      connection &&
      !entry.uncertain &&
      [...entry.awaiting.values()].some(
        ({ connections }) =>
          !connections.has(connection) || connections.size > 1,
      )
    ) {
      entry.uncertain = true;
      this.onMissingReceipt?.(entry.execution);
    }
    return entry.uncertain;
  }
  async begin(execution: BrowserExecution) {
    let entry = this.pending.get(execution.root);
    if (!entry) {
      const fresh = await this.write(execution.sessionId, execution.root, true);
      entry = {
        execution,
        uncertain: !fresh,
        active: 0,
        awaiting: new Map(),
        received: new Set(),
      };
      this.pending.set(execution.root, entry);
    }
    if (entry.uncertain || entry.execution.turnId !== execution.turnId)
      return null;
    entry.execution = execution;
    entry.active++;
    return (unknown: boolean) => {
      entry.active--;
      entry.uncertain ||= unknown;
    };
  }
  uncertain(execution: BrowserExecution) {
    const entry = this.pending.get(execution.root);
    if (entry) entry.uncertain = true;
  }
  dispose() {
    observers.delete(this);
    this.pending.clear();
  }
}
