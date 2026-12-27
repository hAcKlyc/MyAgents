import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import {
  binding,
  cancel,
  execution,
  gateway,
  success,
  tool,
} from './gateway.test-support';
import {
  UnconfirmedBrowserAcquire,
  type WorkerClient,
  type WorkerReply,
} from './worker-client';
import { observeBrowserReceipt, settleBrowserTurn } from './execution';

const fixtures: ReturnType<typeof gateway>[] = [];
function setup(stillSelected?: () => boolean) {
  let owner = execution;
  const marker = vi.fn(
    async (_session: string, _root: string, _register: boolean) => true,
  );
  const acquire = vi.fn<WorkerClient['acquire']>(
    async (productSessionId, headless) => ({
      productSessionId,
      workspacePath: execution.workspacePath,
      headless,
      assignmentId: 'test',
      token: 't',
      port: 5,
      workerId: 'w',
    }),
  );
  const send = vi.fn<WorkerClient['send']>(async (_target, _kind, data) =>
    data.name === 'browser_close'
      ? { ...success, pageState: 'closed' }
      : success,
  );
  const release = vi.fn<WorkerClient['release']>(async () => true);
  const h = gateway({
    stillSelected,
    marker,
    client: { acquire, send, release },
    authorize: () => owner,
  });
  fixtures.push(h);
  return {
    ...h,
    marker,
    acquire,
    send,
    release,
    continueGoal: () => {
      owner = { ...execution, turnId: 'next' };
    },
    next: () => {
      owner = { ...execution, turnId: 'next', root: 'independent' };
    },
  };
}
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(fixtures.splice(0).map((h) => h.host.shutdown()));
});

it('cancels only the second waiter, matching types and connection', async () => {
  const h = setup();
  const a = await h.init(),
    b = await h.init();
  const gate = Promise.withResolvers<WorkerReply>();
  h.send.mockImplementationOnce(() => gate.promise);
  const first = h.call(a, 'browser_snapshot', {}, 1);
  await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
  const second = h.call(a, 'browser_snapshot', {}, '1');
  await h.post(cancel(1), b);
  expect((await h.post(tool('browser_snapshot', 1), a)).status).toBe(409);
  await h.post(cancel('1'), a);
  expect(await second).toMatchObject({ isError: true });
  gate.resolve(success);
  expect(await first).toEqual(success.result);
  expect(h.send).toHaveBeenCalledOnce();
});

it.each(['notification', 'DELETE', 'abort', 'shutdown'] as const)(
  'drains a resource waiter on %s',
  async (action) => {
    const h = setup();
    const sid = await h.init();
    h.acquire.mockImplementationOnce(
      (_id, _mode, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        }),
    );
    const abort = new AbortController();
    const first = h.call(sid, 'browser_snapshot', {}, 2, abort.signal);
    await vi.waitFor(() => expect(h.acquire).toHaveBeenCalledOnce());
    if (action === 'DELETE') expect((await h.close(sid)).ok).toBe(true);
    if (action === 'abort') abort.abort();
    if (action === 'shutdown') await h.host.shutdown();
    if (action === 'notification') await h.post(cancel(2), sid);
    expect(await first).toMatchObject({ isError: true });
    expect(h.send).not.toHaveBeenCalled();
    expect(h.marker).not.toHaveBeenCalled();
  },
);

it('keeps the current owner across discovery and long SSE, reconnects inside 15s and releases outside it', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const h = setup();
  const a = await h.init();
  const b = await h.init();
  await h.call(a, 'browser_navigate', { url: 'about:blank', headless: true });
  const sse = await h.post(
    null,
    a,
    undefined,
    { accept: 'text/event-stream' },
    'GET',
  );
  await sse.body?.cancel();
  await h.close(b);
  await vi.advanceTimersByTimeAsync(17000);
  expect(h.release).not.toHaveBeenCalled();
  await h.close(a);
  await vi.advanceTimersByTimeAsync(1000);
  const c = await h.init();
  expect(await h.call(c, 'browser_snapshot')).toEqual(success.result);
  expect(h.acquire).toHaveBeenCalledOnce();
  expect(h.host.browser.status().headless).toBe(true);
  expect(
    await h.call(c, 'browser_navigate', { headless: false }),
  ).toMatchObject({ isError: true });
  await h.close(c);
  await vi.advanceTimersByTimeAsync(16000);
  expect(h.release).toHaveBeenCalledOnce();
});

