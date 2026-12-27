import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { it, expect, vi } from 'vitest';
import { gateway } from './gateway.test-support';
import { settleBrowserTurn } from './execution';
import { startBrowserWorkerFixture } from './worker.test-support';

it.runIf(!!process.env.MYAGENTS_BROWSER_SMOKE_EXECUTABLE).each([true, false])(
  'rejects stale Enter and avoids resubmission after exceptions (script first=%s)',
  async (scriptFirst) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'browser-safety-')),
    );
    const worker = await startBrowserWorkerFixture(root);
    const counts = { keys: 0, orders: 0 };
    const started = Promise.withResolvers<void>();
    const site = createServer((req, res) => {
      if (req.url === '/running') started.resolve();
      if (req.url === '/keys' && req.method === 'POST') counts.keys++;
      if (req.url === '/orders' && req.method === 'POST') counts.orders++;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        `<h1>Page ${req.url}</h1><form onsubmit="event.preventDefault();fetch('/keys',{method:'POST'})"><input autofocus></form>`,
      );
    });
    let turnId = 'turn';
    const h = gateway({
      client: worker.client,
      authorize: () => ({
        sessionId: 'browser-safety',
        workspacePath: root,
        turnId,
        root: 'execution-' + turnId,
      }),
    });
    try {
      await new Promise<void>((resolve) =>
        site.listen(0, '127.0.0.1', resolve),
      );
      const address = site.address();
      if (!address || typeof address === 'string')
        throw new Error('No local fixture address');
      const origin = `http://127.0.0.1:${address.port}`;
      const id = await h.init();
      if (!scriptFirst)
        expect(
          (
            await h.call(id, 'browser_navigate', {
              url: origin + '/a',
              headless: true,
            })
          ).isError,
        ).not.toBe(true);
      const change = h.call(id, 'browser_run_code', {
        code: `async page=>{
        if(page.url()==='about:blank')await page.goto('${origin}/a');
        await page.evaluate(()=>fetch('/running'));
        await page.waitForTimeout(900);
        await page.goto('${origin}/b');
        await page.focus('input');
      }`,
      });
      await Promise.race([started.promise, delay(5000)]);
      const enter = h.call(id, 'browser_press_key', { key: 'Enter' });
      expect((await change).isError).not.toBe(true);
      const result = await enter;
      await delay(250);
      expect.soft(counts.keys).toBe(0);
      expect
        .soft(JSON.stringify(result))
        .toMatch(/BROWSER_STALE_(TARGET|REFERENCE)/);
      expect(JSON.stringify(await h.call(id, 'browser_snapshot'))).toContain(
        'Page /b',
      );
      const op = {
        function: `async()=>{await fetch('/orders',{method:'POST'});throw new Error('post-submit failure')}`,
      };
      const first = await h.call(id, 'browser_evaluate', op);
      const second = await h.call(id, 'browser_evaluate', op);
      expect.soft(counts.orders).toBe(1);
      expect.soft(JSON.stringify(first)).toContain('BROWSER_OUTCOME_UNKNOWN');
      expect.soft(JSON.stringify(second)).toContain('BROWSER_OUTCOME_UNKNOWN');
      expect(JSON.stringify(await h.call(id, 'browser_snapshot'))).toContain(
        'Page /b',
      );
      // The Task scheduler may keep this connection alive across runs. Fill
      // the remaining capacity and prove the next run reuses the released
      // slot without an intervening MCP DELETE or resubmission of the order.
      const reserve = (i: number) =>
        worker.client.acquire('peer-' + i, true, AbortSignal.timeout(4000));
      const peers = await Promise.all([1, 2, 3, 4].map(reserve));
      await expect(reserve(5)).rejects.toThrow('Fixture assignment failed');
      settleBrowserTurn({
        sessionId: 'browser-safety',
        turnId,
        status: 'complete',
        turnOwner: { kind: 'task', id: 'periodic' },
      });
      expect(h.host.browser.status()).toMatchObject({
        page: 'idle',
        unknown: true,
      });
      turnId = 'next';
      const next = await h.call(id, 'browser_navigate', {
        url: origin + '/next',
        headless: true,
      });
      expect(JSON.stringify(next)).toContain('Page /next');
      expect(counts.orders).toBe(1);
      const largeReceipt = {
        function: `async () => {
          await fetch('/orders', { method: 'POST' });
          return 'x'.repeat(140000) + 'order complete';
        }`,
      };
      const clipped = await h.call(id, 'browser_evaluate', largeReceipt, 90);
      const retry = await h.call(id, 'browser_evaluate', largeReceipt, 91);
      expect(counts.orders).toBe(2);
      expect(JSON.stringify(clipped)).toContain('BROWSER_DELIVERY_UNCONFIRMED');
      expect(JSON.stringify(clipped)).toContain('Output truncated');
      expect(JSON.stringify(retry)).toContain('BROWSER_DELIVERY_UNCONFIRMED');
      expect(h.host.browser.status().deliveryUnconfirmed).toBe(true);
      expect(JSON.stringify(await h.call(id, 'browser_snapshot'))).toContain(
        'Page /next',
      );
      expect(await Promise.all(peers.map(worker.client.release))).toEqual([
        true,
        true,
        true,
        true,
      ]);
    } finally {
      await h.host.shutdown();
      await worker.shutdown();
      site.closeAllConnections();
      site.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  },
  60_000,
);

