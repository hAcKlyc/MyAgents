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
  private reservation?: { id: string; expiresAt: number; cancel: () => boolean; retire: () => Promise<void> };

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
      if (body.action === 'cancel') {
        // No reservation also proves native retirement never started. Once it
        // starts, admission stays fenced until Rust settles this generation.
        const reusable = !current || (current.id === body.reservationId && current.cancel());
        return new Response(null, { status: reusable ? 204 : 409 });
      }
      if (current?.id !== body.reservationId) return new Response(null, { status: 409 });
      if (Date.now() >= current.expiresAt) {
        current.cancel();
        return new Response(null, { status: 409 });
      }
      await current.retire();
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
    const cancel = () => {
      if (retirement) return false;
      clearTimeout(timer);
      abort.abort();
      lease.release();
      this.reservation = undefined;
      return true;
    };
    const timer = setTimeout(cancel, reservationTtlMs);
    timer.unref();
    this.reservation = { id: body.reservationId, expiresAt, cancel, retire: () => {
      clearTimeout(timer);
      retirement ??= Promise.resolve().then(() => lease.retire()).then(() => drainSessionTranscripts());
      return retirement;
    } };
    try {
      const active = getActiveSessionTranscript(body.sessionId);
      if (active && !await active.writer.flush()) {
        if (!abort.signal.aborted) cancel();
        return new Response(null, { status: 409 });
      }
      const idleSince = await lease.idleSince(abort.signal);
      if (idleSince === null || hasPendingTaskNotificationReceipt() || pendingSessionWatchCount()) {
        if (!abort.signal.aborted) cancel();
        return new Response(null, { status: 423 });
      }
      if (abort.signal.aborted) return new Response(null, { status: 409 });
      if (idleSince > 0 && idleSince > Date.now() - CHAT_TAB_HIBERNATION_IDLE_MS) {
        cancel();
        return Response.json({ idleSince: Math.min(idleSince, Date.now()) }, { status: 423 });
      }
      return Response.json({ reservationId: body.reservationId, expiresAt });
    } catch {
      if (!abort.signal.aborted) cancel();
      return new Response(null, { status: 409 });
    }
  }
}

export const sessionHibernation = new SessionHibernation();
