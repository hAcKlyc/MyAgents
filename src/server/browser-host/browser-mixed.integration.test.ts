import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { expect, it } from 'vitest';
import { PLAYWRIGHT_MCP_PACKAGE_SPEC } from '../../shared/mcpPackages';
import { buildMcpStdioLaunchConfig } from '../utils/mcp-command';
import { gateway } from './gateway.test-support';
import { startBrowserWorkerFixture } from './worker.test-support';

const binary = process.env.MYAGENTS_BROWSER_SMOKE_EXECUTABLE;
const enabled = binary && process.env.MYAGENTS_BROWSER_MATRIX === '1';
const fixtureInfo = { name: 'mixed-test', version: '1' };

async function fileClient(root: string, index: number) {
  const server = new Server(fixtureInfo, { capabilities: { tools: {} } });
  const path = join(root, `file-${index}.txt`);
  await writeFile(path, `independent-${index}`);
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: 'read', inputSchema: { type: 'object' } }],
  }));
  server.setRequestHandler(CallToolRequestSchema, async () => ({
    content: [{ type: 'text', text: await readFile(path, 'utf8') }],
  }));
  const client = new Client(fixtureInfo);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

it.runIf(!!enabled)(
  'keeps file MCPs and independent stdio browsers moving during heavy managed reads and cancellation',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'browser-mix-')));
    const site = createServer((req, res) => {
      if (req.url === '/health') {
        res.end('ok');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        `<h1>Mixed ${req.url}</h1><input value="original">${Array.from({ length: 750 }, (_, i) => `<p>line ${i} ${'sample '.repeat(24)}</p>`).join('')}`,
      );
    });
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
    const address = site.address();
    if (!address || typeof address === 'string')
      throw new Error('Loopback binding');
    const origin = `http://127.0.0.1:${address.port}`;
    const workers: Awaited<ReturnType<typeof startBrowserWorkerFixture>>[] = [];
    const hosts: ReturnType<typeof gateway>[] = [];
    const clients: Client[] = [];
    try {
      for (let i = 0; i < 2; i++) {
        workers.push(await startBrowserWorkerFixture(root));
        clients.push(await fileClient(root, i));
      }
      for (let i = 0; i < 2; i++) {
        const client = new Client(fixtureInfo);
        clients.push(client);
        const launch = buildMcpStdioLaunchConfig({
          command: 'npx',
          id: 'playwright',
          isBuiltin: true,
          args: [
            PLAYWRIGHT_MCP_PACKAGE_SPEC,
            '--isolated',
            '--headless',
            '--executable-path',
            binary!,
          ],
        });
        const transport = new StdioClientTransport({
          ...launch,
          cwd: root,
          stderr: 'ignore',
          env: {
            ...launch.env,
            HOME: root,
            USERPROFILE: root,
            TMPDIR: root,
            TMP: root,
            TEMP: root,
            npm_config_offline: 'true',
          },
        });
        await client.connect(transport, {
          signal: AbortSignal.timeout(15_000),
        });
      }
      const managed = await Promise.all(
        Array.from({ length: 6 }, async (_, i) => {
          const key = 'managed-' + i;
          const h = gateway({
            client: workers[Math.floor(i / 5)].client,
            authorize: () => ({
              sessionId: key,
              workspacePath: root,
              turnId: key,
              root: key,
            }),
          });
          hosts.push(h);
          const id = await h.init();
          return (
            name: string,
            args: Record<string, unknown> = {},
            signal?: AbortSignal,
          ) => h.call(id, 'browser_' + name, args, undefined, signal);
        }),
      );
      const fileReads = async () =>
        Promise.all(
          clients.slice(0, 2).map(async (c, i) => {
            const r = await c.callTool({ name: 'read', arguments: {} });
            expect(JSON.stringify(r.content)).toContain('independent-' + i);
          }),
        );
      const standard = clients.slice(2);
      const initial = await Promise.allSettled([
        ...managed.map((call, i) =>
          call('navigate', { url: origin + '/managed-' + i, headless: true }),
        ),
        ...standard.map((c, i) =>
          c.callTool({
            name: 'browser_navigate',
            arguments: { url: origin + '/standard-' + i },
          }),
        ),
        fileReads(),
      ]);
      for (let i = 0; i < initial.length; i++) {
        const row = initial[i];
        if (row.status === 'rejected') throw row.reason;
        if (i < 8)
          expect(
            JSON.stringify(row.value).includes(
              'Mixed /' + (i < 6 ? 'managed-' + i : 'standard-' + (i - 6)),
            ),
          ).toBe(true);
      }
      const slow = managed[0]('run_code', {
        code: 'async page=>{await page.waitForTimeout(1800);}',
      });
      await delay(120);
      const cancel = new AbortController();
      const pending = managed[0](
        'evaluate',
        { function: '()=>document.querySelector("input").value="wrong"' },
        cancel.signal,
      );
      cancel.abort();
      const heavy = managed.slice(1).map(async (call) => {
        const snapshot = await call('snapshot');
        expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThan(
          130 * 1024,
        );
        expect(JSON.stringify(snapshot.content).includes('Full snapshot')).toBe(
          true,
        );
        expect(
          (await call('take_screenshot', { filename: 'same.png' })).isError,
        ).not.toBe(true);
      });
      const start = performance.now();
      let lightMs = 0;
      const all = await Promise.allSettled([
        ...heavy,
        ...standard.map(async (c, i) => {
          const r = await c.callTool({
            name: 'browser_snapshot',
            arguments: {},
          });
          expect(
            JSON.stringify(r.content).includes('Mixed /standard-' + i),
          ).toBe(true);
        }),
        (async () => {
          for (let i = 0; i < 5; i++) {
            await fileReads();
            expect(await (await fetch(origin + '/health')).text()).toBe('ok');
          }
          lightMs = performance.now() - start;
        })(),
        slow,
        pending,
      ]);
      for (const row of all) if (row.status === 'rejected') throw row.reason;
      expect((await slow).isError).not.toBe(true);
      expect((await pending).isError).toBe(true);
      const after = await managed[0]('evaluate', {
        function: '()=>document.querySelector("input").value',
      });
      expect(JSON.stringify(after.content)).toContain('original');
      console.info(
        'Five paired MCP file reads plus loopback checks (ms)',
        Math.round(lightMs),
      );
      expect(lightMs).toBeLessThan(1800);
    } finally {
      await Promise.allSettled(clients.map((c) => c.close()));
      await Promise.allSettled(hosts.map((h) => h.host.shutdown()));
      await Promise.allSettled(workers.map((w) => w.shutdown()));
      site.closeAllConnections();
      site.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  },
  120_000,
);
