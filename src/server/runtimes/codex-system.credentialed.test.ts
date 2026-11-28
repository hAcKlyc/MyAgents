import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { CodexRuntime } from './codex';
import type { RuntimeProcess, UnifiedEvent } from './types';

it.skipIf(process.env.MYAGENTS_TEST_SYSTEM_CODEX !== '1')(
  'reserves native MCP names and withdraws only session additions after replacement',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'myagents-system-codex-'));
    const home = join(root, 'codex');
    const workspacePath = join(root, 'workspace');
    const server = join(root, 'fixture.cjs');
    const config = join(home, 'config.toml');
    await Promise.all([mkdir(home), mkdir(workspacePath)]);
    // This smoke uses native initialization and local tools/list only.
    await writeFile(server, `
      const readline = require('node:readline');
      readline.createInterface({ input: process.stdin }).on('line', line => {
        const request = JSON.parse(line);
        if (request.id === undefined) return;
        const result = request.method === 'initialize'
          ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
          : { tools: [{ name: process.argv[2], description: 'Fixture tool', inputSchema: { type: 'object' } }] };
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
      });
    `);
    const nativeConfig = [
      '[mcp_servers.receipt_native]',
      `command = ${JSON.stringify(process.execPath)}`,
      `args = ${JSON.stringify([server, 'native_lookup'])}`,
    ].join('\n');
    await writeFile(config, nativeConfig);
    vi.stubEnv('CODEX_HOME', home);
    const runtime = new CodexRuntime();
    const options = { workspacePath, sessionId: 'isolated', scenario: { type: 'desktop' as const }, runtimeSource: 'system-cli' as const, ephemeral: true };
    const events: UnifiedEvent[] = [];
    const latest = () => events.filter(event => event.kind === 'mcp_effective_update').at(-1);
    const definition = (id: string, name: string) => ({
      id, name: id, type: 'stdio' as const, isBuiltin: false,
      command: process.execPath, args: [server, name],
    });
    let proc: RuntimeProcess | undefined;
    try {
      proc = await runtime.startSession({
        ...options, mcpServers: [
          definition('receipt.native', 'shadow_lookup'), definition('receipt_extra', 'extra_lookup'),
        ],
      }, event => events.push(event));
      await expect.poll(() => latest()?.tools, { timeout: 15_000 }).toEqual([
        'mcp__receipt_extra__extra_lookup', 'mcp__receipt_native__native_lookup',
      ]);
      expect(latest()?.servers).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'receipt.native', state: 'failed', errorCode: 'MCP_NATIVE_NAME_CONFLICT' }),
        expect.objectContaining({ id: 'receipt_extra', state: 'ready' }),
      ]));
      await runtime.stopSession(proc);
      proc = undefined;
      events.length = 0;
      proc = await runtime.startSession(options, event => events.push(event));
      await expect.poll(() => latest()?.tools, { timeout: 15_000 }).toEqual(['mcp__receipt_native__native_lookup']);
      expect(await readFile(config, 'utf8')).toBe(nativeConfig);
    } finally {
      if (proc) await runtime.stopSession(proc);
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
  90_000,
);
