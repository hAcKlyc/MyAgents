import { realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it, expect } from 'vitest';
import { openTestSessionStore } from '../__tests__/fixtures/session-store';
import { redactSessionMetadata } from '../utils/session-metadata-wire';
import { browserRoot, observeBrowserReceipt } from './execution';
import { gateway, tool } from './gateway.test-support';
import { startBrowserWorkerFixture } from './worker.test-support';
import { inspectBrowser } from './diagnostic';
import { PLAYWRIGHT_MCP_PACKAGE_SPEC } from '../../shared/mcpPackages';

it('preserves the unresolved execution through ordinary V2 edits, without projecting it to the client', async () => {
  const f = await openTestSessionStore();
  try {
    const session = await f.store.createSession(f.home, {});
    await f.store.publishSessionForHandoff(session.id);
    const key = browserRoot('turn-id');
    expect(
      await f.store.updateBrowserExecutionMarker(session.id, key, true),
    ).toBe(true);
    await f.store.updateSessionMetadata(session.id, { title: 'title' });
    await f.store.publishSessionForHandoff(session.id);
    const saved = f.store.getSessionMetadata(session.id);
    expect(saved?.pendingBrowserExecutions).toEqual([key]);
    expect(
      redactSessionMetadata(saved)?.pendingBrowserExecutions,
    ).toBeUndefined();
    expect(
      await f.store.updateBrowserExecutionMarker(session.id, key, true),
    ).toBe(false);
    expect(
      await f.store.updateBrowserExecutionMarker(session.id, key, false),
    ).toBe(true);
    expect(
      f.store.getSessionMetadata(session.id)?.pendingBrowserExecutions,
    ).toBeUndefined();
  } finally {
    await f.dispose();
  }
});

