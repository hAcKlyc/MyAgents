import type { SessionEngine } from './types';
import { CHAT_TAB_HIBERNATION_IDLE_MS } from '../../shared/constants';
import { hasValidInternalCliCredential } from '../external-cli-admission';
import { pendingSessionWatchCount } from '../inbox/watch-registry';
import { drainSessionTranscripts, getActiveSessionTranscript } from '../SessionStore';
import { hasPendingTaskNotificationReceipt } from './task-notification';

const reservationTtlMs = 20_000;
const route = '/api/process/hibernate';

export class SessionHibernation {
  private inFlight = 0;
  private reservation?: { id: string; expiresAt: number; cancel: () => Promise<void>; retire: () => Promise<void> };

  /** GET can also start work, e.g. a native model catalog probe. */
  async dispatch(request: Request, next: () => Promise<Response>): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === route || pathname === '/health' || pathname.startsWith('/health/')) return next();
    if (this.reservation) return Response.json({ error: 'Session is retiring' }, { status: 503 });
    this.inFlight++;
    try { return await next(); } finally { this.inFlight--; }
  }

  async handle(request: Request, engine: SessionEngine): Promise<Response> {
    const expectedGeneration = process.env.MYAGENTS_SIDECAR_GENERATION;
    if (!hasValidInternalCliCredential(request) || !expectedGeneration
      || request.headers.get('x-myagents-sidecar-generation') !== expectedGeneration) {
      return new Response(null, { status: 403 });
    }
    const body = await request.json() as { sessionId?: string; reservationId?: string; action?: string };
    const identity = engine.getRuntimeIdentity();
    if (!body.sessionId || body.sessionId !== (identity.boundSessionId ?? identity.sessionId)
      || !body.reservationId) return new Response(null, { status: 409 });
    if (body.action === 'cancel' || body.action === 'retire') {
      const current = this.reservation;
      if (current?.id !== body.reservationId) return new Response(null, { status: 409 });
      if (body.action === 'retire' && Date.now() >= current.expiresAt) {
        await current.cancel();
        return new Response(null, { status: 409 });
      }
      if (body.action === 'cancel') await current.cancel();
      else await current.retire();
      return new Response(null, { status: 204 });
    }
    if (body.action !== 'reserve') return new Response(null, { status: 400 });
    if (this.reservation || this.inFlight) return new Response(null, { status: 409 });
    if (pendingSessionWatchCount() || hasPendingTaskNotificationReceipt()) return new Response(null, { status: 423 });
    const lease = engine.tryReserveIdleRuntime();
    if (!lease) return new Response(null, { status: 423 });

    const abort = new AbortController();
    const expiresAt = Date.now() + reservationTtlMs;
    let retirement: Promise<void> | undefined;
    const cancel = async () => {
      clearTimeout(timer);
      abort.abort();
      // A lost retire acknowledgement can race the native graceful shutdown.
      // Keep admission closed until the exact in-flight cleanup settles.
      await retirement?.catch(() => {});
      if (this.reservation?.id === body.reservationId) {
        lease.release();
        this.reservation = undefined;
      }
    };
    const timer = setTimeout(cancel, reservationTtlMs);
    timer.unref();
    this.reservation = { id: body.reservationId, expiresAt, cancel, retire: () => {
      clearTimeout(timer);
      retirement ??= lease.retire().then(() => drainSessionTranscripts());
      return retirement;
    } };
    try {
      const active = getActiveSessionTranscript(body.sessionId);
      if (active && !await active.writer.flush()) {
        if (!abort.signal.aborted) await cancel();
        return new Response(null, { status: 409 });
      }
      const idleSince = await lease.idleSince(abort.signal);
      if (idleSince === null || hasPendingTaskNotificationReceipt() || pendingSessionWatchCount()) {
        if (!abort.signal.aborted) await cancel();
        return new Response(null, { status: 423 });
      }
      if (abort.signal.aborted) return new Response(null, { status: 409 });
      if (idleSince > 0 && idleSince > Date.now() - CHAT_TAB_HIBERNATION_IDLE_MS) {
        await cancel();
        return Response.json({ idleSince: Math.min(idleSince, Date.now()) }, { status: 423 });
      }
      return Response.json({ reservationId: body.reservationId, expiresAt });
    } catch {
      if (!abort.signal.aborted) await cancel();
      return new Response(null, { status: 409 });
    }
  }
}

export const sessionHibernation = new SessionHibernation();
