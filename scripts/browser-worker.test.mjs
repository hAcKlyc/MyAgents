// Optional Chromium smoke, using a synthetic loopback site, a temporary HOME
// and a local identity stub. Pass MYAGENTS_BROWSER_SMOKE_EXECUTABLE to run.
// Add MYAGENTS_BROWSER_SMOKE_HEADED=1 to exercise manual handoff as well.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { build } from 'esbuild';
import {
  preparePlaywrightControlRuntime,
  validatePlaywrightControlRuntime,
} from './prepare-playwright-control-runtime.mjs';

const executablePath = process.env.MYAGENTS_BROWSER_SMOKE_EXECUTABLE;
const headless = process.env.MYAGENTS_BROWSER_SMOKE_HEADED !== '1';
const soakSeconds = Number(process.env.MYAGENTS_BROWSER_SMOKE_SOAK_SECONDS || '0');
const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), 'myagents-worker-')));

test('the locked staged runtime rejects patch drift', (t) => {
  const root = scratch();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const modules = preparePlaywrightControlRuntime(join(root, 'node_modules'));
  appendFileSync(join(modules, 'playwright/lib/mcp/browser/tab.js'), '\n// unexpected edit');
  assert.throws(() => validatePlaywrightControlRuntime(modules), /staging mismatch/);
});

test(
  'local stdio lists tools with an empty npm cache and reports a missing browser without installing',
  {
    timeout: 30_000,
  },
  async (t) => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const root = scratch();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const modules = preparePlaywrightControlRuntime(join(root, 'node_modules'));
    const open = async (args, verify) => {
      const client = new Client({ name: 'offline-check', version: '1' });
      const transport = new StdioClientTransport({
        command: process.execPath,
        cwd: root,
        args: [join(modules, '@playwright/mcp/cli.js'), ...args],
        env: {
          HOME: root,
          USERPROFILE: root,
          TMPDIR: root,
          TMP: root,
          TEMP: root,
          PATH: root,
          npm_config_offline: 'true',
          npm_config_cache: join(root, 'empty-cache'),
          PLAYWRIGHT_BROWSERS_PATH: join(root, 'empty-browsers'),
          PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
        },
      });
      try {
        await client.connect(transport);
        assert.ok((await client.listTools()).tools.some((tool) => tool.name === 'browser_navigate'));
        if (verify) await verify(client);
      } finally {
        await client.close();
      }
    };
    await open([]);
    const malformed = spawnSync(
      process.execPath,
      [join(modules, '@playwright/mcp/cli.js'), '--headless=false'],
      {
        cwd: root,
        env: { HOME: root, USERPROFILE: root, PATH: root, SystemRoot: process.env.SystemRoot },
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
    assert.notEqual(malformed.status, 0);
    assert.match(malformed.stderr, /unknown option '--headless=false'/);
    await open(['--headless', '--isolated', '--browser=chromium'], async (client) => {
      const result = await client.callTool({ name: 'browser_navigate', arguments: { url: 'about:blank' } });
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result.content), /is not installed|doesn't exist/);
    });
  },
);

