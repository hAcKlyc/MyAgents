// RuntimeSelector — dropdown to switch between Agent Runtime types (v0.1.59)
// Used by the Launcher and Agent settings; a Chat Session's Runtime is read-only.

import { memo, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  CheckIcon,
  ChevronUpIcon,
  HelpIcon,
  SettingsIcon,
} from '@/components/icons';
import { useTranslation } from 'react-i18next';

import { Popover } from '@/components/ui/Popover';
import Tip from '@/components/Tip';
import { isDetectedRuntimeReady, RUNTIME_PRESENTATION, type RuntimeOption } from '@/components/runtimePresentation';
import RuntimeIcon from '@/components/RuntimeIcon';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import type { SystemCli, SystemCliUpdates } from '@/hooks/useSystemCliUpdates';
import { CODEX_SUBSCRIPTION_PROVIDER_ID, getManagedCodexProviderReadiness } from '../../shared/config-types';
import { CUSTOM_EVENTS } from '../../shared/constants';
import { getPlatformHiddenProviderIds } from '@/utils/desktopPlatform';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { openExternal } from '@/utils/openExternal';
import type { RuntimeDetections } from '../../shared/types/runtime';
import {
  AGENT_RUNTIME_DISTRIBUTION_POLICY,
  isRuntimeAllowedByDistribution,
  type AgentRuntimeDistributionPolicy,
} from '../../shared/integrated-runtimes/distribution-policy';

const RUNTIME_OPTIONS: { type: RuntimeOption; group: 'integrated' | 'external' }[] = [
  { type: 'builtin', group: 'integrated' },
  { type: 'dsh', group: 'integrated' },
  { type: 'managed-codex', group: 'integrated' },
  { type: 'claude-code', group: 'external' },
  { type: 'antigravity', group: 'external' },
  { type: 'codex', group: 'external' },
];

const CLI_INSTALL_GUIDES: Record<SystemCli, string> = {
  'claude-code': 'https://code.claude.com/docs/en/setup#install-claude-code',
  antigravity: 'https://antigravity.google/docs/getting-started?tab=cli',
  codex: 'https://learn.chatgpt.com/docs/codex/cli',
};

function RuntimeGroupHeading({ group, showsCliUpdates }: { group: 'integrated' | 'external'; showsCliUpdates: boolean }) {
  const { t } = useTranslation('chat');
  const label = t(group === 'integrated' ? 'runtime.integrated' : 'runtime.externalCli');
  const description = t(group === 'integrated' ? 'runtime.integratedHelp'
    : showsCliUpdates ? 'runtime.externalCliLauncherHelp' : 'runtime.externalCliHelp');

  return (
    <div className="flex items-center gap-1.5 px-3 pb-1.5 pt-2 text-xs font-medium text-[var(--ink-muted)]">
      <span>{label}</span>
      <Tip label={description} wrap>
        <button
          type="button"
          aria-label={`${label}: ${description}`}
          className="inline-flex h-4 w-4 items-center justify-center rounded-full text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent)]"
        >
          <HelpIcon className="h-3 w-3" aria-hidden="true" />
        </button>
      </Tip>
    </div>
  );
}

// ─── Component ───

interface RuntimeSelectorProps {
  value: RuntimeOption;
  managedCodexConfig?: Parameters<typeof getManagedCodexProviderReadiness>[0];
  follow?: { label: string; selected: boolean; onSelect: () => void };
  detections: RuntimeDetections;
  detecting?: boolean;
  detectionFailed?: boolean;
  onDetectAgain?: () => void;
  systemCliUpdates?: SystemCliUpdates;
  onChange: (runtime: RuntimeOption) => void;
  variant?: 'launcher' | 'panel' | 'new-chat';
  /** Keep keyboard focus on this field after selection or Escape in settings. */
  restoreTriggerFocus?: boolean;
  beforeOptions?: ReactNode;
  optionDisabledReason?: (option: RuntimeOption) => string | undefined;
  onOpenSettings?: () => void;
  onOpenChange?: (open: boolean) => void;
  onNavigateToProvider?: () => void;
  disabled?: boolean;
  disabledReason?: string;
  onDisabledClick?: () => void;
  distributionPolicy?: AgentRuntimeDistributionPolicy;
  integratedOnly?: boolean;
  allowUnavailable?: boolean;
}

