import { invoke } from '@tauri-apps/api/core';
import {
  CodeIcon,
  CopyIcon,
  EyeIcon,
  EyeOffIcon,
  LoaderIcon,
  RefreshIcon,
  ShieldAlertIcon,
} from '@/components/icons';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useToast } from '@/components/Toast';
import { copyPlainText } from '@/utils/clipboard';
import { listenWithCleanup } from '@/utils/tauriListen';

interface ExternalCliAccessState {
  enabled: boolean;
  token?: string;
  createdAt?: string;
  launcherPath: string;
  skillPath: string;
  skillReady: boolean;
}

export function ExternalCliSettingsSection() {
  const { t, i18n } = useTranslation('settings');
  const toast = useToast();
  const [state, setState] = useState<ExternalCliAccessState | null>(null);
  const [refreshing, setRefreshing] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const requestRevision = useRef(0);

  const refresh = useCallback(async () => {
    const revision = ++requestRevision.current;
    setRefreshing(true);
    setLoadFailed(false);
    try {
      const next = await invoke<ExternalCliAccessState>(
        'cmd_get_external_cli_access',
      );
      if (revision === requestRevision.current) {
        setState(next);
        setRefreshing(false);
        setLoadFailed(false);
      }
    } catch (error) {
      if (revision === requestRevision.current) {
        setRefreshing(false);
        setLoadFailed(true);
      }
      toast.error(t('externalCli.loadFailed', { message: String(error) }));
    }
  }, [t, toast]);

  useEffect(() => {
    void refresh();
    const controller = new AbortController();
    void (async () => {
      await listenWithCleanup(
        'external-cli-access-changed',
        () => void refresh(),
        controller.signal,
      );
      // Close the registration race: a change can be emitted after the first
      // read but before the native listener becomes active.
      if (!controller.signal.aborted) await refresh();
    })();
    return () => controller.abort();
  }, [refresh]);

  const updateEnabled = useCallback(
    async (enabled: boolean) => {
      if (busy) return;
      const revision = ++requestRevision.current;
      setBusy(true);
      try {
        const next = await invoke<ExternalCliAccessState>(
          'cmd_set_external_cli_enabled',
          { enabled },
        );
        if (revision === requestRevision.current) setState(next);
        if (!enabled) setRevealed(false);
        toast.success(
          t(enabled ? 'externalCli.enabledToast' : 'externalCli.disabledToast'),
        );
      } catch (error) {
        toast.error(t('externalCli.saveFailed', { message: String(error) }));
        await refresh();
      } finally {
        setBusy(false);
      }
    },
    [busy, refresh, t, toast],
  );

  const resetToken = useCallback(async () => {
    if (busy) return;
    const revision = ++requestRevision.current;
    setBusy(true);
    try {
      const next = await invoke<ExternalCliAccessState>(
        'cmd_reset_external_cli_token',
      );
      if (revision === requestRevision.current) setState(next);
      setRevealed(true);
      toast.success(t('externalCli.resetToast'));
    } catch (error) {
      toast.error(t('externalCli.saveFailed', { message: String(error) }));
      await refresh();
    } finally {
      setBusy(false);
    }
  }, [busy, refresh, t, toast]);

  const createdAt = useMemo(() => {
    if (!state?.createdAt) return '—';
    const date = new Date(state.createdAt);
    return Number.isNaN(date.getTime())
      ? state.createdAt
      : new Intl.DateTimeFormat(i18n.resolvedLanguage || i18n.language, {
          dateStyle: 'medium',
          timeStyle: 'short',
        }).format(date);
  }, [i18n.language, i18n.resolvedLanguage, state?.createdAt]);

  const copy = useCallback(
    async (value: string, messageKey: string) => {
      try {
        await copyPlainText(value);
        toast.success(t(messageKey));
      } catch {
        toast.error(t('externalCli.copyFailed'));
      }
    },
    [t, toast],
  );

  const buildTokenCommand = useCallback(
    (token: string) =>
      state?.launcherPath.toLowerCase().endsWith('.cmd')
        ? `$env:MYAGENTS_API_TOKEN = "${token}"`
        : `export MYAGENTS_API_TOKEN="${token}"`,
    [state?.launcherPath],
  );
  const promptReady = state?.skillReady === true && !refreshing && !loadFailed;
  const visibleHandoffPrompt = promptReady
    ? t('externalCli.handoffPrompt', {
        skillPath: state.skillPath,
        launcherPath: state.launcherPath,
        tokenCommand: buildTokenCommand('<token>'),
      })
    : '';
  const copiedHandoffPrompt =
    promptReady && state.enabled && state.token
      ? t('externalCli.handoffPrompt', {
          skillPath: state.skillPath,
          launcherPath: state.launcherPath,
          tokenCommand: buildTokenCommand(state.token),
        })
      : '';

  return (
    <div className="settings-page">
      <h2 className="settings-page-title">{t('externalCli.title')}</h2>
      <section className="settings-group">
        <h3 className="settings-group-title">{t('externalCli.permissions')}</h3>
        <div className="settings-surface">
          <div className="settings-row">
            <div className="settings-copy">
              <p className="settings-label">{t('externalCli.enableTitle')}</p>
              <p className="settings-hint">{t('externalCli.enableDescription')}</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-label={t('externalCli.enableTitle')}
              aria-checked={state?.enabled === true}
              disabled={!state || busy}
              onClick={() => void updateEnabled(!(state?.enabled === true))}
              className="settings-toggle"
            >
              <span />
            </button>
          </div>

          {state?.enabled && (
            <div className="settings-row">
              <div className="w-full space-y-2 pb-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <code className="text-xs text-[var(--ink-secondary)]">{t('externalCli.tokenLabel')}</code>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void resetToken()}
                    className="inline-flex min-h-8 items-center gap-1.5 rounded-lg px-2 text-xs text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:opacity-50"
                  >
                    {busy ? <LoaderIcon size={14} className="animate-spin" /> : <RefreshIcon size={14} />}
                    {t('externalCli.resetToken')}
                  </button>
                </div>
                <div className="flex flex-wrap items-start gap-2">
                  <div className="flex min-w-0 flex-1 basis-48 items-center rounded-lg border border-[var(--line)] bg-[var(--paper)] pl-3">
                    <code className={`min-w-0 flex-1 py-1.5 text-xs text-[var(--ink)] ${revealed ? 'break-all' : 'overflow-hidden whitespace-nowrap'}`}>
                      {revealed ? state.token : '••••••••••••••••••••••••'}
                    </code>
                    <button
                      type="button"
                      onClick={() => setRevealed((value) => !value)}
                      className="compact-action"
                      aria-label={t(revealed ? 'externalCli.hideToken' : 'externalCli.showToken')}
                    >
                      {revealed ? <EyeOffIcon size={16} /> : <EyeIcon size={16} />}
                    </button>
                  </div>
                  <button
                    type="button"
                    disabled={!state.token}
                    onClick={() => void copy(state.token ?? '', 'externalCli.tokenCopied')}
                    className="settings-action"
                  >
                    <CopyIcon size={14} />
                    {t('externalCli.copyToken')}
                  </button>
                </div>
                <p className="settings-hint">{t('externalCli.createdAt', { value: createdAt })}</p>
                <div className="flex gap-2 pt-2 text-xs leading-5 text-[var(--ink-secondary)]">
                  <ShieldAlertIcon className="mt-0.5 h-4 w-4 shrink-0 text-[var(--warning)]" />
                  <p>{t('externalCli.securityWarning')}</p>
                </div>
              </div>
            </div>
          )}
        </div>
      </section>

      <section className="settings-group">
        <div className="overflow-hidden rounded-lg border border-[var(--line)] bg-[var(--code-bg)] shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] bg-[var(--code-header-bg)] px-4 py-2">
            <h3 className="settings-label flex items-center gap-2">
              <CodeIcon size={16} aria-hidden="true" />
              {t('externalCli.usageTitle')}
            </h3>
            {promptReady && (
              <button
                type="button"
                disabled={!copiedHandoffPrompt}
                title={t('externalCli.copyPrompt')}
                onClick={() => void copy(copiedHandoffPrompt, 'externalCli.promptCopied')}
                className="settings-action"
              >
                <CopyIcon size={14} />
                <span className="sr-only @[360px]:not-sr-only">{t('externalCli.copyPrompt')}</span>
              </button>
            )}
          </div>
          {promptReady ? (
            <pre className="select-text whitespace-pre-wrap px-5 py-4 font-mono text-sm leading-relaxed text-[var(--ink)] [overflow-wrap:anywhere]">
              <code>{visibleHandoffPrompt}</code>
            </pre>
          ) : (
            <p role="status" className="settings-hint px-5 py-4">
              {t(
                refreshing
                  ? 'externalCli.promptLoading'
                  : loadFailed
                    ? 'externalCli.promptLoadFailed'
                    : state
                      ? 'externalCli.guideUnavailable'
                      : 'externalCli.promptLoading',
              )}
            </p>
          )}
        </div>
        {promptReady && (
          <p className="px-1 text-xs leading-5 text-[var(--ink-muted)]">
            {t('externalCli.usageDescription')}
            {copiedHandoffPrompt && <> {t('externalCli.copyHint')}</>}
          </p>
        )}
      </section>
    </div>
  );
}
