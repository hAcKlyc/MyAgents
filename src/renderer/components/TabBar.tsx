/**
 * TabBar - Drag-and-drop sortable tab bar with horizontal scroll
 *
 * Features:
 * - Horizontal scroll when tabs overflow
 * - Fade gradients at edges to indicate hidden content
 * - Hides + button when at MAX_TABS
 */

import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type WheelEvent,
} from 'react';
import {
  DndContext,
  closestCenter,
  KeyboardSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  horizontalListSortingStrategy,
} from '@dnd-kit/sortable';
import { ListIcon, PlusIcon } from '@/components/icons';
import { useTranslation } from 'react-i18next';

import { formatAccelerator } from '@/utils/formatAccelerator';
import ContextMenu, { type ContextMenuItem } from '@/components/ContextMenu';
import { bulkCloseTargets, type BulkCloseScope } from '@/tab-workspace/bulkClose';
import SortableTabItem from '@/components/SortableTabItem';
import {
  TAB_BAR_BUTTON_WIDTH_PX,
  TAB_BAR_GAP_PX,
  getTabStripIdealWidth,
} from '@/components/tabBarLayout';
import {
  TabPointerSensor,
  TAB_POINTER_SENSOR_OPTIONS,
} from '@/components/tabPointerSensor';
import { Popover } from '@/components/ui/Popover';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { type Tab, MAX_TABS } from '@/types/tab';
import { builtinTabModules } from '@/tab-workspace/builtinComposition';
import { resolveTabChrome } from '@/tab-workspace/registry';

interface TabBarProps {
  tabs: readonly Tab[];
  activeTabId: string | null;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  canCloseInBulk: (tab: Tab) => boolean;
  onCloseGroup: (tabId: string, scope: BulkCloseScope) => void;
  recentlyClosedCount: number;
  onReopenTabs: () => void;
  onNewTab: () => void;
  onReorderTabs: (activeId: string, overId: string) => void;
}