export default memo(function RuntimeSelector({
  value,
  managedCodexConfig,
  follow,
  detections,
  detecting = false,
  detectionFailed = false,
  onDetectAgain,
  systemCliUpdates,
  onChange,
  restoreTriggerFocus = false,
  variant = 'launcher', beforeOptions, optionDisabledReason,
  onOpenSettings, onOpenChange, onNavigateToProvider,
  disabled = false,
  disabledReason,
  onDisabledClick,
  distributionPolicy = AGENT_RUNTIME_DISTRIBUTION_POLICY,
  integratedOnly = false,
  allowUnavailable = false,
}: RuntimeSelectorProps) {
  const { t } = useTranslation('chat');
  const [open, setMenuOpen] = useState(false);
  const onSystemCliMenuOpen = systemCliUpdates?.onOpenChange;
  const setOpen = useCallback((next: boolean) => {
    setMenuOpen(next);
    onOpenChange?.(next);
    onSystemCliMenuOpen?.(next);
  }, [onOpenChange, onSystemCliMenuOpen]);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const versionId = useId();

  useEffect(() => {
    if (!disabled || !open) return;
    const timer = window.setTimeout(() => setOpen(false), 0);
    return () => window.clearTimeout(timer);
  }, [disabled, open, setOpen]);

  const menuOpen = open && !disabled;
  const isNewChat = variant === 'new-chat';
  const newChatTitle = isNewChat ? t('shell.header.newWithRuntime') : undefined;

  // Only local actions return focus. Outside clicks and tab changes own their focus.
  function dismissFromMenu() {
    if (restoreTriggerFocus) triggerRef.current?.focus({ preventScroll: true });
    setOpen(false);
  }

  function handleEscape(event: React.KeyboardEvent) {
    if (!restoreTriggerFocus || !menuOpen || event.key !== 'Escape' || isImeComposingEvent(event)) return;
    event.stopPropagation();
    dismissFromMenu();
  }

  // Register with close layer system so Cmd+W dismisses dropdown before closing Tab
  useCloseLayer(() => {
    if (menuOpen) { setOpen(false); return true; }
    return false;
  }, menuOpen ? (variant === 'panel' ? 260 : 10) : -1);

  const managed = getManagedCodexProviderReadiness(managedCodexConfig ?? {});
  const availableOptions = RUNTIME_OPTIONS.filter(({ type, group }) => {
    if (type === 'managed-codex') return !integratedOnly && managed.visible &&
      !getPlatformHiddenProviderIds().includes(CODEX_SUBSCRIPTION_PROVIDER_ID) &&
      isRuntimeAllowedByDistribution(distributionPolicy, 'codex', 'managed-provider');
    return (!integratedOnly || group === 'integrated') && isRuntimeAllowedByDistribution(distributionPolicy, type);
  });
  const currentName = follow?.selected ? follow.label : RUNTIME_PRESENTATION[value].name;
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-disabled={disabled}
        aria-expanded={menuOpen}
        onKeyDown={handleEscape}
        onClick={(event) => {
          if (variant === 'launcher') event.stopPropagation();
          if (disabled) {
            onDisabledClick?.();
            return;
          }
          if (restoreTriggerFocus && !menuOpen) event.currentTarget.focus({ preventScroll: true });
          setOpen(!menuOpen);
        }}
        className={`${variant === 'panel'
          ? 'flex w-full min-w-0 items-center justify-between gap-3 rounded-lg border border-[var(--line)] bg-transparent px-3 py-2 text-sm text-[var(--ink)] [--runtime-icon-surface:var(--paper-elevated)]'
          : isNewChat ? 'inline-flex items-center self-stretch rounded-r-lg px-1.5 text-[var(--ink-muted)]' : 'inline-flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm font-medium text-[var(--ink-muted)] [--runtime-icon-surface:var(--paper)]'
        } transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] ${disabled
          ? 'cursor-not-allowed opacity-50'
          : 'hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] hover:[--runtime-icon-surface:var(--hover-bg)]'
        }`}
        aria-label={newChatTitle}
        title={disabled ? disabledReason : newChatTitle ?? `Runtime: ${currentName}`}
      >
        {!isNewChat && <span className="flex min-w-0 items-center gap-3">
          <RuntimeIcon type={value} size={16} />
          {variant === 'panel' && <span className="truncate">{currentName}</span>}
        </span>}
        <ChevronUpIcon className={`h-3 w-3 shrink-0 text-[var(--ink-muted)] transition-transform ${menuOpen ? '' : 'rotate-180'}`} />
      </button>
      <Popover
        open={menuOpen}
        onClose={() => setOpen(false)}
        anchorRef={triggerRef}
        placement={isNewChat ? 'bottom-end' : 'top-start'}
        preserveTabOrder={false}
        maxHeight="min(540px, 75dvh)"
        className={`${isNewChat ? 'w-[26rem]' : 'w-88'} max-w-[calc(100vw-1rem)] overflow-y-auto rounded-xl py-2`}
      >
        <div className="flex items-center justify-between gap-2 px-3 pb-1 pt-1">
          {isNewChat ? (
            <span className="min-w-0 text-base font-semibold text-[var(--ink)]">{newChatTitle}</span>
          ) : (
            <span className="text-xs font-semibold text-[var(--ink-muted)]">{t('runtime.header')}</span>
          )}
          {onOpenSettings && (
            <button
              type="button"
              onClick={(event) => { event.stopPropagation(); setOpen(false); onOpenSettings(); }}
              className="flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
            >
              <SettingsIcon className="h-3 w-3" />
              {t('runtime.settings')}
            </button>
          )}
        </div>
        {beforeOptions}
        {follow && (
          <button type="button" className="w-full px-3 py-2 text-left text-sm hover:bg-[var(--hover-bg)]"
            aria-pressed={follow.selected} onKeyDown={handleEscape} onClick={() => { dismissFromMenu(); follow.onSelect(); }}>
            {follow.label}
          </button>
        )}
        {availableOptions.map(({ type, group }, index) => {
          const isManaged = type === 'managed-codex';
          const detection = isManaged ? undefined : detections[type];
          const reason = optionDisabledReason?.(type);
          const ready = isManaged ? managed.selectable : type === 'builtin'
            || isDetectedRuntimeReady(detection);
          const available = !reason && (ready || allowUnavailable);
          const selected = isNewChat ? undefined : !follow?.selected && type === value;
          const name = RUNTIME_PRESENTATION[type].name;
          const cli = type === 'claude-code' || type === 'antigravity' || type === 'codex' ? type : undefined;
          const installation = cli && systemCliUpdates?.versions?.[cli];
          const updating = !!(cli && systemCliUpdates?.updating.has(cli));
          const showUpdate = updating || (installation && installation.path === detection?.path);
          const selectedStyle = selected
            ? 'bg-[var(--accent-warm-subtle)] text-[var(--accent)] [--runtime-icon-surface:var(--accent-warm-subtle)]'
            : 'hover:bg-[var(--hover-bg)] hover:[--runtime-icon-surface:var(--hover-bg)]';
          const selectContent = (withUpdate: boolean) => (
            <button type="button" title={name} aria-pressed={selected}
              className={`flex min-w-0 items-center gap-3 px-3 py-3 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--accent)] ${withUpdate ? 'flex-1' : `w-full ${selectedStyle}`}`}
              onClick={event => { event.stopPropagation(); dismissFromMenu(); onChange(type); }}>
              {content}
              {!ready && allowUnavailable && (
                <span className="shrink-0 text-xs text-[var(--ink-muted)]">
                  {managedAction ?? t(detecting ? 'runtime.detecting' : detectionFailed ? 'runtime.detectFailed' : 'runtime.notInstalled')}
                </span>
              )}
              {selected && <CheckIcon className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" aria-hidden="true" />}
            </button>
          );
          const installGuide = cli && !detecting && !detectionFailed && detection?.installed === false
            ? CLI_INSTALL_GUIDES[cli] : undefined;
          const managedAction = isManaged && !ready
            ? t(managed.reason === 'provider-disabled' ? 'runtime.enable' :
                managed.reason === 'runtime-downloading' ? 'runtime.downloading' :
                managed.reason === 'auth-logging-in' ? 'runtime.loggingIn' :
                managed.reason.startsWith('auth-') ? 'runtime.login' : 'runtime.download')
            : undefined;
          const content = <>
            <span className="flex w-9 shrink-0 items-center"><RuntimeIcon type={type} size={20} /></span>
            <span className="min-w-0 flex-1 truncate text-sm font-medium">{name}</span>
          </>;
          return (
            <div key={type} onKeyDown={handleEscape}>
              {(index === 0 || availableOptions[index - 1].group !== group) && <>
                {index > 0 && <div className="mx-3 my-2 h-px bg-[var(--line-subtle)]" />}
                <RuntimeGroupHeading group={group} showsCliUpdates={!!systemCliUpdates} />
              </>}
              {available ? (
                cli && showUpdate ? (
                  <div className={`flex items-center pr-3 ${selectedStyle}`}>
                    {selectContent(true)}
                    <button
                      type="button"
                      disabled={updating}
                      aria-label={t('runtime.cliUpdate.accessible', { name })}
                      aria-describedby={installation ? `${versionId}-${cli}` : undefined}
                      title={t('runtime.cliUpdate.hint')}
                      className="group grid shrink-0 justify-items-end whitespace-nowrap rounded px-1 py-1 text-xs focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                      onClick={event => {
                        event.stopPropagation();
                        if (installation) systemCliUpdates?.update(cli, installation.observation);
                      }}
                    >
                      <span id={`${versionId}-${cli}`} className={`col-start-1 row-start-1 text-[var(--ink-muted)] ${updating ? 'invisible' : 'group-hover:invisible group-focus-visible:invisible'}`}>
                        {installation?.version}
                      </span>
                      <span aria-hidden="true" className={`col-start-1 row-start-1 text-[var(--accent)] ${updating ? 'invisible' : 'invisible group-hover:visible group-focus-visible:visible'}`}>
                        {t('runtime.cliUpdate.check')}
                      </span>
                      <span aria-hidden={!updating} role={updating ? 'status' : undefined} className={`col-start-1 row-start-1 text-[var(--ink-muted)] ${updating ? '' : 'invisible'}`}>
                        {t('runtime.cliUpdate.checking')}
                      </span>
                    </button>
                  </div>
                ) : selectContent(false)
              ) : (
                <div className="flex w-full items-center gap-2 px-3">
                  <button type="button" disabled title={name} className="flex min-w-0 flex-1 cursor-not-allowed items-center gap-3 py-3 text-left opacity-40">
                    {content}
                    {!installGuide && !managedAction && <span className="shrink-0 text-xs">{reason ?? t(detecting ? 'runtime.detecting' : detectionFailed ? 'runtime.detectFailed' : 'runtime.notInstalled')}</span>}
                  </button>
                  {installGuide && (
                    <a
                      href={installGuide}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={t('runtime.installGuideFor', { name })}
                      className="inline-flex min-h-8 shrink-0 items-center rounded px-1 text-xs font-medium text-[var(--accent)] hover:underline focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                      onClick={event => {
                        event.preventDefault();
                        event.stopPropagation();
                        setOpen(false);
                        triggerRef.current?.focus();
                        void openExternal(installGuide);
                      }}
                    >
                      {t('runtime.installGuide')}
                    </a>
                  )}
                  {managedAction && <button type="button" className="shrink-0 rounded px-1 py-0.5 text-xs font-medium text-[var(--accent)] hover:underline"
                    onClick={event => {
                      event.stopPropagation();
                      setOpen(false);
                      onNavigateToProvider?.();
                      window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_SETTINGS, {
                        detail: { section: 'providers', providerId: CODEX_SUBSCRIPTION_PROVIDER_ID },
                      }));
                    }}>{managedAction}</button>}
                </div>
              )}
            </div>
          );
        })}
        {onDetectAgain && !integratedOnly && (
          <div className="mx-3 mt-1 border-t border-[var(--line-subtle)] pt-1">
            <button type="button" className="rounded px-1.5 py-1 text-xs font-medium text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] disabled:opacity-50" onClick={onDetectAgain} disabled={detecting}>
              {t('runtime.detectAgain')}
            </button>
          </div>
        )}
      </Popover>
    </>
  );
});
