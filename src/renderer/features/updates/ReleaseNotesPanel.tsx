import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import bundledHistory from 'virtual:release-history';
import { compareVersions } from '../../../shared/utils';
import OverlayBackdrop from '@/components/OverlayBackdrop';
import { CloseIcon } from '@/components/icons';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import type { AppUpdater } from '@/hooks/useUpdater';
import { copyPlainText } from '@/utils/clipboard';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { openExternal } from '@/utils/openExternal';
import { ReleaseBody } from './ReleaseBody';
import { ReleaseActions, updateAction } from './ReleaseActions';
import { ReleaseDirectory, dateLabels } from './ReleaseDirectory';
import { readReleaseHistory, releaseDirectory } from './releaseHistory';
import './releaseNotes.css';

// Process-local only. A dismissed view cannot commit a late response.
let history = bundledHistory;
function useHistory() {
  const [releases, setReleases] = useState(history);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<'loading' | 'offline' | 'online'>('loading');
  useEffect(() => {
    let active = true;
    void invoke<string>('fetch_release_history').then(source => {
      if (!active) return;
      history = readReleaseHistory(source, history);
      setReleases(history);
      setState('online');
    }).catch(() => { if (active) setState('offline'); });
    return () => { active = false; };
  }, [attempt]);
  return { releases, state, retry: () => { setState('loading'); setAttempt(n => n + 1); } };
}

interface PanelProps {
  trigger: HTMLElement;
  currentVersion: string;
  updater: AppUpdater;
  confirming: boolean;
  onRestart: () => Promise<void>;
  onClose: () => void;
}

