import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';

import OverlayBackdrop from '@/components/OverlayBackdrop';
import {
  ArrowRightIcon,
  CheckIcon,
  ChevronLeftIcon,
  CloseIcon,
  LayersIcon,
  MonitorIcon,
  RefreshIcon,
} from '@/components/icons';
import { workspaceDisplayName } from '@/components/launcher/WorkspaceSelector';
import { isDetectedRuntimeReady, RUNTIME_PRESENTATION } from '@/components/runtimePresentation';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { useConfig } from '@/hooks/useConfig';
import type { useRuntimeDetections } from '@/hooks/useRuntimeDetections';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import book from '@/assets/workspace-icons/images/book.png';
import hourglass from '@/assets/workspace-icons/images/hourglass.png';
import plane from '@/assets/workspace-icons/images/plane.png';

import { ProviderOrbit, WelcomeArt } from './GuideArt';
import {
  applyGuideChoice,
  guideWorkspace,
  initialChoice,
  localOptions,
  sameGuideWorkspace,
  type Choice,
} from './runtimeSelection';
import './onboarding.css';

interface Props {
  welcome: boolean;
  selectedProjectId?: string;
  detection: ReturnType<typeof useRuntimeDetections>;
  onVisible?: () => void;
  onClose: () => void;
  openSettings: (section: 'providers' | 'general') => Promise<boolean>;
}

const examples = [
  ['files', book],
  ['reports', hourglass],
  ['mobile', plane],
] as const;

function useWaitLimit(waiting: boolean) {
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setTimeout(() => setExpired(true), 5000);
    return () => window.clearTimeout(timer);
  }, [waiting]);
  return [expired, () => setExpired(false)] as const;
}