it.each(['capacity', 'marker'])(
  'never launches a visible browser after a failed headless open (%s)',
  async failure => {
    const h = setup();
    const id = await h.init();
    if (failure === 'capacity') {
      h.acquire.mockRejectedValueOnce(Object.assign(new Error(), { name: 'BROWSER_CAPACITY_BUSY' }));
    } else {
      h.marker.mockRejectedValueOnce(new Error('disk full'));
    }
    expect((await h.call(id, 'browser_navigate', { headless: true })).isError).toBe(true);
    expect(h.host.browser.status().page).toBe('idle');
    expect((await h.call(id, 'browser_snapshot')).isError).toBe(true);
    expect(h.acquire).toHaveBeenCalledOnce();
    expect(h.send).not.toHaveBeenCalled();
    expect((await h.call(id, 'browser_navigate')).isError).not.toBe(true);
    expect(h.acquire.mock.calls.map(call => call[1])).toEqual([true, true]);
    await h.call(id, 'browser_close');
    await h.call(id, 'browser_navigate');
    expect(h.acquire.mock.calls.map(call => call[1])).toEqual([true, true, false]);
  },
);

it.each(['close', 'explicit'])('allows a new mode after a failed first allocation via %s', async reset => {
  const h = setup();
  const id = await h.init();
  h.acquire.mockRejectedValueOnce(Object.assign(new Error(), { name: 'BROWSER_CAPACITY_BUSY' }));
  await h.call(id, 'browser_navigate', { headless: true });
  if (reset === 'close') await h.call(id, 'browser_close');
  await h.call(id, 'browser_navigate', reset === 'close' ? {} : { headless: false });
  expect(h.acquire.mock.calls.map(call => call[1])).toEqual([true, false]);
});

it('closes idempotently and reopens on the same outer connection', async () => {
  const h = setup();
  const id = await h.init();
  for (const name of [
    'browser_close',
    'browser_snapshot',
    'browser_close',
    'browser_close',
    'browser_navigate',
  ]) {
    expect((await h.call(id, name)).isError).not.toBe(true);
  }
  expect(h.acquire).toHaveBeenCalledTimes(2);
  expect(h.release).toHaveBeenCalledOnce();
});

it.each([
  ['BROWSER_RESOURCE_NOT_INSTALLED', 'Installation is available in Tools'],
  ['BROWSER_RESOURCE_UNSUPPORTED', 'platform does not support'],
])('reports %s before dispatch and allows independent work', async (code, advice) => {
  const h = setup();
  const id = await h.init();
  h.acquire.mockRejectedValueOnce(Object.assign(new Error('private path'), { name: code }));
  const result = JSON.stringify(await h.call(id, 'browser_navigate'));
  expect(result).toContain(code);
  expect(result).toContain(advice);
  expect(result).toContain('Continue independent work');
  expect(result).not.toContain('private path');
  expect(h.send).not.toHaveBeenCalled();
});

it('does not dispatch on a failed durable write, nor keep a dormant allocation', async () => {
  const h = setup();
  h.marker.mockRejectedValueOnce(new Error('disk full'));
  const id = await h.init();
  expect(JSON.stringify(await h.call(id, 'browser_click'))).toContain(
    'BROWSER_NOT_EXECUTED',
  );
  expect(h.release).toHaveBeenCalledOnce();
  expect(h.send).not.toHaveBeenCalled();
  expect(h.host.browser.status().page).toBe('idle');
});

it('registers one fence per execution, retaining it when website or delivery is unconfirmed', async () => {
  const h = setup();
  const id = await h.init();
  const request = h.request(tool('browser_click', 2), id);
  const outgoing = new ServerResponse(new IncomingMessage(new Socket()));
  const r = await h.host.handleRequest(request, outgoing);
  expect((await r.json()).result).toEqual(success.result);
  outgoing.emit('close');
  expect(JSON.stringify(await h.call(id, 'browser_click'))).toContain(
    'BROWSER_DELIVERY_UNCONFIRMED',
  );
  expect(h.host.browser.status().deliveryUnconfirmed).toBe(true);
  expect(await h.call(id, 'browser_snapshot')).toEqual(success.result);
  expect(h.marker).toHaveBeenCalledOnce();
  h.next();
  expect(await h.call(id, 'browser_click')).toEqual(success.result);
  expect(h.host.browser.status().deliveryUnconfirmed).toBeUndefined();
  expect(await h.call(id, 'browser_type')).toEqual(success.result);
  expect(h.marker).toHaveBeenCalledTimes(2);
  observeBrowserReceipt(
    execution.sessionId,
    'next',
    'one',
    'mcp__myagents-browser__browser_click',
    false,
  );
  observeBrowserReceipt(
    execution.sessionId,
    'next',
    'two',
    'mcp__myagents-browser__browser_type',
    false,
  );
  settleBrowserTurn({
    ...execution,
    turnId: 'next',
    status: 'complete',
  });
  expect(h.marker).toHaveBeenLastCalledWith(
    execution.sessionId,
    'independent',
    false,
  );
});