test(
  'managed browser allocation, modal callback, page refs, login and termination',
  {
    skip: !executablePath,
    timeout: 90_000 + soakSeconds * 1000,
  },
  async (t) => {
    const root = scratch();
    preparePlaywrightControlRuntime(join(root, 'node_modules'));
    await build({
      entryPoints: ['src/server/browser-host/worker.ts'],
      outfile: join(root, 'browser-worker.mjs'),
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      external: ['@playwright/mcp', 'playwright', 'playwright-core'],
      banner: {
        js: 'import {createRequire} from "node:module";const require=createRequire(import.meta.url);',
      },
    });

    let revision = 0;
    let state = { cookies: [], origins: [] };
    const identities = [];
    const token = randomUUID();
    const alertReady = Promise.withResolvers();
    const manualEdit = Promise.withResolvers();
    const closingTab = Promise.withResolvers();
    const website = createServer(async (req, res) => {
      if (req.url === '/defer-dialog') return alertReady.resolve(res);
      if (req.url === '/manual-edit') return manualEdit.resolve(res);
      if (req.url === '/defer-close') return closingTab.resolve(res);
      if (req.url.startsWith('/api/browser/identity/')) {
        assert.equal(req.headers.authorization, 'Bearer ' + token);
        let request = '';
        for await (const chunk of req) request += chunk;
        const data = JSON.parse(request);
        assert.equal(data.workerId, 'worker');
        identities.push(data.assignmentId);
        if (req.url.endsWith('/checkpoint')) {
          if (data.assignmentId === 'e') {
            res.writeHead(503);
            res.end();
            return;
          }
          assert.equal(data.productSessionId, 'session-' + data.assignmentId);
          state = data.state;
          ++revision;
          if (
            data.assignmentId === 'a' &&
            state.cookies.some((cookie) => cookie.name === 'closeDuringSave')
          ) {
            (await closingTab.promise).end('close');
            await sleep(400);
          }
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, state, revision, conflictCount: 0 }));
        return;
      }
      if (req.url === '/file') {
        res.setHeader('Content-Disposition', 'attachment; filename="proof.txt"');
        res.end('downloaded');
        return;
      }
      res.setHeader('Content-Type', 'text/html');
      res.end(
        '<title>Page ' +
          req.url +
          '</title><h1 id="marker">before</h1><input name="field"><input type="file">',
      );
    });
    website.listen(0, '127.0.0.1');
    await once(website, 'listening');
    const managementPort = website.address().port;
    const origin = 'http://127.0.0.1:' + managementPort;
    const cwd = mkdtempSync(join(root, 'different-cwd-'));
    const child = spawn(process.execPath, [join(root, 'browser-worker.mjs')], {
      cwd,
      detached: process.platform !== 'win32',
      env: {
        HOME: root,
        USERPROFILE: root,
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TMPDIR: root,
        TMP: root,
        TEMP: root,
        DISPLAY: process.env.DISPLAY,
      },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const exited = once(child, 'exit');
    t.after(async () => {
      child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) await exited;
      website.closeAllConnections();
      website.close();
      rmSync(root, { recursive: true, force: true });
    });
    child.stdin.write(
      JSON.stringify({
        workerId: 'worker',
        token,
        executablePath,
        headless,
        managementPort,
        managedProcessGroup: process.platform !== 'win32',
      }) + '\n',
    );
    const [line] = await Promise.race([once(createInterface({ input: child.stdout }), 'line'), exited]);
    const { port } = JSON.parse(line);
    const send = async (path, data, auth = token) => {
      const resp = await fetch('http://127.0.0.1:' + port + '/' + path, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + auth, 'content-type': 'application/json' },
        body: JSON.stringify(data),
        signal: AbortSignal.timeout(15_000),
      });
      return resp.json();
    };
    const key = (id) => 'assignment-' + id;
    const heartbeat = setInterval(() => {
      void send('health', {}).catch(() => {});
    }, 2_000);
    t.after(() => clearInterval(heartbeat));
    const assign = (id) =>
      send('assign', {
        assignmentId: id,
        productSessionId: 'session-' + id,
        workspacePath: root,
        token: key(id),
        diagnostic: id === 'd',
      });
    const tool = (id, name, args = {}, timeoutMs = 12_000, operationId = randomUUID()) =>
      send(
        'execute',
        { assignmentId: id, operationId, name: 'browser_' + name, arguments: args, timeoutMs },
        key(id),
      );
    const ctrl = (id, action) => send('control', { assignmentId: id, action }, key(id));
    const text = (result) => {
      assert.equal(result.ok, true, result.code);
      assert.equal(!!result.result?.isError, false, JSON.stringify(result.result).slice(0, 200));
      return result.result.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n');
    };
    const ids = ['a', 'b', 'c', 'd', 'e'];
    for (const id of ids) assert.equal((await assign(id)).ok, true);
    assert.equal((await assign('f')).code, 'CAPACITY_BUSY');
    assert.equal((await send('control', { assignmentId: 'a', action: 'status' }, key('b'))).ok, false);
    assert.equal((await ctrl('a', 'status')).pageState, 'closed');
    assert.equal(identities.length, 0);

    const first = await Promise.all(ids.map((id) => tool(id, 'navigate', { url: origin + '/' + id })));
    ids.forEach((id, i) => assert.ok(text(first[i]).includes('Page Title: Page /' + id)));
    assert.deepEqual(identities.sort(), ['a', 'b', 'c', 'e']);
    await Promise.all(
      ids.map(async (id) => {
        text(await tool(id, 'evaluate', { function: `() => localStorage.setItem("id", "${id}")` }));
      }),
    );
    for (const id of ids) {
      const value = text(await tool(id, 'evaluate', { function: '() => localStorage.getItem("id")' }));
      assert.ok(value.includes(JSON.stringify(id)));
    }
    const ref = text(first[0]).match(/textbox \[ref=([a-f0-9]+_e\d+)\]/)[1];
    const form = { fields: [{ name: 'field', type: 'textbox', ref, value: 'hello' }] };
    text(await tool('a', 'fill_form', form));
    assert.equal((await tool('b', 'fill_form', form)).code, 'BROWSER_STALE_REFERENCE');
    text(await tool('a', 'tabs', { action: 'new' }));
    assert.ok(
      text(await tool('a', 'navigate', { url: origin + '/other' })).includes('Page Title: Page /other'),
    );
    text(await tool('a', 'tabs', { action: 'select', index: 0 }));
    assert.equal((await tool('a', 'fill_form', form)).code, 'BROWSER_STALE_REFERENCE');

    const script = await tool('a', 'run_code', {
      code: 'async page => { await page.evaluate(() => alert("confirm")); await page.waitForTimeout(1600); await page.evaluate(() => document.querySelector("#marker").textContent = "after"); return "settled"; }',
    });
    assert.equal(script.pageState, 'modal');
    assert.equal((await ctrl('a', 'takeover')).code, 'MODAL_PENDING');
    const answer = tool('a', 'handle_dialog', { accept: true });
    await sleep(300);
    assert.equal((await ctrl('a', 'status')).pageState, 'modal');
    assert.ok(text(await answer).includes('settled'));
    assert.ok(text(await tool('a', 'snapshot')).includes('after'));
    const late = await tool('a', 'run_code', {
      code: 'async page => { await page.evaluate(() => alert("second")); throw new Error("late failure"); }',
    });
    assert.equal(late.pageState, 'modal');
    const modalRef = (prompt) => text(prompt).match(/modalRef=([a-f0-9]+)/)[1];
    assert.equal(
      (await tool('a', 'handle_dialog', { accept: true, modalRef: modalRef(script) })).code,
      'BROWSER_STALE_REFERENCE',
    );
    assert.equal((await tool('a', 'handle_dialog', { accept: true })).code, 'BROWSER_STALE_REFERENCE');
    const lateResult = await tool('a', 'handle_dialog', { accept: true, modalRef: modalRef(late) });
    assert.equal(lateResult.outcomeUnknown, true);
    assert.equal((await ctrl('a', 'status')).outcomeUnknown, true);
    // This prompt has no active call to notify. A blocked action must return
    // its exact reference, reject the previous answer and never run implicitly.
    text(
      await tool('a', 'evaluate', {
        function: '() => { void fetch("/defer-dialog").then(() => alert("between calls")); }',
      }),
    );
    text(await tool('a', 'tabs', { action: 'select', index: 1 }));
    (await alertReady.promise).end('go');
    for (let i = 0; i < 50 && (await ctrl('a', 'status')).pageState !== 'modal'; i++) await sleep(20);
    const blocked = await tool('a', 'evaluate', { function: '() => document.title = "unexpected"' });
    assert.equal(blocked.code, 'MODAL_PENDING');
    const prompt = blocked.result.content[0].text;
    assert.match(prompt, /between calls/);
    assert.match(prompt, /background tab/);
    const freshRef = prompt.match(/modalRef=([a-f0-9]+)/)[1];
    assert.equal(
      (await tool('a', 'handle_dialog', { accept: true, modalRef: modalRef(late) })).code,
      'BROWSER_STALE_REFERENCE',
    );
    text(await tool('a', 'handle_dialog', { accept: true, modalRef: freshRef }));
    assert.match(text(await tool('a', 'snapshot')), /Page Title: Page \/other/);
    text(await tool('a', 'tabs', { action: 'select', index: 0 }));
    assert.match(text(await tool('a', 'snapshot')), /Page Title: Page \/a/);
    assert.equal(
      (await tool('a', 'take_screenshot', { filename: '../invalid.png' })).code,
      'BROWSER_FILE_ACCESS_DENIED',
    );
    const screenshot = await tool('a', 'take_screenshot');
    assert.ok(screenshot.result.content.some((item) => item.type === 'image'));
    assert.notEqual((await ctrl('a', 'status')).outcomeUnknown, true);
    for (const id of ['a', 'b']) {
      const sessionDir = join(root, '.myagents', 'browser-artifacts', 'session-' + id);
      text(await tool(id, 'take_screenshot', { filename: '截图 1.png' }));
      assert.ok(readFileSync(join(sessionDir, '截图 1.png')).length > 100);
      text(
        await tool(id, 'run_code', {
          code: `async page => {
        const event = page.waitForEvent("download");
        await page.evaluate(() => { const link = document.createElement("a"); link.href = "/file"; link.click(); });
        if (await (await event).failure()) throw new Error("download failed");
      }`,
        }),
      );
      let saved = '';
      for (let i = 0; i < 40 && !saved; i++) {
        try {
          saved = readFileSync(join(sessionDir, 'proof.txt'), 'utf8');
        } catch {
          await sleep(50);
        }
      }
      assert.equal(saved, 'downloaded');
    }

    writeFileSync(join(root, 'upload.txt'), 'example');
    writeFileSync(join(cwd, 'upload.txt'), 'incorrect');
    assert.equal(
      (
        await tool('a', 'run_code', {
          code: 'async page => { await page.locator("input[type=file]").click(); }',
        })
      ).pageState,
      'modal',
    );
    assert.equal(
      (await tool('a', 'file_upload', { paths: ['../invalid'] })).code,
      'BROWSER_FILE_ACCESS_DENIED',
    );
    text(await tool('a', 'file_upload', { paths: ['upload.txt'] }));
    assert.ok(
      text(
        await tool('a', 'evaluate', {
          function: '() => document.querySelector("input[type=file]").files[0].text()',
        }),
      ).includes('example'),
    );

    text(await tool('a', 'evaluate', { function: '() => { document.cookie = "synthetic=1"; }' }));
    if (!headless) {
      // Separate Chromium windows can all be visible when the user returns
      // focus to MyAgents. Exercise deterministic handback on a single tab.
      text(await tool('a', 'tabs', { action: 'close', index: 1 }));
      assert.equal((await ctrl('a', 'locate')).ok, true);
      assert.equal((await ctrl('a', 'takeover')).pageState, 'manual');
      assert.equal((await tool('a', 'snapshot')).pageState, 'manual');
      const resumed = await ctrl('a', 'resume');
      assert.equal(resumed.pageState, 'open', JSON.stringify(resumed).slice(0, 200));
      assert.equal(resumed.saveState, 'saved');
      // Close the selected page in the middle of handback, while its cookie
      // save is waiting on the host. The remaining tab must stay manual.
      // The test host may keep several windows visible without OS focus.
      // Make the selected tab unambiguous before racing its actual close.
      text(
        await tool('a', 'evaluate', {
          function: `() => { Object.defineProperty(document, 'visibilityState', {value: 'hidden'}); }`,
        }),
      );
      text(await tool('a', 'tabs', { action: 'new' }));
      text(await tool('a', 'navigate', { url: origin + '/closing-tab' }));
      text(
        await tool('a', 'run_code', {
          code: `async page => {
          await page.bringToFront();
          page.on('response', r => {
            if (r.url().endsWith('/defer-close')) void page.close().catch(() => {});
          });
        }`,
        }),
      );
      text(
        await tool('a', 'evaluate', {
          function: `() => {
            Object.defineProperty(document, 'visibilityState', {value: 'visible'});
            void fetch('/manual-edit').then(() => {
              document.cookie = 'closeDuringSave=1';
              void fetch('/defer-close');
            });
        }`,
        }),
      );
      assert.equal((await ctrl('a', 'takeover')).pageState, 'manual');
      // Allow the last AI action's debounced checkpoint to finish before
      // the simulated user changes a cookie.
      await sleep(1000);
      (await manualEdit.promise).end('edit');
      await closingTab.promise;
      const beforeSave = revision;
      const interrupted = await ctrl('a', 'resume');
      assert.ok(revision > beforeSave, 'the second page must close inside its checkpoint');
      assert.equal(interrupted.code, 'PAGE_SELECTION_REQUIRED', JSON.stringify(interrupted).slice(0, 300));
      assert.equal(interrupted.pageState, 'manual');
      assert.equal((await tool('a', 'snapshot')).code, 'WAITING_FOR_USER');
      const remaining = await ctrl('a', 'resume');
      assert.equal(remaining.pageState, 'open', JSON.stringify(remaining).slice(0, 300));
      assert.match(text(remaining), /Page Title: Page \/a/);
    } else assert.equal((await ctrl('a', 'takeover')).code, 'HEADLESS_REQUIRES_REOPEN');
    assert.equal((await tool('a', 'close')).pageState, 'closed');
    assert.equal((await send('retire', { assignmentId: 'a' })).ok, true);
    assert.ok(state.cookies.some((cookie) => cookie.name === 'synthetic'));
    assert.equal((await assign('f')).ok, true);
    text(await tool('f', 'navigate', { url: origin + '/f' }));
    const cookie = { function: '() => document.cookie' };
    assert.ok(text(await tool('f', 'evaluate', cookie)).includes('synthetic=1'));
    assert.ok(!text(await tool('b', 'evaluate', cookie)).includes('synthetic=1'));

    // Crash a real renderer. A script aimed at the dead page must never be
    // applied to the surviving tab before a new snapshot establishes its target.
    text(await tool('f', 'tabs', { action: 'new' }));
    text(await tool('f', 'navigate', { url: origin + '/crash' }));
    const crash = await tool('f', 'run_code', {
      code: 'async page => { const session = await page.context().newCDPSession(page); await session.send("Page.crash"); }',
    });
    assert.equal(crash.code, 'BROWSER_STALE_REFERENCE', JSON.stringify(crash).slice(0, 240));
    assert.equal(crash.outcomeUnknown, true);
    assert.equal((await tool('f', 'evaluate', cookie)).code, 'BROWSER_STALE_REFERENCE');
    assert.ok(text(await tool('f', 'snapshot')).includes('Page Title: Page /f'));
    assert.ok(text(await tool('d', 'snapshot')).includes('Page Title: Page /d'));

    const handles = await tool('f', 'run_code', {
      code: `async page => {
        const held = await page.evaluateHandle(() => ({ keep: 81 }));
        await page.evaluate(() => {
          for (let i = 0; i < 10200; i++) console.log('log-' + i);
        });
        const last = page.waitForEvent('console', m => m.text().includes('done-logging'));
        await page.evaluate(() => console.log("done-logging", { value: 19 }));
        const arg = await (await last).args()[1].jsonValue();
        const stored = await held.jsonValue();
        await held.dispose();
        return 'handles-' + (stored.keep + arg.value);
      }`,
    });
    assert.match(text(handles), /handles-100/);

    const burst = {
      function: `async () => {
    for (let i = 0; i < 52; i++) {
      await Promise.all(Array.from({ length: 10 }, async (_, j) => {
        const id = i * 10 + j;
        console.log("sample-" + id);
        await (await fetch("/sample-" + id)).text();
      }));
    }
  }`,
    };
    const until = performance.now() + soakSeconds * 1000;
    const samples = [];
    let rounds = 0;
    let sampleAt = 0;
    do {
      text(await tool('f', 'evaluate', burst));
      const consoleRows = text(await tool('f', 'console_messages'));
      const network = text(await tool('f', 'network_requests', { includeStatic: true }));
      for (const rows of [consoleRows, network]) {
        assert.match(rows, /earlier .* omitted/);
        assert.match(rows, /sample-519/);
        assert.doesNotMatch(rows, /sample-0\b/);
      }
      if (soakSeconds && performance.now() > sampleAt && process.platform !== 'win32') {
        samples.push(
          Math.round(
            Number(execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)], { encoding: 'utf8' })) / 1024,
          ),
        );
        sampleAt = performance.now() + 10_000;
      }
      rounds++;
    } while (performance.now() < until);
    t.diagnostic(
      'SPA events per source: ' + rounds * 520 + '. Worker Node RSS samples (MiB): ' + samples.join(', '),
    );
    text(
      await tool('f', 'evaluate', {
        function: '() => { for(let i = 0; i < 200; i++) console.log("x".repeat(16384)); }',
      }),
    );
    const limited = text(await tool('f', 'console_messages'));
    const retained = Number(limited.match(/Total messages: (\d+)/)?.[1]);
    assert.ok(retained > 0 && retained <= 128, limited.slice(0, 200));
    text(await tool('f', 'navigate', { url: origin + '/clean' }));
    assert.doesNotMatch(text(await tool('f', 'console_messages')), /earlier|sample-/);
    assert.doesNotMatch(
      text(await tool('f', 'network_requests', { includeStatic: true })),
      /earlier|sample-/,
    );

    const block = { code: 'async page => { await page.title(); while (true) {} }' };
    const timed = tool('b', 'run_code', block, 1_800);
    await sleep(200);
    const started = performance.now();
    const results = await Promise.all(['c', 'd', 'e', 'f'].map((id) => tool(id, 'snapshot')));
    results.forEach((row) => text(row));
    const elapsed = Math.round(performance.now() - started);
    t.diagnostic('Four peer reads in ' + elapsed + ' ms during a synchronous loop');
    assert.ok(elapsed < 1_600);
    assert.equal((await timed).pageState, 'lost');
    const stopped = tool('c', 'run_code', block, 8_000, 'cancel-this');
    await sleep(200);
    assert.equal(
      (await send('cancel', { assignmentId: 'c', operationId: 'cancel-this' }, key('c'))).pageState,
      'lost',
    );
    assert.equal((await stopped).outcomeUnknown, true);
    assert.ok(text(await tool('d', 'snapshot')).includes('Page Title: Page /d'));
    assert.ok(!identities.includes('d'));
    text(await tool('e', 'evaluate', { function: '() => { document.cookie = "offline=1"; }' }));
    if (!headless) assert.equal((await ctrl('e', 'takeover')).pageState, 'manual');
    const failedSave = await tool('e', 'close');
    assert.equal(failedSave.pageState, 'closed');
    assert.equal(failedSave.saveState, 'failed');
    assert.ok(text(await tool('d', 'snapshot')).includes('Page Title: Page /d'));
    const interrupted = await tool(
      'd',
      'run_code',
      {
        code: 'async page => { await page.evaluate(() => alert("stop")); await page.evaluate(() => localStorage.clear()); }',
      },
      8_000,
      'stop-modal',
    );
    assert.equal(interrupted.pageState, 'modal');
    const cancelled = await send('cancel', { assignmentId: 'd', operationId: 'stop-modal' }, key('d'));
    assert.equal(cancelled.pageState, 'lost');
    assert.equal(cancelled.outcomeUnknown, true);
    assert.equal((await tool('d', 'handle_dialog', { accept: true })).code, 'PAGE_LOST');
    assert.ok(text(await tool('f', 'snapshot')).includes('Page Title: Page /clean'));
    for (const id of ['b', 'c', 'd', 'e', 'f'])
      assert.equal((await send('retire', { assignmentId: id })).ok, true);
    assert.equal((await send('drain', {})).ok, true);
    assert.deepEqual(await exited, [0, null]);
  },
);

