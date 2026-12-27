import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  BrowserAction,
  BrowserSessionState,
} from '../../shared/browserSession';
import { useTabApi } from '@/context/TabContext';
import { GlobeIcon } from '@/components/icons';

export function ManagedBrowserControls({
  sessionId,
  conflict,
  unavailable,
}: {
  sessionId: string;
  conflict: boolean;
  unavailable: boolean;
}) {
  const { t } = useTranslation('chat');
  const { apiPost } = useTabApi();
  const [state, setState] = useState<BrowserSessionState>();
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState<BrowserAction>();
  const request = useRef<AbortController | null>(null);
  const update = useCallback(
    async (action: BrowserAction, instance?: string) => {
      if (request.current && action === 'status') return;
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      if (action !== 'status') setPending(action);
      try {
        const next = await apiPost<BrowserSessionState>(
          '/api/session/browser',
          { sessionId, action, instance },
          { signal: controller.signal },
        );
        if (request.current !== controller || next.sessionId !== sessionId)
          return;
        setState((old) =>
          old && old.revision === next.revision && old.reason === next.reason
            ? old
            : next,
        );
        setFailed(false);
      } catch {
        if (request.current === controller) setFailed(true);
      } finally {
        if (request.current === controller) {
          request.current = null;
          if (action !== 'status') setPending(undefined);
        }
      }
    },
    [apiPost, sessionId],
  );

  useEffect(() => {
    if (conflict || unavailable) return;
    void update('status');
    const timer = window.setInterval(() => {
      if (!document.hidden) void update('status');
    }, 2500);
    return () => {
      window.clearInterval(timer);
      request.current?.abort();
      request.current = null;
    };
  }, [conflict, unavailable, update]);

  if (conflict || unavailable)
    return (
      <p role="status" className="px-3 py-1 text-xs text-[var(--warning)]">
        {t(conflict ? 'managedBrowser.conflict' : 'managedBrowser.unavailable')}
      </p>
    );
  if (!state || state.sessionId !== sessionId) return null;
  const {
    page,
    active,
    instance,
    headless,
    reason,
    saved,
    unknown,
    deliveryUnconfirmed,
    lastSuccessAt,
  } = state;
  const saveIssue = saved === 'partial' || saved === 'failed';
  if (
    page === 'idle' &&
    !saveIssue &&
    !unknown &&
    !deliveryUnconfirmed &&
    !reason &&
    !active
  )
    return null;
  const button = (action: BrowserAction) => (
    <button
      type="button"
      disabled={!!pending}
      onClick={() => void update(action, instance)}
      className="shrink-0 rounded px-1.5 py-0.5 text-[var(--ink)] hover:bg-[var(--hover)] disabled:opacity-50"
    >
      {t(`managedBrowser.${action}`)}
    </button>
  );
  const message = failed
    ? 'disconnected'
    : pending === 'takeover' || pending === 'stop' || pending === 'close'
      ? 'stopping'
      : reason === 'BROWSER_CLEANUP_PENDING'
        ? 'cleanup'
        : reason === 'BROWSER_HANDOFF_BLOCKED'
          ? 'handoffBlocked'
          : reason === 'BROWSER_RECONNECTING' && page !== 'lost'
            ? 'reconnecting'
            : reason === 'PAGE_SELECTION_REQUIRED'
              ? 'choosePage'
              : reason === 'BROWSER_BUSY' || reason === 'BROWSER_CAPACITY_BUSY'
                ? 'busy'
                : page === 'lost'
                  ? 'lost'
                  : reason
                    ? 'failed'
                    : active
                      ? 'running'
                      : page;
  return (
    <div className="flex flex-wrap items-center gap-1 px-3 py-1 text-xs text-[var(--ink-muted)]">
      <GlobeIcon className="h-3.5 w-3.5" />
      <span role="status">{t(`managedBrowser.${message}`)}</span>
      {headless && instance && (
        <span title={t('managedBrowser.reopen')}>
          {t('managedBrowser.headless')}
        </span>
      )}
      {unknown && (
        <span className="text-[var(--warning)]">
          {t('managedBrowser.unknown')}
        </span>
      )}
      {deliveryUnconfirmed && !unknown && (
        <span className="text-[var(--warning)]">
          {t('managedBrowser.delivery')}
        </span>
      )}
      {saved === 'saved' && page === 'open' && (
        <span>{t('managedBrowser.saved')}</span>
      )}
      {saveIssue && (
        <span className="text-[var(--warning)]">
          {t('managedBrowser.saveFailed')}
        </span>
      )}
      {lastSuccessAt &&
        page === 'open' &&
        !unknown &&
        !deliveryUnconfirmed &&
        !reason &&
        !active &&
        !failed && (
          <span>
            {t('managedBrowser.last', {
              time: new Date(lastSuccessAt).toLocaleTimeString(),
            })}
          </span>
        )}
      <span className="grow" />
      {!failed &&
        instance &&
        !headless &&
        !active &&
        (page === 'open' || page === 'manual') &&
        button('locate')}
      {!failed &&
        instance &&
        !headless &&
        (page === 'open' || page === 'modal') &&
        button('takeover')}
      {!failed && instance && page === 'manual' && button('resume')}
      {!failed && (active || page === 'modal') && button('stop')}
      {!failed &&
        (instance || page === 'lost') &&
        !active &&
        page !== 'stopping' &&
        button('close')}
    </div>
  );
}
