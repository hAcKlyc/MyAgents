import './history-search.css';
import { isAgentHistorySource } from '../../shared/cli-session-scope';
import { verifyQuotes, type HistoryPicker, type HistoryReturn } from './search/history';
import HistoryPreview, { NoHistorySelection } from './search/HistoryPreview';
import SearchHighlight from './search/SearchHighlight';
import type { SessionQuote } from '../../shared/sessionQuotes';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { SearchIcon, LoaderIcon, CloseIcon, LayersIcon, StarIcon } from '@/components/icons';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';

import type { SessionSearchHit } from '@/api/searchClient';
import { track } from '@/analytics';
import { useHistorySearch } from '@/hooks/useHistorySearch';
import { isSessionDeleted } from '@/hooks/useTaskCenterData';

import type { TaskCenterData } from '@/hooks/useTaskCenterData';
import SessionStatsModal from '@/components/SessionStatsModal';
import SessionContextMenu from '@/components/SessionContextMenu';
import ConfirmDialog from '@/components/ConfirmDialog';
import CustomSelect from '@/components/CustomSelect';
import Tip from '@/components/Tip';
import { PopoverAnchorContext } from '@/components/ui/Popover';
import WorkspaceIcon from '@/components/launcher/WorkspaceIcon';
import { WorkspaceRow, orderWorkspaceSelectorProjects, workspaceDisplayName } from '@/components/launcher/WorkspaceSelector';
import { useToast } from '@/components/Toast';
import { useSessionDeletion } from '@/context/SessionDeletionContext';
import { getSessionDisplayText } from '@/utils/taskCenterUtils';
import { formatMessagePreview, getFullSessionDisplayText } from '@/utils/sessionDisplay';
import type { SessionMetadata } from '@/api/sessionClient';
import { normalizeWorkspacePathIdentity } from '@/../shared/workspacePath';
import type { Project } from '@/config/types';
import { parseSessionIdQuery } from '@/utils/parseSessionIdQuery';
import { copyPlainText } from '@/utils/clipboard';
import UserTagFilter from '@/components/session-tags/UserTagFilter';
import type { GlobalUserTagChange } from '@/components/session-tags/SessionTagMenuItem';
import { deriveSessionUserTagSummaries, sessionHasUserTag } from '../../shared/session-user-tags';

interface HistorySearchOverlayContentProps {
  projects: Project[];
  /** Inactive and hidden entries also count when resolving a legacy path. */
  workspaceCatalog?: Project[];
  onOpenSession: (session: SessionMetadata, project: Project | undefined, restore: HistoryReturn, isCurrent: () => boolean) => void | Promise<boolean>;
  picker?: HistoryPicker;
  restore?: HistoryReturn;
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

function HistoryWorkspaceMenu({ projects, value, onSelect }: {
  projects: Project[];
  value: string;
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation('app');
  const anchor = useContext(PopoverAnchorContext);
  function select(id: string) {
    // Restore focus before the portaled row unmounts so Escape stays in history.
    anchor?.current?.focus({ preventScroll: true });
    onSelect(id);
  }
  return (
    <div className="max-h-80 overflow-y-auto py-1">
      <button
        type="button"
        aria-pressed={value === 'all'}
        onClick={() => select('all')}
        className="flex w-full items-center gap-3 border-b border-[var(--line-subtle)] px-3 py-2 text-left text-sm font-medium text-[var(--ink)] hover:bg-[var(--hover-bg)] aria-pressed:bg-[var(--accent)]/10 aria-pressed:text-[var(--accent)]"
      >
        <span className="grid size-7 place-items-center"><LayersIcon className="size-4" /></span>
        {t('historyOverlay.allWorkspaces')}
      </button>
      {projects.map((project) => (
        <WorkspaceRow
          key={project.id}
          project={project}
          isSelected={value === project.id}
          isDefault={false}
          onSelect={(p) => select(p.id)}
        />
      ))}
    </div>
  );
}

function historyRowButton(panel: HTMLElement, id: string) {
  return Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-history-open]')).find(
    (button) => button.dataset.historyOpen === id,
  );
}

function focusHistoryRow(
  panel: HTMLElement,
  origin: HTMLElement,
  list: VirtuosoHandle | null,
  index: number,
  id: string,
) {
  const button = historyRowButton(panel, id);
  if (button) {
    // Reveal the entire row including the match snippet, not just its title.
    button.focus({ preventScroll: true });
    list?.scrollIntoView({ index });
    return;
  }
  // Re-entering a scrolled virtual list may need to mount the first row.
  // Only complete the move while the original control still has focus.
  list?.scrollIntoView({
    index,
    done: () => {
      if (document.activeElement === origin) historyRowButton(panel, id)?.focus({ preventScroll: true });
    },
  });
}