it('prevents reissuing an interrupted operation after restart using the persisted original execution', async () => {
  const h = setup();
  const sid = await h.init();
  h.send.mockRejectedValueOnce(new Error('response interrupted'));
  expect(
    JSON.stringify(await h.call(sid, 'browser_navigate', { headless: true })),
  ).toContain('BROWSER_OUTCOME_UNKNOWN');
  expect(JSON.stringify(await h.call(sid, 'browser_navigate'))).toContain(
    'BROWSER_OUTCOME_UNKNOWN',
  );
  expect(h.acquire).toHaveBeenCalledOnce();
  const other = setup();
  other.marker.mockResolvedValueOnce(false);
  expect(
    JSON.stringify(await other.call(await other.init(), 'browser_navigate')),
  ).toContain('BROWSER_OUTCOME_UNKNOWN');
  expect(other.send).not.toHaveBeenCalled();
  expect(other.release).toHaveBeenCalledOnce();
  h.next();
  expect(await h.call(sid, 'browser_navigate')).toEqual(success.result);
  expect(h.acquire.mock.calls[1][1]).toBe(true);
});

it('does not acknowledge handoff before the running operation settles and rejects old controls', async () => {
  const h = setup();
  const id = await h.init();
  await h.call(id, 'browser_snapshot');
  const instance = h.host.browser.status().instance;
  const gate = Promise.withResolvers<WorkerReply>();
  h.send.mockImplementationOnce(() => gate.promise);
  const op = h.call(id, 'browser_click');
  await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
  const control = h.host.browser.control('takeover', instance);
  expect(h.host.browser.status().page).toBe('stopping');
  expect(JSON.stringify(await h.call(id, 'browser_click'))).toContain(
    'BROWSER_MANUAL',
  );
  h.send.mockResolvedValueOnce({ ...success, pageState: 'manual' });
  gate.resolve(success);
  await op;
  expect((await control).page).toBe('manual');
  expect((await h.host.browser.control('close', 'old')).reason).toBe(
    'BROWSER_STALE_TARGET',
  );
  expect((await h.host.browser.control('resume', instance)).page).toBe('open');
});

it('treats stale references as a rejected target, not an uncertain effect', async () => {
  const h = setup();
  const id = await h.init();
  await h.call(id, 'browser_snapshot');
  h.send.mockResolvedValueOnce({
    ok: false,
    pageState: 'open',
    code: 'BROWSER_STALE_REFERENCE',
  });
  expect(JSON.stringify(await h.call(id, 'browser_click'))).toContain(
    'BROWSER_STALE_REFERENCE',
  );
  expect(await h.call(id, 'browser_snapshot')).toEqual(success.result);
  expect(h.acquire).toHaveBeenCalledWith(
    binding.productSessionId,
    false,
    expect.any(AbortSignal),
  );
});

it('keeps manual pages across disconnect, status timeout, idle discovery and reconnect until explicit close', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const h = setup();
  const first = await h.init();
  await h.call(first, 'browser_navigate', { url: 'about:blank' });
  const instance = h.host.browser.status().instance;
  h.send.mockResolvedValueOnce({ ...success, pageState: 'manual' });
  expect((await h.host.browser.control('takeover', instance)).page).toBe(
    'manual',
  );
  await h.close(first);
  await vi.advanceTimersByTimeAsync(360_000);
  const second = await h.init();
  expect(JSON.stringify(await h.call(second, 'browser_click'))).toContain(
    'BROWSER_MANUAL',
  );
  h.send.mockRejectedValueOnce(new Error('temporary timeout'));
  expect((await h.host.browser.control('status')).page).toBe('manual');
  h.send.mockResolvedValueOnce({ ...success, pageState: 'manual' });
  expect((await h.host.browser.control('status')).reason).toBeUndefined();
  expect(h.release).not.toHaveBeenCalled();
  h.send.mockResolvedValueOnce({
    ...success,
    pageState: 'closed',
    saveState: 'partial',
  });
  expect(await h.host.browser.control('close', instance)).toMatchObject({
    page: 'idle',
    saved: 'partial',
  });
  expect(h.release).toHaveBeenCalledOnce();
});

