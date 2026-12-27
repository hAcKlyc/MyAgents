import {
  MANAGED_BROWSER_MCP_ID,
  hasBrowserSelectionConflict,
} from '../../shared/browserTools';
import { authorizedBrowserProjection } from '../utils/browser-mcp-authorization';
import type { BrowserExecution } from '../browser-host/execution';
import type { VerifiedBrowserCapability } from '../browser-host/capability-client';
import { getSessionEngine } from './selector';
import type { SessionEngine } from './types';

// A desktop handback can occur between turns. It still needs the same live
// Session selection, workspace and global enablement as an AI operation.
export function currentBrowserSelection(engine: SessionEngine) {
  const { sessionId, workspacePath, mcpServerIds } =
    engine.getBrowserContext();
  if (
    !sessionId ||
    !workspacePath ||
    !mcpServerIds?.includes(MANAGED_BROWSER_MCP_ID) ||
    hasBrowserSelectionConflict(mcpServerIds) ||
    !authorizedBrowserProjection([{id: MANAGED_BROWSER_MCP_ID}]).length
  )
    return null;
  return { sessionId, workspacePath };
}

export function authorizeBrowserOperation(
  binding: VerifiedBrowserCapability,
): BrowserExecution {
  const engine = getSessionEngine();
  const execution = engine.getBrowserExecution();
  const active = currentBrowserSelection(engine);
  // A dispatched ID can remain bound until the next turn or native teardown.
  const terminal = engine.getSessionCompletionTerminal();
  if (
    !active ||
    !execution ||
    (terminal?.sessionId === active.sessionId && terminal.turnId === execution.turnId) ||
    (binding.productSessionId !== active.sessionId &&
      !binding.productSessionId.startsWith('pending-'))
  ) {
    throw new Error('Browser selection is not active');
  }
  const { runtime, runtimeSource } = engine.getRuntimeIdentity();
  return {
    runtime,
    runtimeSource,
    sessionId: active.sessionId,
    workspacePath: active.workspacePath,
    ...execution,
  };
}
