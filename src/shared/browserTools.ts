export const STANDARD_PLAYWRIGHT_MCP_ID = 'playwright' as const;
export const MANAGED_BROWSER_MCP_ID = 'myagents-browser' as const;

export const DEFAULT_STANDARD_PLAYWRIGHT_ARGS = ['--isolated'] as const;

export type StandardPlaywrightProfileMode = 'isolated' | 'persistent';

export interface StandardPlaywrightProfileArgs {
  mode: StandardPlaywrightProfileMode;
  userDataDir: string;
  remainingArgs: string[];
}

/**
 * Keep the settings UI at two user-facing profile modes while preserving the
 * upstream argv distinction: an explicit empty argv is persistent with an
 * upstream-managed directory; only an absent config receives our isolated
 * default.
 */
export function splitStandardPlaywrightProfileArgs(configuredArgs: readonly string[] | undefined): StandardPlaywrightProfileArgs {
  const args = configuredArgs ?? DEFAULT_STANDARD_PLAYWRIGHT_ARGS;
  let mode: StandardPlaywrightProfileMode = configuredArgs === undefined ? 'isolated' : 'persistent';
  let userDataDir = '';
  const remainingArgs: string[] = [];

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') {
      remainingArgs.push(...args.slice(index));
      break;
    }
    if (arg === '--isolated') {
      mode = 'isolated';
      userDataDir = '';
    } else if (arg === '--user-data-dir' && index + 1 < args.length && !args[index + 1].startsWith('--')) {
      mode = 'persistent';
      userDataDir = args[++index];
    } else if (arg.startsWith('--user-data-dir=')) {
      mode = 'persistent';
      userDataDir = arg.slice('--user-data-dir='.length);
    } else {
      remainingArgs.push(arg);
    }
  }

  return { mode, userDataDir, remainingArgs };
}

export function standardPlaywrightProfileArgs(mode: StandardPlaywrightProfileMode, userDataDir: string): string[] {
  if (mode === 'isolated') return ['--isolated'];
  const directory = userDataDir.trim();
  return directory ? [`--user-data-dir=${directory}`] : [];
}

export function hasBrowserSelectionConflict(ids: readonly string[]): boolean {
  return ids.includes(MANAGED_BROWSER_MCP_ID) && ids.includes(STANDARD_PLAYWRIGHT_MCP_ID);
}

/** Editing unrelated tools is allowed while a historical pair stays paused. */
export function introducesBrowserSelectionConflict(previous: readonly string[] | undefined, next: readonly string[]): boolean {
  return hasBrowserSelectionConflict(next) && !hasBrowserSelectionConflict(previous ?? []);
}

/** Drop only conflicted components at projection time. Never rewrite saved intent. */
export function projectBrowserSelection(ids: readonly string[]): string[] {
  return hasBrowserSelectionConflict(ids) ? ids.filter(id => !isReservedBuiltinBrowserMcpId(id)) : [...ids];
}

/** These product-owned catalogue identities cannot be shadowed by custom MCPs. */
export function isReservedBuiltinBrowserMcpId(serverId: string): boolean {
  return serverId === STANDARD_PLAYWRIGHT_MCP_ID || serverId === MANAGED_BROWSER_MCP_ID;
}

/** Limits new browser selections only. Stored choices can always be removed. */
export function browserPresetUnavailableReason(
  serverId: string,
  globallyEnabled: readonly string[],
  managedBrowserReady: boolean,
): 'globalOff' | 'installFirst' | undefined {
  if (!isReservedBuiltinBrowserMcpId(serverId)) return;
  if (!globallyEnabled.includes(serverId)) return 'globalOff';
  if (serverId === MANAGED_BROWSER_MCP_ID && !managedBrowserReady) return 'installFirst';
}

export function browserSelectionIssue(
  selected: readonly string[],
  globallyEnabled: readonly string[],
  managedBrowserReady: boolean,
  supportsSelection: boolean,
) {
  const browser = selected.find(isReservedBuiltinBrowserMcpId);
  if (!browser) return;
  if (!supportsSelection) return 'unsupported';
  if (hasBrowserSelectionConflict(selected)) return 'conflict';
  return browserPresetUnavailableReason(browser, globallyEnabled, managedBrowserReady);
}