export default function OnboardingDialog({
  welcome,
  detection,
  selectedProjectId,
  onVisible,
  onClose,
  openSettings,
}: Props) {
  const { t } = useTranslation('launcher', { keyPrefix: 'guide' });
  const { config, projects, error: configError } = useConfig();
  const [intro, setIntro] = useState(welcome);
  const [manual, setManual] = useState<Choice | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'changed' | 'saveFailed' | 'openFailed'>();
  const panel = useRef<HTMLElement>(null);
  const target = guideWorkspace(config, projects);
  // A live config refresh must not carry a choice over to another Agent.
  // The first resolution while Mino is being prepared can keep a manual pick.
  const [previousTarget, setPreviousTarget] = useState(target);
  if (!sameGuideWorkspace(previousTarget, target)) {
    setPreviousTarget(target);
    if (previousTarget && !busy && (!intro || manual)) {
      setManual(null);
      setError('changed');
    }
  }
  const [workspaceTimeout] = useWaitLimit(!target);
  const needsWorkspace = !target && (workspaceTimeout || !!configError);
  const { detections, detecting: pending, detectionFailed, retry } = detection;
  const [timeout, resetTimeout] = useWaitLimit(pending);
  const detecting = pending && !timeout;
  const failed = timeout || detectionFailed || !detections.builtin;
  const choice = initialChoice(target, detections, manual, detecting, failed);
  const canConfirm = !busy && (needsWorkspace || (!!target && !!choice));
  const lost = !detecting && !choice;
  const title =
    target && selectedProjectId && target.project.id !== selectedProjectId
      ? t('targetTitle', { name: workspaceDisplayName(target.project) })
      : t('title');

  useLayoutEffect(() => {
    onVisible?.();
  }, [onVisible]);
  useLayoutEffect(() => {
    panel.current?.focus({ preventScroll: true });
    if (panel.current) panel.current.scrollTop = 0;
  }, [intro]);

  useCloseLayer(
    () => {
      if (!busy) onClose();
      return true;
    },
    250,
    { deferNavigation: true },
  );

  function keyDown(event: KeyboardEvent<HTMLElement>) {
    if (isImeComposingEvent(event.nativeEvent)) return;
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      if (!busy) onClose();
    }
    if (event.key !== 'Tab') return;
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('button:enabled, input:enabled'),
    );
    const stops = items.filter(
      (el) => !(el instanceof HTMLInputElement) || el.checked || (!choice && el.value === 'builtin'),
    );
    const index = stops.indexOf(document.activeElement as HTMLElement);
    const next =
      index < 0
        ? event.shiftKey
          ? stops.length - 1
          : 0
        : (index + (event.shiftKey ? -1 : 1) + stops.length) % stops.length;
    event.preventDefault();
    stops[next]?.focus();
  }

  async function confirm() {
    if (!canConfirm) return;
    setBusy(true);
    setError(undefined);
    try {
      if (target && choice) {
        const result = await applyGuideChoice(target, choice);
        if (result === 'changed') {
          setError('changed');
          setManual(null);
          return;
        }
      }
      if (!panel.current) return;
      if (needsWorkspace || choice === 'builtin') {
        if (!(await openSettings(needsWorkspace ? 'general' : 'providers'))) {
          setError('openFailed');
          return;
        }
      }
      onClose();
    } catch {
      setError('saveFailed');
    } finally {
      setBusy(false);
    }
  }

  function cliStatus(id: Choice) {
    if (detecting) return 'detecting';
    if (timeout) return 'timeout';
    if (failed) return 'failed';
    if (isDetectedRuntimeReady(detections[id])) return 'found';
    return detections[id]?.reason === 'protocol-mismatch' ? 'incompatible' : 'missing';
  }

  function option(id: Choice) {
    const builtin = id === 'builtin';
    const checked = choice === id;
    const status = cliStatus(id);
    const available = builtin || status === 'found';
    const presentation = RUNTIME_PRESENTATION[id];
    return (
      <label
        key={id}
        className={`runtime-row ${builtin ? 'builtin-choice' : ''} ${checked ? 'chosen' : ''} ${available ? '' : 'unavailable'}`}
      >
        <input
          type="radio"
          name="onboarding-runtime"
          value={id}
          checked={checked}
          aria-label={builtin ? t('configure') : presentation.name}
          aria-describedby={builtin ? undefined : `guide-status-${id}`}
          disabled={!available || busy}
          onChange={() => {
            setManual(id);
            setError(undefined);
          }}
          onClick={() => {
            if (checked) setManual(id);
          }}
        />
        {builtin ? (
          <>
            <ProviderOrbit />
            <span className="builtin-caption">
              <b>{t('configure')}</b>
            </span>
          </>
        ) : (
          <>
            <img className="img" src={presentation.icon} alt="" width={28} height={28} />
            <span className="engine-text">
              <b>{presentation.name}</b>
              <small id={`guide-status-${id}`} className={available ? 'detected' : ''}>
                {available && <i />}
                {t(status)}
              </small>
            </span>
          </>
        )}
        <span className="indicator" aria-hidden="true">
          {checked && <CheckIcon className="size-3" />}
        </span>
      </label>
    );
  }

  function actionLabel() {
    if (busy) return t('saving');
    if (needsWorkspace) return t('workspaceSettings');
    if (!target) return t('preparing');
    if (!choice) return detecting ? t('detecting') : t('choose');
    if (choice === 'builtin') return t('settings');
    return t('start', { name: RUNTIME_PRESENTATION[choice].name });
  }

  return (
    <OverlayBackdrop portal className="onboarding z-[250] px-4 py-5">
      <section
        ref={panel}
        tabIndex={-1}
        className={intro ? 'panel welcome' : 'panel setup'}
        role="dialog"
        aria-modal="true"
        aria-labelledby="guide-title"
        onKeyDown={keyDown}
      >
        {intro ? (
          <>
            <button type="button" className="skip" onClick={onClose}>
              {t('skip')}
            </button>
            <WelcomeArt />
            <div className="intro">
              <h2 id="guide-title">{t('welcome')}</h2>
              <p className="subtitle">{t('intro')}</p>
              <div className="capabilities">
                {examples.map(([id, icon]) => (
                  <div key={id}>
                    <img width={36} height={36} src={icon} alt="" />
                    <div>
                      <b>{t(`${id}.title`)}</b>
                      <p>{t(`${id}.body`)}</p>
                    </div>
                  </div>
                ))}
              </div>
              <button type="button" className="primary full" onClick={() => setIntro(false)}>
                {t('next')}
                <ArrowRightIcon className="size-4" />
              </button>
            </div>
          </>
        ) : (
          <>
            <button type="button" className="cross" aria-label={t('close')} disabled={busy} onClick={onClose}>
              <CloseIcon className="size-4" />
            </button>
            <h2 id="guide-title">{title}</h2>
            <div className="split" role="radiogroup" aria-label={title}>
              <div className="runtime-col builtin-col">
                <div className="col-head">
                  <LayersIcon className="size-4" />
                  <b>{t('builtin')}</b>
                </div>
                {option('builtin')}
              </div>
              <div className="runtime-col local-col">
                <div className="col-head">
                  <MonitorIcon className="size-4" />
                  <b>{t('local')}</b>
                  <button
                    type="button"
                    className={detecting ? 'rescan spinning' : 'rescan'}
                    disabled={busy || detecting}
                    onClick={() => {
                      resetTimeout();
                      retry();
                    }}
                  >
                    <RefreshIcon className="size-3.5" />
                    {detecting ? t('scanning') : failed ? t('retry') : t('rescan')}
                  </button>
                </div>
                {localOptions.map(option)}
              </div>
            </div>
            {(error || lost) && (
              <p className="problem" role="alert">
                {t(error ?? 'lost')}
              </p>
            )}
            <div className="setup-bar">
              <button
                type="button"
                className="quiet"
                disabled={busy}
                onClick={() => (welcome ? setIntro(true) : onClose())}
              >
                {welcome && <ChevronLeftIcon className="size-3.5" />}
                {welcome ? t('back') : t('cancel')}
              </button>
              <button
                type="button"
                className="primary finish"
                disabled={!canConfirm}
                onClick={() => void confirm()}
              >
                <span aria-live="polite">{actionLabel()}</span>
                <ArrowRightIcon className="size-4" />
              </button>
            </div>
          </>
        )}
      </section>
    </OverlayBackdrop>
  );
}
