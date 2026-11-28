import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INTERNAL_CLI_TOKEN_ENV, INTERNAL_CLI_TOKEN_HEADER } from '../../shared/externalCliCapabilities';
import { SessionHibernation } from './hibernation';
import type { SessionEngine } from './types';

const mocks = vi.hoisted(() => ({
  active: vi.fn(), watches: vi.fn(), pendingReceipt: vi.fn(),
}));
vi.mock('../SessionStore', () => ({ getActiveSessionTranscript: mocks.active, drainSessionTranscripts: vi.fn() }));
vi.mock('../inbox/watch-registry', () => ({ pendingSessionWatchCount: mocks.watches }));
vi.mock('./task-notification', () => ({ hasPendingTaskNotificationReceipt: mocks.pendingReceipt }));

function fixture() {
  const owner = new SessionHibernation();
  const lease = { idleSince: vi.fn(async (_signal: AbortSignal): Promise<number | null> => 0), release: vi.fn(), retire: vi.fn(async () => {}) };
  const engine = { getRuntimeIdentity: () => ({ boundSessionId: 'session' }), tryReserveIdleRuntime: vi.fn(() => lease) };
  const call = (action = 'reserve', id = 'reservation', generation = '2') => owner.handle(new Request('http://localhost/api/process/hibernate', {
    method: 'POST', headers: { [INTERNAL_CLI_TOKEN_HEADER]: 'internal-test', 'x-myagents-sidecar-generation': generation },
    body: JSON.stringify({ sessionId: 'session', reservationId: id, action }),
  }), engine as unknown as SessionEngine);
  return { owner, engine, lease, call };
}

describe('Session idle generation reservation', () => {
  beforeEach(() => {
    vi.stubEnv('MYAGENTS_SIDECAR_GENERATION', '2');
    vi.stubEnv(INTERNAL_CLI_TOKEN_ENV, 'internal-test');
    vi.useFakeTimers({ now: new Date("2026-11-01T00:00:00Z") });
    mocks.watches.mockReturnValue(0);
    mocks.pendingReceipt.mockReturnValue(false);
    mocks.active.mockReturnValue(undefined);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

  it('rejects a stale generation and autonomous work before closing a runtime', async () => {
    const { call, engine } = fixture();
    expect((await call('reserve', 'stale', '1')).status).toBe(403);
    mocks.pendingReceipt.mockReturnValue(true);
    expect((await call()).status).toBe(423);
    expect(engine.tryReserveIdleRuntime).not.toHaveBeenCalled();
  });

  it('blocks new dispatch and accepts release only for the exact reservation', async () => {
    const { call, owner, lease } = fixture();
    expect(await (await call()).json()).toMatchObject({ reservationId: 'reservation' });
    const send = () => owner.dispatch(new Request('http://local/chat/send', { method: 'POST' }), async () => Response.json({ sent: true }));
    expect((await send()).status).toBe(503);
    const read = (path: string) => owner.dispatch(new Request('http://local' + path), async () => new Response());
    expect((await read('/api/runtime/models')).status).toBe(503);
    expect((await read('/health/ready')).status).toBe(200);
    expect((await call('cancel', 'wrong')).status).toBe(409);
    expect(lease.release).not.toHaveBeenCalled();
    expect((await call('cancel')).status).toBe(204);
    expect((await send()).ok).toBe(true);
  });

  it('declines when history is dirty, native work is active, or inspection fails', async () => {
    const { lease, call } = fixture();
    mocks.active.mockReturnValue({ writer: { flush: async () => false } });
    expect((await call()).status).toBe(409);
    mocks.active.mockReturnValue(undefined);
    lease.idleSince.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('lost native connection'));
    expect((await call()).status).toBe(423);
    expect((await call()).status).toBe(409);
    expect(lease.release).toHaveBeenCalledTimes(3);
  });

  it('never grants a late inspection and never cancels its successor', async () => {
    const { lease, call } = fixture();
    let complete!: (value: number) => void;
    const observing = new Promise<void>(start => lease.idleSince.mockImplementationOnce(() => {
      start();
      return new Promise<number>(resolve => { complete = resolve; });
    }));
    const stale = call();
    await observing;
    vi.advanceTimersByTime(21_000);
    expect((await call('reserve', 'next')).ok).toBe(true);
    complete(0);
    expect((await stale).status).toBe(409);
    expect((await call('retire', 'next')).status).toBe(204);
    expect(lease.release).toHaveBeenCalledTimes(1);
    expect(lease.retire).toHaveBeenCalledOnce();
  });

  it('returns the exact native settlement time until the full idle interval elapses', async () => {
    const { call, lease } = fixture();
    const finishedAt = Date.now() - 59 * 60_000;
    lease.idleSince.mockResolvedValue(finishedAt);
    const retry = await call();
    expect(retry.status).toBe(423);
    expect(await retry.json()).toEqual({ idleSince: finishedAt });
    vi.advanceTimersByTime(60_000);
    expect((await call()).status).toBe(200);
  });

  it('declines a retire that resumes from system sleep after the reservation deadline', async () => {
    const { call, lease } = fixture();
    await call();
    // Real clocks can advance while all JavaScript timers are suspended.
    vi.setSystemTime(Date.now() + 21_000);
    expect((await call('retire')).status).toBe(409);
    expect(lease.retire).not.toHaveBeenCalled();
    expect(lease.release).toHaveBeenCalledOnce();
    expect((await call('cancel')).status).toBe(204);
  });

  it('keeps admission closed while cancellation races an unacknowledged native retirement', async () => {
    const { call, lease, owner } = fixture();
    let finish!: () => void;
    const began = new Promise<void>(start => lease.retire.mockImplementationOnce(() => {
      start();
      return new Promise(resolve => { finish = resolve; });
    }));
    await call();
    const retiring = call('retire');
    await began;
    expect((await call('cancel')).status).toBe(409);
    const send = () => owner.dispatch(new Request('http://local/chat/send', { method: 'POST' }), async () => new Response());
    expect((await send()).status).toBe(503);
    expect(lease.release).not.toHaveBeenCalled();
    finish();
    expect((await retiring).status).toBe(204);
    vi.advanceTimersByTime(60_000);
    expect((await call('retire')).status).toBe(409);
    expect((await call('cancel')).status).toBe(409);
    expect((await send()).status).toBe(503);
    expect(lease.release).not.toHaveBeenCalled();
  });

  it('does not reopen when the native retirement fails after it starts', async () => {
    const { call, lease, owner } = fixture();
    lease.retire.mockRejectedValueOnce(new Error('native retirement failed'));
    await call();
    await expect(call('retire')).rejects.toThrow('native retirement failed');
    expect((await call('cancel')).status).toBe(409);
    expect((await owner.dispatch(new Request('http://local/chat/send'), async () => new Response())).status).toBe(503);
  });

  it('keeps previous commands admitted throughout asynchronous processing', async () => {
    const { call, owner } = fixture();
    let complete!: (response: Response) => void;
    const send = owner.dispatch(new Request('http://local/chat/send', { method: 'POST' }),
      () => new Promise(resolve => { complete = resolve; }));
    expect((await call()).status).toBe(409);
    complete(new Response());
    await send;
    expect((await call()).ok).toBe(true);
    await call('cancel');
  });
});
