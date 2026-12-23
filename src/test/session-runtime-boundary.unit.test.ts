import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const eslint = new ESLint({ cwd: process.cwd() });
const boundaryRules = new Set(['@typescript-eslint/no-restricted-imports', 'no-restricted-syntax']);

async function boundaryErrors(code: string, filePath: string) {
  const [result] = await eslint.lintText(code, { filePath });
  expect(result.fatalErrorCount).toBe(0);
  return result.messages.filter(message => boundaryRules.has(message.ruleId ?? ''));
}

describe('Session Runtime configuration import boundary', () => {
  it.each([
    "import { setMcpServers } from './agent-session';",
    "import { setAgents as reloadAgents } from './agent-session';",
    "import { forceReloadActiveSession } from '@/server/agent-session';",
    "import * as sdk from './agent-session';",
    "const sdk = await import('./agent-session');",
  ])('rejects the SDK configuration bypass: %s', async code => {
    expect(await boundaryErrors(code, 'src/server/admin-api.ts')).not.toHaveLength(0);
  });

  it('also enforces the boundary on session routes', async () => {
    const code = "import { schedulePluginDeferredRestart } from '../agent-session';";
    expect(await boundaryErrors(code, 'src/server/routes/session-config.ts')).not.toHaveLength(0);
  });

  it('allows the selected engine and SDK read-only imports in Admin handlers', async () => {
    const code = "import { getSessionEngine } from './session-engine';\nimport { getSidecarPort } from './agent-session';\nimport { SDK_RESERVED_MCP_NAMES } from './sdk-builtin-tools';";
    expect(await boundaryErrors(code, 'src/server/admin-api.ts')).toEqual([]);
  });

  it('allows the builtin adapter to own SDK configuration and reload', async () => {
    const code = "import { setMcpServers, setAgents, forceReloadActiveSession } from '../agent-session';";
    expect(await boundaryErrors(code, 'src/server/session-engine/builtin-adapter.ts')).toEqual([]);
  });
});

describe('desktop UI confirmation boundary', () => {
  it.each(['window.confirm', 'window.alert', 'window.prompt', 'globalThis.confirm', "window['confirm']"])('rejects browser dialog %s whose Tauri semantics are asynchronous', async call => {
    expect(await boundaryErrors(`${call}('delete?');`, 'src/renderer/components/task-center/TaskListPanel.tsx')).not.toHaveLength(0);
  });

  it('allows the shared application dialog and unrelated local functions', async () => {
    const code = "import ConfirmDialog from '@/components/ConfirmDialog';\nconst confirm = () => true; confirm();";
    expect(await boundaryErrors(code, 'src/renderer/components/task-center/TaskListPanel.tsx')).toEqual([]);
  });
});

describe('pure session policy', () => {
  const policy = 'src/server/session-core/decision.ts';
  it.each([
    "import { query as open } from '@anthropic-ai/claude-agent-sdk';",
    "export * from 'node:fs/promises';",
    "export { readFileSync as read } from 'fs';",
    "const module = import('node:child_process');",
    'const files = import(`node:fs/promises`);',
    'const sdk = import(`@anthropic-ai/claude-agent-sdk`);',
    "import { setTimeout as delay } from 'node:timers/promises';",
    "import { fetch as load } from 'undici';",
    "import { lookup as resolve } from 'node:dns/promises';",
    "globalThis.fetch(url);",
    "process.env.MYAGENTS_PORT = '3000';",
    "setTimeout(tick, 100);",
    "broadcast(event);",
  ])('rejects effects in pure decisions: %s', async code => {
    expect(await boundaryErrors(code, policy)).not.toHaveLength(0);
  });

  it('keeps decisions on input data and permits IO in the builtin owner', async () => {
    expect(await boundaryErrors("import type { Stats } from 'node:fs'; export type { Stats };", policy)).toEqual([]);
    expect(await boundaryErrors("export type { Stats } from 'node:fs';", policy)).toEqual([]);
    expect(await boundaryErrors("import type { SessionMetadata } from '../types/session'; export const label = (s: SessionMetadata) => s.id;", policy)).toEqual([]);
    expect(await boundaryErrors("import { query } from '@anthropic-ai/claude-agent-sdk';", 'src/server/builtin-session/rewind-preflight.ts')).toEqual([]);
  });
});

describe('session metadata authority', () => {
  it.each(["join(home, 'sessions.json')", 'readFileSync(`${home}/.myagents/sessions.json`)'])('rejects obsolete paths: %s', async code => {
    expect(await boundaryErrors(code, 'src/server/SessionStore.ts')).not.toHaveLength(0);
  });

  it('permits migration markers, transcript files and deliberate legacy test fixtures', async () => {
    expect(await boundaryErrors("join(home, 'sessions.json.pre-sqlite'); join(home, 'sessions.jsonl'); console.log('sessions.json');", 'src/server/session-index.ts')).toEqual([]);
    expect(await boundaryErrors("join(home, 'sessions.json');", 'src/server/__tests__/session-index.integration.test.ts')).toEqual([]);
  });
});
