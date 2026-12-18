/**
 * HistorySearchOverlayContent — history/search content inside the App Shell overlay.
 *
 * v0.1.69 rework: was a two-column view (sessions + cron tasks). The right
 * column has been removed because the Launcher's 「我的任务」 tab now routes
 * "全部 → / 搜索" to the Task Center singleton tab instead of this overlay,
 * making the cron column redundant here. The overlay now serves a single
 * purpose — browse/filter/search historical Chat sessions — and is renamed
 * accordingly ("历史会话").
 *
 * The App Shell owns the stable backdrop/panel and its entrance animation.
 * This lazy component renders only the interior so Suspense resolution cannot
 * replace the visible shell and replay an opacity-from-zero animation.
 *
 * The legacy `onOpenCronDetail` prop is dropped; downstream callers have
 * been updated in the same commit.
 */

import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { memo, useCallback, useEffect, useMemo, useState, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  SearchIcon,
  LoaderIcon,
  ChartIcon,
  ClockIcon,
  StarIcon,
  TrashIcon,
  CloseIcon,
} from '@/components/icons';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';

import type { SessionSearchHit } from '@/api/searchClient';
import { useHistorySearch } from '@/hooks/useHistorySearch';
import { isSessionDeleted } from '@/hooks/useTaskCenterData';

import type { SessionTag, TaskCenterData } from '@/hooks/useTaskCenterData';
import WorkspaceIcon from '@/components/launcher/WorkspaceIcon';
import SessionTagBadge from '@/components/SessionTagBadge';
import Tip from '@/components/Tip';
import SessionStatsModal from '@/components/SessionStatsModal';
import SessionContextMenu from '@/components/SessionContextMenu';
import ConfirmDialog from '@/components/ConfirmDialog';
import CustomSelect from '@/components/CustomSelect';
import { useToast } from '@/components/Toast';
import { useSessionDeletion } from '@/context/SessionDeletionContext';
import { getFolderName, formatTime, getSessionDisplayText, formatTurnCount } from '@/utils/taskCenterUtils';
import type { SessionMetadata } from '@/api/sessionClient';
import { normalizeWorkspacePathIdentity } from '@/../shared/workspacePath';
import type { Project } from '@/config/types';
import SessionSearchItem from '@/components/search/SessionSearchItem';
import { parseSessionIdQuery } from '@/utils/parseSessionIdQuery';
import { copyPlainText } from '@/utils/clipboard';
import UserTagPills from '@/components/session-tags/UserTagPills';
import UserTagFilter from '@/components/session-tags/UserTagFilter';
import type { GlobalUserTagChange } from '@/components/session-tags/SessionTagMenuItem';
import {
    deriveSessionUserTagSummaries,
    sessionHasUserTag,
} from '../../shared/session-user-tags';

interface HistorySearchOverlayContentProps {
    projects: Project[];
    onOpenSession: (session: SessionMetadata, project?: Project) => void;
    onRenameSession: (sessionId: string, title: string) => Promise<SessionMetadata | null>;
    onClose: () => void;
    taskCenterData: TaskCenterData;
    tagIntent?: { id: number; tag: string } | null;
    onTagIntentConsumed?: (id: number) => void;
}

type BrowseFilter = 'all' | 'favorite';

const BROWSE_FILTER_OPTIONS: { key: BrowseFilter; labelKey: string }[] = [
    { key: 'all', labelKey: 'historyOverlay.filters.all' },
    { key: 'favorite', labelKey: 'historyOverlay.filters.favorite' },
];

function focusHistoryRow(panel: HTMLElement, origin: HTMLElement, list: VirtuosoHandle | null, index: number, id: string) {
    const findButton = () => Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-history-open]'))
        .find(button => button.dataset.historyOpen === id);
    const button = findButton();
    if (button) {
        // Reveal the entire row including the match snippet, not just its title.
        button.focus({ preventScroll: true });
        list?.scrollIntoView({ index });
        return;
    }
    // Re-entering a scrolled virtual list may need to mount the first row.
    // Only complete the move while the original control still has focus.
    list?.scrollIntoView({ index, done: () => {
        if (document.activeElement === origin) findButton()?.focus({ preventScroll: true });
    } });
}

interface HistorySessionRowProps {
    session: SessionMetadata;
    project?: Project;
    tags: SessionTag[];
    deleteProtected: boolean;
    onOpen: () => void;
    onContextMenu: (event: React.MouseEvent<HTMLDivElement>) => void;
    onToggleFavorite: (event: React.MouseEvent) => void;
    onShowStats: (event: React.MouseEvent) => void;
    onDelete: (event: React.MouseEvent) => void;
    onTagClick: (name: string) => void;
}

