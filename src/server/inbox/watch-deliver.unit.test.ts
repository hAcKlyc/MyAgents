import { afterEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.hoisted(() => ({
  cancellableFetch: vi.fn(),
  networkReturn: vi.fn(),
  management: vi.fn(),
  metadata: vi.fn(),
}));

vi.mock('../utils/management-api-client', () => ({ managementApi: fetchMock.management, managementRequestHeaders: () => ({}) }));
vi.mock('../SessionStore', () => ({ getSessionMetadata: fetchMock.metadata,
  isHistoryVisibleSession: () => true, getSessionData: async () => null }));

vi.mock('../utils/cancellation', () => ({
  cancellableFetch: fetchMock.cancellableFetch,
}));
vi.mock('../agent-network/return', () => ({ deliverNetworkReturn: fetchMock.networkReturn }));

import { deliverSessionWatchEvents } from './watch-deliver';
import {
  clearPendingSessionWatchesForTest,
  pendingSessionWatchCount,
  registerPendingSessionWatch,
} from './watch-registry';

function registerWatch(): void {
  registerPendingSessionWatch({
    watchId: 'watch-1',
    watcherSessionId: 'watcher-session',
    targetSessionId: 'target-session',
    targetLabel: 'Target',
    targetStateAtRegistration: 'running',
    registeredAt: '2026-06-20T12:00:00.000Z',
  });
}

describe('deliverSessionWatchEvents', () => {
  afterEach(() => {
    clearPendingSessionWatchesForTest();
    fetchMock.cancellableFetch.mockReset();
    fetchMock.networkReturn.mockReset();
    fetchMock.management.mockReset();
    fetchMock.metadata.mockReset();
    vi.unstubAllEnvs();
    delete process.env.MYAGENTS_MANAGEMENT_PORT;
  });

  it('separates and carries the original history scope on delayed returns', async () => {
    process.env.MYAGENTS_MANAGEMENT_PORT = '8123';
    vi.stubEnv('MYAGENTS_SIDECAR_ID', 'observed');
    const peer = 'peer:' + 'a'.repeat(64);
    fetchMock.metadata.mockImplementation((id: string) => ({ id, historyScope: peer }));
    fetchMock.management.mockResolvedValue({ ok:true, sessionId:'target-session', observerBinding:peer });
    for (const historyScope of [peer, 'peer:' + 'b'.repeat(64)]) {
      registerPendingSessionWatch({ watchId: historyScope, watcherSessionId: 'caller', targetSessionId: 'target-session',
        targetLabel: 'Target', targetStateAtRegistration: 'running', registeredAt: 'now', turnId: 'turn', historyScope });
    }
    expect(pendingSessionWatchCount()).toBe(2);
    fetchMock.cancellableFetch.mockImplementation(async () => new Response(
      JSON.stringify({ok: true, outcome: {status: 'delivered', message_id: 'ok'}})));
    await deliverSessionWatchEvents('target-session', {text:'done',turnId:'turn'});
    expect(fetchMock.cancellableFetch.mock.calls.map(([, init]) => JSON.parse(init.body).message.historyScope))
      .toEqual([peer]);
  });

  it.each([
    ['personal', 'peer:' + 'c'.repeat(64), false],
    ['personal', null, true],
    ['bound:caller:' + 'b'.repeat(64), 'primary', true],
    ['bound:caller:' + 'b'.repeat(64), null, false],
    ['peer:' + 'c'.repeat(64), null, false],
    ['team:' + 'd'.repeat(64), null, false],
  ] as const)('rechecks the observer relationship %s against %s', async (scope, binding, allowed) => {
    vi.stubEnv('MYAGENTS_SIDECAR_ID', 'observed');
    process.env.MYAGENTS_MANAGEMENT_PORT = '8123';
    fetchMock.metadata.mockImplementation((id: string) => ({
      id, historyScope: scope.startsWith('bound:') ? undefined : scope,
      workerOrigin: id === 'target-session' ? {} : undefined,
    }));
    fetchMock.management.mockResolvedValue({ ok:true, sessionId:'target-session', observerBinding:binding });
    fetchMock.cancellableFetch.mockResolvedValue(new Response(JSON.stringify({ok:true,outcome:{status:'delivered'}})));
    registerPendingSessionWatch({ watchId:'follow', watcherSessionId:'caller', targetSessionId:'target-session',
      targetLabel:'Session', targetStateAtRegistration:'running', registeredAt:'now', historyScope:scope });
    await deliverSessionWatchEvents('target-session', { text:'work' });
    expect(fetchMock.management).toHaveBeenCalledWith('/api/session/history-context','POST',
      {sidecarId:'observed', observerSessionId:'caller', grants:scope.startsWith('bound:') ? [scope] : []});
    expect(fetchMock.cancellableFetch).toHaveBeenCalledTimes(allowed ? 1 : 0);
  });

  it('drops a delayed observation after a change of scope without returning its result', async () => {
    process.env.MYAGENTS_MANAGEMENT_PORT = '8123';
    registerPendingSessionWatch({ watchId: 'stale', watcherSessionId: 'caller', targetSessionId: 'target-session',
      targetLabel: 'Target', targetStateAtRegistration: 'running', registeredAt: 'now', historyScope: 'team:' + 'a'.repeat(64) });
    await deliverSessionWatchEvents('target-session', {text:'private'});
    expect(fetchMock.cancellableFetch).not.toHaveBeenCalled();
    expect(pendingSessionWatchCount()).toBe(0);
  });

  it('acks a watch only after confirmed delivery', async () => {
    process.env.MYAGENTS_MANAGEMENT_PORT = '8123';
    registerWatch();
    fetchMock.cancellableFetch.mockResolvedValue(new Response(
      JSON.stringify({ ok: true, outcome: { status: 'delivered', message_id: 'msg-1' } }),
      { status: 200 },
    ));

    await deliverSessionWatchEvents('target-session', { text: 'done' });

    expect(pendingSessionWatchCount()).toBe(0);
  });

  it('keeps a watch pending when delivery fails', async () => {
    process.env.MYAGENTS_MANAGEMENT_PORT = '8123';
    registerWatch();
    fetchMock.cancellableFetch.mockResolvedValue(new Response(
      JSON.stringify({ ok: false, outcome: { status: 'delivery_failed', reason: 'starting' } }),
      { status: 200 },
    ));

    await deliverSessionWatchEvents('target-session', { text: 'done' });

    expect(pendingSessionWatchCount()).toBe(1);
  });
  it.each([true, false])('shares local automatic reply admission with its watch, delivered=%s', async delivered => {
    process.env.MYAGENTS_MANAGEMENT_PORT = '8123';
    registerPendingSessionWatch({ watchId: 'same-turn', watcherSessionId: 'caller', targetSessionId: 'target-session',
      targetLabel: 'Target', targetStateAtRegistration: 'running', registeredAt: 'now', turnId: 'turn' });
    registerPendingSessionWatch({ watchId: 'other-caller', watcherSessionId: 'other', targetSessionId: 'target-session',
      targetLabel: 'Target', targetStateAtRegistration: 'running', registeredAt: 'now', turnId: 'turn' });
    let finish!: (value: Response) => void;
    fetchMock.cancellableFetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fetchMock.cancellableFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, outcome: { status: 'delivered' } })));
    const delivery = deliverSessionWatchEvents('target-session', { text: 'done', turnId: 'turn', requestEventIds: ['request'] },
      [{ fromSessionId: 'caller', fromLabel: 'Caller', originalMessageId: 'request', originalSnippet: 'query', replyBack: true }]);
    await vi.waitFor(() => expect(fetchMock.cancellableFetch).toHaveBeenCalledTimes(2));
    const messages = fetchMock.cancellableFetch.mock.calls.map(call => JSON.parse(call[1].body).message.sessionEvent);
    expect(messages.filter(event => event.targetSessionId === 'caller')).toEqual([expect.objectContaining({
      type: 'send.result', requestEventId: 'request', watchIds: ['same-turn'], turnId: 'turn',
    })]);
    finish(new Response(JSON.stringify({ ok: delivered, outcome: { status: delivered ? 'delivered' : 'unconfirmed' } })));
    await delivery;
    expect(pendingSessionWatchCount()).toBe(delivered ? 0 : 1);
    expect(fetchMock.cancellableFetch).toHaveBeenCalledTimes(2);
  });

  it('returns each same-turn request independently and never replies to notifications', async () => {
    process.env.MYAGENTS_MANAGEMENT_PORT = '8123';
    fetchMock.cancellableFetch.mockImplementation(async () => new Response(JSON.stringify({ ok: true, outcome: { status: 'delivered' } })));
    const metas = ['one', 'two', 'notification'].map(id => ({ fromSessionId: 'caller', fromLabel: 'caller',
      originalMessageId: id, originalSnippet: id, replyBack: id !== 'notification' }));
    await deliverSessionWatchEvents('target-session', { text: 'shared result', turnId: 'turn' }, metas);
    const replies = fetchMock.cancellableFetch.mock.calls.map(call => JSON.parse(call[1].body).message);
    expect(replies.map(reply => reply.inReplyTo)).toEqual(['one', 'two']);
    expect(replies.every(reply => reply.replyBack === false && reply.text.includes('shared result'))).toBe(true);
  });

  it('settles a remote watch once without treating the remote source as a local Session', async () => {
    process.env.MYAGENTS_MANAGEMENT_PORT = '8123';
    const reference = { opId: 'op', returnRouteId: 'route' };
    registerPendingSessionWatch({ watchId: 'remote-watch', watcherSessionId: 'remote-source',
      targetSessionId: 'target-session', targetLabel: 'Target', targetStateAtRegistration: 'running',
      registeredAt: 'now', networkReturn: reference });
    fetchMock.networkReturn.mockResolvedValue('unconfirmed');
    await deliverSessionWatchEvents('target-session', { text: 'done' });
    expect(fetchMock.networkReturn).toHaveBeenCalledWith(reference, expect.objectContaining({
      type: 'watch.completed', watchId: 'remote-watch', sourceSessionId: 'target-session',
      targetSessionId: 'remote-source', latestResult: 'done',
    }));
    expect(fetchMock.cancellableFetch).not.toHaveBeenCalled();
    expect(pendingSessionWatchCount()).toBe(0);
    await deliverSessionWatchEvents('target-session', { text: 'later' });
    expect(fetchMock.networkReturn).toHaveBeenCalledTimes(1);
  });
  it('never settles a watch from an unknown or different turn and does not serialize remote returns', async () => {
    process.env.MYAGENTS_MANAGEMENT_PORT = '8123';
    for (const id of ['one', 'two']) registerPendingSessionWatch({ watchId: id, watcherSessionId: id,
      targetSessionId: 'target-session', targetLabel: 'Target', targetStateAtRegistration: 'running',
      registeredAt: 'now', turnId: 'turn', networkReturn: { opId: id, returnRouteId: id } });
    await deliverSessionWatchEvents('target-session', { text: 'unrelated', turnId: 'next' });
    await deliverSessionWatchEvents('target-session', { text: 'unknown' });
    expect(fetchMock.networkReturn).not.toHaveBeenCalled();
    let settle!: () => void;
    fetchMock.networkReturn.mockImplementationOnce(() => new Promise<void>(resolve => { settle = resolve; }));
    fetchMock.networkReturn.mockResolvedValueOnce('delivered');
    const delivery = deliverSessionWatchEvents('target-session', { text: 'partial', turnId: 'turn', terminalStatus: 'stopped', requestEventIds: ['request'] });
    await Promise.resolve();
    expect(fetchMock.networkReturn).toHaveBeenCalledTimes(2);
    expect(fetchMock.networkReturn.mock.calls[1][1]).toMatchObject({ turnId: 'turn', terminalStatus: 'stopped', requestEventIds: ['request'] });
    settle();
    await delivery;
    expect(pendingSessionWatchCount()).toBe(0);
  });

});