export default memo(function TabBar({
  tabs,
  activeTabId,
  onSelectTab,
  onCloseTab,
  canCloseInBulk,
  onCloseGroup,
  recentlyClosedCount,
  onReopenTabs,
  onNewTab,
  onReorderTabs,
}: TabBarProps) {
  const { t } = useTranslation('app');
  const chromeFor = useCallback(
    (tab: Tab) =>
      resolveTabChrome(builtinTabModules, tab, {
        t: (key, options) => t(key, options),
      }),
    [t],
  );
  const canAddTab = tabs.length < MAX_TABS;
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const overflowButtonRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [context, setContext] = useState<{
    id: string; view: Tab['view']; x: number; y: number; closable: ReadonlySet<string>;
  } | null>(null);
  const openContext = useCallback((event: React.MouseEvent, tab: Tab) => {
    event.preventDefault();
    event.stopPropagation();
    setMenuOpen(false);
    // Editor guards may read live documents. Sample once on right click for
    // the menu hints. The close controller checks again before each detach.
    const closable = new Set(bulkCloseTargets(tabs, tab.id, 'others')
      .filter(candidate => canCloseInBulk(candidate)).map(candidate => candidate.id));
    setContext({ id: tab.id, view: tab.view, x: event.clientX, y: event.clientY, closable });
  }, [canCloseInBulk, tabs]);
  const closeContext = useCallback(() => setContext(null), []);
  const target = context && tabs.find(tab => tab.id === context.id && tab.view === context.view);
  const items: ContextMenuItem[] = [];
  if (context && target) {
    const eligible = (tab: Tab) => context.closable.has(tab.id);
    items.push(
      {
        label: t('tabs.closeTab'),
        shortcut: formatAccelerator('CmdOrCtrl+W'),
        disabled: (tabs.length === 1 && target.view === 'launcher') || chromeFor(target).closeDisabled,
        onClick: () => onCloseTab(target.id),
      },
      {
        label: t('tabs.closeOthers'),
        disabled: !bulkCloseTargets(tabs, target.id, 'others').some(eligible),
        onClick: () => onCloseGroup(target.id, 'others'),
      },
      {
        label: t('tabs.closeRight'),
        disabled: !bulkCloseTargets(tabs, target.id, 'right').some(eligible),
        onClick: () => onCloseGroup(target.id, 'right'),
      },
    );
    if (recentlyClosedCount > 0) {
      items.push({ separator: true }, {
        label: t('tabs.reopenRecent', { count: recentlyClosedCount }),
        onClick: onReopenTabs,
      });
    }
  }
  const stripIdealWidth = getTabStripIdealWidth(tabs.length, { canAddTab });

  useCloseLayer(
    () => {
      if (!menuOpen) return false;
      setMenuOpen(false);
      return true;
    },
    menuOpen ? 260 : -1,
  );

  // Track scroll state for fade indicators
  const [scrollState, setScrollState] = useState({
    canScrollLeft: false,
    canScrollRight: false,
    isOverflowing: false,
  });

  // Check scroll position and update fade indicators
  const updateScrollState = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const { scrollLeft, scrollWidth, clientWidth } = container;
    const isOverflowing = scrollWidth > clientWidth + 1; // +1 for subpixel rounding
    if (!isOverflowing) {
      setMenuOpen((open) => (open ? false : open));
    }
    const next = {
      canScrollLeft: isOverflowing && scrollLeft > 0,
      canScrollRight:
        isOverflowing && scrollLeft + clientWidth < scrollWidth - 1,
      isOverflowing,
    };
    setScrollState((prev) => {
      if (
        prev.canScrollLeft === next.canScrollLeft &&
        prev.canScrollRight === next.canScrollRight &&
        prev.isOverflowing === next.isOverflowing
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  // Update scroll state on mount, resize, and tab changes
  useEffect(() => {
    const frameId = requestAnimationFrame(updateScrollState);

    const container = scrollContainerRef.current;
    if (!container) {
      return () => cancelAnimationFrame(frameId);
    }

    container.addEventListener('scroll', updateScrollState);
    window.addEventListener('resize', updateScrollState);
    const resizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(updateScrollState)
        : null;
    resizeObserver?.observe(container);
    const fallbackMeasureInterval = resizeObserver
      ? null
      : window.setInterval(updateScrollState, 250);

    return () => {
      cancelAnimationFrame(frameId);
      container.removeEventListener('scroll', updateScrollState);
      window.removeEventListener('resize', updateScrollState);
      resizeObserver?.disconnect();
      if (fallbackMeasureInterval !== null)
        window.clearInterval(fallbackMeasureInterval);
    };
  }, [updateScrollState, tabs.length]);

  // Auto-scroll to active tab when it changes (e.g., when adding new tab)
  useEffect(() => {
    if (!activeTabId) return;

    const container = scrollContainerRef.current;
    if (!container) return;

    // Find the active tab element and scroll it into view
    const activeTabElement = container.querySelector(
      `[data-tab-id="${activeTabId}"]`,
    );
    if (activeTabElement) {
      activeTabElement.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest',
        inline: 'nearest',
      });
      // Update scroll state after scroll animation
      setTimeout(updateScrollState, 300);
    }
  }, [activeTabId, updateScrollState]);

  // Configure sensors for drag detection
  const sensors = useSensors(
    useSensor(TabPointerSensor, TAB_POINTER_SENSOR_OPTIONS),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  // Handle drag end
  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (over && active.id !== over.id) {
      onReorderTabs(active.id as string, over.id as string);
    }
  };

  const handleWheel = useCallback(
    (event: WheelEvent<HTMLDivElement>) => {
      const container = scrollContainerRef.current;
      if (!container || !scrollState.isOverflowing) return;
      const delta =
        Math.abs(event.deltaX) > Math.abs(event.deltaY)
          ? event.deltaX
          : event.deltaY;
      if (delta === 0) return;
      container.scrollLeft += delta;
      event.preventDefault();
      updateScrollState();
    },
    [scrollState.isOverflowing, updateScrollState],
  );

  const handleSelectFromMenu = useCallback(
    (tabId: string) => {
      setMenuOpen(false);
      onSelectTab(tabId);
    },
    [onSelectTab],
  );

  return (
    <div className="flex h-full min-w-0 flex-1 items-center select-none overflow-hidden">
      {context && target && <ContextMenu x={context.x} y={context.y} items={items} onClose={closeContext} />}
      <div
        data-testid="tabbar-layout-strip"
        className="flex h-full min-w-0 max-w-full flex-shrink items-center overflow-hidden"
        style={{ width: `${stripIdealWidth}px`, gap: TAB_BAR_GAP_PX }}
      >
        {/* Scroll container with fade indicators */}
        <div className="relative min-w-0 flex-1 overflow-hidden">
          {/* Left fade gradient */}
          {scrollState.canScrollLeft && (
            <div
              className="absolute left-0 top-0 bottom-0 w-6 z-10 pointer-events-none"
              style={{
                background: 'var(--global-sidebar-bg)',
                WebkitMaskImage:
                  'linear-gradient(to right, #000 0%, rgba(0, 0, 0, 0) 100%)',
                maskImage:
                  'linear-gradient(to right, #000 0%, rgba(0, 0, 0, 0) 100%)',
              }}
            />
          )}

          {/* Right fade gradient */}
          {scrollState.canScrollRight && (
            <div
              className="absolute right-0 top-0 bottom-0 w-6 z-10 pointer-events-none"
              style={{
                background: 'var(--global-sidebar-bg)',
                WebkitMaskImage:
                  'linear-gradient(to left, #000 0%, rgba(0, 0, 0, 0) 100%)',
                maskImage:
                  'linear-gradient(to left, #000 0%, rgba(0, 0, 0, 0) 100%)',
              }}
            />
          )}

          {/* Sortable tab list */}
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={handleDragEnd}
          >
            <SortableContext
              items={tabs.map((t) => t.id)}
              strategy={horizontalListSortingStrategy}
            >
              <div
                ref={scrollContainerRef}
                className="flex min-w-0 items-center overflow-x-auto scrollbar-none"
                style={{
                  gap: TAB_BAR_GAP_PX,
                  scrollbarWidth: 'none',
                  msOverflowStyle: 'none',
                }}
                aria-label={t('tabs.openTabs')}
                onWheel={handleWheel}
              >
                {tabs.map((tab) => (
                  <SortableTabItem
                    key={tab.id}
                    tab={tab}
                    chrome={chromeFor(tab)}
                    isActive={tab.id === activeTabId}
                    onSelectTab={onSelectTab}
                    onCloseTab={onCloseTab}
                    onTabContextMenu={openContext}
                  />
                ))}
              </div>
            </SortableContext>
          </DndContext>
        </div>

        {scrollState.isOverflowing && (
          <>
            <button
              ref={overflowButtonRef}
              type="button"
              className={`flex flex-shrink-0 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] ${
                menuOpen ? 'bg-[var(--hover-bg)] text-[var(--ink)]' : ''
              }`}
              style={{
                width: TAB_BAR_BUTTON_WIDTH_PX,
                height: TAB_BAR_BUTTON_WIDTH_PX,
              }}
              onClick={() => setMenuOpen((open) => !open)}
              aria-label={t('tabs.allTabs')}
              title={t('tabs.allTabs')}
            >
              <ListIcon className="h-4 w-4" />
            </button>
            <Popover
              open={menuOpen}
              onClose={() => setMenuOpen(false)}
              anchorRef={overflowButtonRef}
              placement="bottom-end"
              maxHeight="24rem" className="w-72 overflow-y-auto py-1"
            >
              <div className="px-3 py-2 text-xs font-semibold tracking-[0.04em] text-[var(--ink-muted)]/60">
                {t('tabs.genericTab')}
              </div>
              {tabs.map((tab) => {
                const chrome = chromeFor(tab);
                const isActive = tab.id === activeTabId;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    aria-label={t('tabs.switchTo', { title: chrome.title })}
                    aria-current={isActive ? 'page' : undefined}
                    className={`flex w-full items-center gap-2 px-3 py-2 text-left transition-colors ${
                      isActive
                        ? 'bg-[var(--accent-warm-subtle)] text-[var(--ink)]'
                        : 'text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
                    }`}
                    onContextMenu={event => openContext(event, tab)}
                    onClick={() => handleSelectFromMenu(tab.id)}
                  >
                    <span
                      className={`h-1.5 w-1.5 flex-shrink-0 rounded-full ${
                        chrome.isGenerating
                          ? 'bg-[var(--success)]'
                          : chrome.hasUnread
                            ? 'bg-[var(--accent-warm)]'
                            : isActive
                              ? 'bg-[var(--accent-warm)]'
                              : 'bg-[var(--line-strong)]'
                      }`}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">
                        {chrome.title}
                      </span>
                      <span className="block truncate text-xs text-[var(--ink-muted)]/70">
                        {chrome.subtitle}
                      </span>
                    </span>
                  </button>
                );
              })}
            </Popover>
          </>
        )}

        {/* New tab button - hidden when at max tabs. It sits after the overflow
                    list so extreme widths keep the recovery affordance visible first. */}
        {canAddTab && (
          <button
            className="flex flex-shrink-0 items-center justify-center rounded-md text-[var(--ink-muted)] transition-all duration-150 hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
            style={{
              width: TAB_BAR_BUTTON_WIDTH_PX,
              height: TAB_BAR_BUTTON_WIDTH_PX,
            }}
            onClick={onNewTab}
            title={`${t('tabs.newTab')} (${navigator.platform.toLowerCase().includes('mac') ? '⌘T' : 'Ctrl+T'})`}
          >
            <PlusIcon className="h-4 w-4" />
          </button>
        )}
      </div>

      <div
        className="h-full min-w-0 flex-1"
        data-tauri-drag-region
        aria-hidden="true"
      />
    </div>
  );
});