it('a late close of A cannot retire a reopened page B', async () => {
  const h = setup();
  const browser = h.host.browser;
  const sid = await h.init();
  await h.call(sid, 'browser_snapshot');
  const old = browser.status().instance;
  const gate = Promise.withResolvers<WorkerReply>();
  h.send.mockImplementationOnce(() => gate.promise);
  const first = browser.control('close', old);
  await browser.control('close', old);
  await h.call(sid, 'browser_navigate', { url: 'about:blank' });
  const current = browser.status().instance;
  expect(current).toBeDefined();
  expect(current).not.toBe(old);
  gate.reject(new Error('late timeout'));
  expect(await first).toMatchObject({ page: 'open', instance: current });
  expect(await h.call(sid, 'browser_snapshot')).toEqual(success.result);
  expect(h.release).toHaveBeenCalledOnce();
  expect(h.acquire).toHaveBeenCalledTimes(2);
});

it.each(['task', 'goal'] as const)(
  'returns an unattended %s page and keeps the fence without DELETE',
  async (kind) => {
    const h = setup();
    const sid = await h.init();
    await h.call(sid, 'browser_navigate');
    h.send.mockResolvedValueOnce({
      ...success,
      result: { ...success.result, isError: true },
    });
    expect((await h.call(sid, 'browser_click')).isError).toBe(true);
    const terminal = {
      ...execution,
      turnOwner: { kind, id: 'owner' },
      status: 'complete' as const,
    };
    settleBrowserTurn({ ...terminal, turnId: 'wrong' });
    expect(h.release).not.toHaveBeenCalled();
    settleBrowserTurn(terminal);
    expect(h.release).toHaveBeenCalledOnce();
    expect(h.host.browser.status()).toMatchObject({
      page: 'idle',
      unknown: true,
    });
    expect(h.marker.mock.calls).toEqual([
      [execution.sessionId, execution.root, true],
    ]);
    h.next();
    expect(await h.call(sid, 'browser_navigate')).toEqual(success.result);
    settleBrowserTurn(terminal);
    expect(h.host.browser.status().page).toBe('open');
    expect(h.release).toHaveBeenCalledOnce();
    expect(h.acquire).toHaveBeenCalledTimes(2);
  },
);

it('a terminal Task preserves manual control across an idle interval', async () => {
  const h = setup();
  const sid = await h.init();
  const browser = h.host.browser;
  await h.call(sid, 'browser_snapshot');
  h.send.mockResolvedValueOnce({ ...success, pageState: 'manual' });
  await browser.control('takeover', browser.status().instance);
  settleBrowserTurn({
    ...execution,
    turnOwner: { kind: 'task', id: 't' },
    status: 'complete',
  });
  expect(h.release).not.toHaveBeenCalled();
  expect(browser.status().page).toBe('manual');
});

it('task completion does not close an existing desktop page reused by the Task', async () => {
  const h = setup();
  const sid = await h.init();
  await h.call(sid, 'browser_snapshot');
  h.next();
  await h.call(sid, 'browser_snapshot');
  settleBrowserTurn({
    ...execution,
    turnId: 'next',
    turnOwner: { kind: 'task', id: 't' },
    status: 'complete',
  });
  expect(h.release).not.toHaveBeenCalled();
  expect(h.host.browser.status().page).toBe('open');
});