describe.runIf(!!process.env.MYAGENTS_BROWSER_SMOKE_EXECUTABLE)(
  'built browser execution through the Session endpoint',
  () => {
    it('runs isolated checks for both presets and never opens an existing profile', async () => {
      const f = await openTestSessionStore();
      const worker = await startBrowserWorkerFixture(await realpath(f.home));
      try {
        expect(
          await inspectBrowser(
            {
              id: 'myagents-browser',
              name: 'Browser',
              command: '__browser_host__',
              type: 'stdio',
              isBuiltin: true,
            },
            worker.client,
          ),
        ).toEqual({ success: true, code: 'BROWSER_DIAGNOSTIC_OK' });
        const preset = {
          id: 'playwright',
          name: 'Playwright',
          type: 'stdio' as const,
          command: 'npx',
          isBuiltin: true,
        };
        expect(
          await inspectBrowser({
            ...preset,
            args: [PLAYWRIGHT_MCP_PACKAGE_SPEC],
          }),
        ).toMatchObject({ code: 'BROWSER_CONFIGURATION_ONLY' });
        for (const option of [
          ['--browser=chromium'],
          ['--browser', 'chromium'],
        ])
          expect(
            await inspectBrowser({
              ...preset,
              args: [
                PLAYWRIGHT_MCP_PACKAGE_SPEC,
                '--isolated',
                '--headless',
                ...option,
                '--executable-path=' +
                  process.env.MYAGENTS_BROWSER_SMOKE_EXECUTABLE,
              ],
            }),
          ).toEqual({ success: true, code: 'BROWSER_DIAGNOSTIC_OK' });
      } finally {
        await worker.shutdown();
        await f.dispose();
      }
    }, 60000);

    it('keeps nine readers moving and fences a received POST across a lost response, new ID, reconnect and restart', async () => {
      const f = await openTestSessionStore();
      const workspacePath = await realpath(f.home);
      const workers: Awaited<ReturnType<typeof startBrowserWorkerFixture>>[] =
        [];
      const hosts: ReturnType<typeof gateway>[] = [];
      let submissions = 0;
      const received = Promise.withResolvers<void>();
      const site = createServer((req, res) => {
        if (req.method === 'POST') {
          submissions++;
          received.resolve();
          res.end('received');
          return;
        }
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(
          `<title>Page ${req.url}</title><h1>Unique ${req.url}</h1><input>`,
        );
      });
      await new Promise<void>((resolve) =>
        site.listen(0, '127.0.0.1', resolve),
      );
      const address = site.address();
      if (!address || typeof address === 'string')
        throw new Error('Fixture binding failed');
      const origin = `http://127.0.0.1:${address.port}`;
      try {
        const sessions = await Promise.all(
          Array.from({ length: 10 }, async () => {
            const session = await f.store.createSession(workspacePath, {});
            await f.store.publishSessionForHandoff(session.id);
            return session.id;
          }),
        );
        const create = (i: number, root: string) => {
          const sessionId = sessions[i];
          const h = gateway({
            authorize: () => ({
              sessionId,
              workspacePath,
              turnId: root,
              root: browserRoot(root),
            }),
            verifyCapability: async () => ({
              productSessionId: sessionId,
              workspacePath,
              hostGeneration: 1,
            }),
            client: workers[Math.floor(i / 5)].client,
            marker: f.store.updateBrowserExecutionMarker,
          });
          hosts.push(h);
          return h;
        };
        for (let i = 0; i < 2; i++)
          workers.push(await startBrowserWorkerFixture(workspacePath));
        const clients = await Promise.all(
          sessions.map(async (_, i) => {
            const h = create(i, 'original');
            const id = await h.init();
            const nav = await h.call(id, 'browser_navigate', {
              url: origin + '/row-' + i,
              headless: true,
            });
            expect(JSON.stringify(nav)).toContain('Unique /row-' + i);
            return { ...h, id };
          }),
        );
        const a = clients[0];
        const delayed = a.call(a.id, 'browser_run_code', {
          code: 'async page => { const start=Date.now(); while(Date.now()-start<1800){}; return 1; }',
        });
        await delay(120);
        const t0 = performance.now();
        await Promise.all(
          clients.slice(1).map(async (c, i) => {
            expect(
              JSON.stringify(await c.call(c.id, 'browser_snapshot')),
            ).toContain('Unique /row-' + (i + 1));
          }),
        );
        const peers = Math.round(performance.now() - t0);
        console.log('Nine peer reads during 1800ms script (ms)', peers);
        expect(peers).toBeLessThan(1600);
        expect((await delayed).isError).not.toBe(true);
        const prompt = await a.call(a.id, 'browser_run_code', {
          code: 'async page => { await page.evaluate(() => alert("Confirm")); await page.waitForTimeout(1600); await page.evaluate(()=>document.querySelector("h1").textContent="after-settlement"); }',
        });
        expect(JSON.stringify(prompt)).toContain('browser_handle_dialog');
        let read = false;
        const queued = a.call(a.id, 'browser_snapshot').then((r) => {
          read = true;
          return r;
        });
        const answer = a.call(a.id, 'browser_handle_dialog', { accept: true });
        await delay(800);
        expect(read).toBe(false);
        expect((await answer).isError).not.toBe(true);
        expect(JSON.stringify(await queued)).toContain('after-settlement');
        const code =
          'async page => { await page.evaluate(()=>fetch("/submit",{method:"POST"})); await page.waitForTimeout(8000); }';
        const abort = new AbortController();
        const op = a.call(
          a.id,
          'browser_run_code',
          { code },
          'submit',
          abort.signal,
        );
        await Promise.race([received.promise, delay(5000)]);
        expect(submissions).toBe(1);
        abort.abort();
        expect(JSON.stringify(await op)).toContain('BROWSER_OUTCOME_UNKNOWN');
        expect(
          JSON.stringify(await a.call(a.id, 'browser_run_code', { code })),
        ).toContain('BROWSER_OUTCOME_UNKNOWN');
        const second = await a.init();
        expect(
          JSON.stringify(
            await a.call(second, 'browser_navigate', { url: origin }),
          ),
        ).toContain('BROWSER_OUTCOME_UNKNOWN');
        await a.host.shutdown();
        const successor = create(0, 'original');
        const sid = await successor.init();
        expect(
          JSON.stringify(
            await successor
              .post(tool('browser_navigate', 1, { url: origin }), sid)
              .then((r) => r.json()),
          ),
        ).toContain('BROWSER_OUTCOME_UNKNOWN');
        expect(submissions).toBe(1);
        expect(
          JSON.stringify(
            await clients[1].call(clients[1].id, 'browser_snapshot'),
          ),
        ).toContain('Unique /row-1');
      } finally {
        await Promise.allSettled(hosts.map((h) => h.host.shutdown()));
        await Promise.allSettled(workers.map((w) => w.shutdown()));
        site.closeAllConnections();
        site.close();
        await f.dispose();
      }
    }, 90000);
  },
);