const HistorySessionRow = memo(function HistorySessionRow({
    session,
    project,
    tags,
    deleteProtected,
    onOpen,
    onContextMenu,
    onToggleFavorite,
    onShowStats,
    onDelete,
    onTagClick,
}: HistorySessionRowProps) {
    const { t } = useTranslation('app');
    const displayText = getSessionDisplayText(session);
    const turnCount = formatTurnCount(session);

    return (
        <div className="pb-0.5">
            <div
                onClick={onOpen}
                onMouseDown={(event) => {
                    if (event.button === 2) event.preventDefault();
                }}
                onContextMenu={onContextMenu}
                className="history-session-row group relative flex w-full cursor-pointer select-none items-center gap-2.5 rounded-lg px-3 py-2 text-left transition-colors hover:bg-[var(--hover-bg)] focus-within:bg-[var(--hover-bg)]"
                data-history-session-row
            >
                <div className="flex w-16 shrink-0 items-center gap-1 text-xs text-[var(--ink-muted)]/50">
                    <ClockIcon className="h-2.5 w-2.5" />
                    <span>{formatTime(session.lastActiveAt)}</span>
                </div>
                {tags.map((tag, index) => (
                    <SessionTagBadge key={`${tag.type}-${index}`} tag={tag} />
                ))}
                {/* Native activation bubbles to the same row handler as a pointer click.
                    Keep the main action first in tab order, before the independent tag buttons. */}
                <button type="button" data-history-open={session.id} aria-label={displayText}
                    className="order-1 min-w-0 flex-1 truncate rounded-sm text-left text-sm text-[var(--ink-secondary)] transition-colors group-hover:text-[var(--ink)]">
                    {displayText}
                    {turnCount && (
                        <span className="ml-1.5 text-xs text-[var(--ink-muted)]/40">
                            {turnCount}
                        </span>
                    )}
                </button>
                <UserTagPills tags={session.userTags} onTagClick={onTagClick} />
                <div className="order-2 flex shrink-0 items-center gap-1.5 text-xs text-[var(--ink-muted)]/45 group-focus-within:opacity-0">
                    <WorkspaceIcon icon={project?.icon} size={14} />
                    <span className="max-w-[80px] truncate">
                        {getFolderName(project?.path ?? session.agentDir)}
                    </span>
                </div>

                <div className="pointer-events-none absolute inset-y-0 right-0 flex items-center opacity-0 group-hover:transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
                    <div className="h-full w-10 bg-gradient-to-r from-[var(--paper-inset-a0)] to-[var(--paper-inset)]" />
                    <div className="flex h-full items-center gap-1 bg-[var(--paper-inset)] pr-3">
                        <Tip label={session.favorite ? t('historyOverlay.unfavorite') : t('historyOverlay.favorite')} position="bottom">
                            <button
                                onClick={onToggleFavorite}
                                aria-label={session.favorite ? t('historyOverlay.unfavorite') : t('historyOverlay.favorite')}
                                className={`flex h-7 w-7 items-center justify-center rounded-md transition-colors hover:bg-[var(--paper)] ${
                                    session.favorite
                                        ? 'text-[var(--accent)]'
                                        : 'text-[var(--ink-muted)] hover:text-[var(--ink)]'
                                }`}
                            >
                                <StarIcon className="h-3.5 w-3.5" fill={session.favorite ? 'currentColor' : 'none'} />
                            </button>
                        </Tip>
                        <Tip label={t('historyOverlay.viewStats')} position="bottom">
                            <button
                                onClick={onShowStats}
                                aria-label={t('historyOverlay.viewStats')}
                                className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper)] hover:text-[var(--ink)]"
                            >
                                <ChartIcon className="h-3.5 w-3.5" />
                            </button>
                        </Tip>
                        <Tip
                            label={deleteProtected ? t('historyOverlay.deleteBlocked') : t('historyOverlay.delete')}
                            position="bottom"
                        >
                            <button
                                onClick={onDelete}
                                aria-label={deleteProtected ? t('historyOverlay.deleteBlockedAria') : t('historyOverlay.delete')}
                                className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--error-bg)] hover:text-[var(--error)]"
                            >
                                <TrashIcon className="h-3.5 w-3.5" />
                            </button>
                        </Tip>
                    </div>
                </div>
            </div>
        </div>
    );
});

const HistorySearchResultRow = memo(function HistorySearchResultRow({
    hit, session, project, deleteProtected, onOpen, onContextMenu, onShowStats, onDelete, onTagClick,
}: {
    hit: SessionSearchHit;
    session: SessionMetadata;
    project?: Project;
    deleteProtected: boolean;
    onOpen: (session: SessionMetadata, project?: Project) => void;
    onContextMenu: (event: React.MouseEvent<HTMLDivElement>, session: SessionMetadata) => void;
    onShowStats: (event: React.MouseEvent, session: SessionMetadata) => void;
    onDelete: (event: React.MouseEvent, session: SessionMetadata) => void;
    onTagClick: (name: string) => void;
}) {
    const open = useCallback(() => onOpen(session, project), [onOpen, session, project]);
    const contextMenu = useCallback((event: React.MouseEvent<HTMLDivElement>) => onContextMenu(event, session), [onContextMenu, session]);
    const stats = useCallback((event: React.MouseEvent) => onShowStats(event, session), [onShowStats, session]);
    const remove = useCallback((event: React.MouseEvent) => onDelete(event, session), [onDelete, session]);
    return <SessionSearchItem hit={hit} session={session} project={project} deleteProtected={deleteProtected}
        onClick={open} onContextMenu={contextMenu} onShowStats={stats} onDelete={remove} onTagClick={onTagClick} />;
});

