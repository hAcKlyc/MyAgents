import { memo, useRef, type CSSProperties } from 'react';
import { CloseIcon } from '@/components/icons';
import { useTranslation } from 'react-i18next';

import { TAB_ITEM_MAX_WIDTH_PX, TAB_ITEM_MIN_WIDTH_PX } from '@/components/tabBarLayout';
import { isTabPress } from './tabPointerSensor';
import TabActivityIndicator from '@/components/TabActivityIndicator';
import type { Tab } from '@/types/tab';
import type { TabChromeModel } from '@/tab-workspace/contracts';

interface SortableTabItemProps {
  tab: Tab;
  chrome: TabChromeModel;
  isActive: boolean;
  /** Stable callback — receives tabId so parent doesn't need inline closures */
  onSelectTab: (tabId: string) => void;
  /** Stable callback — receives tabId so parent doesn't need inline closures */
  onCloseTab: (tabId: string) => void;
  onTabContextMenu: (event: React.MouseEvent, tab: Tab) => void;
}

export default memo(function SortableTabItem({ tab, chrome, isActive, onSelectTab, onCloseTab, onTabContextMenu }: SortableTabItemProps) {
  const { t } = useTranslation('app');
  const titleRef = useRef<HTMLSpanElement>(null);
  const style: CSSProperties = {
    minWidth: TAB_ITEM_MIN_WIDTH_PX,
    maxWidth: TAB_ITEM_MAX_WIDTH_PX,
    flex: `1 1 ${TAB_ITEM_MAX_WIDTH_PX}px`,
  };

  const isRecording = chrome.recordingState === 'recording';
  const isPaused = chrome.recordingState === 'paused';
  const tooltipTitle =
    chrome.subtitle && (chrome.contextualSubtitle || chrome.subtitle !== chrome.title)
      ? `${chrome.subtitle} — ${chrome.title}`
      : chrome.title;
  const accessibleTitle =
    chrome.subtitle && (chrome.contextualSubtitle || chrome.subtitle !== chrome.title)
      ? `${chrome.subtitle}, ${chrome.title}`
      : chrome.title;

  return (
    <div
      style={style}
      data-tab-id={tab.id}
      title={tooltipTitle}
      role="group"
      aria-label={accessibleTitle}
      className={`
                group/tab relative flex h-8 cursor-default items-center
                rounded-md px-2.5 transition-colors duration-150
                data-dragging:z-10 data-dragging:shadow-lg data-dragging:ring-2 data-dragging:ring-[var(--accent)]/30
                ${
                  isActive
                    ? 'bg-[var(--paper-elevated)] text-[var(--ink)] shadow-xs inset-ring-1 inset-ring-[var(--line-subtle)]'
                    : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
                }
            `}
      onContextMenu={event => onTabContextMenu(event, tab)}
      onMouseDown={(e) => {
        // Activate on press, before any horizontal drag.
        if (!isTabPress(e)) return;
        // Prevent WebKit from starting a text selection in the page below.
        e.preventDefault();
        titleRef.current?.focus({ preventScroll: true });
        onSelectTab(tab.id);
      }}
    >
      <span
        ref={titleRef}
        className={`flex min-w-0 flex-1 items-center text-xs font-medium select-none${chrome.icon ? ' @container/tab-title' : ''}`}
        aria-label={accessibleTitle}
        aria-pressed={isActive}
        role="button"
        tabIndex={0}
        aria-description={t('tabs.reorderHelp')}
      >
        {(isRecording || isPaused) && <span className="mr-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--error)]" />}
        {chrome.icon && <chrome.icon className="mr-1.5 hidden size-3.5 shrink-0 @min-[4rem]/tab-title:block" />}
        <span className="min-w-0 truncate">{chrome.title}</span>
      </span>

      <TabActivityIndicator
        isGenerating={chrome.isGenerating}
        hasUnread={!isActive && chrome.hasUnread}
        className="ml-1"
      />

      {/* Close button — enlarged hit area (24×24) with visual icon (12×12) */}
      <button
        disabled={chrome.closeDisabled}
        className={`
                    disabled:invisible -mr-1.5 flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full
                    transition-all duration-150
                    ${
                      isActive
                        ? 'opacity-60 hover:bg-[var(--ink)]/10 hover:opacity-100'
                        : 'opacity-0 group-hover/tab:opacity-60 hover:!bg-[var(--ink)]/10 hover:!opacity-100'
                    }
                `}
        onClick={(e) => {
          e.stopPropagation();
          onCloseTab(tab.id);
        }}
        title={`${t('tabs.closeTab')} (${navigator.platform.toLowerCase().includes('mac') ? '⌘W' : 'Ctrl+W'})`}
      >
        <CloseIcon className="h-3 w-3" />
      </button>
    </div>
  );
});