it.runIf(
  Boolean(process.env.MYAGENTS_BROWSER_SMOKE_EXECUTABLE) &&
    process.env.MYAGENTS_BROWSER_MATRIX === '1',
)(
  'keeps the real headed allocation through manual control and releases only after the last business connection expires',
  async () => {
    const f = await openTestSessionStore();
    const workspacePath = await realpath(f.home);
    let receipts = 0;
    const site = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/order') receipts++;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<h1>Test login</h1><input placeholder="temporary user">');
    });
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
    const address = site.address();
    if (!address || typeof address === 'string')
      throw new Error('No loopback address');
    const worker = await startBrowserWorkerFixture(workspacePath, false);
    const h = gateway({
      client: worker.client,
      authorize: () => ({
        sessionId: 'session-a',
        workspacePath,
        turnId: 'turn',
        root: browserRoot('turn'),
      }),
    });
    const browser = h.host.browser;
    try {
      const sid = await h.init();
      const discovery = await h.init();
      const url = `http://127.0.0.1:${address.port}/login`;
      expect((await h.call(sid, 'browser_navigate', { url })).isError).not.toBe(
        true,
      );
      const instance = browser.status().instance;
      expect(instance).toBeTruthy();
      await h.close(discovery);
      await delay(17000);
      expect(browser.status().instance).toBe(instance);
      expect((await browser.control('takeover', instance)).page).toBe('manual');
      observeBrowserReceipt(
        'session-a',
        'turn',
        'native-nav',
        'mcp__myagents-browser__browser_navigate',
        false,
      );
      await h.close(sid);
      await delay(17000);
      expect(await browser.control('status')).toMatchObject({
        page: 'manual',
        instance,
      });
      const next = await h.init();
      expect(JSON.stringify(await h.call(next, 'browser_close'))).toContain(
        'BROWSER_MANUAL',
      );
      expect((await browser.control('resume', 'wrong')).reason).toBe(
        'BROWSER_STALE_TARGET',
      );
      const send = worker.client.send;
      worker.client.send = async (...params) => {
        const reply = await send(...params);
        if (params[2].action === 'resume' && reply.pageState === 'open')
          throw new Error('Lost reply');
        return reply;
      };
      try {
        expect((await browser.control('resume', instance)).reason).toBe(
          'BROWSER_CONTROL_FAILED',
        );
        expect(browser.manual).toBe(true);
        expect((await browser.control('status')).page).toBe('open');
        expect(browser.manual).toBe(false);
      } finally {
        worker.client.send = send;
      }
      expect(JSON.stringify(await h.call(next, 'browser_snapshot'))).toContain(
        'Test login',
      );
      await h.close(next);
      await delay(1000);
      const resumed = await h.init();
      expect(
        JSON.stringify(await h.call(resumed, 'browser_snapshot')),
      ).toContain('Test login');
      expect(browser.status().instance).toBe(instance);
      await h.close(resumed);
      await delay(16000);
      expect(browser.status().page).toBe('lost');
      const late = await h.init();
      expect(JSON.stringify(await h.call(late, 'browser_snapshot'))).toContain(
        'BROWSER_PAGE_LOST',
      );
      expect((await h.call(late, 'browser_close')).isError).not.toBe(true);
      expect(
        (await h.call(late, 'browser_navigate', { url })).isError,
      ).not.toBe(true);
      const modalInstance = browser.status().instance;
      await h.call(late, 'browser_run_code', {
        code: `async page=>page.evaluate(async()=>{await fetch('/order',{method:'POST'});alert('pending');})`,
      });
      expect(browser.status().page).toBe('modal');
      expect(await browser.control('takeover', modalInstance)).toMatchObject({
        page: 'modal',
        reason: 'BROWSER_HANDOFF_BLOCKED',
        instance: modalInstance,
      });
      expect(JSON.stringify(await h.call(late, 'browser_click'))).toContain(
        'BROWSER_MANUAL',
      );
      expect(await browser.control('close', modalInstance)).toMatchObject({
        page: 'idle',
        unknown: true,
      });
      expect(receipts).toBe(1);
    } finally {
      await h.host.shutdown();
      await worker.shutdown();
      site.closeAllConnections();
      site.close();
      await f.dispose();
    }
  },
  95000,
);