it('retains a durable record on apparent success without the actual native tool receipt', async () => {
  const h = setup();
  const sid = await h.init();
  await h.call(sid, 'browser_navigate');
  await h.call(sid, 'browser_navigate');
  observeBrowserReceipt(
    execution.sessionId,
    execution.turnId,
    'one',
    'mcp__myagents-browser__browser_navigate',
    false,
  );
  observeBrowserReceipt(
    execution.sessionId,
    execution.turnId,
    'one',
    'mcp__myagents-browser__browser_navigate',
    false,
  );
  observeBrowserReceipt(
    'unrelated',
    execution.turnId,
    'two',
    'mcp__myagents-browser__browser_navigate',
    false,
  );
  settleBrowserTurn({
    ...execution,
    status: 'complete',
  });
  expect(h.marker).toHaveBeenCalledOnce();
  expect(h.host.browser.status().deliveryUnconfirmed).toBe(true);
  h.continueGoal();
  h.marker.mockResolvedValueOnce(false);
  const retry = await h.call(sid, 'browser_click');
  expect(JSON.stringify(retry)).toContain('BROWSER_DELIVERY_UNCONFIRMED');
  expect(h.send).toHaveBeenCalledTimes(2);
  expect(h.host.browser.status().unknown).not.toBe(true);
});
it.each(['browser_run_code', 'browser_snapshot'])('cancels a suspended modal after the %s POST has ended', async (tool) => {
  const h = setup();
  const sid = await h.init();
  await h.call(sid, 'browser_navigate');
  h.send.mockResolvedValueOnce({ ...success, pageState: 'modal' });
  await h.call(sid, tool, {}, 'modal');
  await h.post(cancel('other-request'), sid);
  expect(h.release).not.toHaveBeenCalled();
  await h.post(cancel('modal'), sid);
  expect(h.host.browser.status()).toMatchObject({
    page: 'lost',
    unknown: true,
  });
  expect(h.release).toHaveBeenCalledOnce();
  h.next();
  h.send.mockResolvedValueOnce({ ...success, pageState: 'modal' });
  await h.call(sid, 'browser_navigate', {}, 'second');
  expect(h.host.browser.status().page).toBe('modal');
  await h.post(cancel('modal'), sid);
  expect(h.release).toHaveBeenCalledOnce();
  await h.post(cancel('second'), sid);
  expect(h.release).toHaveBeenCalledTimes(2);
});

it('returns cancellation while the marker is still pending and never dispatches on late completion', async () => {
  const h = setup();
  const id = await h.init();
  const write = Promise.withResolvers<boolean>();
  h.marker.mockImplementationOnce(() => write.promise);
  const pending = h.call(id, 'browser_navigate', { url: 'about:blank' }, 31);
  await vi.waitFor(() => expect(h.marker).toHaveBeenCalledOnce());
  await h.post(cancel(31), id);
  expect(JSON.stringify(await pending)).toContain('BROWSER_CANCELLED');
  write.resolve(true);
  await vi.waitFor(() => expect(h.release).toHaveBeenCalledOnce());
  expect(h.send).not.toHaveBeenCalled();
});

it('does not invalidate a queued first navigation on an idle, idempotent close', async () => {
  const h = setup();
  const browser = h.host.browser;
  const signal = new AbortController().signal;
  const closed = browser.call('session', binding, 'browser_close', {}, signal);
  const opening = browser.call(
    'session',
    binding,
    'browser_navigate',
    { url: 'about:blank' },
    signal,
  );
  expect((await closed).isError).not.toBe(true);
  expect((await opening).isError).not.toBe(true);
  expect(h.acquire).toHaveBeenCalledOnce();
  expect(h.send).toHaveBeenCalledOnce();
});

it('records phase durations without credentials, content, paths, or request identities', async () => {
  const h = setup();
  const sid = await h.init();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await h.call(
      sid,
      'browser_navigate',
      { url: 'http://localhost/private-target' },
      'sensitive-request',
    );
    const trace = log.mock.calls
      .map((call) => call.join(' '))
      .find((line) => line.includes('phase=browser_operation'));
    expect(trace).toContain('detail.first=true');
    for (const field of ['queuedMs', 'prepareMs', 'executeMs'])
      expect(trace).toContain(field + '=');
    for (const field of [
      'private-target',
      'sensitive-request',
      sid,
      execution.sessionId,
      execution.workspacePath,
    ])
      expect(trace).not.toContain(field);
  } finally {
    log.mockRestore();
  }
});

