import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserTools } from './catalog';
import { authorizedUploadPaths } from './session-browser';
import {
  binding,
  cancel,
  execution,
  gateway,
  success,
  tool,
} from './gateway.test-support';

const hosts: ReturnType<typeof gateway>[] = [];
function setup(...args: Parameters<typeof gateway>) {
  const h = gateway(...args);
  hosts.push(h);
  return h;
}
afterEach(async () => {
  await Promise.all(hosts.splice(0).map(({ host }) => host.shutdown()));
});
describe('Session browser discovery and request scope', () => {
  it.each([
    'localhost:31415',
    '127.0.0.1:31416',
    'localhost',
    '[::1]:31415',
    '127.0.0.1',
  ])('rejects invalid authority %s before parsing', async (host) => {
    const h = setup();
    expect((await h.post({}, undefined, undefined, { host })).status).toBe(403);
  });
  it('rejects untrusted origin, invalid credentials, stale sid, oversized body and duplicate request IDs', async () => {
    const h = setup();
    expect(
      (await h.post({}, undefined, undefined, { origin: 'null' })).status,
    ).toBe(403);
    expect(
      (await h.post({}, undefined, undefined, { authorization: '' })).status,
    ).toBe(401);
    expect(
      (
        await h.post({}, undefined, undefined, {
          authorization: 'Bearer ' + 'd'.repeat(32),
        })
      ).status,
    ).toBe(401);
    expect((await h.post({}, 'stale')).status).toBe(404);
    expect((await h.post('x'.repeat(4 * 1024 * 1024))).status).toBe(413);
    const id = await h.init('2025-03-26');
    expect(
      (
        await h.post(
          [tool('browser_snapshot', 1), tool('browser_snapshot', 1)],
          id,
        )
      ).status,
    ).toBe(409);
  });
  it('discovers all 38 locked tools with no assignment, excludes install and rejects unsupported batches atomically', async () => {
    const acquire = vi.fn();
    const h = setup({ client: { acquire, send: vi.fn(), release: vi.fn() } });
    const id = await h.init();
    const r = await h.post({ jsonrpc: '2.0', method: 'tools/list', id: 3 }, id);
    const tools = (await r.json()).result.tools;
    expect(tools).toHaveLength(38);
    expect(tools).toEqual(browserTools);
    const names = tools.map((t: { name: string }) => t.name);
    expect(names).toContain('browser_run_code');
    expect(names).toContain('browser_file_upload');
    expect(names).not.toContain('browser_install');
    expect(await h.call(id, 'browser_install')).toMatchObject({
      isError: true,
    });
    expect(
      (
        await h.post(
          [tool('browser_click', 2), tool('browser_snapshot', 'one')],
          id,
        )
      ).status,
    ).toBe(400);
    expect(acquire).not.toHaveBeenCalled();
  });
  it('allows a provisional connection to materialize once and rejects crossed owners or generations', async () => {
    let current = { ...binding, productSessionId: 'pending-test' };
    const h = setup({ verifyCapability: async () => current });
    const id = await h.init();
    current = binding;
    expect(await h.call(id, 'browser_snapshot')).toEqual(success.result);
    current = { ...binding, productSessionId: 'another' };
    expect((await h.post(tool('browser_snapshot', 2), id)).status).toBe(403);
    current = { ...binding, hostGeneration: 2 };
    expect((await h.close(id)).status).toBe(403);
    current = binding;
    expect((await h.close(id)).ok).toBe(true);
    expect((await h.close(id)).status).toBe(404);
  });
  it('validates every operation in a legacy batch and honours cancellation before dispatch', async () => {
    const marker = vi.fn(async () => true);
    const h = setup({ marker });
    const sid = await h.init('2025-03-26');
    const result = await h.post(
      [tool('browser_click', 2), cancel(2), tool('browser_install', '2')],
      sid,
    );
    expect(await result.json()).toMatchObject([
      { id: 2, result: { isError: true } },
      { id: '2', result: { isError: true } },
    ]);
    expect(marker).not.toHaveBeenCalled();
  });
  it('canonicalizes uploads against the product root and rejects external symlinks', async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'browser uploads-')),
    );
    try {
      const file = join(root, '文件 one.txt');
      await writeFile(file, 'local');
      await symlink(
        tmpdir(),
        join(root, 'escape'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      expect(await authorizedUploadPaths(root, ['文件 one.txt'])).toEqual([
        file,
      ]);
      await expect(authorizedUploadPaths(root, ['escape'])).rejects.toThrow();
      await expect(authorizedUploadPaths(root, ['..'])).rejects.toThrow();
      await expect(authorizedUploadPaths(root, [1])).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('rechecks the execution owner after a pending acquisition', async () => {
    const release = vi.fn(async () => true);
    let owner = execution;
    const h = setup({
      authorize: () => owner,
      client: {
        acquire: async (productSessionId, headless) => {
          owner = { ...execution, root: 'new' };
          return {
            productSessionId,
            headless,
            workerId: 'x',
            assignmentId: 'y',
            token: 'private',
            port: 5,
            workspacePath: execution.workspacePath,
          };
        },
        send: () => {
          throw new Error('should not execute');
        },
        release,
      },
    });
    const result = await h.call(await h.init(), 'browser_snapshot');
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain('private');
    expect(release).toHaveBeenCalledOnce();
  });
});
