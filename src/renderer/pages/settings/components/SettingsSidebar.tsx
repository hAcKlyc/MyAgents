import { useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';

import { ChevronRightIcon, CloseIcon, ListIcon } from '@/components/icons/AppIcons';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import type { SettingsSection } from '../settingsSections';

interface SettingsSidebarProps {
  activeSection: SettingsSection;
  setActiveSection: Dispatch<SetStateAction<SettingsSection>>;
  showDevTools?: boolean;
  developerUnlocked?: boolean;
  floatingBallDevGate?: boolean;
  onShowLogs: () => void;
}

const NAV_GROUPS: Array<{ labelKey: string; items: Array<{ section: SettingsSection; labelKey: string }> }> = [
  {
    labelKey: 'sidebar.groups.models',
    items: [
      { section: 'providers', labelKey: 'sidebar.nav.providers' },
      { section: 'usage-stats', labelKey: 'sidebar.nav.usageStats' },
    ],
  },
  {
    labelKey: 'sidebar.groups.preferences',
    items: [
      { section: 'general', labelKey: 'sidebar.nav.general' },
      { section: 'shortcuts', labelKey: 'sidebar.nav.shortcuts' },
      { section: 'desktop-pet', labelKey: 'sidebar.nav.floatingBall' },
    ],
  },
  {
    labelKey: 'sidebar.groups.integrations',
    items: [
      { section: 'agent', labelKey: 'sidebar.nav.channels' },
      { section: 'proxy', labelKey: 'sidebar.nav.proxy' },
      { section: 'external-cli', labelKey: 'sidebar.nav.externalCli' },
    ],
  },
  {
    labelKey: 'sidebar.groups.more',
    items: [
      { section: 'about', labelKey: 'sidebar.nav.about' },
      { section: 'developer', labelKey: 'sidebar.nav.developer' },
    ],
  },
];

export function SettingsSidebar({
  activeSection,
  setActiveSection,
  showDevTools,
  developerUnlocked,
  floatingBallDevGate,
  onShowLogs,
}: SettingsSidebarProps) {
  const { t } = useTranslation('settings');
  const sidebar = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [layout, setLayout] = useState<'wide' | 'medium' | 'narrow' | 'compact'>('wide');
  const [open, setOpen] = useState(false);
  const compact = layout === 'compact';
  const current = NAV_GROUPS.flatMap(group => group.items).find(item => item.section === activeSection);

  // Measure the tab surface, which also changes when the global sidebar is resized.
  useLayoutEffect(() => {
    const surface = sidebar.current?.parentElement;
    if (!surface || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      const { width } = entry.contentRect;
      if (width <= 0) return;
      setLayout(width <= 748 ? 'compact' : width <= 890 ? 'narrow' : width <= 1040 ? 'medium' : 'wide');
      if (width > 748) setOpen(false);
    });
    observer.observe(surface);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (open) sidebar.current?.querySelector<HTMLButtonElement>('[aria-current="page"]')?.focus();
  }, [open]);

  const closeNav = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  useCloseLayer(() => {
    if (!open) return false;
    closeNav();
    return true;
  }, open ? 50 : -1);

  return (
    <div ref={sidebar} className="settings-sidebar shrink-0" data-layout={layout}>
      {compact && (
        <button
          type="button"
          ref={trigger}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex h-11 max-w-full items-center gap-2 px-4 text-xs text-[var(--ink-muted)] hover:text-[var(--ink)]"
        >
          <ListIcon className="size-4" />{t('sidebar.title')}
          {current && <><ChevronRightIcon className="size-3" /><span className="truncate font-medium text-[var(--ink-secondary)]">{t(current.labelKey)}</span></>}
        </button>
      )}
      {open && (
        <button
          type="button"
          tabIndex={-1}
          aria-label={t('agentSettings.panel.closeNav')}
          className="absolute inset-0 z-40 bg-black/20"
          onMouseDown={event => event.preventDefault()}
          onClick={closeNav}
        />
      )}
      {(!compact || open) && (
        <div
          className="settings-nav-panel flex h-full min-h-0 flex-col"
          onBlur={event => {
            if (open && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
          }}
          onKeyDown={event => {
            if (open && event.key === 'Escape' && !isImeComposingEvent(event)) {
              event.preventDefault();
              event.stopPropagation();
              closeNav();
            }
          }}
        >
          <div className="flex shrink-0 items-center gap-1">
            <h1 className="mr-auto text-xl leading-8 font-semibold text-[var(--ink)]">{t('sidebar.title')}</h1>
            {showDevTools && (
              <button
                type="button"
                onClick={() => {
                  if (open) closeNav();
                  onShowLogs();
                }}
                className="rounded-lg px-2.5 py-1.5 text-sm font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
                title={t('sidebar.logsTitle')}
              >
                Logs
              </button>
            )}
            {open && (
              <button type="button" className="compact-action" aria-label={t('common:actions.close')} onClick={closeNav}>
                <CloseIcon className="size-4" />
              </button>
            )}
          </div>

          <nav aria-label={t('sidebar.title')} className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-5">
            {NAV_GROUPS.map(group => (
              <div key={group.labelKey} role="group" aria-label={t(group.labelKey)} className="settings-nav-group">
                <h2 className="mb-2 text-xs leading-[1.5] font-normal tracking-[0.045em] text-[var(--ink-muted)]">
                  {t(group.labelKey)}
                </h2>
                {group.items.map(item => {
                  if (item.section === 'desktop-pet' && floatingBallDevGate === false) return null;
                  if (item.section === 'developer' && !developerUnlocked) return null;
                  const active = item.section === activeSection;
                  return (
                    <button
                      key={item.section}
                      type="button"
                      aria-current={active ? 'page' : undefined}
                      onClick={() => {
                        if (open) closeNav();
                        setActiveSection(item.section);
                      }}
                      className={`block w-full rounded-md px-4 py-2 text-left text-base leading-6 transition-colors focus-visible:-outline-offset-2 ${active
                        ? 'bg-[var(--paper-inset)] font-medium text-[var(--ink)]'
                        : 'text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
                      }`}
                    >
                      {t(item.labelKey)}
                    </button>
                  );
                })}
              </div>
            ))}
          </nav>
        </div>
      )}
    </div>
  );
}