export default function ReleaseNotesPanel({ trigger, currentVersion, updater, confirming, onRestart, onClose }: PanelProps) {
  const { t, i18n } = useTranslation('app', { keyPrefix: 'releaseNotes' });
  const { releases, state, retry } = useHistory();
  const closeButton = useRef<HTMLButtonElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const notices = useRef<HTMLDivElement>(null);
  const previousHeight = useRef(0);
  const [chosen, setChosen] = useState<string | null>(null);
  const [linkError, setLinkError] = useState('');
  const [copied, setCopied] = useState(false);
  const { updateVersion, failedVersion, availability, inspectUpdate, supported } = updater;
  const action = updateAction(updater);
  const target = updateVersion ?? failedVersion ?? (availability.kind === 'available' ? availability.version : null);

  const newest = releases[0]?.version;
  const pinned = newest && compareVersions(newest, currentVersion) > 0 ? newest : undefined;
  const current = t('current', { version: currentVersion || '…' });
  const [lastTarget, setLastTarget] = useState(target);
  const [changed, setChanged] = useState(false);
  const rows = useMemo(() => releaseDirectory(releaseDirectory(releases, target), chosen), [releases, target, chosen]);
  const preferred = updateVersion ?? rows[0]?.version ?? currentVersion;
  const selected = chosen ?? preferred;
  const entry = releases.find(row => row.version === selected);
  const keepReading = () => setChosen(selected);
  const date = useMemo(() => dateLabels(i18n.language), [i18n.language]);

  useEffect(() => { if (supported) void inspectUpdate(); }, [inspectUpdate, supported]);
  // Keep the article visible when a different package supersedes the
  // displayed one. Resolve during render, before the scroll reset effect.
  if (target && target !== lastTarget) {
    if (lastTarget) {
      setChanged(true);
      if (!chosen) setChosen(lastTarget);
    }
    setLastTarget(target);
  }
  const topmost = useCloseLayer(() => {
    if (!confirming && !updater.installing) onClose();
    return true;
  }, 240, { deferNavigation: true });
  const close = () => { if (topmost() && !confirming && !updater.installing) onClose(); };

  useLayoutEffect(() => {
    const root = document.getElementById('root');
    const backgroundWasInert = root?.inert;
    const neighbours = Array.from(trigger.closest('header, .custom-titlebar, nav')?.querySelectorAll<HTMLElement>('button:enabled') ?? []);
    closeButton.current?.focus({ preventScroll: true });
    if (root) root.inert = true;
    return () => {
      if (root) root.inert = !!backgroundWasInert;
      trigger.focus({ preventScroll: true });
      if (document.activeElement !== trigger) {
        const fallback = [...neighbours, ...Array.from(root?.querySelectorAll<HTMLElement>('button:enabled') ?? [])]
          .find(item => item.isConnected && item.getClientRects().length);
        fallback?.focus({ preventScroll: true });
      }
    };
  }, [trigger]);

  useLayoutEffect(() => {
    if (scroll.current) {
      previousHeight.current = 0;
      scroll.current.scrollTop = 0;
      scroll.current.parentElement?.classList.remove('rn-past-cover');
    }
  }, [selected]);

  // WebKit does not anchor a scrolled article when a late notice pushes it
  // down. Compensate only after the cover has left the reading area.
  useLayoutEffect(() => {
    const height = notices.current?.offsetHeight ?? 0;
    const node = scroll.current;
    if (node && height !== previousHeight.current && node.scrollTop > (node.firstElementChild?.clientHeight ?? 148) - 48) {
      node.scrollTop += height - previousHeight.current;
    }
    previousHeight.current = height;
  });

  // WebKit may focus the document when a user clicks non-focusable text.
  useEffect(() => {
    const fallback = (event: globalThis.KeyboardEvent) => {
      if (event.target !== document.body && event.target !== document) return;
      if (!topmost() || confirming || updater.installing || event.defaultPrevented || isImeComposingEvent(event)) return;
      if (event.key !== 'Escape' && event.key !== 'Tab') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.key === 'Escape') onClose();
      else closeButton.current?.focus({ preventScroll: true });
    };
    document.addEventListener('keydown', fallback, true);
    return () => document.removeEventListener('keydown', fallback, true);
  }, [confirming, onClose, topmost, updater.installing]);

  // A state change can remove the focused footer button. Keep the keyboard
  // in this dialog and never put focus on a newly enabled restart action.
  useLayoutEffect(() => {
    if (document.activeElement === document.body && !confirming && topmost()) {
      closeButton.current?.focus({ preventScroll: true });
    }
  }, [action, state, confirming, topmost]);

  const keyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!topmost() || isImeComposingEvent(event)) return;
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    } else if (event.key === 'Tab') {
      // Include only the visible directory variant and enabled actions.
      const stops = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
        'button:enabled, a[href], [tabindex="0"]',
      )).filter(node => {
        const group = node.closest('.rn-picker, .rn-years, .rn-pinned');
        return node.tabIndex >= 0 && !node.matches(':disabled') && (!group || getComputedStyle(group).display !== 'none');
      });
      const index = stops.indexOf(document.activeElement as HTMLElement);
      event.preventDefault();
      stops[(index + (event.shiftKey ? -1 : 1) + stops.length) % stops.length]?.focus();
    }
  };

  const openLink = useCallback((url: string) => {
    setCopied(false);
    setLinkError('');
    void openExternal(url, { onWebOpenError: () => setLinkError(url) });
  }, []);
  const platformDiffers = selected === newest && pinned && supported && target && target !== newest;
  const missing = !entry && state !== 'loading';
  const showRetry = state === 'offline' || missing;

  return <OverlayBackdrop portal className="release-backdrop z-[240]" onClose={close}>
    <div className="rn-shade">
      <section role="dialog" aria-modal="true" aria-labelledby="release-notes-title" className="rn-modal" onKeyDown={keyDown}>
        <button type="button" ref={closeButton} className="rn-close" aria-label={t('close')} onClick={close}>
          <CloseIcon size={16} />
        </button>
        <div className="rn-columns">
          <ReleaseDirectory rows={rows} selected={selected} pinned={pinned} currentVersion={currentVersion}
            current={action ? undefined : current} onSelect={setChosen} onLink={openLink} />
          <div aria-hidden="true" className="rn-running-head">MyAgents v{selected}</div>
          <div ref={scroll} className="rn-scroll" tabIndex={0} aria-labelledby="release-version"
            onMouseDown={keepReading}
            onScroll={event => {
              const node = event.currentTarget;
              if (node.scrollTop > 0) keepReading();
              const height = node.firstElementChild?.clientHeight ?? 148;
              node.parentElement?.classList.toggle('rn-past-cover', node.scrollTop > height - 48);
            }}>
            <header className="rn-cover">
              <div aria-hidden="true" className="rn-art rn-scene" />
              <div aria-hidden="true" className="rn-art rn-plane" />
              <div className="rn-heading">
                <h3 id="release-version" aria-live="polite">MyAgents <span className="rn-version">v{selected}</span></h3>
                {entry && <time dateTime={entry.date}>{date(entry.date).full}</time>}
              </div>
            </header>
            <div className="rn-copy">
              <div ref={notices} className="flow-root">
                {linkError && <p className="rn-alert" role="alert">
                  {t('openError')} {linkError}
                  <button type="button" className="rn-inline" onClick={() => {
                    void copyPlainText(linkError).then(() => setCopied(true)).catch(() => setCopied(false));
                  }}>{t(copied ? 'copied' : 'copy')}</button>
                </p>}
                {changed && target && <p className="rn-alert" role="status">{t('changed', { version: target })}</p>}
                {platformDiffers && <p className="rn-alert">{t('platform', { version: target })}</p>}
                {supported && !target && pinned && selected === pinned && availability.kind === 'current' &&
                  <p className="rn-alert">{t('unavailable')}</p>}
                {showRetry && <p className="rn-alert" role="status">
                  {missing ? t('missing', { version: selected }) : t('offline')}
                  <button type="button" className="rn-inline" onClick={retry}>{t('retry')}</button>
                </p>}
                {!entry && !missing && <p role="status">{t('loading')}</p>}
              </div>
              {entry && <ReleaseBody markdown={entry.bodyMarkdown} onLink={openLink} />}
            </div>
          </div>
        </div>
        {action && <ReleaseActions current={current} action={action} updater={updater} confirming={confirming}
          onClose={close} onRestart={onRestart} />}
      </section>
    </div>
  </OverlayBackdrop>;
}
