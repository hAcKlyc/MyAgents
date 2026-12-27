import { mkdtemp, realpath, writeFile, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { gateway } from './gateway.test-support';
import { startBrowserWorkerFixture } from './worker.test-support';

// The Rust test checks group selection. Here the same-site fixture deliberately
// pins the group layout so each failure can be traced to a specific context.
const executable = process.env.MYAGENTS_BROWSER_SMOKE_EXECUTABLE;
const modes = process.env.MYAGENTS_BROWSER_MATRIX === '1' ? [0, 8, 10] : [0];
for (const headed of modes) {
  it.runIf(!!executable && process.env.MYAGENTS_BROWSER_MATRIX === '1')(
    `keeps ten same-site forms, uploads, downloads and tabs separate (${headed} visible)`,
    async () => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), 'myagents-browser-matrix-')),
      );
      const workers: Awaited<ReturnType<typeof startBrowserWorkerFixture>>[] =
        [];
      const hosts: ReturnType<typeof gateway>[] = [];
      const receipts: string[] = [];
      const site = createServer(async (req, res) => {
        const url = new URL(req.url!, 'http://localhost');
        if (url.pathname === '/submit') {
          const body = [];
          for await (const bytes of req) body.push(bytes);
          const record = Buffer.concat(body).toString();
          receipts.push(record);
          res.end(record);
        } else if (url.pathname === '/file') {
          res
            .writeHead(200, {
              'Content-Disposition': 'attachment; filename="proof.txt"',
            })
            .end(url.searchParams.get('id'));
        } else {
          res
            .writeHead(200, { 'content-type': 'text/html;charset=utf-8' })
            .end(
              `<title>${url.pathname}</title><h1>Fixture ${url.pathname}</h1><input id="who"><input type="file" id="file"><button onclick="alert('OK')">Confirm</button>`,
            );
        }
      });
      await new Promise<void>((resolve) =>
        site.listen(0, '127.0.0.1', resolve),
      );
      const address = site.address();
      if (!address || typeof address === 'string')
        throw new Error('No local site');
      const origin = `http://127.0.0.1:${address.port}`;
      try {
        const opens = await Promise.allSettled(
          Array.from(
            { length: Math.ceil(headed / 5) + Math.ceil((10 - headed) / 5) },
            (_, i) =>
              startBrowserWorkerFixture(root, i >= Math.ceil(headed / 5)),
          ),
        );
        for (const result of opens)
          if (result.status === 'fulfilled') workers.push(result.value);
        expect(workers.length).toBe(opens.length);
        const scenarios = Array.from({ length: 10 }, async (_, i) => {
          const headless = i >= headed;
          const key = `test-row-${i}`;
          const worker =
            workers[
              headless
                ? Math.ceil(headed / 5) + Math.floor((i - headed) / 5)
                : Math.floor(i / 5)
            ];
          const h = gateway({
            client: worker.client,
            authorize: () => ({
              sessionId: key,
              workspacePath: root,
              turnId: key,
              root: key,
            }),
          });
          hosts.push(h);
          const id = await h.init();
          async function call(
            name: string,
            args: Record<string, unknown> = {},
          ) {
            const result = await h.call(id, 'browser_' + name, args);
            expect(
              result?.isError,
              JSON.stringify(result?.content?.[0]?.text)?.slice(0, 350),
            ).not.toBe(true);
            return JSON.stringify(result.content);
          }
          const upload = key + ' 测试.txt';
          await writeFile(join(root, upload), key);
          expect(
            await call('navigate', { url: origin + '/' + key, headless }),
          ).toContain('Fixture /' + key);
          expect(
            await call('run_code', {
              code: `async page=>{await page.fill("#who","${key}"); await page.locator("#file").click();}`,
            }),
          ).toContain('browser_file_upload');
          await call('file_upload', { paths: [upload] });
          const sent = await call('evaluate', {
            function: `async ()=>{
            const who=document.querySelector("#who").value;
            localStorage.setItem('same-key',who);
            const file=await document.querySelector('#file').files[0].text();
            const response=await fetch('/submit',{method:'POST',body:who+'|'+file});
            return response.text();
          }`,
          });
          expect(sent).toContain(key + '|' + key);
          await call('take_screenshot', { filename: '同名页面.png' });
          await call('run_code', {
            code: `async page=>{
            const event=page.waitForEvent("download");
            await page.evaluate(()=>{const a=document.createElement("a");a.href="/file?id="+localStorage.getItem("same-key");a.click();});
            if(await (await event).failure())throw new Error("download failed");
          }`,
          });
          const out = join(root, '.myagents', 'browser-artifacts', key);
          await expect
            .poll(
              () => readFile(join(out, 'proof.txt'), 'utf8').catch(() => ''),
              { timeout: 4000 },
            )
            .toBe(key);
          expect(
            (await readFile(join(out, '同名页面.png'))).length,
          ).toBeGreaterThan(100);
          await call('tabs', { action: 'new' });
          expect(
            await call('navigate', { url: origin + '/second-' + key }),
          ).toContain('Fixture /second-' + key);
          expect(
            await call('evaluate', {
              function: '()=>localStorage.getItem("same-key")',
            }),
          ).toContain(key);
          await call('tabs', { action: 'select', index: 0 });
          expect(await call('snapshot')).toContain('Fixture /' + key);
          await call('close');
        });
        const results = await Promise.allSettled(scenarios);
        for (const result of results)
          if (result.status === 'rejected') throw result.reason;
        expect(receipts.sort()).toEqual(
          Array.from({ length: 10 }, (_, i) => `test-row-${i}|test-row-${i}`),
        );
      } finally {
        await Promise.allSettled(hosts.map((h) => h.host.shutdown()));
        await Promise.allSettled(workers.map((w) => w.shutdown()));
        site.closeAllConnections();
        site.close();
        await rm(root, { recursive: true, force: true, maxRetries: 3 });
      }
    },
    120_000,
  );
}
