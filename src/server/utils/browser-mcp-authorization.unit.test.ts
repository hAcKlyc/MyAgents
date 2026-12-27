import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { getEnabledMcpServerIds } from './admin-config';
import { authorizedBrowserProjection } from './browser-mcp-authorization';

it('never reauthorizes a browser from a recovery copy when current config is corrupt', () => {
  const home = mkdtempSync(join(tmpdir(), 'browser-authority-'));
  try {
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    mkdirSync(join(home, '.myagents'));
    const path = join(home, '.myagents', 'config.json');
    const ids = ['playwright', 'myagents-browser'];
    const enabled = JSON.stringify({ mcpEnabledServers: ids });
    writeFileSync(path + '.bak', enabled);
    writeFileSync(path, '{');
    expect(getEnabledMcpServerIds()).toEqual(ids);
    const files = { id: 'files' };
    for (const id of ids) {
      expect(authorizedBrowserProjection([files, { id }])).toEqual([files]);
    }
    writeFileSync(path, enabled);
    for (const id of ids) {
      expect(authorizedBrowserProjection([files, { id }])).toEqual([files, { id }]);
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});
