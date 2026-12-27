import { describe, expect, it } from 'vitest';

import {
  MANAGED_BROWSER_MCP_ID,
  STANDARD_PLAYWRIGHT_MCP_ID,
  applyBuiltinBrowserExecutionToolToggle,
  hasBrowserSelectionConflict,
  introducesBrowserSelectionConflict,
  projectBrowserSelection,
  browserResultPreview,
  isProductBrowserTool,
  hasUserEditableMcpSettings,
  isBrowserResourceReady,
  isReservedBuiltinBrowserMcpId,
  selectLatestBrowserResourceStatus,
  shouldAutoMaintainBrowserResource,
  splitStandardPlaywrightProfileArgs,
  standardPlaywrightProfileArgs,
  type BrowserResourceStatus,
} from './browserTools';

const readyStatus: BrowserResourceStatus = {
  requiredRevision: 'chromium-1212',
  installedRevision: 'chromium-1212',
  installAuthorized: true,
  state: 'ready',
  retryable: false,
  automaticRetryCount: 0,
  statusRevision: 1,
  updatedAt: '2026-08-22T00:00:00.000Z',
};

describe('built-in browser tool policy', () => {
  it('maps absent and explicit-empty Playwright argv onto the two profile modes without rewriting compatibility state', () => {
    expect(splitStandardPlaywrightProfileArgs(undefined)).toEqual({
      mode: 'isolated',
      userDataDir: '',
      remainingArgs: [],
    });
    expect(splitStandardPlaywrightProfileArgs([])).toEqual({
      mode: 'persistent',
      userDataDir: '',
      remainingArgs: [],
    });
    expect(standardPlaywrightProfileArgs('isolated', '')).toEqual(['--isolated']);
    expect(standardPlaywrightProfileArgs('persistent', '')).toEqual([]);
  });

  it('separates only owned profile flags and preserves explicit upstream arguments', () => {
    expect(splitStandardPlaywrightProfileArgs([
      '--user-data-dir=/tmp/profile',
      '--storage-state=/tmp/state.json',
      '--custom-flag',
    ])).toEqual({
      mode: 'persistent',
      userDataDir: '/tmp/profile',
      remainingArgs: ['--storage-state=/tmp/state.json', '--custom-flag'],
    });
    expect(standardPlaywrightProfileArgs('persistent', '/tmp/profile')).toEqual([
      '--user-data-dir=/tmp/profile',
    ]);
  });

  it('replaces the complete split directory option without leaving stale arguments', () => {
    const directory = 'C:\\Browser Data\\Profile 1';
    const { mode, userDataDir, remainingArgs } = splitStandardPlaywrightProfileArgs([
      '--headless', '--user-data-dir', directory, '--browser', 'chrome',
    ]);
    expect({ mode, userDataDir }).toEqual({ mode: 'persistent', userDataDir: directory });
    expect([...standardPlaywrightProfileArgs(mode, '/new path'), ...remainingArgs]).toEqual([
      '--user-data-dir=/new path', '--headless', '--browser', 'chrome',
    ]);
    expect([...standardPlaywrightProfileArgs('isolated', userDataDir), ...remainingArgs]).toEqual([
      '--isolated', '--headless', '--browser', 'chrome',
    ]);
    expect(splitStandardPlaywrightProfileArgs(['--user-data-dir', '--headless', '--', '--isolated']).remainingArgs)
      .toEqual(['--user-data-dir', '--headless', '--', '--isolated']);
  });

  it('prevents new conflicts but allows unrelated edits to an existing pair', () => {
    const pair = ['playwright', 'myagents-browser'];
    expect(introducesBrowserSelectionConflict(undefined, pair)).toBe(true);
    expect(introducesBrowserSelectionConflict(['playwright'], pair)).toBe(true);
    expect(introducesBrowserSelectionConflict(pair, ['custom', ...pair])).toBe(false);
    expect(introducesBrowserSelectionConflict(pair, ['myagents-browser'])).toBe(false);
  });

  it('reserves only the two exact product-owned catalogue identities', () => {
    expect(isReservedBuiltinBrowserMcpId(STANDARD_PLAYWRIGHT_MCP_ID)).toBe(true);
    expect(isReservedBuiltinBrowserMcpId(MANAGED_BROWSER_MCP_ID)).toBe(true);
    expect(isReservedBuiltinBrowserMcpId('playwright-custom')).toBe(false);
    expect(isReservedBuiltinBrowserMcpId('MyAgents-Browser')).toBe(false);
  });

  it('does not treat the fixed managed Browser contract as generic MCP settings', () => {
    expect(hasUserEditableMcpSettings(MANAGED_BROWSER_MCP_ID)).toBe(false);
    expect(hasUserEditableMcpSettings(STANDARD_PLAYWRIGHT_MCP_ID)).toBe(true);
    expect(hasUserEditableMcpSettings('custom-browser')).toBe(true);
  });

  it('atomically replaces the peer when either built-in entry is enabled', () => {
    expect(applyBuiltinBrowserExecutionToolToggle([STANDARD_PLAYWRIGHT_MCP_ID, 'custom-browser'], MANAGED_BROWSER_MCP_ID, true, true)).toEqual([
      'custom-browser',
      MANAGED_BROWSER_MCP_ID,
    ]);

    expect(applyBuiltinBrowserExecutionToolToggle([MANAGED_BROWSER_MCP_ID, 'custom-browser'], STANDARD_PLAYWRIGHT_MCP_ID, true, true)).toEqual([
      'custom-browser',
      STANDARD_PLAYWRIGHT_MCP_ID,
    ]);
  });

  it('disabling one entry never enables or disables its peer', () => {
    expect(
      applyBuiltinBrowserExecutionToolToggle([STANDARD_PLAYWRIGHT_MCP_ID, MANAGED_BROWSER_MCP_ID, 'custom-browser'], STANDARD_PLAYWRIGHT_MCP_ID, false, false),
    ).toEqual([MANAGED_BROWSER_MCP_ID, 'custom-browser']);
  });

  it('does not apply name-based mutual exclusion to custom servers', () => {
    expect(applyBuiltinBrowserExecutionToolToggle(['playwright-custom'], 'another-browser', true, false)).toEqual(['playwright-custom', 'another-browser']);
  });

  it('keeps both desired selections unchanged when managed Browser is not ready', () => {
    expect(applyBuiltinBrowserExecutionToolToggle([STANDARD_PLAYWRIGHT_MCP_ID, 'custom-browser'], MANAGED_BROWSER_MCP_ID, true, false)).toEqual([
      STANDARD_PLAYWRIGHT_MCP_ID,
      'custom-browser',
    ]);
    expect(applyBuiltinBrowserExecutionToolToggle([MANAGED_BROWSER_MCP_ID, 'custom-browser'], MANAGED_BROWSER_MCP_ID, true, false)).toEqual([
      MANAGED_BROWSER_MCP_ID,
      'custom-browser',
    ]);
  });
});

