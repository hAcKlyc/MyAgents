import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { openTestSessionStore } from '../__tests__/fixtures/session-store';
import { browserRoot } from '../browser-host/execution';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { PLAYWRIGHT_MCP_PACKAGE_SPEC } from '../../shared/mcpPackages';
import type { McpServerDefinition } from '../../shared/config-types';
import { PlaywrightBrowserHost } from '../browser-host/browser-host';
import { startBrowserWorkerFixture } from '../browser-host/worker.test-support';
import { spawn } from '../utils/subprocess';
import {
  buildCodexAppServerLaunchConfig,
  initializeCodexRpc,
  JsonRpcClient,
  listCodexMcpServerStatuses,
} from './codex';

// Explicit native suite. Both the app-server and Chromium run with a temporary
// HOME. Tool calls are real RPCs, no model account or Provider is involved.
const executable = process.env.MYAGENTS_BROWSER_SMOKE_EXECUTABLE;
for (const [runtimeSource, commandPath] of [
  ['managed-provider', process.env.MYAGENTS_MANAGED_CODEX_SMOKE_EXECUTABLE],
  ['system-cli', process.env.MYAGENTS_SYSTEM_CODEX_SMOKE_EXECUTABLE],
] as const) {
  it
    .runIf(Boolean(executable && commandPath))
    .each(['playwright', 'myagents-browser'])(
    `${runtimeSource} reads a targeted %s catalog, closes and navigates again`,
    async (id) => {
      const home = await mkdtemp(join(tmpdir(), 'codex-mcp-browser-'));
      const token = 'c'.repeat(32);
      const backend =
        id === 'myagents-browser'
          ? await startBrowserWorkerFixture(home)
          : undefined;
      const storeFixture = backend ? await openTestSessionStore() : undefined;
      const session = await storeFixture?.store.createSession(home, {});
      if (session)
        await storeFixture?.store.publishSessionForHandoff(session.id);
      let turn = 'original';
      let host: PlaywrightBrowserHost | undefined;
      let origin = '';
      const pages: string[] = [];
      let receipts = 0;
      let pending: ServerResponse | undefined;
      let cut = false;
      let confirmed = false;
      const interruptAtSite = runtimeSource === 'managed-provider';
      const listener = createServer(async (req, res) => {
        const path = req.url ?? '/';
        if (path === '/submit' && req.method === 'POST') {
          receipts++;
          if (interruptAtSite) pending?.destroy();
          res.end('Accepted');
          return;
        }
        if (path.startsWith('/page/')) {
          pages.push(path);
          res
            .writeHead(200, { 'content-type': 'text/html' })
            .end(
              `<h1>Verified ${path}</h1><button onclick="fetch('/submit',{method:'POST'})">Send</button>`,
            );
          return;
        }
        if (!host || !path.startsWith('/mcp/')) {
          res.writeHead(404).end();
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks);
        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers))
          if (typeof value === 'string') headers.set(key, value);
        const message = new Request(origin + path, {
          method: req.method,
          headers,
          ...(body.length ? { body } : {}),
        });
        const breakReply = !cut && body.includes('browser_run_code');
        if (breakReply) {
          cut = true;
          pending = res;
        }
        const reply = await host.handleRequest(message, res);
        if (breakReply) {
          if (!interruptAtSite) {
            const content = await reply.text();
            if (content.includes('Accepted')) confirmed = true;
          }
          pending = undefined;
          res.destroy();
          return;
        }
        res
          .writeHead(reply.status, Object.fromEntries(reply.headers))
          .end(Buffer.from(await reply.arrayBuffer()));
      });
      try {
        await new Promise<void>((resolve) =>
          listener.listen(0, '127.0.0.1', resolve),
        );
        const address = listener.address();
        if (!address || typeof address === 'string')
          throw new Error('No loopback address');
        origin = `http://127.0.0.1:${address.port}`;
        if (backend)
          host = new PlaywrightBrowserHost(address.port, {
            client: backend.client,
            marker: storeFixture!.store.updateBrowserExecutionMarker,
            authorize: ({ productSessionId }) => ({
              sessionId: productSessionId,
              workspacePath: home,
              root: browserRoot(turn),
              turnId: turn,
            }),
            verifyCapability: async (value) => {
              if (value !== token)
                throw new Error('Incorrect fixture capability');
              return {
                productSessionId: session!.id,
                workspacePath: home,
                hostGeneration: 1,
              };
            },
          });
        const server: McpServerDefinition = backend
          ? {
              id,
              name: id,
              type: 'http',
              isBuiltin: true,
              url: origin + '/mcp/playwright',
              headers: { Authorization: 'Bearer ' + token },
            }
          : {
              id,
              name: id,
              type: 'stdio',
              isBuiltin: true,
              command: 'npx',
              args: [
                PLAYWRIGHT_MCP_PACKAGE_SPEC,
                '--headless',
                '--isolated',
                '--executable-path',
                executable!,
              ],
            };
        const codexEnv = {
          HOME: home,
          USERPROFILE: home,
          CODEX_HOME: home,
          TMPDIR: home,
          TMP: home,
          TEMP: home,
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          LANG: 'en_US.UTF-8',
        };
        const launch = buildCodexAppServerLaunchConfig({
          commandPath: commandPath!,
          runtimeSource,
          codexEnv,
          mcpServers: [server],
          nativeMcp: { names: new Set(), environmentKeys: new Set() },
          extensionConfigArgs: [
            '-c',
            'model_provider="loopback"',
            '-c',
            'model_providers.loopback={name="Local",base_url="http://127.0.0.1:1/v1",wire_api="responses"}',
            '-c',
            'check_for_update_on_startup=false',
            '-c',
            'analytics.enabled=false',
            '-c',
            'features.apps=false',
          ],
        });
        expect(launch.mcpServerNames).toEqual([id]);
        expect(launch.args.join(' ')).not.toContain(token);
        const child = spawn(launch.args, {
          cwd: home,
          env: codexEnv,
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'ignore',
        });
        const rpc = new JsonRpcClient(child);
        const reader = rpc.startReading();
        try {
          await initializeCodexRpc(rpc, 10_000, true);
          const { thread } = (await rpc.call('thread/start', {
            cwd: home,
            ephemeral: true,
            approvalPolicy: 'never',
            sandbox: 'read-only',
            model: 'test',
            modelProvider: 'loopback',
          })) as { thread: { id: string } };
          const directory = () =>
            listCodexMcpServerStatuses(rpc, thread.id, id);
          const [service] = await directory();
          expect(service.name).toBe(id);
          expect(Object.keys(service.tools ?? {})).toContain(
            'browser_navigate',
          );
          const tool = (name: string, args = {}) =>
            rpc.call('mcpServer/tool/call', {
              threadId: thread.id,
              server: id,
              tool: 'browser_' + name,
              arguments: args,
            }) as Promise<{ isError?: boolean; content: unknown }>;
          for (const path of ['/page/a', '/page/b']) {
            if (pages.length)
              expect((await tool('close')).isError).not.toBe(true);
            const result = await tool('navigate', { url: origin + path });
            expect(result.isError, JSON.stringify(result.content)).not.toBe(
              true,
            );
            expect(JSON.stringify((await tool('snapshot')).content)).toContain(
              'Verified ' + path,
            );
          }
          expect(pages).toEqual(['/page/a', '/page/b']);
          expect((await directory())[0].toolsError).toBeFalsy();
          if (backend) {
            const script = {
              code: `async page => {
              const receipt = page.waitForResponse(r => r.url().endsWith('/submit'));
              await page.locator('button').click();
              return await (await receipt).text();
            }`,
            };
            // Drop the real app-server's HTTP response at two different boundaries.
            await tool('run_code', script).catch(() => undefined);
            expect(receipts).toBe(1);
            expect(cut).toBe(true);
            if (!interruptAtSite) expect(confirmed).toBe(true);
            await expect
              .poll(() =>
                interruptAtSite
                  ? host!.browser.status().unknown
                  : host!.browser.status().deliveryUnconfirmed,
              )
              .toBe(true);
            if (!interruptAtSite)
              expect(host!.browser.status().unknown).not.toBe(true);
            expect(
              await storeFixture!.store.updateBrowserExecutionMarker(
                session!.id,
                browserRoot(turn),
                true,
              ),
            ).toBe(false);
            const again = await tool('run_code', script);
            expect(again.isError).toBe(true);
            expect(JSON.stringify(again.content)).toContain(
              interruptAtSite
                ? 'BROWSER_OUTCOME_UNKNOWN'
                : 'BROWSER_DELIVERY_UNCONFIRMED',
            );
            expect(receipts).toBe(1);
            turn = 'independent';
            expect(
              (await tool('navigate', { url: origin + '/page/independent' }))
                .isError,
            ).not.toBe(true);
            expect(host!.browser.status().deliveryUnconfirmed).not.toBe(true);
            expect(host!.browser.status().unknown).not.toBe(true);
            expect(receipts).toBe(1);
          }
        } finally {
          rpc.destroy();
          await child.stdin?.end();
          const timer = setTimeout(() => child.kill('SIGKILL'), 3_000);
          await child.exited;
          clearTimeout(timer);
          await reader;
        }
      } finally {
        await host?.shutdown();
        await backend?.shutdown();
        await storeFixture?.dispose();
        listener.closeAllConnections();
        await new Promise<void>((resolve) => listener.close(() => resolve()));
        await rm(home, { recursive: true, force: true });
      }
    },
    60_000,
  );
}
