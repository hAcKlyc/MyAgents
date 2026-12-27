import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { McpServerDefinition } from '../../shared/config-types';
import {
  MANAGED_BROWSER_MCP_ID,
  STANDARD_PLAYWRIGHT_MCP_ID,
} from '../../shared/browserTools';
import { buildMcpStdioLaunchConfig } from '../utils/mcp-command';
import { type WorkerClient, workerClient } from './worker-client';

type Result = { success: boolean; code: string };
type Probe = (
  name: string,
  args: Record<string, unknown>,
) => Promise<Record<string, unknown>>;
const fail = (code = 'BROWSER_DIAGNOSTIC_FAILED'): Result => ({
  success: false,
  code,
});

async function localPage(call: Probe): Promise<Result> {
  const expected = randomUUID();
  const page = createServer((_request, response) => {
    response.writeHead(200, {
      'content-type': 'text/html',
      'cache-control': 'no-store',
    });
    response.end(`<html><title>MyAgents</title><h1>${expected}</h1></html>`);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      page.once('error', reject);
      page.listen(0, '127.0.0.1', resolve);
    });
    const addr = page.address();
    if (!addr || typeof addr === 'string') return fail();
    const open = await call('browser_navigate', {
      url: `http://127.0.0.1:${addr.port}/`,
    });
    if (open.isError)
      return fail(
        /not found|not installed|doesn't exist|executable|browser_install/i.test(
          JSON.stringify(open.content),
        )
          ? 'BROWSER_RESOURCE_NOT_READY'
          : undefined,
      );
    const read = await call('browser_snapshot', {});
    const close = await call('browser_close', {});
    return !read.isError &&
      JSON.stringify(read.content ?? '').includes(expected) &&
      !close.isError
      ? { success: true, code: 'BROWSER_DIAGNOSTIC_OK' }
      : fail();
  } finally {
    page.close();
    page.closeAllConnections();
  }
}

function isolatedOptions(args: string[]) {
  let isolated = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--isolated') {
      isolated = true;
      continue;
    }
    if (arg === '--headless' || arg === '--no-sandbox') continue;
    const match =
      /^--(?:browser|device|viewport-size|timeout-action|timeout-navigation|executable-path)(?:=(.+))?$/.exec(
        arg,
      );
    if (!match) return false;
    const value = match[1] ?? args[++i];
    if (!value || value.startsWith('-')) return false;
  }
  return isolated;
}

async function inspectStandard(
  server: McpServerDefinition,
  signal: AbortSignal,
) {
  let launch;
  try {
    launch = buildMcpStdioLaunchConfig(server);
  } catch {
    return fail('BROWSER_INVALID_CONFIG');
  }
  const args = launch.args.slice(1);
  // Never attach a test to an existing profile, remote endpoint, extension or custom script.
  if (!isolatedOptions(args) || Object.keys(server.env ?? {}).length) {
    return { success: true, code: 'BROWSER_CONFIGURATION_ONLY' };
  }
  const cwd = await mkdtemp(join(tmpdir(), 'myagents-playwright-check-'));
  const sdk = new Client({ name: 'myagents-check', version: '1' });
  try {
    const transport = new StdioClientTransport({
      ...launch,
      cwd,
      stderr: 'ignore',
      args: args.includes('--headless')
        ? launch.args
        : [...launch.args, '--headless'],
    });
    await sdk.connect(transport, { signal });
    const catalog = await sdk.listTools(undefined, { signal });
    if (!catalog.tools.some((t) => t.name === 'browser_snapshot'))
      return fail();
    return await localPage((name, params) =>
      sdk.callTool({ name, arguments: params }, undefined, { signal }),
    );
  } finally {
    await sdk.close().catch(() => {});
    await rm(cwd, { recursive: true, force: true, maxRetries: 2 });
  }
}

export async function inspectBrowser(
  server: McpServerDefinition,
  client: WorkerClient = workerClient,
): Promise<Result> {
  const deadline = performance.now() + 20_000;
  const signal = AbortSignal.timeout(20_000);
  try {
    if (
      server.id === STANDARD_PLAYWRIGHT_MCP_ID &&
      server.isBuiltin &&
      server.command === 'npx'
    )
      return await inspectStandard(server, signal);
    if (
      server.id !== MANAGED_BROWSER_MCP_ID ||
      server.command !== '__browser_host__'
    )
      return fail('BROWSER_DISABLED');
    const target = await client.acquire('', true, signal, true);
    let result: Result;
    let released = false;
    try {
      result = await localPage(async (name, args) => {
        const r = await client.send(
          target,
          'execute',
          {
            name,
            arguments: args,
            operationId: randomUUID(),
            timeoutMs: Math.max(1, Math.floor(deadline - performance.now())),
          },
          signal,
        );
        if (!r.ok || !r.result) {
          const error = new Error('Browser unavailable');
          if (r.code && /^BROWSER_[A-Z_]+$/.test(r.code)) error.name = r.code;
          throw error;
        }
        return r.result;
      });
    } finally {
      released = await client.release(target).catch(() => false);
    }
    return released ? result : fail('BROWSER_RELEASE_FAILED');
  } catch (error) {
    return fail(
      error instanceof Error && /^BROWSER_[A-Z_]+$/.test(error.name)
        ? error.name
        : undefined,
    );
  }
}