it.each(['cancel', 'DELETE'])(
  'keeps B queued across %s of the first caller A during registration',
  async (method) => {
    const h = setup();
    const a = await h.init(),
      b = await h.init();
    const write = Promise.withResolvers<boolean>();
    h.marker.mockImplementationOnce(() => write.promise);
    const first = h.call(a, 'browser_navigate', { url: 'about:blank#A' }, 1);
    await vi.waitFor(() => expect(h.marker).toHaveBeenCalledOnce());
    const other = h.call(b, 'browser_navigate', { url: 'about:blank#B' }, 1);
    if (method === 'cancel') await h.post(cancel(1), a);
    else await h.close(a);
    expect(JSON.stringify(await first)).toContain('BROWSER_CANCELLED');
    write.resolve(true);
    expect(await other).toEqual(success.result);
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.send.mock.calls[0][2]).toMatchObject({
      arguments: { url: 'about:blank#B' },
    });
    expect(h.host.browser.isBusinessConnection(b)).toBe(true);
  },
);

it.each(['reopen', 'timer'])(
  'releases the same orphaned slot on %s after losing a retirement request',
  async (mode) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const h = setup();
    const sid = await h.init();
    await h.call(sid, 'browser_snapshot');
    h.release.mockResolvedValueOnce(false);
    const closed = await h.call(sid, 'browser_close');
    expect(JSON.stringify(closed)).toContain('BROWSER_CLEANUP_PENDING');
    expect(h.host.browser.status().reason).toBe('BROWSER_CLEANUP_PENDING');
    if (mode === 'timer') {
      await vi.advanceTimersByTimeAsync(5100);
      expect(h.release).toHaveBeenCalledTimes(2);
    }
    expect(
      await h.call(sid, 'browser_navigate', { url: 'about:blank' }),
    ).toEqual(success.result);
    expect(h.release).toHaveBeenCalledTimes(2);
    expect(h.release.mock.calls[1][0]).toBe(h.release.mock.calls[0][0]);
    expect(h.acquire.mock.invocationCallOrder[1]).toBeGreaterThan(
      h.release.mock.invocationCallOrder[1],
    );
    expect(h.host.browser.status().reason).toBeUndefined();
  },
);

it('reconciles a lost handback reply against the actual page epoch', async () => {
  const h = setup();
  const sid = await h.init();
  await h.call(sid, 'browser_snapshot');
  const browser = h.host.browser;
  const instance = browser.status().instance;
  h.send.mockResolvedValueOnce({ ...success, pageState: 'manual' });
  await browser.control('takeover', instance);
  h.send.mockRejectedValueOnce(new Error('reply lost'));
  await browser.control('resume', instance);
  expect(browser.manual).toBe(true);
  h.send.mockResolvedValueOnce({ ...success, pageEpoch: 'refreshed' });
  expect((await browser.control('status')).page).toBe('open');
  expect(browser.manual).toBe(false);
  expect(await h.call(sid, 'browser_press_key', { key: 'Escape' })).toEqual(
    success.result,
  );
  expect(h.send.mock.calls.at(-1)?.[2]).toMatchObject({
    pageEpoch: 'refreshed',
  });
});

it('retires a window closed during hidden manual control without a UI poll', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const h = setup();
  const sid = await h.init();
  await h.call(sid, 'browser_snapshot');
  const browser = h.host.browser;
  h.send.mockResolvedValueOnce({ ...success, pageState: 'manual' });
  await browser.control('takeover', browser.status().instance);
  h.send.mockResolvedValueOnce({ ...success, pageState: 'closed' });
  await vi.advanceTimersByTimeAsync(10100);
  expect(h.release).toHaveBeenCalledOnce();
  expect(browser.status().page).toBe('lost');
});

it('does not reacquire before cancelling a reservation with no known assignment ID', async () => {
  const h = setup();
  const sid = await h.init();
  const cleanup = vi
    .fn(async () => true)
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(false);
  h.acquire.mockRejectedValueOnce(new UnconfirmedBrowserAcquire(cleanup));
  expect((await h.call(sid, 'browser_snapshot')).isError).toBe(true);
  expect(JSON.stringify(await h.call(sid, 'browser_snapshot'))).toContain(
    'BROWSER_CLEANUP_PENDING',
  );
  expect(h.acquire).toHaveBeenCalledOnce();
  expect(await h.call(sid, 'browser_snapshot')).toEqual(success.result);
  expect(cleanup).toHaveBeenCalledTimes(3);
  expect(h.acquire).toHaveBeenCalledTimes(2);
});