describe('Browser resource policy', () => {
  it('requires exact installed and required revisions', () => {
    expect(isBrowserResourceReady(readyStatus)).toBe(true);
    expect(isBrowserResourceReady({ ...readyStatus, installedRevision: 'old' })).toBe(false);
  });

  it('auto-maintains only after a successful explicit installation', () => {
    expect(
      shouldAutoMaintainBrowserResource({
        ...readyStatus,
        state: 'update_failed',
        installedRevision: 'old',
        retryable: true,
      }),
    ).toBe(true);
    expect(
      shouldAutoMaintainBrowserResource({
        ...readyStatus,
        state: 'never_installed',
        installedRevision: undefined,
        installAuthorized: false,
      }),
    ).toBe(false);
  });

  it('does not let a stale command response overwrite a newer resource event', () => {
    const current = { ...readyStatus, statusRevision: 8 };
    const stale: BrowserResourceStatus = {
      ...readyStatus,
      installedRevision: undefined,
      state: 'installing',
      statusRevision: 7,
    };
    expect(selectLatestBrowserResourceStatus(current, stale)).toBe(current);
    expect(selectLatestBrowserResourceStatus(stale, current)).toBe(current);
  });
});

it('pauses both historical presets without editing the saved selection or custom servers', () => {
  const ids = ['playwright', 'files', 'myagents-browser', 'playwright-custom'];
  expect(hasBrowserSelectionConflict(ids)).toBe(true);
  expect(projectBrowserSelection(ids)).toEqual(['files', 'playwright-custom']);
  expect(ids).toHaveLength(4);
  expect(projectBrowserSelection(['playwright', 'files'])).toEqual(['playwright', 'files']);
  expect(hasBrowserSelectionConflict(['myagents-browser', 'playwright-custom'])).toBe(false);
});

it('keeps only product references and bounded diagnostic codes in browser history', () => {
  const file = '.myagents/browser-artifacts/a/snapshot-12345678-1234-1234-1234-123456789abc.md';
  const result = browserResultPreview('[Output truncated. Full snapshot](' + file + ')\npage text');
  expect(browserResultPreview(result)).toBe(result);
  expect(result).toContain(file);
  expect(result).not.toContain('page text');
  expect(browserResultPreview('BROWSER_OUTCOME_UNKNOWN data')).toBe('[playwright_result_stripped] BROWSER_OUTCOME_UNKNOWN');
  expect(isProductBrowserTool('mcp__myagents-browser__browser_snapshot')).toBe(true);
  expect(isProductBrowserTool('mcp__playwright__browser_snapshot')).toBe(true);
  expect(isProductBrowserTool('mcp__playwright-other__browser_snapshot')).toBe(false);
});
