// Rust owns pending bytes. Subscribe once at App level and reconcile command
// replies and events by revision, including across a WebView remount.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listenWithCleanup } from '@/utils/tauriListen';
import { track } from '@/analytics';
import { isTauriEnvironment } from '@/utils/browserMock';
import { isDebugMode } from '@/utils/debug';
import { isLinuxDesktop } from '@/utils/desktopPlatform';

type Transfer =
  | { stage: 'downloading'; version: string; percent: number | null }
  | { stage: 'preparing' | 'failed'; version: string };
export interface UpdateStatus {
  revision: number;
  ready: string | null;
  transfer: Transfer | null;
}
export type CheckUpdateResult = 'up-to-date' | 'downloading' | 'ready' | 'error';
export type RestartUpdateResult = 'ok' | 'network-error' | 'version-mismatch' | 'target-changed' | 'blocked' | 'error';
type Availability = { kind: 'unknown' | 'current' | 'error' } | { kind: 'available'; version: string };
type UpdateCheckOutcome = 'up_to_date' | 'downloading' | 'ready' | 'failed' | 'error';

const UPDATE_CHECK_DAILY_KEY = 'myagents_update_check_last_report';
let lastPeriodicReportSignature: string | null = null;

function localDateStamp(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function classifyPeriodicUpdateOutcome(status: UpdateStatus): {
  outcome: UpdateCheckOutcome;
  version: string | null;
} {
  if (inFlight(status)) {
    return { outcome: 'downloading', version: status.transfer?.version ?? null };
  }
  if (status.ready) {
    return { outcome: 'ready', version: status.ready };
  }
  if (status.transfer?.stage === 'failed') {
    return { outcome: 'failed', version: status.transfer.version };
  }
  return { outcome: 'up_to_date', version: null };
}

function shouldReportPeriodicUpdateCheck(outcome: UpdateCheckOutcome, version: string | null): boolean {
  const day = localDateStamp();
  const signature = `${day}:${outcome}:${version ?? ''}`;
  try {
    if (typeof localStorage !== 'undefined') {
      if (localStorage.getItem(UPDATE_CHECK_DAILY_KEY) === signature) {
        return false;
      }
      localStorage.setItem(UPDATE_CHECK_DAILY_KEY, signature);
      lastPeriodicReportSignature = signature;
      return true;
    }
  } catch {
    // Ignore storage unavailability; fall back to in-memory dedupe.
  }
  if (lastPeriodicReportSignature === signature) return false;
  lastPeriodicReportSignature = signature;
  return true;
}

const empty: UpdateStatus = { revision: -1, ready: null, transfer: null };
const canUpdate = () => isTauriEnvironment() && !isLinuxDesktop();
const inFlight = (s: UpdateStatus) => s.transfer?.stage === 'downloading' || s.transfer?.stage === 'preparing';

// Only the two visible progress indicators need chunk updates. Reading a
// snapshot on mount also works when the user opens About halfway through.
function createProgress() {
  const listeners = new Set<() => void>();
  let percent: number | null = null;
  return {
    read: () => percent,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    report(value: number | null) {
      if (percent === value) return;
      percent = value;
      listeners.forEach(notify => notify());
    },
  };
}
export type UpdateProgress = Pick<ReturnType<typeof createProgress>, 'read' | 'subscribe'>;
const noProgress = createProgress();
export function useUpdateProgress(progress: UpdateProgress = noProgress) {
  return useSyncExternalStore(progress.subscribe, progress.read);
}

export function useUpdater() {
  const [progress] = useState(createProgress);
  const latest = useRef(empty);
  const [status, setStatus] = useState(empty);
  const [availability, setAvailability] = useState<Availability>({ kind: 'unknown' });
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [pendingUpdateOnStartup, setPending] = useState<string | null>(null);
  const installingRef = useRef(false);
  const request = useRef<Promise<CheckUpdateResult> | null>(null);
  const probe = useRef<Promise<void> | null>(null);
  const dismissPendingUpdate = useCallback(() => setPending(null), []);

  const receive = useCallback((next: UpdateStatus, startup = false) => {
    const prior = latest.current;
    if (!next || next.revision <= prior.revision) return;
    latest.current = next;
    const transfer = next.transfer;
    progress.report(transfer?.stage === 'downloading' ? transfer.percent : null);
    if (prior.transfer?.stage === 'downloading' && transfer?.stage === 'downloading'
        && prior.transfer.version === transfer.version) return;
    setStatus(next);
    if (startup && next.ready && !inFlight(next)) setPending(next.ready);
    else setPending(previous => previous ? next.ready : null);
    if (transfer || next.ready) {
      setChecking(false);
      setAvailability({ kind: 'unknown' });
    }
  }, [progress]);

  // Opening history must not call check_and_download_update.
  const inspectUpdate = useCallback((): Promise<void> => {
    if (!canUpdate() || latest.current.ready || latest.current.transfer || request.current || installingRef.current) {
      return Promise.resolve();
    }
    if (probe.current) return probe.current;
    setChecking(true);
    const task = invoke<string | null>('available_update_version')
      .then(version => {
        if (probe.current === task && !latest.current.transfer && !latest.current.ready) {
          setAvailability(version ? { kind: 'available', version } : { kind: 'current' });
        }
      })
      .catch(error => {
        if (probe.current === task && !latest.current.transfer && !latest.current.ready) {
          setAvailability({ kind: error === 'UPDATER_DISABLED_IN_DEVELOPMENT' ? 'current' : 'error' });
        }
      })
      .finally(() => {
        if (probe.current === task) {
          probe.current = null;
          setChecking(false);
        }
      });
    probe.current = task;
    return task;
  }, []);

  const checkForUpdate = useCallback((): Promise<CheckUpdateResult> => {
    if (!canUpdate()) return Promise.resolve('error');
    if (request.current) return request.current;
    if (inFlight(latest.current)) return Promise.resolve('downloading');
    if (latest.current.ready || installingRef.current) return Promise.resolve('ready');
    probe.current = null;
    setAvailability({ kind: 'unknown' });
    setChecking(true);
    const task = invoke<UpdateStatus>('check_and_download_update')
      .then((result): CheckUpdateResult => {
        receive(result);
        if (inFlight(latest.current)) {
          track('update_check', { outcome: 'downloading', trigger: 'manual' });
          return 'downloading';
        }
        if (latest.current.ready) {
          track('update_check', { outcome: 'ready', trigger: 'manual' });
          return 'ready';
        }
        if (latest.current.transfer?.stage === 'failed') {
          track('update_check', { outcome: 'failed', trigger: 'manual' });
          return 'error';
        }
        setAvailability({ kind: 'current' });
        track('update_check', { outcome: 'up_to_date', trigger: 'manual' });
        return 'up-to-date';
      })
      .catch((): CheckUpdateResult => {
        if (!latest.current.ready && !latest.current.transfer) setAvailability({ kind: 'error' });
        track('update_check', { outcome: 'error', trigger: 'manual' });
        return 'error';
      })
      .finally(() => {
        request.current = null;
        setChecking(false);
      });
    request.current = task;
    return task;
  }, [receive]);

  const restartAndUpdate = useCallback(async (expectedVersion?: string): Promise<RestartUpdateResult> => {
    if (!canUpdate() || installingRef.current) return 'blocked';
    if (!expectedVersion || latest.current.ready !== expectedVersion || inFlight(latest.current)) return 'target-changed';
    installingRef.current = true;
    setInstalling(true);
    track('update_install', { version: expectedVersion });
    try {
      await invoke('install_pending_update', { expectedVersion });
      return 'ok';
    } catch (err) {
      installingRef.current = false;
      setInstalling(false);
      const message = String(err);
      if (message.includes('VERSION_MISMATCH')) {
        // The installer cleared the invalid pair. Reconcile disk state before
        // starting the existing recovery download, never reuse a stale CTA.
        const next = await invoke<UpdateStatus>('check_pending_update').catch(() => null);
        if (next) receive(next);
        void checkForUpdate();
        return 'version-mismatch';
      }
      if (message.includes('UPDATE_TARGET_CHANGED')) return 'target-changed';
      if (message.includes('NETWORK_ERROR')) return 'network-error';
      if (/UPDATE_(PROCESSES_STILL_RUNNING|FILES_STILL_LOCKED|LOCK_PROBE_UNAVAILABLE|TERMINALS_STILL_RUNNING|SHUTDOWN_IN_PROGRESS|SHUTDOWN_ALREADY_IN_PROGRESS)/.test(message)) return 'blocked';
      console.error('[useUpdater] install_pending_update failed:', err);
      return 'error';
    }
  }, [checkForUpdate, receive]);

  useEffect(() => {
    if (!canUpdate()) return;
    const ac = new AbortController();
    const channels = ['updater:download-started', 'updater:download-progress', 'updater:download-failed', 'updater:ready-to-restart'];
    void Promise.all(channels.map(name => listenWithCleanup<UpdateStatus>(name, event => receive(event.payload), ac.signal)))
      .then(async () => {
        if (ac.signal.aborted) return;
        const pending = await invoke<UpdateStatus>('check_pending_update');
        if (!ac.signal.aborted) receive(pending, true);
      }).catch(err => console.error('[useUpdater] Startup check failed:', err));

    // Continue checking even with a pending package. The native updater skips
    // equal/older versions and can replace a pending update with a newer one.
    const interval = setInterval(() => {
      void invoke<UpdateStatus>('check_and_download_update').then(result => {
        if (ac.signal.aborted) return;
        const prior = latest.current;
        receive(result);
        // A new idle revision after a failed transfer means the native check
        // cleared that failure. A coalesced call returns the same revision.
        if (prior.transfer?.stage === 'failed' && result.revision > prior.revision
            && !result.ready && !result.transfer) {
          setAvailability({ kind: 'current' });
        }
        const { outcome, version } = classifyPeriodicUpdateOutcome(latest.current);
        if (shouldReportPeriodicUpdateCheck(outcome, version)) {
          track('update_check', { outcome, trigger: 'periodic' });
        }
      }).catch(err => {
        if (err !== 'UPDATER_DISABLED_IN_DEVELOPMENT') {
          console.error('[useUpdater] Periodic check failed:', err);
          if (shouldReportPeriodicUpdateCheck('error', null)) {
            track('update_check', { outcome: 'error', trigger: 'periodic' });
          }
        }
      });
    }, 30 * 60 * 1000);
    return () => { ac.abort(); clearInterval(interval); };
  }, [receive]);

  const preparing = inFlight(status);
  return {
    updateReady: !!status.ready && !preparing,
    updateVersion: preparing ? status.transfer!.version : status.ready,
    downloading: preparing,
    preparing,
    verifying: status.transfer?.stage === 'preparing',
    failedVersion: status.transfer?.stage === 'failed' ? status.transfer.version : null,
    progress: progress as UpdateProgress, availability, checking, installing,
    checkForUpdate, inspectUpdate, restartAndUpdate,
    pendingUpdateOnStartup, dismissPendingUpdate,
    supported: canUpdate() && !isDebugMode(),
  };
}

export type AppUpdater = ReturnType<typeof useUpdater>;