it.runIf(!!process.env.MYAGENTS_BROWSER_SMOKE_EXECUTABLE).each([false, true])(
  'does not submit twice after a completed HTTP response and missing native receipt (DELETE=%s)',
  async (graceful) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'browser-consumption-')),
    );
    const worker = await startBrowserWorkerFixture(root);
    let receipts = 0;
    const site = createServer((req, res) => {
      if (req.method === 'POST') receipts++;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<h1>Received</h1>');
    });
    let turn = 'original';
    const h = gateway({
      client: worker.client,
      authorize: () => ({
        sessionId: 'consumption',
        workspacePath: root,
        turnId: turn,
        root: turn,
      }),
    });
    try {
      await new Promise<void>((resolve) =>
        site.listen(0, '127.0.0.1', resolve),
      );
      const address = site.address();
      if (!address || typeof address === 'string')
        throw new Error('No fixture');
      const url = `http://127.0.0.1:${address.port}/`;
      const submit = {
        function: `async()=>await (await fetch('/orders',{method:'POST'})).text()`,
      };
      const a = await h.init();
      await h.call(a, 'browser_navigate', { url, headless: true });
      expect(
        JSON.stringify(await h.call(a, 'browser_evaluate', submit, 123)),
      ).toContain('Received');
      if (graceful) await h.close(a);
      const b = await h.init();
      expect(
        JSON.stringify(await h.call(b, 'browser_evaluate', submit, 456)),
      ).toContain('BROWSER_DELIVERY_UNCONFIRMED');
      expect(receipts).toBe(1);
      expect(JSON.stringify(await h.call(b, 'browser_snapshot'))).toContain(
        'Received',
      );
      turn = 'independent';
      expect((await h.call(b, 'browser_navigate', { url })).isError).not.toBe(
        true,
      );
      expect(h.host.browser.status().deliveryUnconfirmed).not.toBe(true);
      expect(receipts).toBe(1);
    } finally {
      await h.host.shutdown();
      await worker.shutdown();
      site.closeAllConnections();
      site.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  },
  30000,
);

it.runIf(!!process.env.MYAGENTS_BROWSER_SMOKE_EXECUTABLE).each(['modal', 'closed'])(
  'keeps receipt loss separate from an unknown action after %s',
  async (state) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'browser-receipt-')));
    const worker = await startBrowserWorkerFixture(root);
    let turnId = 'start';
    const h = gateway({
      client: worker.client,
      authorize: () => ({
        sessionId: 'browser-receipt',
        workspacePath: root,
        turnId,
        root: 'receipt-' + turnId,
      }),
    });
    try {
      const id = await h.init();
      const navigate = () =>
        h.call(id, 'browser_navigate', { url: 'about:blank', headless: true });
      expect((await navigate()).isError).not.toBe(true);
      const action = state === 'modal'
        ? "await page.evaluate(() => alert('Question'))"
        : 'await page.close()';
      const script = { code: `async page => { ${action}; return 'x'.repeat(140000); }` };
      const first = await h.call(id, 'browser_run_code', script);
      const followup = state === 'modal'
        ? await h.call(id, 'browser_handle_dialog', { accept: true })
        : first;
      expect(JSON.stringify(followup)).toContain('BROWSER_DELIVERY_UNCONFIRMED');
      await vi.waitFor(() => expect(h.host.browser.status().page).toBe(
        state === 'modal' ? 'open' : 'idle',
      ));
      const repeat = await h.call(id, 'browser_run_code', script);
      expect(JSON.stringify(repeat)).toContain('BROWSER_DELIVERY_UNCONFIRMED');
      expect(h.host.browser.status().unknown).not.toBe(true);
      turnId = 'independent';
      expect((await navigate()).isError).not.toBe(true);
    } finally {
      await h.host.shutdown();
      await worker.shutdown();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  },
  45_000,
);
