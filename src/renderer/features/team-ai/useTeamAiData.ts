import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { getSessions, type SessionMetadata } from '@/api/sessionClient';
import { listenWithCleanup } from '@/utils/tauriListen';
import type { TeamChannel, TeamSessionState, TeamSessionTarget } from '@/../shared/teamAi';
import { teamChannels, teamStates } from './client';
import { observationTargets, unobserved } from './model';

// A request may still be in flight when Settings takes over from the page
// or hands it back. Wait for it, then read afresh after any intervening write.
const channelReads = new Map<string, ReturnType<typeof teamChannels>>();
const stateReads = new Map<string, Promise<void>>();
function serializeRead<T>(reads: Map<string, Promise<T>>, agentId: string, start: () => Promise<T>) {
  const previous = reads.get(agentId);
  const read = (previous ? previous.then(start, start) : start()).finally(() => {
    if (reads.get(agentId) === read) reads.delete(agentId);
  });
  reads.set(agentId, read);
  return read;
}

/** One read owner per Agent workspace. Notifications coalesce into a trailing
 * read; they never invalidate a slow, otherwise valid snapshot. Settings
 * passes null for a membership-only read, without history or state probes. */
export function useTeamAiData(agentId: string | undefined, path: string | null | undefined, isActive: boolean) {
  const [channels, setChannels] = useState<TeamChannel[]>([]);
  const [sessions, setSessions] = useState<SessionMetadata[]>([]);
  const [states, setStates] = useState<TeamSessionState[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const writeRevision = useRef(0);
  const active = useRef(isActive);
  useLayoutEffect(() => { active.current = isActive; }, [isActive]);
  // A successful Channel command is authoritative even if its follow-up read
  // fails. Keep that acknowledged result; reads begun before it cannot undo it.
  const reflectGroupReview = useCallback((channelId: string, groupId: string, decision: 'approve' | 'reject') => {
    writeRevision.current += 1;
    setChannels(current => current.map(channel => channel.channelId !== channelId ? channel : {
      ...channel,
      peers: channel.peers.flatMap(peer => {
        if (peer.sourceType !== 'group' || peer.sourceId !== groupId || peer.access !== 'pending') return [peer];
        if (decision === 'reject' && !peer.sessionKey) return [];
        return [{ ...peer, access: decision === 'approve' ? 'approved' as const : null }];
      }),
    }));
  }, []);
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  const refresh = useCallback(() => refreshRef.current(), []);

  useEffect(() => {
    let disposed = false;
    let running: Promise<void> | null = null;
    let queued: Promise<void> | null = null;
    // Keep probes independent of membership and of actions awaiting refresh().
    // Only the latest target list needs a trailing request.
    let pending: TeamSessionTarget[] | null = null;
    const observe = (targets: TeamSessionTarget[]) => {
      if (!agentId || disposed || !active.current) return;
      const runningBatch = pending;
      pending = targets;
      if (runningBatch) return;
      void serializeRead(stateReads, agentId, async () => {
        while (pending && !disposed && active.current) {
          const batch: TeamSessionTarget[] = pending;
          const next = batch.length
            ? await teamStates(agentId, batch).then(result => result.states, () => unobserved(batch))
            : [];
          if (disposed || !active.current) break;
          if (batch === pending) {
            setStates(next);
            break;
          }
          // Probes can outlast the poll interval. Keep results for unchanged
          // targets visible while a fresh batch is pending.
          const latest = pending;
          setStates(next.filter(state => latest.some(target => target.channelId === state.channelId &&
            target.sessionKey === state.sessionKey && target.sessionId === state.sessionId)));
        }
        pending = null;
      });
    };
    setChannels([]); setSessions([]); setStates([]); setLoaded(false); setError(null);
    const read = (): Promise<void> => {
      if (disposed || !agentId || (path !== null && !path)) return Promise.resolve();
      if (running) {
        queued ??= running.then(() => { queued = null; return read(); });
        return queued;
      }
      running = (async () => {
        const revision = writeRevision.current;
        // Membership does not wait for Session metadata (nor for state probes).
        const [membership, metadata] = await Promise.allSettled([
          serializeRead(channelReads, agentId, () => teamChannels(agentId)).then(result => {
            if (!disposed && revision === writeRevision.current) { setChannels(result.channels); setLoaded(true); }
            return result.channels;
          }),
          path === null ? [] : getSessions(path).then(result => { if (!disposed) setSessions(result); return result; }),
        ]);
        if (disposed) return;
        setLoaded(true);
        const failures = [membership, metadata].flatMap(result => result.status === 'rejected'
          ? [result.reason instanceof Error ? result.reason.message : String(result.reason)] : []);
        setError(failures.length ? failures.join('\n') : null);
        if (path !== null && membership.status === 'fulfilled' && metadata.status === 'fulfilled') {
          observe(observationTargets(membership.value, metadata.value));
        }
      })().finally(() => { running = null; });
      return running;
    };
    refreshRef.current = read;
    return () => { disposed = true; refreshRef.current = async () => {}; };
  }, [agentId, path]);

  useEffect(() => {
    if (!isActive || !agentId) return;
    const controller = new AbortController();
    const update = () => { void refresh(); };
    for (const event of ['agent:status-changed', 'session:metadata-changed', 'im:bot-config-changed', 'im:user-bound', 'im:group-permission-changed']) {
      if (path === null && event === 'session:metadata-changed') continue;
      void listenWithCleanup(event, update, controller.signal)
        .catch(failure => console.warn('[team-ai] listener unavailable', failure));
    }
    update();
    const interval = setInterval(update, 8000);
    const visible = () => { if (document.visibilityState === 'visible') update(); };
    window.addEventListener('focus', update);
    document.addEventListener('visibilitychange', visible);
    return () => {
      controller.abort(); clearInterval(interval);
      window.removeEventListener('focus', update);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [agentId, path, isActive, refresh]);

  return { channels, sessions, states, loaded, error, setError, refresh, reflectGroupReview };
}