export default memo(function HistorySearchOverlayContent({
    projects,
    onOpenSession,
    onRenameSession,
    onClose,
    taskCenterData,
    tagIntent,
    onTagIntentConsumed,
}: HistorySearchOverlayContentProps) {
    const { t } = useTranslation('app');
    const { t: tLauncher } = useTranslation('launcher');
    const {
        sessions,
        deleteProtectedSessionIds,
        sessionTagsMap,
        isSessionsLoading,
        sessionsError,
        actions,
    } = taskCenterData;
    const deleteSession = useSessionDeletion();
    const toast = useToast();

    // Search state
    const [isSearchMode, setIsSearchMode] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const [composing, setComposing] = useState(false);
    const searchInputRef = useRef<HTMLInputElement>(null);
    const compactSearchRef = useRef<HTMLButtonElement>(null);
    const listRef = useRef<VirtuosoHandle>(null);

    const [browseFilter, setBrowseFilter] = useState<BrowseFilter>('all');
    const [workspaceFilter, setWorkspaceFilter] = useState<string>('all');
    const [selectedUserTag, setSelectedUserTag] = useState<string | null>(() => tagIntent?.tag ?? null);
    const searchWorkspaces = useMemo(() => [...new Set([
        ...projects.map(project => project.path), ...sessions.map(session => session.agentDir),
    ])], [projects, sessions]);
    const search = useHistorySearch({ query: searchQuery, tag: selectedUserTag,
        workspaces: searchWorkspaces, composing,
        enabled: isSearchMode && !parseSessionIdQuery(searchQuery),
    });
    const searchResults = search.hits;
    const searchError = search.status === 'error';
    const isSearching = search.status === 'searching' || search.status === 'indexing';
    const [pendingDeleteSession, setPendingDeleteSession] = useState<{ id: string; title: string } | null>(null);
    const [statsSession, setStatsSession] = useState<{ id: string; title: string } | null>(null);
    const [contextMenu, setContextMenu] = useState<{ sessionId: string; source: 'history' | 'search'; x: number; y: number } | null>(null);
    const contextMenuAnchorRef = useRef<HTMLSpanElement>(null);
    const [appliedTagIntent, setAppliedTagIntent] = useState(tagIntent?.id ?? null);
    const acknowledgedTagIntent = useRef<number | null>(null);

    // A new App navigation intent resets this component's local view before
    // its children/effects commit. An effect reset would briefly start the old
    // query and then schedule another render and cancellation.
    if (tagIntent && tagIntent.id !== appliedTagIntent) {
        setAppliedTagIntent(tagIntent.id);
        setIsSearchMode(false);
        setSearchQuery('');
        setBrowseFilter('all');
        setWorkspaceFilter('all');
        setSelectedUserTag(tagIntent.tag);
    }
    useEffect(() => {
        if (tagIntent && acknowledgedTagIntent.current !== tagIntent.id) {
            acknowledgedTagIntent.current = tagIntent.id;
            onTagIntentConsumed?.(tagIntent.id);
        }
    }, [onTagIntentConsumed, tagIntent]);

    // Keep keyboard focus inside the overlay and on the same search affordance
    // as it morphs between compact and expanded states.
    useEffect(() => {
        if (isSearchMode) {
            searchInputRef.current?.focus();
        } else {
            compactSearchRef.current?.focus();
        }
    }, [isSearchMode]);

    const enterSearchMode = useCallback(() => {
        setIsSearchMode(true);
    }, []);

    const exitSearchMode = useCallback(() => {
        setIsSearchMode(false);
        setSearchQuery('');
    }, []);

    const { projectsById, projectsByWorkspace } = useMemo(() => {
        const byId = new Map<string, Project>();
        const byWorkspace = new Map<string, Project>();
        for (const project of projects) {
            if (!byId.has(project.id)) byId.set(project.id, project);
            byWorkspace.set(normalizeWorkspacePathIdentity(project.path), project);
        }
        return { projectsById: byId, projectsByWorkspace: byWorkspace };
    }, [projects]);

    const getProjectForSession = useCallback(
        (session: SessionMetadata): Project | undefined => {
            if (session.origin?.kind === 'registered-agent' || session.projectId === null) return undefined;
            return session.projectId === undefined
                ? projectsByWorkspace.get(normalizeWorkspacePathIdentity(session.agentDir))
                : projectsById.get(session.projectId);
        },
        [projectsById, projectsByWorkspace],
    );

    const userTagSummaries = useMemo(
        () => deriveSessionUserTagSummaries(sessions),
        [sessions],
    );
    if (selectedUserTag && !isSessionsLoading
        && !userTagSummaries.some(tag => tag.name.toLowerCase() === selectedUserTag.toLowerCase())) {
        setSelectedUserTag(null);
    }

    const openTagAggregation = useCallback((name: string) => {
        setIsSearchMode(false);
        setSearchQuery('');
        setBrowseFilter('all');
        setWorkspaceFilter('all');
        setSelectedUserTag(name);
    }, []);

    const handleTagFilterChange = useCallback((name: string | null) => {
        setSelectedUserTag(name);
    }, []);

    const handleGlobalTagChange = useCallback((change: GlobalUserTagChange) => {
        setSelectedUserTag((current) => {
            if (!current || current.toLowerCase() !== change.name.toLowerCase()) return current;
            return change.kind === 'rename' ? (change.newName ?? null) : null;
        });
        actions.refreshSessions();
    }, [actions]);

    // Unique workspace entries for dropdown (name + icon)
    const workspaceOptions = useMemo(() => {
        const seen = new Map<string, string | undefined>(); // name → icon
        for (const s of sessions) {
            const proj = getProjectForSession(s);
            if (proj) {
                const name = getFolderName(proj.path);
                if (!seen.has(name)) seen.set(name, proj.icon);
            }
        }
        return Array.from(seen.entries())
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([name, icon]) => ({ name, icon }));
    }, [sessions, getProjectForSession]);

    // Memoize CustomSelect options to avoid re-creating JSX icons each render
    const workspaceSelectOptions = useMemo(() => [
        { value: 'all', label: t('historyOverlay.allWorkspaces') },
        ...workspaceOptions.map(({ name, icon }) => ({
            value: name,
            label: name,
            icon: <WorkspaceIcon icon={icon} size={14} />,
        })),
    ], [workspaceOptions, t]);

    const browseRows = useMemo(() => {
        const rows: Array<{ session: SessionMetadata; project?: Project }> = [];
        for (const session of sessions) {
            if (browseFilter === 'favorite' && !session.favorite) continue;
            if (selectedUserTag && !sessionHasUserTag(session.userTags, selectedUserTag)) continue;
            const project = getProjectForSession(session);
            if (workspaceFilter !== 'all' && (!project || getFolderName(project.path) !== workspaceFilter)) continue;
            rows.push({ session, project });
        }
        return rows;
    }, [sessions, browseFilter, selectedUserTag, workspaceFilter, getProjectForSession]);

    // Paste-to-jump (Issue #260): if the query is a pasted session id (bare or
    // the `SessionID: <uuid>` copy-button format), resolve it directly against
    // the already-loaded sessions instead of running full-text search.
    //   - { kind: 'found' }    → render one clickable result, Enter opens it
    //   - { kind: 'notFound' } → the id is well-formed but no loaded session matches
    //   - null                 → not a session id, fall through to normal search
    const directSessionMatch = useMemo(() => {
        const sessionId = parseSessionIdQuery(searchQuery);
        if (!sessionId) return null;
        const session = sessions.find(s => (
            s.id.toLowerCase() === sessionId
            && (!selectedUserTag || sessionHasUserTag(s.userTags, selectedUserTag))
        ));
        const project = session ? getProjectForSession(session) : undefined;
        if (session) return { kind: 'found' as const, session, project };
        return { kind: 'notFound' as const };
    }, [searchQuery, selectedUserTag, sessions, getProjectForSession]);

    // Open the direct-match session (used by Enter in the search box).
    const openDirectMatch = useCallback(() => {
        if (directSessionMatch?.kind === 'found') {
            onOpenSession(directSessionMatch.session, directSessionMatch.project);
        }
    }, [directSessionMatch, onOpenSession]);

    const removeSearchSessions = search.removeSessions;
    useEffect(() => {
        // Store tombstones are pruned after a durable metadata refresh. Keep
        // observed removals in this query so that pruning cannot resurrect rows.
        removeSearchSessions(searchResults.filter(hit => isSessionDeleted(hit.sessionId)).map(hit => hit.sessionId));
    }, [sessions, searchResults, removeSearchSessions]);

    const searchRows = searchResults.flatMap(hit => {
        if (isSessionDeleted(hit.sessionId)) return [];
        const session = hit.session;
        const project = getProjectForSession(session);
        if (selectedUserTag && !sessionHasUserTag(session.userTags, selectedUserTag)) return [];
        return [{ hit, session, project }];
    });

    const protectedSessionIds = deleteProtectedSessionIds;

    const requestDelete = useCallback((session: SessionMetadata) => {
        setPendingDeleteSession({ id: session.id, title: getSessionDisplayText(session) });
    }, []);

    const handleDeleteClick = useCallback((e: React.MouseEvent, session: SessionMetadata) => {
        e.stopPropagation();
        requestDelete(session);
    }, [requestDelete]);

    const handleConfirmDelete = useCallback(async () => {
        if (!pendingDeleteSession) return;
        const { id } = pendingDeleteSession;
        setPendingDeleteSession(null);
        try {
            const result = await deleteSession(id);
            if (result.deleted) {
                removeSearchSessions([id]);
                toast.success(t('historyOverlay.deleted'));
            } else if (result.reason === 'in-use') {
                toast.warning(tLauncher('rightRail.deleteBlockedByOwner'));
            } else if (result.reason === 'transition-in-progress') {
                toast.warning(tLauncher('rightRail.deleteTransitionInProgress'));
            } else if (result.reason === 'activity-unavailable') {
                toast.warning(tLauncher('rightRail.deleteActivityUnavailable'));
            } else {
                toast.error(t('historyOverlay.deleteFailedRetry'));
            }
        } catch (err) {
            console.error('[HistorySearchOverlayContent] Delete session failed:', err);
            toast.error(t('historyOverlay.deleteFailed'));
        }
    }, [deleteSession, pendingDeleteSession, removeSearchSessions, t, tLauncher, toast]);

    const showStats = useCallback((session: SessionMetadata) => {
        setStatsSession({ id: session.id, title: getSessionDisplayText(session) });
    }, []);

    const handleShowStats = useCallback((e: React.MouseEvent, session: SessionMetadata) => {
        e.stopPropagation();
        showStats(session);
    }, [showStats]);

    const updateSearchSession = search.updateSession;
    const toggleFavorite = useCallback(async (session: SessionMetadata) => {
        try {
            const success = await actions.setSessionFavorite(session.id, !session.favorite);
            if (!success) toast.error(t('historyOverlay.favoriteFailed'));
            else updateSearchSession({ ...session, favorite: !session.favorite });
        } catch (err) {
            console.error('[HistorySearchOverlayContent] Toggle favorite failed:', err);
            toast.error(t('historyOverlay.favoriteFailed'));
        }
    }, [actions, t, toast, updateSearchSession]);

    const handleToggleFavorite = useCallback((e: React.MouseEvent, session: SessionMetadata) => {
        e.stopPropagation();
        void toggleFavorite(session);
    }, [toggleFavorite]);

    const handleCopySessionId = useCallback(async (session: SessionMetadata) => {
        try {
            await copyPlainText(`SessionID: ${session.id}`);
            toast.success(tLauncher('rightRail.copySessionIdSuccess'));
        } catch (error) {
            console.error('[HistorySearchOverlayContent] Copy session id failed:', error);
            toast.error(tLauncher('rightRail.copyFailed'));
        }
    }, [tLauncher, toast]);

    const openContextMenu = useCallback((event: React.MouseEvent<HTMLDivElement>, session: SessionMetadata, source: 'history' | 'search' = 'history') => {
        event.preventDefault();
        event.stopPropagation();
        setContextMenu({ sessionId: session.id, source, x: event.clientX, y: event.clientY });
    }, []);
    const openSearchContextMenu = useCallback((event: React.MouseEvent<HTMLDivElement>, session: SessionMetadata) => {
        openContextMenu(event, session, 'search');
    }, [openContextMenu]);
    // Menu position/target is local interaction state; Session metadata belongs
    // to the same live collection as the row the user clicked.
    const menuSession = contextMenu?.source === 'search'
        ? searchResults.find(hit => hit.sessionId === contextMenu.sessionId)?.session
        : sessions.find(candidate => candidate.id === contextMenu?.sessionId);

    const childLayerOpen = pendingDeleteSession !== null || statsSession !== null || contextMenu !== null;

    // The focused button is the selection. Resolve its position from the current
    // filtered rows so a refresh, removal or newly loaded page cannot shift it.
    const handleHistoryKeys = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
        if (event.defaultPrevented || composing || isImeComposingEvent(event)
            || childLayerOpen) return;
        const origin = event.target;
        const panel = event.currentTarget;
        if (!(origin instanceof HTMLElement) || !panel.contains(origin)) return;
        const field = isSearchMode ? searchInputRef.current : compactSearchRef.current;
        const currentId = origin.dataset.historyOpen;
        if (event.key === 'Escape' && (origin === field || origin.closest('.history-session-row'))) {
            event.preventDefault();
            if (isSearchMode) exitSearchMode();
            else onClose();
            return;
        }
        if (origin !== field && !currentId) return;
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (origin === field && event.key === 'ArrowUp') return;
        event.preventDefault();

        const keyword = isSearchMode && !!searchQuery.trim() && !directSessionMatch;
        // The old page can remain visible during debounce. Never focus a stale hit.
        if (keyword && search.status !== 'ready') return;
        const rows = directSessionMatch
            ? directSessionMatch.kind === 'found' ? [directSessionMatch] : []
            : keyword ? searchRows : browseRows;
        const current = currentId ? rows.findIndex(row => row.session.id === currentId) : -1;
        if (currentId && current < 0) return;
        const index = current + (event.key === 'ArrowDown' ? 1 : -1);
        if (index < 0) {
            field?.focus();
            return;
        }
        const id = rows[index]?.session.id;
        if (!id) return;

        focusHistoryRow(panel, origin, listRef.current, index, id);
    }, [browseRows, childLayerOpen, composing, directSessionMatch, exitSearchMode,
        isSearchMode, onClose, search.status, searchQuery, searchRows]);

    return (
        <>
                {/* Header — v0.1.69 renamed from "任务中心" to "历史对话" to
                    match the new domain of this overlay (Chat sessions only;
                    Tasks live in the Task Center singleton tab). */}
                <div className="mb-4 flex items-center justify-between">
                    <h2 className="text-lg font-semibold text-[var(--ink)]">{t('historyOverlay.title')}</h2>
                    <button
                        onClick={onClose}
                        aria-label={t('common.close')}
                        className="rounded-md p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
                    >
                        <CloseIcon className="h-4 w-4" />
                    </button>
                </div>

                {/* Body — single column now that the cron-tasks right pane
                    has been removed. Kept inside the flex wrapper so a future
                    sibling (e.g. per-workspace stats) slides in without
                    further restructuring. */}
                <div className="flex min-h-0 flex-1">
                    <div className="flex min-w-0 flex-1 flex-col" onKeyDown={handleHistoryKeys}>
                        {/* Browse controls stay visible until the compact search field is
                            activated. The animated surface uses transform/opacity only,
                            while the toolbar keeps a fixed height above the long list. */}
                        <div className="relative mb-3 flex h-8 items-center gap-2">
                            <div
                                className={`flex h-full shrink-0 items-center gap-2 transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none ${
                                    isSearchMode
                                        ? 'pointer-events-none absolute -translate-x-2 opacity-0'
                                        : 'translate-x-0 opacity-100'
                                }`}
                                data-history-browse-controls
                                aria-hidden={isSearchMode}
                                inert={isSearchMode}
                            >
                                <div className="flex gap-1" data-history-browse-filters>
                                    {BROWSE_FILTER_OPTIONS.map(opt => (
                                        <button
                                            key={opt.key}
                                            onClick={() => setBrowseFilter(opt.key)}
                                            className={`rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
                                                browseFilter === opt.key
                                                    ? 'bg-[var(--button-primary-bg)] text-[var(--button-primary-text)]'
                                                    : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]'
                                            }`}
                                        >
                                            {t(opt.labelKey)}
                                        </button>
                                    ))}
                                </div>

                                {workspaceOptions.length > 1 && (
                                    <CustomSelect
                                        value={workspaceFilter}
                                        options={workspaceSelectOptions}
                                        onChange={setWorkspaceFilter}
                                        compact
                                        className="w-[140px]"
                                    />
                                )}
                            </div>
                            <UserTagFilter
                                tags={userTagSummaries}
                                value={selectedUserTag}
                                onChange={handleTagFilterChange}
                            />
                            <div
                                className="relative h-8 min-w-0 flex-1"
                                data-history-search-bar
                                data-state={isSearchMode ? 'expanded' : 'compact'}
                            >
                            <button
                                ref={compactSearchRef}
                                type="button"
                                onClick={enterSearchMode}
                                aria-label={t('historyOverlay.searchPlaceholder')}
                                aria-hidden={isSearchMode}
                                tabIndex={isSearchMode ? -1 : 0}
                                className={`absolute inset-y-0 right-0 flex w-[30%] min-w-72 items-center justify-between gap-3 rounded-md border border-[var(--line)] bg-[var(--paper-elevated)] px-2.5 text-xs text-[var(--ink-muted)] transition-[opacity,transform] duration-150 ease-out hover:border-[var(--line-strong)] hover:bg-[var(--paper-inset)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/20 motion-reduce:transition-none ${
                                    isSearchMode
                                        ? 'pointer-events-none translate-x-2 opacity-0'
                                        : 'pointer-events-auto translate-x-0 opacity-100'
                                }`}
                                data-history-search-compact-trigger
                            >
                                <span className="truncate text-[var(--ink-muted)]/60">
                                    {t('historyOverlay.searchPlaceholder')}
                                </span>
                                <SearchIcon className="h-3.5 w-3.5 shrink-0" />
                            </button>

                            <div
                                aria-hidden="true"
                                className={`pointer-events-none absolute inset-0 origin-right rounded-md border bg-[var(--paper-elevated)] transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none ${
                                    isSearchMode
                                        ? 'scale-x-100 border-[var(--accent)] opacity-100'
                                        : 'scale-x-[0.3] border-[var(--line)] opacity-0'
                                }`}
                                data-history-search-expanding-surface
                            />

                            <div
                                className={`absolute inset-0 transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none ${
                                    isSearchMode
                                        ? 'pointer-events-auto translate-x-0 opacity-100 delay-75 motion-reduce:delay-0'
                                        : 'pointer-events-none translate-x-2 opacity-0'
                                }`}
                                aria-hidden={!isSearchMode}
                                data-history-search-expanded-content
                            >
                                <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-2.5 text-[var(--ink-muted)]/50">
                                    <SearchIcon className="h-3.5 w-3.5" />
                                </div>
                                <input
                                    ref={searchInputRef}
                                    type="text"
                                    value={searchQuery}
                                    disabled={!isSearchMode}
                                    onChange={(e) => setSearchQuery(e.target.value)}
                                    onCompositionStart={() => setComposing(true)}
                                    onCompositionEnd={(e) => { setComposing(false); setSearchQuery(e.currentTarget.value); }}
                                    aria-label={t('historyOverlay.searchPlaceholder')}
                                    placeholder={t('historyOverlay.searchPlaceholder')}
                                    className="h-full w-full bg-transparent py-1 pl-8 pr-10 text-sm text-[var(--ink)] outline-none placeholder:text-xs placeholder:text-[var(--ink-muted)]/60 disabled:cursor-default"
                                    onKeyDown={(e) => {
                                        if (isImeComposingEvent(e) || composing) return;
                                        if (e.key === 'Enter' && directSessionMatch?.kind === 'found') {
                                            // Paste-to-jump: Enter opens the matched session (#260).
                                            e.preventDefault();
                                            openDirectMatch();
                                        } else if (e.key === 'Enter') {
                                            e.preventDefault();
                                            search.refresh();
                                        }
                                    }}
                                />
                                <div className="absolute inset-y-0 right-0 flex items-center gap-1 pr-2">
                                    {isSearching && (
                                        <LoaderIcon className="h-3.5 w-3.5 animate-spin text-[var(--ink-muted)]/50" />
                                    )}
                                    <button
                                        type="button"
                                        onClick={exitSearchMode}
                                        aria-label={t('historyOverlay.exitSearch')}
                                        tabIndex={isSearchMode ? 0 : -1}
                                        className="flex items-center rounded-sm text-[var(--ink-muted)]/50 transition-colors hover:text-[var(--ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/20"
                                    >
                                        <CloseIcon className="h-3.5 w-3.5" />
                                    </button>
                                </div>
                            </div>
                        </div>
                        </div>

                        {sessionsError && (
                            <div role="alert" className="mb-3 flex items-center justify-between gap-3 rounded-md border border-[var(--error)]/20 bg-[var(--error-bg)] px-3 py-2 text-xs text-[var(--error)]">
                                <span>{t('historyOverlay.metadataFailed')}</span>
                                <button
                                    type="button"
                                    onClick={actions.refreshSessions}
                                    className="shrink-0 rounded px-2 py-1 font-medium hover:bg-[var(--paper-elevated)]"
                                >
                                    {t('historyOverlay.retry')}
                                </button>
                            </div>
                        )}

                        {/* Session list — empty-query history is virtualized so opening
                            the overlay never mounts the entire archive in one commit. */}
                        {isSearchMode && directSessionMatch ? (
                            <div className="flex-1 overflow-y-auto overscroll-contain" style={{ scrollbarGutter: 'stable' }}>
                                {directSessionMatch.kind === 'found' ? (
                                    <div className="space-y-2">
                                        <div className="px-1 text-xs text-[var(--ink-muted)]/60">
                                            {t('historyOverlay.directMatch')}
                                        </div>
                                        <div
                                            onClick={openDirectMatch}
                                            onMouseDown={(event) => {
                                                if (event.button === 2) event.preventDefault();
                                            }}
                                            onContextMenu={(event) => openContextMenu(event, directSessionMatch.session)}
                                            className="history-session-row group flex w-full cursor-pointer select-none items-center gap-2.5 rounded-lg border border-[var(--accent)]/30 px-3 py-2.5 text-left transition-colors hover:bg-[var(--hover-bg)] focus-within:bg-[var(--hover-bg)]"
                                            data-history-direct-session-row
                                        >
                                            <div className="flex w-16 shrink-0 items-center gap-1 text-xs text-[var(--ink-muted)]/50">
                                                <ClockIcon className="h-2.5 w-2.5" />
                                                <span>{formatTime(directSessionMatch.session.lastActiveAt)}</span>
                                            </div>
                                            <button type="button" data-history-open={directSessionMatch.session.id}
                                                className="order-1 min-w-0 flex-1 truncate rounded-sm text-left text-sm text-[var(--ink-secondary)] transition-colors group-hover:text-[var(--ink)]">
                                                {getSessionDisplayText(directSessionMatch.session)}
                                            </button>
                                            <UserTagPills tags={directSessionMatch.session.userTags} onTagClick={openTagAggregation} />
                                            <div className="order-2 flex shrink-0 items-center gap-1.5 text-xs text-[var(--ink-muted)]/45">
                                                <WorkspaceIcon icon={directSessionMatch.project?.icon} size={14} />
                                                <span className="max-w-[80px] truncate">
                                                    {getFolderName(directSessionMatch.project?.path ?? directSessionMatch.session.agentDir)}
                                                </span>
                                            </div>
                                        </div>
                                    </div>
                                ) : (
                                    <div className="py-8 text-center text-sm text-[var(--ink-muted)]/60">
                                        {t('historyOverlay.sessionNotFound')}
                                    </div>
                                )}
                            </div>
                        ) : isSearchMode && searchQuery.trim() !== '' ? (
                            <div className="flex min-h-0 flex-1 flex-col" aria-busy={isSearching}>
                                <div className="mb-2 flex items-center justify-between px-1 text-xs text-[var(--ink-muted)]/70">
                                    <span>{t('historyOverlay.recentActivityOrder')}</span>
                                    <span role="status">{isSearching
                                        ? t(search.status === 'indexing' ? 'historyOverlay.preparingIndex' : 'historyOverlay.searching')
                                        : search.status === 'ready' ? t('historyOverlay.resultsLoaded', { loaded: searchRows.length, total: search.total }) : ''}</span>
                                </div>
                                {searchError && !isSearching ? (
                                    <div role="alert" className="py-8 text-center text-sm text-[var(--error)]">
                                        {t('historyOverlay.searchFailed')}
                                        <button type="button" onClick={search.refresh} className="ml-2 underline">{t('historyOverlay.retry')}</button>
                                    </div>
                                ) : searchRows.length === 0 && !isSearching ? (
                                    <div className="py-8 text-center text-sm text-[var(--ink-muted)]/60">
                                        {t('historyOverlay.noResults')}
                                    </div>
                                ) : (
                                    <Virtuoso
                                        ref={listRef}
                                        key={search.queryId}
                                        data={searchRows}
                                        computeItemKey={(_index, row) => row.hit.sessionId}
                                        defaultItemHeight={64}
                                        increaseViewportBy={200}
                                        className="min-h-0 flex-1 overscroll-contain"
                                        style={{ scrollbarGutter: 'stable' }}
                                        rangeChanged={({ endIndex }) => {
                                            if (!isSearching && !search.pageError && search.hasMore && endIndex >= searchRows.length - 8) void search.loadMore();
                                        }}
                                        endReached={() => {
                                            if (!isSearching && !search.pageError && search.hasMore) void search.loadMore();
                                        }}
                                        itemContent={(_index, row) => (
                                            <HistorySearchResultRow
                                                hit={row.hit} session={row.session} project={row.project}
                                                deleteProtected={protectedSessionIds.has(row.session.id)}
                                                onOpen={onOpenSession} onContextMenu={openSearchContextMenu}
                                                onShowStats={handleShowStats} onDelete={handleDeleteClick}
                                                onTagClick={openTagAggregation}
                                            />
                                        )}
                                    />
                                )}
                                {search.loadingMore && <div role="status" className="flex justify-center py-2"><LoaderIcon className="h-4 w-4 animate-spin text-[var(--ink-muted)]" aria-label={t('historyOverlay.loadingMore')} /></div>}
                                {search.pageError && <div role="alert" className="py-2 text-center text-xs text-[var(--error)]">
                                    {t(search.pageError === 'expired' ? 'historyOverlay.searchExpired' : 'historyOverlay.pageFailed')}
                                    <button type="button" className="ml-2 underline" onClick={search.pageError === 'expired' ? search.refresh : () => { void search.loadMore(); }}>{t('historyOverlay.retry')}</button>
                                </div>}
                            </div>
                        ) : isSessionsLoading && browseRows.length === 0 ? (
                            <div className="flex flex-1 items-center justify-center" aria-busy="true">
                                <LoaderIcon className="h-4 w-4 animate-spin text-[var(--ink-muted)]/50" />
                            </div>
                        ) : browseRows.length === 0 ? (
                            <div className="flex-1 py-8 text-center text-sm text-[var(--ink-muted)]/60">
                                {t('historyOverlay.empty')}
                            </div>
                        ) : (
                            <Virtuoso
                                ref={listRef}
                                data={browseRows}
                                computeItemKey={(_index, row) => row.session.id}
                                defaultItemHeight={38}
                                increaseViewportBy={240}
                                className="flex-1 overscroll-contain"
                                style={{ scrollbarGutter: 'stable' }}
                                itemContent={(_index, row) => (
                                    <HistorySessionRow
                                        session={row.session}
                                        project={row.project}
                                        tags={sessionTagsMap.get(row.session.id) ?? []}
                                        deleteProtected={protectedSessionIds.has(row.session.id)}
                                        onOpen={() => onOpenSession(row.session, row.project)}
                                        onContextMenu={(event) => openContextMenu(event, row.session)}
                                        onToggleFavorite={(event) => handleToggleFavorite(event, row.session)}
                                        onShowStats={(event) => handleShowStats(event, row.session)}
                                        onDelete={(event) => handleDeleteClick(event, row.session)}
                                        onTagClick={openTagAggregation}
                                    />
                                )}
                            />
                        )}
                    </div>
                </div>

            {createPortal(
                <span
                    ref={contextMenuAnchorRef}
                    aria-hidden="true"
                    className="pointer-events-none fixed h-px w-px"
                    style={{ left: contextMenu?.x ?? 0, top: contextMenu?.y ?? 0 }}
                />,
                document.body,
            )}
            {contextMenu && menuSession && !isSessionDeleted(menuSession.id) && (
                <SessionContextMenu
                    open
                    onClose={() => setContextMenu(null)}
                    anchorRef={contextMenuAnchorRef}
                    placement="bottom-start"
                    session={menuSession}
                    deleteProtected={protectedSessionIds.has(menuSession.id)}
                    onCopySessionId={() => handleCopySessionId(menuSession)}
                    onToggleFavorite={() => toggleFavorite(menuSession)}
                    onRenameSession={async (id, title) => {
                        const updated = await onRenameSession(id, title);
                        if (updated) search.updateSession(updated);
                        return updated;
                    }}
                    onShowStats={() => showStats(menuSession)}
                    onDelete={() => requestDelete(menuSession)}
                    onSessionMutationStart={actions.beginSessionMetadataMutation}
                    onSessionUpdated={(updated, sequence) => {
                        const applied = actions.applySessionMetadata(updated, sequence);
                        if (applied) search.updateSession(updated);
                        return applied;
                    }}
                    onGlobalTagChange={handleGlobalTagChange}
                />
            )}

            {pendingDeleteSession && (
                <ConfirmDialog
                    title={t('historyOverlay.deleteTitle')}
                    message={t('historyOverlay.deleteMessage', { title: pendingDeleteSession.title })}
                    confirmText={t('historyOverlay.delete')}
                    confirmVariant="danger"
                    onConfirm={handleConfirmDelete}
                    onCancel={() => setPendingDeleteSession(null)}
                />
            )}
            {statsSession && (
                <SessionStatsModal
                    sessionId={statsSession.id}
                    sessionTitle={statsSession.title}
                    onClose={() => setStatsSession(null)}
                />
            )}
        </>
    );
});