it('refuses late dispatch in a new turn of the same Goal', async () => {
  const h = setup();
  const id = await h.init();
  const write = Promise.withResolvers<boolean>();
  h.marker.mockImplementationOnce(() => write.promise);
  const pending = h.call(id, 'browser_click', {}, 31);
  await vi.waitFor(() => expect(h.marker).toHaveBeenCalledOnce());
  h.continueGoal();
  write.resolve(true);
  expect((await pending).isError).toBe(true);
  expect(h.send).not.toHaveBeenCalled();
  expect(h.release).toHaveBeenCalledOnce();
});

it.each(['flush-disconnect', 'failure', 'received'])(
  'accounts for native consumption after HTTP completion (%s)',
  async (mode) => {
    const h = setup();
    const id = await h.init();
    await h.call(id, 'browser_click');
    if (mode !== 'flush-disconnect')
      observeBrowserReceipt(
        execution.sessionId,
        execution.turnId,
        'receipt',
        'mcp__myagents-browser__browser_click',
        mode === 'failure',
      );
    await h.close(id);
    const other = await h.init();
    const retry = await h.call(other, 'browser_click');
    if (mode === 'received') {
      expect(retry).toEqual(success.result);
      expect(h.send).toHaveBeenCalledTimes(2);
    } else {
      expect(JSON.stringify(retry)).toContain('BROWSER_DELIVERY_UNCONFIRMED');
      expect(h.host.browser.status().deliveryUnconfirmed).toBe(true);
      expect(h.send).toHaveBeenCalledOnce();
      expect(await h.call(other, 'browser_snapshot')).toEqual(success.result);
    }
  },
);
it('does not grant a different connection or later execution access to an outstanding confirmation', async () => {
  const h = setup();
  const a = await h.init(),
    b = await h.init();
  h.send.mockResolvedValueOnce({ ...success, pageState: 'modal' });
  await h.call(a, 'browser_run_code');
  const answer = () => h.call(a, 'browser_handle_dialog', { accept: true });
  expect(
    JSON.stringify(await h.call(b, 'browser_handle_dialog', { accept: true })),
  ).toContain('BROWSER_STALE_TARGET');
  h.continueGoal();
  expect(JSON.stringify(await answer())).toContain('BROWSER_STALE_TARGET');
  h.next();
  expect(JSON.stringify(await answer())).toContain('BROWSER_STALE_TARGET');
  expect(
    h.send.mock.calls.some(
      ([, , data]) => data.name === 'browser_handle_dialog',
    ),
  ).toBe(false);
});
it('expires after a failed takeover and ordinary completion with no remaining business connection', async () => {
  const h = setup();
  const id = await h.init();
  await h.call(id, 'browser_snapshot');
  const browser = h.host.browser;
  const gate = Promise.withResolvers<WorkerReply>();
  h.send.mockImplementationOnce(() => gate.promise);
  const running = h.call(id, 'browser_run_code');
  await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
  expect(
    (await browser.control('takeover', browser.status().instance)).reason,
  ).toBe('BROWSER_HANDOFF_BLOCKED');
  expect(browser.manual).toBe(false);
  gate.resolve(success);
  await running;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await h.close(id);
  await vi.advanceTimersByTimeAsync(17000);
  expect(h.release).toHaveBeenCalledOnce();
  expect(browser.status().page).toBe('lost');
}, 10000);

it.each([
  ['terminal-first', 'manual'],
  ['terminal-first', 'open'],
  ['timeout-first', 'open'],
] as const)(
  'settles an interrupted Task handoff (%s, observed %s) with no DELETE',
  async (order, pageState) => {
    const h = setup();
    const sid = await h.init();
    const browser = h.host.browser;
    await h.call(sid, 'browser_snapshot');
    const gate = Promise.withResolvers<WorkerReply>();
    h.send.mockImplementationOnce(() => gate.promise);
    h.send.mockResolvedValueOnce({ ...success, pageState });
    const takeover = browser.control('takeover', browser.status().instance);
    const finish = () =>
      settleBrowserTurn({
        ...execution,
        status: 'complete',
        turnOwner: { kind: 'task', id: 'periodic' },
      });
    if (order === 'terminal-first') finish();
    expect(h.release).not.toHaveBeenCalled();
    gate.reject(new Error('lost control acknowledgement'));
    await takeover;
    if (order === 'timeout-first') finish();
    await vi.waitFor(() =>
      expect(browser.status().page).toBe(
        pageState === 'manual' ? 'manual' : 'idle',
      ),
    );
    if (pageState === 'manual') expect(h.release).not.toHaveBeenCalled();
    else {
      expect(h.release).toHaveBeenCalledOnce();
      h.next();
      expect(await h.call(sid, 'browser_navigate')).toEqual(success.result);
    }
  },
);