test(
  'packaged stdio CLI uses the pinned device and emits the selected page header',
  {
    skip: !executablePath,
    timeout: 35_000,
  },
  async (t) => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const { devices } = await import('playwright');
    const root = scratch();
    const modules = preparePlaywrightControlRuntime(join(root, 'node_modules'));
    const website = createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end('<title>Title ' + req.url + '</title><h1>Document ' + req.url + '</h1>');
    });
    website.listen(0, '127.0.0.1');
    await once(website, 'listening');
    const origin = 'http://127.0.0.1:' + website.address().port;
    const client = new Client({ name: 'standard-offline', version: '1' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      cwd: root,
      args: [
        join(modules, '@playwright/mcp/cli.js'),
        '--headless',
        '--isolated',
        '--device=Galaxy S24',
        '--browser=chromium',
        '--executable-path=' + executablePath,
      ],
      env: { HOME: root, USERPROFILE: root, TMPDIR: root, TMP: root, TEMP: root },
    });
    t.after(async () => {
      await client.close();
      website.closeAllConnections();
      website.close();
      rmSync(root, { recursive: true, force: true });
    });
    await client.connect(transport);
    const run = async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, JSON.stringify(result).slice(0, 300));
      return result.content.map((part) => part.text).join('\n');
    };
    await run('browser_navigate', { url: origin + '/first' });
    await run('browser_tabs', { action: 'new' });
    const second = await run('browser_navigate', { url: origin + '/second' });
    assert.ok(second.includes('Page Title: Title /second') && second.includes('Document /second'));
    const agent = await run('browser_evaluate', { function: '() => navigator.userAgent' });
    assert.ok(agent.includes(devices['Galaxy S24'].userAgent));
    await run('browser_close', {});
  },
);