const HIGHLIGHT = 'history-keyword';
type Row = { session: SessionMetadata; project?: Project; hit?: SessionSearchHit };
const nameOf = (p?: Project) => p ? workspaceDisplayName(p) : '';
function description(session: SessionMetadata, title: string) {
  for (const text of [session.lastMessagePreview, session.lastTurnPreview]) {
    if (!text || text.trim() === title || text.includes('<system-reminder>') || text.includes('<QUOTE_SESSION')) continue;
    const preview = formatMessagePreview(text);
    if (preview && preview !== title) return preview;
  }
  return '';
}
function dateInfo(time: string, locale: string, grouped: boolean) {
  const date = new Date(time),
    now = new Date();
  if (!Number.isFinite(date.getTime())) return { group: 'earlier', label: '' };
  const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const days = (day(now) - day(date)) / 86400000;
  const group = days <= 0 ? 'today' : days === 1 ? 'yesterday' : days <= 7 ? 'week' : 'earlier';
  const label =
    days <= 0 || (days === 1 && grouped)
      ? date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false })
      : date.toLocaleDateString(locale, {
          month: 'short',
          day: 'numeric',
          year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric',
        });
  return { group, label };
}
function sortByActivity(rows: Row[]) {
  // One date parse per Session, even when the store isn't already ordered.
  const times = new Map(
    rows.map(({ session }) => {
      const date = Date.parse(session.lastActiveAt);
      return [session.id, Number.isFinite(date) ? date : -Infinity];
    }),
  );
  return rows.sort(
    (a, b) =>
      times.get(b.session.id)! - times.get(a.session.id)! ||
      (a.session.id < b.session.id ? -1 : a.session.id === b.session.id ? 0 : 1),
  );
}