/**
 * The managed Browser has a fixed product-owned runtime contract. Generic MCP
 * args/env are not Browser settings and must not be exposed as if they were.
 */
export function hasUserEditableMcpSettings(serverId: string): boolean {
  return serverId !== MANAGED_BROWSER_MCP_ID;
}

/**
 * The two MyAgents-owned browser entries intentionally expose overlapping
 * browser_* tools. Keep a single execution selection (Session, Agent default,
 * Launcher, or Task override) mutually exclusive for these exact preset IDs:
 * selecting one removes the other; deselecting one never changes its peer.
 * Global MCP availability and custom MCPs are deliberately outside this rule.
 */
export function applyBuiltinBrowserExecutionToolToggle(current: readonly string[], serverId: string, enabled: boolean, managedBrowserReady: boolean): string[] {
  const next = new Set(current);
  if (!enabled) {
    next.delete(serverId);
    return [...next];
  }

  if (serverId === MANAGED_BROWSER_MCP_ID && !managedBrowserReady) {
    return [...next];
  }

  next.add(serverId);
  if (serverId === STANDARD_PLAYWRIGHT_MCP_ID) {
    next.delete(MANAGED_BROWSER_MCP_ID);
  } else if (serverId === MANAGED_BROWSER_MCP_ID) {
    next.delete(STANDARD_PLAYWRIGHT_MCP_ID);
  }
  return [...next];
}

export type BrowserResourceState =
  | 'never_installed'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'ready'
  | 'updating'
  | 'install_failed'
  | 'update_failed'
  | 'unsupported';

export interface BrowserResourceStatus {
  platform?: string;
  requiredRevision: string;
  installedRevision?: string;
  installAuthorized: boolean;
  state: BrowserResourceState;
  operationId?: string;
  downloadedBytes?: number;
  totalBytes?: number;
  progressPercent?: number;
  errorCode?: string;
  retryable: boolean;
  automaticRetryCount: number;
  statusRevision: number;
  updatedAt: string;
}

export function isBrowserResourceReady(status: BrowserResourceStatus | null | undefined): boolean {
  return status?.state === 'ready' && status.installAuthorized && status.installedRevision === status.requiredRevision;
}

export function selectLatestBrowserResourceStatus(current: BrowserResourceStatus | null | undefined, incoming: BrowserResourceStatus): BrowserResourceStatus {
  if (!current || incoming.statusRevision >= current.statusRevision) return incoming;
  return current;
}

export function shouldAutoMaintainBrowserResource(status: BrowserResourceStatus | null | undefined): boolean {
  if (!status?.installAuthorized) return false;
  return (
    !isBrowserResourceReady(status) &&
    status.state !== 'downloading' &&
    status.state !== 'verifying' &&
    status.state !== 'installing' &&
    status.state !== 'updating' &&
    status.state !== 'unsupported'
  );
}

export const PLAYWRIGHT_RESULT_SENTINEL = '[playwright_result_stripped]';

export function isProductBrowserTool(name: unknown): name is string {
  return typeof name === 'string' && /^mcp__(?:playwright|myagents-browser)__/.test(name);
}

/** Keep the model's page content out of the compact tool history. Preserve
 * only product codes and the generated relative snapshot reference. */
export function browserResultPreview(content: string): string {
  const error = /^(?:\[playwright_result_stripped\] )?(BROWSER_[A-Z_]{1,68})\b/.exec(content)?.[1];
  const snapshot = /(?:Full snapshot\]\(|^\[playwright_result_stripped\] )(\.myagents\/browser-artifacts\/[a-zA-Z0-9_-]+\/snapshot-[0-9a-f-]{36}\.md)(?:\)|$)/.exec(content)?.[1];
  const detail = error ?? snapshot;
  return detail ? PLAYWRIGHT_RESULT_SENTINEL + ' ' + detail : PLAYWRIGHT_RESULT_SENTINEL;
}
