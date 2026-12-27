import { STANDARD_PLAYWRIGHT_MCP_ID } from '../../shared/browserTools';
import type { McpServerDefinition } from '../../shared/config-types';
import { isBrowserPreset } from '../session-core/browser-mcp-policy';
import { authorizedBrowserProjection } from '../utils/browser-mcp-authorization';
import { buildMcpStdioLaunchConfig } from '../utils/mcp-command';
import {
  mcpStartupExecutableIdentity, settleMcpStartupLease, startMcpStartupDemand,
  type McpStartupLease,
} from '../utils/mcp-startup-admission-client';

let generation = 0;
// A native client cannot hot-add a stdio server. Allow one immediate idle
// replacement to claim the exact grant. Never reserve a slot for a busy turn
// or wait indefinitely for the next user message.
let handoff: { key: string; lease: McpStartupLease; timer: ReturnType<typeof setTimeout> } | undefined;

export function beginNativePlaywrightAdmission(
  source: string,
  sessionId: string,
  servers: readonly McpServerDefinition[],
) {
  const browser = servers.find(server => server.id === STANDARD_PLAYWRIGHT_MCP_ID && isBrowserPreset(server));
  if (!browser?.command) return;
  let executable;
  try {
    const { command, args } = buildMcpStdioLaunchConfig(browser);
    executable = { command, args };
  } catch {
    // The native projection reports this individual invalid definition.
    executable = { command: browser.command, args: browser.args };
  }
  const sidecarId = process.env.MYAGENTS_SIDECAR_ID?.trim();
  const key = JSON.stringify([source, sidecarId, sessionId, mcpStartupExecutableIdentity([executable])]);
  let lease: McpStartupLease | null = null;
  if (handoff?.key === key) {
    clearTimeout(handoff.timer);
    lease = handoff.lease;
    handoff = undefined;
  }
  const demand = lease ? undefined : startMcpStartupDemand({
    priority: 'browser', executables: [executable], runtimeGeneration: ++generation, configGeneration: 1,
  });
  let queued = !!demand;
  let closed = false;
  let denied = false;
  const ready = demand?.ready.then(grant => {
    queued = false;
    if (closed) {
      if (grant) void settleMcpStartupLease(grant, 'released');
      return;
    }
    // null is unmanaged only outside a product Sidecar. Rejection, a bad
    // response or cancellation must never become permission to start stdio.
    denied = !!sidecarId && !grant;
    lease = grant;
  }) ?? Promise.resolve();
  function settle(outcome: 'ready' | 'failed' | 'released' = 'released') {
    if (closed) return;
    closed = true;
    if (queued) demand?.cancel();
    if (lease) void settleMcpStartupLease(lease, outcome);
  }
  return {
    ready, settle,
    get queued() { return queued; },
    get denied() { return denied; },
    onLateGrant(replaceAtIdle: () => void, reportDenied: () => void) {
      void ready.then(() => {
        if (closed) return;
        if (denied) {
          settle();
          reportDenied();
          return;
        }
        if (!authorizedBrowserProjection([browser]).length) return settle();
        if (lease) {
          const grant = lease;
          const timer = setTimeout(() => {
            if (handoff?.lease !== grant) return;
            handoff = undefined;
            void settleMcpStartupLease(grant, 'released');
          }, 2_000);
          timer.unref?.();
          if (handoff) {
            clearTimeout(handoff.timer);
            void settleMcpStartupLease(handoff.lease, 'released');
          }
          handoff = { key, lease: grant, timer };
          lease = null;
        }
        closed = true;
        replaceAtIdle();
      });
    },
  };
}
