import { useLayoutEffect, useRef, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { DownloadIcon, LoaderIcon, RefreshIcon } from '@/components/icons';
import { useUpdateProgress, type AppUpdater } from '@/hooks/useUpdater';

export function updateAction(state: AppUpdater) {
  if (!state.supported) return null;
  if (state.installing) return 'installing';
  if (state.verifying) return 'preparing';
  if (state.downloading) return 'downloading';
  if (state.updateReady) return 'restart';
  if (state.checking && state.availability.kind !== 'available') return 'checking';
  if (state.failedVersion) return 'retryDownload';
  switch (state.availability.kind) {
    case 'available': return 'download';
    case 'current': return null;
    case 'error': return 'check';
    case 'unknown': return 'checking';
  }
}

interface ActionProps {
  action: NonNullable<ReturnType<typeof updateAction>>;
  updater: AppUpdater;
  confirming: boolean;
  current: string;
  onClose: () => void;
  onRestart: () => Promise<void>;
}

export function ReleaseActions({ action, updater, confirming, current, onClose, onRestart }: ActionProps) {
  const { t } = useTranslation('app', { keyPrefix: 'releaseNotes' });
  const later = useRef<HTMLButtonElement>(null);
  const primary = useRef<HTMLButtonElement>(null);
  const focusedVersion = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (confirming || !focusedVersion.current) return;
    // Returning from a confirmation must never arm a different installer.
    const same = action === 'restart' && updater.updateVersion === focusedVersion.current;
    focusedVersion.current = null;
    (same ? primary : later).current?.focus({ preventScroll: true });
  }, [action, confirming, updater.updateVersion]);
  const percent = useUpdateProgress(updater.progress);
  const numeric = action === 'downloading' && percent !== null;
  const { updateVersion, failedVersion, availability } = updater;
  const version = updateVersion ?? failedVersion ?? (availability.kind === 'available' ? availability.version : '');
  const busy = action === 'checking' || action === 'installing' || action === 'downloading' || action === 'preparing';
  const Icon = busy ? LoaderIcon : (action === 'restart' || action === 'check') ? RefreshIcon : DownloadIcon;
  const error = action === 'check' ? t('checkError')
    : action === 'retryDownload' ? t('downloadError')
    : action === 'restart' && failedVersion ? t('replacementError', { version: failedVersion }) : null;
  const label = t(action, { version });
  return <footer className="rn-foot">
    <span className="rn-status">{current}</span>
    {error && <span className="rn-error" role="alert">{error}</span>}
    <button ref={later} type="button" className="rn-later" onClick={onClose} disabled={confirming || updater.installing}>
      {t(action === 'downloading' ? 'background' : action === 'checking' ? 'close' : 'later')}
    </button>
    <span className="rn-live" role="status">{label}</span>
    <button
      type="button"
      ref={primary}
      className="rn-install"
      disabled={busy || updater.installing}
      aria-disabled={confirming || busy}
      role={action === 'downloading' ? 'progressbar' : undefined}
      aria-label={action === 'downloading' ? label : undefined}
      aria-valuenow={numeric ? percent : undefined}
      style={numeric ? { '--portion': percent / 100 } as CSSProperties : undefined}
      onClick={event => {
        if (confirming || busy) return;
        if (action === 'restart') {
          focusedVersion.current = document.activeElement === event.currentTarget ? updateVersion : null;
          void onRestart();
        } else {
          if (event.currentTarget === document.activeElement) later.current?.focus();
          if (action === 'check') void updater.inspectUpdate();
          else void updater.checkForUpdate();
        }
      }}
    >
      <span className="rn-actionicon" data-icon={busy ? 'progress' : undefined}><Icon size={16} /></span>
      {numeric ? t('percent', { version, percent }) : label}
    </button>
  </footer>;
}