export default memo(function HistorySearchOverlayContent({
  projects,
  workspaceCatalog = projects,
  onOpenSession,
  onRenameSession,
  onClose,
  taskCenterData,
  tagIntent,
  picker,
  restore,
  onTagIntentConsumed,
}: HistorySearchOverlayContentProps) {
  const { t, i18n } = useTranslation('app');
  const { t: tLauncher } = useTranslation('launcher');
  const { sessions, deleteProtectedSessionIds, isSessionsLoading, sessionsError, actions } = taskCenterData;
  const deleteSession = useSessionDeletion();
  const toast = useToast();

  const [searchQuery, setSearchQuery] = useState(restore?.query ?? '');
  const [composing, setComposing] = useState(false);
  const [browseFilter, setBrowseFilter] = useState<BrowseFilter>(restore?.filters.favorite ? 'favorite' : 'all');
  const [workspaceFilter, setWorkspaceFilter] = useState(restore?.filters.projectId ?? 'all');
  const [selectedUserTag, setSelectedUserTag] = useState<string | null>(tagIntent?.tag ?? restore?.tag ?? null);
  const [speaker, setSpeaker] = useState<'user' | 'assistant' | undefined>(restore?.filters.speaker);
  const [relevant, setRelevant] = useState(restore?.filters.relevant ?? false);
  const [choice, choose] = useState<{
    id: string;
    pos: number;
    delay: number;
    expectedMessageId?: string;
    resolved?: SessionSearchHit;
  }>();
  const [narrow, setNarrow] = useState(
    () => typeof matchMedia !== 'undefined' && matchMedia('(max-width: 860px)').matches,
  );
  const [drill, setDrill] = useState(false);
  const restoring = useRef(restore);
  const remembered = useRef({ top: 0, scope: '' });
  const scrollTop = useRef(restore?.scrollTop ?? 0);
  const pending = useRef(0);
  const opening = useRef<number | undefined>(undefined);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<VirtuosoHandle>(null);
  const panel = useRef<HTMLDivElement>(null);
  const direct = parseSessionIdQuery(searchQuery);
  const full = !!searchQuery.trim() && !direct;
  const filters = {
    allVisible: true,
    favorite: browseFilter === 'favorite',
    speaker,
    relevant,
    projectId: workspaceFilter === 'all' ? undefined : workspaceFilter,
  };
  const search = useHistorySearch({
    query: searchQuery,
    tag: selectedUserTag,
    workspaces: [],
    enabled: full,
    composing,
    filters,
  });
  const searchResults = search.hits;
  const isSearching = full && (search.status === 'searching' || search.status === 'indexing' || composing);
  const key = JSON.stringify([
    searchQuery,
    browseFilter,
    workspaceFilter,
    selectedUserTag,
    speaker,
    relevant,
    composing,
  ]);
  const [criteria, setCriteria] = useState(key);
  if (criteria !== key) {
    restoring.current = undefined;
    setCriteria(key);
    choose(undefined);
    setDrill(false);
    if (!searchQuery.trim()) setSpeaker(undefined);
  }
  useEffect(() => {
    searchInputRef.current?.focus();
    if (typeof matchMedia === 'undefined') return;
    const media = matchMedia('(max-width: 860px)');
    const update = () => setNarrow(media.matches);
    media.addEventListener?.('change', update);
    return () => media.removeEventListener?.('change', update);
  }, []);
  const [pendingDeleteSession, setPendingDeleteSession] = useState<{ id: string; title: string } | null>(null);
  const [statsSession, setStatsSession] = useState<{ id: string; title: string } | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    sessionId: string;
    source: 'history' | 'search';
    x: number;
    y: number;
  } | null>(null);
  const contextMenuAnchorRef = useRef<HTMLSpanElement>(null);
  const [appliedTagIntent, setAppliedTagIntent] = useState(tagIntent?.id ?? null);
  const acknowledgedTagIntent = useRef<number | null>(null);

  // A new App navigation intent resets this component's local view before
  // its children/effects commit. An effect reset would briefly start the old
  // query and then schedule another render and cancellation.
  if (tagIntent && tagIntent.id !== appliedTagIntent) {
    setAppliedTagIntent(tagIntent.id);
    setSpeaker(undefined);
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

  const { projectsById, projectsByWorkspace } = useMemo(() => {
    const byId = new Map<string, Project>();
    const byWorkspace = new Map<string, Project | undefined>();
    for (const project of projects) {
      if (!byId.has(project.id)) byId.set(project.id, project);
    }
    for (const project of workspaceCatalog) {
      const path = normalizeWorkspacePathIdentity(project.path);
      if (path) byWorkspace.set(path, byWorkspace.has(path) ? undefined : byId.get(project.id));
    }
    return { projectsById: byId, projectsByWorkspace: byWorkspace };
  }, [projects, workspaceCatalog]);

  const getProjectForSession = useCallback(
    (session: SessionMetadata): Project | undefined => {
      if (session.origin?.kind === 'registered-agent' || session.projectId === null) return undefined;
      return session.projectId === undefined
        ? projectsByWorkspace.get(normalizeWorkspacePathIdentity(session.agentDir))
        : projectsById.get(session.projectId);
    },
    [projectsById, projectsByWorkspace],
  );

  const userTagSummaries = useMemo(() => deriveSessionUserTagSummaries(sessions), [sessions]);
  if (
    selectedUserTag &&
    !isSessionsLoading &&
    !userTagSummaries.some((tag) => tag.name.toLowerCase() === selectedUserTag.toLowerCase())
  ) {
    setSelectedUserTag(null);
  }

  const handleGlobalTagChange = useCallback(
    (change: GlobalUserTagChange) => {
      setSelectedUserTag((current) => {
        if (!current || current.toLowerCase() !== change.name.toLowerCase()) return current;
        return change.kind === 'rename' ? (change.newName ?? null) : null;
      });
      actions.refreshSessions();
    },
    [actions],
  );

  const orderedProjects = useMemo(() => orderWorkspaceSelectorProjects(projects), [projects]);
  const allWorkspaces = t('historyOverlay.allWorkspaces');
  const workspaceOptions = useMemo(() => [
    { value: 'all', label: allWorkspaces },
    ...orderedProjects.map((project) => ({ value: project.id, label: workspaceDisplayName(project) })),
  ], [allWorkspaces, orderedProjects]);
  const selectedProject = projectsById.get(workspaceFilter);
  const rows = useMemo(() => {
    if (composing || (full && search.status !== 'ready')) return [];
    const list: Row[] = [];
    const source: Row[] = full
      ? searchResults.map((hit) => ({ session: hit.session, hit }))
      : sessions.map((session) => ({ session }));
    for (const item of source) {
      const { session } = item;
      if (isSessionDeleted(session.id) || (direct && session.id.toLowerCase() !== direct)) continue;
      if (browseFilter === 'favorite' && !session.favorite) continue;
      if (selectedUserTag && !sessionHasUserTag(session.userTags, selectedUserTag)) continue;
      const project = getProjectForSession(session);
      if (workspaceFilter !== 'all' && project?.id !== workspaceFilter) continue;
      list.push({ ...item, project });
    }
    return full ? list : sortByActivity(list);
  }, [
    browseFilter,
    composing,
    direct,
    full,
    getProjectForSession,
    search.status,
    searchResults,
    selectedUserTag,
    sessions,
    workspaceFilter,
  ]);
  const selected = choice ? rows.find((row) => row.session.id === choice.id) : undefined;
  const canRead = selected && choice && (!narrow || drill);
  const scope = JSON.stringify([browseFilter, workspaceFilter, selectedUserTag]);
  const initialScroll =
    restoring.current?.scrollTop ?? (!searchQuery && scope === remembered.current.scope ? remembered.current.top : 0);
  useEffect(() => {
    const target = restoring.current;
    if (!target || (full && search.status !== 'ready') || isSearching || (isSessionsLoading && !full)) return;
    const index = rows.findIndex((r) => r.session.id === target.sessionId);
    if (index >= 0) {
      choose({ id: target.sessionId, pos: target.occurrence, delay: 0, expectedMessageId: target.messageId });
      setDrill(true);
      listRef.current?.scrollTo({ top: target.scrollTop });
    } else if (full && search.hasMore && !search.pageError) {
      void search.loadMore();
      return;
    }
    restoring.current = undefined;
  }, [rows, full, isSearching, isSessionsLoading, search]);
  function select(row: Row, keyboard = false) {
    restoring.current = undefined;
    if (choice?.id !== row.session.id) choose({ id: row.session.id, pos: 0, delay: keyboard ? 100 : 0 });
    if (!keyboard) {
      // Narrow layouts hide the list, including the previously focused row.
      if (narrow) searchInputRef.current?.focus({ preventScroll: true });
      setDrill(true);
    }
  }
  async function open(row: Row, ordinary = false) {
    if (opening.current === pending.current) return;
    if (!ordinary && choice?.id === row.session.id && (choice.pos || choice.expectedMessageId) && !choice.resolved)
      return;
    const attempt = ++pending.current;
    opening.current = attempt;
    const isCurrent = () => pending.current === attempt;
    const match = ordinary ? undefined : choice?.id === row.session.id ? (choice.resolved ?? row.hit) : row.hit;
    const proof = match?.evidence?.[0];
    try {
      const result = await onOpenSession(row.session, row.project, {
        query: searchQuery,
        tag: selectedUserTag,
        filters,
        sessionId: row.session.id,
        scrollTop: scrollTop.current,
        occurrence: choice?.id === row.session.id ? choice.pos : 0,
        messageId: match?.messageId ?? undefined,
        fingerprint: proof?.fingerprint,
        evidence: match?.evidence?.map(({ messageId, fingerprint }) => ({ messageId, fingerprint })),
        terms: proof?.terms,
      }, isCurrent);
      if (result === false && isCurrent()) {
        toast.error(t('historyOverlay.openFailed'));
      } else if (result !== false && searchQuery.trim()) {
        track('history_search_action', {
          action: 'open_session',
          scope: workspaceFilter === 'all' ? 'all_workspaces' : 'current_workspace',
        });
      }
    } catch {
      if (isCurrent()) toast.error(t('historyOverlay.openFailed'));
    } finally {
      if (opening.current === attempt) opening.current = undefined;
    }
  }
  async function quote(q: SessionQuote) {
    if (!picker || q.sessionId !== selected?.session.id) return;
    const attempt = ++pending.current;
    try {
      await verifyQuotes([q]);
      if (attempt !== pending.current) return;
      if (picker.accept(q)) {
        track('history_search_action', {
          action: 'quote_message',
          scope: workspaceFilter === 'all' ? 'all_workspaces' : 'current_workspace',
        });
        onClose();
      } else toast.warning(t('historyOverlay.invalidQuote'));
    } catch {
      if (attempt === pending.current) toast.warning(t('historyOverlay.invalidQuote'));
    }
  }
  const removeSearchSessions = search.removeSessions;
  useEffect(() => {
    // Store tombstones are pruned after a durable metadata refresh. Keep
    // observed removals in this query so that pruning cannot resurrect rows.
    removeSearchSessions(searchResults.filter((hit) => isSessionDeleted(hit.sessionId)).map((hit) => hit.sessionId));
  }, [sessions, searchResults, removeSearchSessions]);

  const protectedSessionIds = deleteProtectedSessionIds;

  const requestDelete = useCallback((session: SessionMetadata) => {
    setPendingDeleteSession({ id: session.id, title: getSessionDisplayText(session) });
  }, []);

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

  const updateSearchSession = search.updateSession;
  const toggleFavorite = useCallback(
    async (session: SessionMetadata) => {
      try {
        const success = await actions.setSessionFavorite(session.id, !session.favorite);
        if (!success) toast.error(t('historyOverlay.favoriteFailed'));
        else if (session.favorite && browseFilter === 'favorite') removeSearchSessions([session.id]);
        else updateSearchSession({ ...session, favorite: !session.favorite });
      } catch (err) {
        console.error('[HistorySearchOverlayContent] Toggle favorite failed:', err);
        toast.error(t('historyOverlay.favoriteFailed'));
      }
    },
    [actions, t, toast, updateSearchSession, browseFilter, removeSearchSessions],
  );

  const handleCopySessionId = useCallback(
    async (session: SessionMetadata) => {
      try {
        await copyPlainText(`SessionID: ${session.id}`);
        toast.success(tLauncher('rightRail.copySessionIdSuccess'));
      } catch (error) {
        console.error('[HistorySearchOverlayContent] Copy session id failed:', error);
        toast.error(tLauncher('rightRail.copyFailed'));
      }
    },
    [tLauncher, toast],
  );

  const openContextMenu = useCallback(
    (event: React.MouseEvent<HTMLDivElement>, session: SessionMetadata, source: 'history' | 'search' = 'history') => {
      event.preventDefault();
      event.stopPropagation();
      setContextMenu({ sessionId: session.id, source, x: event.clientX, y: event.clientY });
    },
    [],
  );
  // Menu position/target is local interaction state; Session metadata belongs
  // to the same live collection as the row the user clicked.
  const menuSession =
    contextMenu?.source === 'search'
      ? searchResults.find((hit) => hit.sessionId === contextMenu.sessionId)?.session
      : sessions.find((candidate) => candidate.id === contextMenu?.sessionId);

  if (contextMenu && (!menuSession || isSessionDeleted(contextMenu.sessionId))) setContextMenu(null);
  const childId = pendingDeleteSession?.id ?? statsSession?.id ?? contextMenu?.sessionId;
  const childLayerOpen = childId !== undefined;
  // Invalidate both delayed opens and quote verification when the user moves
  // on. Resolving the current preview in place must not cancel its own open.
  useLayoutEffect(() => () => {
    pending.current++;
  }, [key, choice?.id, choice?.pos, selected?.session.id, drill, childId]);
  // WebKit can leave focus on the document even when a click changes nothing.
  function recoverFocus() {
    if (document.activeElement === document.body && window.getSelection()?.isCollapsed) {
      searchInputRef.current?.focus({ preventScroll: true });
    }
  }
  const previousChild = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const origin = previousChild.current;
    previousChild.current = childId;
    if (childId || !panel.current) return;
    // A child dialog returns to its row. Changing hits or removing a favorite
    // can unmount the focused control, leaving only the search field stable.
    if (origin && (document.activeElement === document.body || panel.current.contains(document.activeElement))) {
      (historyRowButton(panel.current, origin) ?? searchInputRef.current)?.focus({ preventScroll: true });
    } else recoverFocus();
  }, [childId, choice?.pos, rows]);

  const grouped = !direct && !(full && relevant);
  const filtering = browseFilter !== 'all' || workspaceFilter !== 'all' || selectedUserTag || speaker;
  function clearQuery() {
    setSearchQuery('');
    setComposing(false);
    searchInputRef.current?.focus();
  }
  function reset() {
    setBrowseFilter('all');
    setWorkspaceFilter('all');
    setSpeaker(undefined);
    setSelectedUserTag(null);
  }
  function back() {
    setDrill(false);
    requestAnimationFrame(() => {
      const button = panel.current?.querySelector<HTMLButtonElement>('[data-history-open][aria-pressed=true]');
      (button ?? searchInputRef.current)?.focus({ preventScroll: true });
    });
  }
  function keys(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.defaultPrevented || childLayerOpen || composing || isImeComposingEvent(e)) return;
    const origin = e.target;
    if (!(origin instanceof HTMLElement) || !panel.current?.contains(origin)) return;
    const stop = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (e.key === 'Escape') {
      stop();
      if (narrow && drill) back();
      else if (searchQuery) clearQuery();
      else onClose();
      return;
    }
    if (e.key === 'Tab') {
      const items = Array.from(
        panel.current.querySelectorAll<HTMLElement>('button:enabled,input,select,[tabindex="0"]'),
      ).filter((el) => el.offsetParent !== null);
      if (items.length && origin === items[e.shiftKey ? 0 : items.length - 1]) {
        stop();
        items[e.shiftKey ? items.length - 1 : 0].focus();
      }
      return;
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      stop();
      if (picker) panel.current.querySelector<HTMLButtonElement>('[data-history-quote]')?.click();
      return;
    }
    if (e.altKey && ['ArrowLeft', 'ArrowRight'].includes(e.key)) {
      stop();
      panel.current
        .querySelector<HTMLButtonElement>(e.key === 'ArrowLeft' ? '[data-history-prev]' : '[data-history-next]')
        ?.click();
      return;
    }
    const id = origin.dataset.historyOpen;
    const field = searchInputRef.current;
    if (!id && origin !== field) return;
    const i = id ? rows.findIndex((r) => r.session.id === id) : selected ? rows.indexOf(selected) : -1;
    if (id && (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) {
      stop();
      const b = origin.getBoundingClientRect();
      setContextMenu({ sessionId: id, source: full ? 'search' : 'history', x: b.left + 20, y: b.bottom });
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      stop();
      const n = i + (e.key === 'ArrowDown' ? 1 : -1);
      if (n < 0) {
        field?.focus();
        return;
      }
      if (rows[n]) {
        select(rows[n], true);
        if (!narrow || !drill) focusHistoryRow(panel.current, origin, listRef.current, n, rows[n].session.id);
      }
      return;
    }
    if (e.key === 'Enter' || (id && e.key === ' ')) {
      stop();
      const item = rows[Math.max(i, 0)];
      if (!item) return;
      if (direct && origin === field) {
        void open(item);
        return;
      }
      if (e.key === ' ' || item !== selected || (narrow && !drill)) {
        select(item);
        return;
      }
      void open(item);
    }
  }
  const issue = full ? search.status === 'error' : !!sessionsError;
  const waiting = isSearching || (!full && isSessionsLoading && !rows.length);
  const retry = () => {
    choose(undefined);
    if (full) search.refresh();
    else actions.refreshSessions();
  };
  const help = direct
    ? t('historyOverlay.sessionNotFound')
    : !searchQuery && !filtering
      ? t('historyOverlay.none')
      : t('historyOverlay.noResults');
  const present = (r: Row) => dateInfo(r.hit?.lastActiveAt ?? r.session.lastActiveAt, i18n.language, grouped);
  return (
    <>
      <div
        className="history-root"
        ref={panel}
        data-drill={drill && !!selected}
        role="dialog"
        aria-label={t('historyOverlay.title')}
        aria-modal="true"
        onKeyDown={keys}
        onClick={event => {
          if (event.currentTarget.contains(event.target as Node)) recoverFocus();
        }}
      >
        <header className="history-toolbar">
          <div className="history-controls">
            <div className="flex shrink-0 items-center gap-1">
              {BROWSE_FILTER_OPTIONS.map(({ key: filter, labelKey }) => (
                <button
                  type="button"
                  className="history-filter"
                  key={filter}
                  aria-pressed={browseFilter === filter}
                  onClick={() => setBrowseFilter(filter)}
                >
                  {t(labelKey)}
                </button>
              ))}
            </div>
            <CustomSelect
              options={workspaceOptions}
              value={workspaceFilter}
              onChange={setWorkspaceFilter}
              compact
              triggerIcon={selectedProject && <WorkspaceIcon icon={selectedProject.icon} size={16} />}
              className="max-w-44"
              popoverMinWidth={288}
              renderMenu={(select) => (
                <HistoryWorkspaceMenu projects={orderedProjects} value={workspaceFilter} onSelect={select} />
              )}
            />
            <UserTagFilter tags={userTagSummaries} value={selectedUserTag} onChange={setSelectedUserTag} />
            {full && (
              <CustomSelect
                compact
                popoverMinWidth={152}
                value={speaker ?? 'all'}
                onChange={(v) => setSpeaker(v === 'user' || v === 'assistant' ? v : undefined)}
                ariaLabel={speaker ? undefined : t('historyOverlay.speaker')}
                options={[
                  { value: 'all', label: t('historyOverlay.speaker') },
                  { value: 'user', label: t('historyOverlay.me') },
                  { value: 'assistant', label: t('historyOverlay.ai') },
                ]}
              />
            )}
            {full && (
              <>
                <CustomSelect
                  compact
                  popoverMinWidth={160}
                  value={relevant ? 'relevant' : 'recent'}
                  onChange={(v) => setRelevant(v === 'relevant')}
                  options={['recent', 'relevant'].map((value) => ({ value, label: t('historyOverlay.' + value) }))}
                />
                <span className="history-total" role="status">
                  {search.status === 'ready' && t('historyOverlay.total', { count: search.total })}
                </span>
              </>
            )}
          </div>
          <div className="history-input" data-history-search-bar>
            <SearchIcon className="size-4 shrink-0" />
            <input
              ref={searchInputRef}
              aria-label={t('historyOverlay.searchPlaceholder')}
              placeholder={t('historyOverlay.searchPlaceholder')}
              value={searchQuery}
              onChange={(e) => {
                restoring.current = undefined;
                setSearchQuery(e.target.value);
              }}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={(e) => {
                setComposing(false);
                setSearchQuery(e.currentTarget.value);
              }}
            />
            {searchQuery && (
              <button className="history-clear" aria-label={t('historyOverlay.clear')} onClick={clearQuery}>
                <CloseIcon className="size-4" />
              </button>
            )}
          </div>
          <button type="button" className="history-close" aria-label={t('historyOverlay.exitSearch')} onClick={onClose}>
            <CloseIcon className="size-5" />
          </button>
        </header>
        <div className="history-split">
          <div className="history-list">
            {issue && (
              <div className="history-error" role="alert">
                {t(
                  !full
                    ? 'historyOverlay.metadataFailed'
                    : search.invalid
                      ? 'historyOverlay.invalid'
                      : 'historyOverlay.searchFailed',
                )}{' '}
                <button onClick={retry}>{t('historyOverlay.retry')}</button>
              </div>
            )}
            {full && search.partial && (
              <div role="status" className="history-error">
                {t('historyOverlay.partial')}
              </div>
            )}
            {waiting ? (
              <div className="history-placeholder" aria-busy="true" role="status">
                <LoaderIcon className="size-4 animate-spin" />
                {t(search.status === 'indexing' ? 'historyOverlay.preparingIndex' : 'historyOverlay.searching')}
              </div>
            ) : !rows.length ? (
              !issue && (
                <div className="history-placeholder" role="status">
                  {help}
                  {(filtering || searchQuery) && (
                    <button onClick={filtering ? reset : clearQuery}>
                      {t(filtering ? 'historyOverlay.filtersOff' : 'historyOverlay.showAll')}
                    </button>
                  )}
                </div>
              )
            ) : (
              <Virtuoso
                ref={listRef}
                data={rows}
                key={key}
                initialScrollTop={initialScroll}
                computeItemKey={(_, r) => r.session.id}
                className="flex-1 overscroll-contain"
                increaseViewportBy={250}
                defaultItemHeight={full ? 86 : 66}
                onScroll={(e) => {
                  scrollTop.current = e.currentTarget.scrollTop;
                  if (!searchQuery) remembered.current = { scope, top: scrollTop.current };
                }}
                rangeChanged={(range) => {
                  if (
                    full &&
                    range.endIndex >= rows.length - 9 &&
                    !search.loadingMore &&
                    !search.pageError &&
                    search.hasMore
                  )
                    void search.loadMore();
                }}
                endReached={() => {
                  if (full && search.hasMore && !search.pageError) void search.loadMore();
                }}
                itemContent={(index, r) => {
                  const { session, project } = r;
                  const active = selected === r;
                  const hit = active ? (choice?.resolved ?? r.hit) : r.hit;
                  const title = getFullSessionDisplayText(session);
                  const date = present(r);
                  const group = grouped && (!index || present(rows[index - 1]).group !== date.group);
                  const subtitle = hit?.snippet || description(session, title);
                  const name = workspaceFilter === 'all' ? nameOf(project) : '';
                  const favoriteLabel = t(session.favorite ? 'historyOverlay.unfavorite' : 'historyOverlay.favorite');
                  return (
                    <div className="history-item">
                      {group && <h3>{t('historyOverlay.' + date.group)}</h3>}
                      <div
                        className="history-session-row select-none"
                        data-history-session-row={!full && !direct ? '' : undefined}
                        data-history-search-session-row={full ? '' : undefined}
                        data-history-direct-session-row={direct ? '' : undefined}
                        onMouseDown={(event) => {
                          if (event.button === 2) event.preventDefault();
                        }}
                        data-selected={active}
                        onContextMenu={(e) => openContextMenu(e, session, full ? 'search' : 'history')}
                      >
                        <button
                          type="button"
                          aria-pressed={active}
                          aria-label={title}
                          data-history-open={session.id}
                          onClick={(event) => {
                            // WebKit leaves focus on the scroller after a mouse click.
                            // Keep Enter and arrow navigation on the selected row.
                            event.currentTarget.focus({ preventScroll: true });
                            select(r);
                          }}
                          onDoubleClick={() => void open(r)}
                        >
                          <span className="history-heading">
                            <SearchHighlight
                              text={title}
                              highlights={title === hit?.title ? hit.titleHighlights : []}
                              className="history-title truncate"
                              highlightClassName={HIGHLIGHT}
                            />
                            <span className="history-meta">
                              {name && <span className="truncate" title={name}>{name}</span>}
                              {date.label && <time>{date.label}</time>}
                            </span>
                          </span>
                          {subtitle && (
                            <SearchHighlight
                              className="history-summary"
                              text={subtitle}
                              highlights={hit?.snippetHighlights ?? []}
                              highlightClassName={HIGHLIGHT}
                            />
                          )}
                        </button>
                        <Tip label={favoriteLabel} className="history-favorite">
                          <button
                            type="button"
                            aria-label={favoriteLabel}
                            aria-pressed={!!session.favorite}
                            onClick={() => void toggleFavorite(session)}
                          >
                            <StarIcon className="size-4" fill={session.favorite ? 'currentColor' : 'none'} />
                          </button>
                        </Tip>
                      </div>
                    </div>
                  );
                }}
              />
            )}
            {full && search.loadingMore && (
              <div role="status" className="history-error">
                {t('historyOverlay.loadingMore')}
              </div>
            )}
            {full && search.pageError && (
              <div role="alert" className="history-error">
                {t(search.pageError === 'expired' ? 'historyOverlay.searchExpired' : 'historyOverlay.pageFailed')}
                <button onClick={search.pageError === 'expired' ? retry : () => void search.loadMore()}>
                  {t(search.pageError === 'expired' ? 'historyOverlay.refresh' : 'historyOverlay.retry')}
                </button>
              </div>
            )}
          </div>
          <div className="history-detail">
            {canRead && selected && choice ? (
              <HistoryPreview
                session={selected.session}
                workspace={nameOf(selected.project)}
                key={choice.id + ':' + choice.pos}
                hit={selected.hit}
                delay={choice.delay}
                position={choice.pos}
                expectedMessageId={choice.expectedMessageId}
                picker={isAgentHistorySource(selected.session) ? picker : undefined}
                resolveHit={search.occurrence}
                onResolved={(resolved) =>
                  choose((prev) => (prev && prev.id === resolved.sessionId ? { ...prev, resolved } : prev))
                }
                onQuote={(q) => void quote(q)}
                onNavigate={(pos) => choose({ id: choice.id, pos, delay: 0 })}
                onBack={back}
                onRefresh={retry}
                onMissing={() => {
                  removeSearchSessions([choice.id]);
                  actions.refreshSessions();
                  choose(undefined);
                }}
                onOpen={(ordinary) => void open(selected, ordinary)}
              />
            ) : (
              <NoHistorySelection />
            )}
          </div>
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
      {contextMenu && menuSession && (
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
            if (updated && full) {
              if (choice && selected) {
                restoring.current = {
                  query:searchQuery, filters, tag:selectedUserTag, sessionId:choice.id,
                  messageId:(choice.resolved ?? selected.hit)?.messageId ?? undefined,
                  occurrence:choice.pos, scrollTop:scrollTop.current,
                };
              }
              retry();
            } else if (updated) search.updateSession(updated);
            return updated;
          }}
          onShowStats={() => showStats(menuSession)}
          onDelete={() => requestDelete(menuSession)}
          onSessionMutationStart={actions.beginSessionMetadataMutation}
          onSessionUpdated={(updated, sequence) => {
            const applied = actions.applySessionMetadata(updated, sequence);
            if (applied && selectedUserTag && !sessionHasUserTag(updated.userTags, selectedUserTag))
              removeSearchSessions([updated.id]);
            else if (applied) search.updateSession(updated);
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