it('retires hidden manual pages when the global switch is disabled', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  let selected = true;
  const h = setup(() => selected);
  const id = await h.init();
  await h.call(id, 'browser_snapshot');
  const browser = h.host.browser;
  h.send.mockResolvedValueOnce({ ...success, pageState: 'manual' });
  await browser.control('takeover', browser.status().instance);
  await h.close(id);
  selected = false;
  await vi.advanceTimersByTimeAsync(10100);
  expect(h.release).toHaveBeenCalledOnce();
  expect(browser.manual).toBe(false);
  expect(browser.status().instance).toBeUndefined();
});

it.each(['before the old POST rejects', 'while cancellation is in flight'])(
  'holds independent navigation behind cleanup %s',
  async (timing) => {
    const h = setup();
    const current = Promise.withResolvers<WorkerReply>();
    const cancelling = Promise.withResolvers<WorkerReply>();
    const retired = Promise.withResolvers<boolean>();
    h.send
      .mockImplementationOnce(() => current.promise)
      .mockImplementationOnce(() => cancelling.promise);
    h.release.mockImplementationOnce(() => retired.promise);
    const browser = h.host.browser;
    const abort = new AbortController();
    const original = browser.call(
      'session',
      binding,
      'browser_run_code',
      { code: 'async () => {}' },
      abort.signal,
    );
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
    const navigate = () =>
      browser.call(
        'session',
        binding,
        'browser_navigate',
        { url: 'about:blank' },
        new AbortController().signal,
      );
    const stale = navigate();
    abort.abort();
    expect(JSON.stringify(await original)).toContain('BROWSER_OUTCOME_UNKNOWN');
    expect((await stale).isError).toBe(true);
    if (timing === 'while cancellation is in flight') {
      current.reject(Error('socket closed'));
      await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
    }
    expect(JSON.stringify(await navigate())).toContain('BROWSER_OUTCOME_UNKNOWN');
    h.next();
    const independent = navigate();
    if (timing === 'before the old POST rejects') current.reject(Error('late close'));
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
    expect(h.send.mock.calls[1][1]).toBe('cancel');
    expect(h.acquire).toHaveBeenCalledOnce();
    cancelling.resolve(success);
    await vi.waitFor(() => expect(h.release).toHaveBeenCalledOnce());
    expect(h.acquire).toHaveBeenCalledOnce();
    retired.resolve(true);
    expect((await independent).isError).not.toBe(true);
    expect(h.acquire).toHaveBeenCalledTimes(2);
    expect(h.send.mock.calls.map(([, kind]) => kind)).toEqual([
      'execute', 'cancel', 'execute',
    ]);
  },
);

it('ignores late HTTP delivery loss for a queued independent navigation', async () => {
  const h = setup();
  const sid = await h.init();
  const old = Promise.withResolvers<WorkerReply>();
  const cancellation = Promise.withResolvers<WorkerReply>();
  h.send
    .mockImplementationOnce(() => old.promise)
    .mockImplementationOnce(() => cancellation.promise);
  const outgoing = new ServerResponse(new IncomingMessage(new Socket()));
  const response = h.host.handleRequest(
    h.request(tool('browser_run_code', 17), sid),
    outgoing,
  );
  await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
  await h.post(cancel(17), sid);
  expect(await (await response).text()).toContain('BROWSER_OUTCOME_UNKNOWN');
  h.next();
  const navigation = h.host.browser.call(
    'session',
    binding,
    'browser_navigate',
    { url: 'about:blank' },
    new AbortController().signal,
  );
  outgoing.emit('close');
  old.reject(Error('socket closed'));
  cancellation.resolve(success);
  expect((await navigation).isError).not.toBe(true);
  expect(h.send.mock.calls.map(([, kind]) => kind)).toEqual([
    'execute', 'cancel', 'execute',
  ]);
  expect(h.release).toHaveBeenCalledOnce();
  expect(h.acquire).toHaveBeenCalledTimes(2);
});
