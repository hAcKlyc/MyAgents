import { mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { workerIdentityClient, type BrowserIdentitySnapshot } from './identity-client';
import { HeavyOperations, type Allocation } from './worker-allocation';
import { boundResult, validateWorkerFiles } from './worker-files';

const binding = { workerId: 'w', token: 'test-only', managementPort: 3001, assignmentId: 'allocated' };
const base: BrowserIdentitySnapshot = { revision: 3, state: { cookies: [], origins: [] } };
const edited = { cookies: [{ name: 'synthetic', value: 'fixture' }], origins: [] };

describe('browser worker identity', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the diagnostic path off the identity service', async () => {
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    const store = workerIdentityClient({ ...binding, diagnostic: true });
    expect((await store.readIdentity()).state).toEqual(base.state);
    await store.checkpointIdentity('probe', base, base.state, edited);
    expect(request).not.toHaveBeenCalled();
  });

  it('binds saves to the allocation and preserves conflict feedback across no-op samples', async () => {
    const request = vi.fn(async (_url: string, _options: RequestInit) =>
      Response.json({ ok: true, ...base, conflictCount: 1 }),
    );
    vi.stubGlobal('fetch', request);
    const store = workerIdentityClient(binding);
    await store.checkpointIdentity('real', base, base.state, edited);
    const next = await store.checkpointIdentity('real', base, edited, edited);
    expect(next.conflictCount).toBe(1);
    expect(request).toHaveBeenCalledOnce();
    const [url, options] = request.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:3001/api/browser/identity/checkpoint');
    expect(options).toMatchObject({ redirect: 'error', headers: { Authorization: 'Bearer test-only' } });
    expect(JSON.parse(String(options.body))).toEqual({
      workerId: binding.workerId,
      assignmentId: binding.assignmentId,
      productSessionId: 'real',
      baseRevision: 3,
      baseState: base.state,
      observedBaseState: base.state,
      state: edited,
    });
  });

  it('rejects incomplete identity reads instead of opening a blank profile', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ok: true, revision: 7, state: {} })),
    );
    await expect(workerIdentityClient(binding).readIdentity()).rejects.toThrow('malformed state');
  });
});

describe('browser worker resource limits', () => {
  it('grants waiting work in order, drops cancelled waits and never starts them later', async () => {
    const budget = new HeavyOperations();
    const [a, b, c, d, e] = Array.from({ length: 5 }, () => ({}) as Allocation);
    await Promise.all([budget.acquire(a, 1000), budget.acquire(b, 1000)]);
    const order: string[] = [];
    const cWait = budget.acquire(c, 1000).then((granted) => {
      if (granted) order.push('c');
    });
    const dWait = budget.acquire(d, 1000);
    const eWait = budget.acquire(e, 1000).then((granted) => {
      if (granted) order.push('e');
    });
    budget.cancel(d);
    expect(await dWait).toBe(false);
    budget.release();
    await cWait;
    expect(order).toEqual(['c']);
    budget.release();
    await eWait;
    expect(order).toEqual(['c', 'e']);
  });

  it('validates the actual file under the canonical workspace before dispatch', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'worker-fs-')));
    try {
      await writeFile(join(root, '试 验.txt'), 'real data');
      const input = { paths: ['试 验.txt'] };
      await validateWorkerFiles(root, 'browser_file_upload', input);
      expect(input.paths).toEqual([join(root, '试 验.txt')]);
      const destination = join(root, '.myagents', 'browser-artifacts', 'test-a');
      await expect(
        validateWorkerFiles(root, 'browser_take_screenshot', { filename: '../outside.png' }, destination),
      ).rejects.toThrow();
      await expect(
        validateWorkerFiles(root, 'browser_file_upload', { paths: new Array(257).fill('试 验.txt') }),
      ).rejects.toThrow();
      const screenshot = { filename: '截图 1.png' };
      await validateWorkerFiles(root, 'browser_take_screenshot', screenshot, destination);
      expect(screenshot.filename).toEqual(join(destination, '截图 1.png'));
      if (process.platform !== 'win32') {
        await symlink(join(root, '试 验.txt'), join(root, 'shortcut'));
        await expect(
          validateWorkerFiles(root, 'browser_set_storage_state', { filename: 'shortcut' }),
        ).rejects.toThrow();
        await symlink(root, join(destination, 'shortcut'));
        await expect(
          validateWorkerFiles(root, 'browser_snapshot', { filename: 'shortcut/out.md' }, destination),
        ).rejects.toThrow();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('limits encoded results, links oversized snapshots, and does not spill credentials or arbitrary scripts', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'worker-output-')));
    try {
      const input = { isError: true, content: [{ type: 'text' as const, text: '测试'.repeat(40_000) }] };
      const script = await boundResult(input, root, 'session-a', 'browser_run_code');
      expect(script.result.isError).toBe(true);
      expect(script.code).toBeUndefined();
      for (const name of ['browser_click', 'browser_press_key', 'browser_run_code']) {
        const clipped = await boundResult({ ...input, isError: false }, root, 'session-a', name);
        expect(clipped.code).toBe('BROWSER_DELIVERY_UNCONFIRMED');
        expect(clipped.result.isError).not.toBe(true);
        const small = await boundResult({ content: [{ type: 'text', text: 'OK' }] }, root, 'session-a', name);
        expect(small.code).toBeUndefined();
        expect(small.result.isError).not.toBe(true);
      }
      expect(await readdir(root)).toEqual([]);
      const snapshot = await boundResult(input, root, 'session-a', 'browser_snapshot');
      expect(snapshot.code).toBeUndefined();
      expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThan(128 * 1024);
      const path = JSON.stringify(snapshot).match(
        /\.myagents\/browser-artifacts\/session-a\/snapshot-[a-f\d-]+\.md/,
      )?.[0];
      expect(path).toBeDefined();
      expect(await readFile(join(root, path!), 'utf8')).toBe(input.content[0].text);
      const image = await boundResult(
        { content: [{ type: 'image', mimeType: 'image/png', data: 'a'.repeat(1_200_000) }] },
        root,
        'session-a',
        'browser_take_screenshot',
      );
      expect(JSON.stringify(image)).toContain('Image preview omitted');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
