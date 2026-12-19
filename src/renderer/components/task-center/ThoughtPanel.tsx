// Records tab: fixed composer with an independently scrolling history.

import { useBlockBulkClose } from '@/tab-workspace/bulkClose';
import { navigationDeferred, subscribeNavigationGuard } from '@/utils/closeLayer';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import CustomSelect from '@/components/CustomSelect';
import type { ListTarget } from '@/features/task-center/tabContract';
import { thoughtGet } from '@/api/taskCenter';
import type { VirtuosoHandle } from 'react-virtuoso';
import type { ThoughtInputHandle } from './ThoughtInput';
import { useTranslation } from 'react-i18next';
import { Virtuoso } from 'react-virtuoso';
import {
  thoughtList,
  thoughtMerge,
  thoughtDelete,
  thoughtSetArchived,
  recordDelete,
  recordList,
  recordSetArchived,
  taskCenterAvailable,
} from '@/api/taskCenter';
import { SearchPill } from './SearchPill';
import './ThoughtPanel.css';
import { ThoughtInput, recordInputBlocked } from './ThoughtInput';
import { ThoughtCard, type NoteEdit } from './ThoughtCard';
import { AudioRecordCard } from './AudioRecordCard';
import { ThoughtBulkBar } from './ThoughtBulkBar';
import ConfirmDialog from '@/components/ConfirmDialog';
import { useToast } from '@/components/Toast';
import { useConfig } from '@/hooks/useConfig';
import { listenWithCleanup } from '@/utils/tauriListen';
import { searchRecords, type RecordSearchHit } from '@/api/searchClient';
// `projects` (not `config.agents`) feeds the # picker — see
// useThoughtTagCandidates for the rationale.
import { useThoughtTagCandidates } from '@/hooks/useThoughtTagCandidates';
import type { Thought } from '@/../shared/types/thought';
import type {
  RecordChange,
  RecordSummary,
  RecordingSnapshot,
} from '@/../shared/types/record';

interface Props {
  target?: ListTarget;
  tabId?: string;
  onTargetConsumed?: (tabId: string, generation: number) => void;
  onDispatchThought?: (t: Thought) => void;
  onDiscussThought?: (t: Thought, workspaceId: string) => void;
  onDiscussAudioRecord?: (
    record: RecordSummary,
    workspaceId: string,
  ) => void;
  /**
   * When `true`, the panel re-fetches from disk. Parent should bump this on tab
   * activation so a thought created elsewhere (e.g. Launcher 想法 mode) appears
   * without requiring manual reload.
   */
  refreshKey?: unknown;
  /**
   * When `true`, the ThoughtInput auto-focuses its textarea. Parent (TaskCenter)
   * threads `isActive` through this so returning to the tab drops the caret
   * into the input box without a second click (v0.1.69 UX round).
   */
  autoFocusInput?: boolean;
  onOpenRecord?: (
    recordId: string,
    mediaMs?: number,
    activeRecording?: boolean,
  ) => void;
  activeRecordingSnapshot?: RecordingSnapshot | null;
  onStartRecording?: () => void | Promise<void>;
  recordingBusy?: boolean;
}

export function ThoughtPanel({
  onDispatchThought, target, tabId, onTargetConsumed,
  onDiscussThought,
  onDiscussAudioRecord,
  refreshKey,
  autoFocusInput = false,
  onOpenRecord,
  activeRecordingSnapshot,
  onStartRecording,
  recordingBusy = false,
}: Props) {
  // Rows unmount when scrolling or revealing a source in another archive
  // scope. Only this records tab owns unsaved edits, keyed by stable id.
  const [edits, setEdits] = useState(() => new Map<string, NoteEdit>());
  useBlockBulkClose(edits.size > 0);
  const changeEdit = useCallback((id: string, edit?: NoteEdit) => {
    setEdits(previous => {
      const next = new Map(previous);
      if (edit) next.set(id, edit);
      else next.delete(id);
      return next;
    });
  }, []);
  const [thoughts, setThoughts] = useState<Thought[]>([]);
  const [audioRecords, setAudioRecords] = useState<RecordSummary[]>([]);
  const [kindFilter, setKindFilter] = useState<'all' | 'text' | 'audio'>('all');
  const [query, setQuery] = useState('');
  const [recordSearchHits, setRecordSearchHits] = useState<Map<
    string,
    RecordSearchHit
  > | null>(null);
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const reloadRequestRef = useRef(0);
  const thoughtScopeRef = useRef<'active' | 'archived' | null>(null);
  const audioScopeRef = useRef<'active' | 'archived' | null>(null);
  // v0.2.16: archive view filter. Default 'active' — archived thoughts
  // are soft-hidden from the panel until the user flips this toggle.
  const [viewMode, setViewMode] = useState<'active' | 'archived'>('active');
  const input = useRef<ThoughtInputHandle>(null);
  const list = useRef<VirtuosoHandle>(null);
  const [notice, setNotice] = useState<Thought | null>(null);
  const [revealId, setRevealId] = useState<string>();
  const [limitedSearch, setLimitedSearch] = useState(false);
  const [transcriptRevision, setTranscriptRevision] = useState(0);
  const audioQuery = kindFilter === 'text' || refreshKey === '0' ? '' : query.trim();
  const searching = !!audioQuery && !recordSearchHits && !limitedSearch;
  const reveal = useCallback((note: Thought) => {
    setActiveTag(null);
    setQuery('');
    setKindFilter('all');
    setSelectMode(false);
    setSelectedIds(new Set());
    setViewMode(note.archived ? 'archived' : 'active');
    setNotice(null);
    setRevealId(note.id);
  }, []);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Multi-select mode (PRD 0.2.4 §需求 2). `selectMode` flips the entire
  // panel into a bulk-action surface; `selectedIds` holds the membership
  // set. Both reset when the user changes the active tag / query so a
  // selected row that filters out doesn't become a phantom selection.
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [audioDeleteTarget, setAudioDeleteTarget] =
    useState<RecordSummary | null>(null);
  const toast = useToast();
  const { t } = useTranslation('task');

  const reload = useCallback(async () => {
    const request = reloadRequestRef.current + 1;
    reloadRequestRef.current = request;
    // Partial failures may preserve useful rows only within the same scope.
    // Carrying active rows into the archived view (or vice versa) is a false
    // product state, so clear only the side whose successful scope differs.
    if (thoughtScopeRef.current !== viewMode) setThoughts([]);
    if (audioScopeRef.current !== viewMode) setAudioRecords([]);
    if (thoughtScopeRef.current !== viewMode && audioScopeRef.current !== viewMode) setLoading(true);
    const [listResult, audioResult] = await Promise.allSettled([
      thoughtList({ archived: viewMode }),
      recordList({ kind: 'audio', archived: viewMode }),
    ]);
    if (reloadRequestRef.current !== request) return;
    const list = listResult.status === 'fulfilled' ? listResult.value : null;
    const audio = audioResult.status === 'fulfilled' ? audioResult.value : null;
    if (list) {
      thoughtScopeRef.current = viewMode;
      setThoughts(list);
    }
    if (audio) {
      audioScopeRef.current = viewMode;
      setAudioRecords(audio);
    }
    setLoadError(!list || !audio);
    if (list && audio) {
      // Drop any phantom ids from the current selection — a thought that
      // was selected before reload but no longer exists (e.g. deleted in
      // another window, or merged elsewhere) shouldn't keep counting
      // toward the bulk-action header. handleCardChanged covers in-panel
      // deletes; this catches external mutations.
      setSelectedIds((prev) => {
        if (prev.size === 0) return prev;
        const valid = new Set([
          ...list.map((t) => t.id),
          ...audio.map((record) => record.id),
        ]);
        let changed = false;
        const next = new Set<string>();
        for (const id of prev) {
          if (valid.has(id)) next.add(id);
          else changed = true;
        }
        return changed ? next : prev;
      });
    }
    if (listResult.status === 'rejected') {
      console.error(
        '[ThoughtPanel] text Record load failed',
        listResult.reason,
      );
    }
    if (audioResult.status === 'rejected') {
      console.error(
        '[ThoughtPanel] audio Record load failed',
        audioResult.reason,
      );
    }
    setLoading(false);
  }, [viewMode]);

  useEffect(() => {
    if (refreshKey !== '0') void reload();
  }, [reload, refreshKey]);

  const covered = useSyncExternalStore(subscribeNavigationGuard, navigationDeferred);
  useEffect(() => {
    if (!target || refreshKey === '0' || covered || navigationDeferred()) return;
    let live = true;
    void thoughtGet(target.id).then(note => {
      if (!live) return;
      if (note) { reveal(note); void reload(); }
      else toast.info(t('records.sourceMissing'));
    }).catch(() => {
      if (live) toast.error(t('records.listLoadFailed'));
    }).finally(() => {
      if (live) onTargetConsumed?.(tabId ?? '', target.generation);
    });
    return () => { live = false; };
  }, [covered, refreshKey, target, tabId, onTargetConsumed, reveal, reload, t, toast]);

  useEffect(() => {
    if (refreshKey === '0') return;
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !(event.metaKey || event.ctrlKey) || isImeComposingEvent(event)) return;
      if (recordInputBlocked() || (event.target instanceof Element && event.target.closest('input, textarea, [contenteditable="true"]'))) return;
      const key = event.key.toLowerCase();
      if (key !== 'f' && key !== '/') return;
      event.preventDefault();
      if (key === 'f') searchInputRef.current?.focus();
      else input.current?.focus();
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [refreshKey]);

  useEffect(() => {
    setLimitedSearch(false);
    const needle = audioQuery;
    if (!needle) {
      setRecordSearchHits(null);
      return;
    }
    let cancelled = false;
    setRecordSearchHits(null);
    void searchRecords(needle, 200)
      .then((result) => {
        if (cancelled) return;
        const hits = new Map<string, RecordSearchHit>();
        for (const hit of result.hits) {
          if (!hits.has(hit.recordId)) hits.set(hit.recordId, hit);
        }
        setRecordSearchHits(hits);
      })
      .catch((error) => {
        console.warn(
          '[ThoughtPanel] Record search unavailable; using metadata fallback',
          error,
        );
        if (!cancelled) { setLimitedSearch(true); setRecordSearchHits(null); }
      });
    return () => {
      cancelled = true;
    };
  }, [audioQuery, transcriptRevision, refreshKey]);

  // When a task transitions (including creation → convertedTaskIds backlink on
  // its source thought), refetch so "已派生 N 个任务" count stays live.
  useEffect(() => {
    if (!taskCenterAvailable()) return;
    const ac = new AbortController();
    void listenWithCleanup(
      'task:status-changed',
      () => {
        void reload();
      },
      ac.signal,
    );
    return () => ac.abort();
  }, [reload]);

  useEffect(() => {
    if (!taskCenterAvailable()) return;
    const ac = new AbortController();
    void listenWithCleanup<RecordChange>(
      'record:changed',
      ({ payload }) => {
        if (payload.kind === 'transcript') {
          if (audioQuery) setTranscriptRevision(value => value + 1);
          return;
        }
        void reload();
      },
      ac.signal,
    );
    return () => ac.abort();
  }, [reload, audioQuery]);

  const handleCardChanged = useCallback(
    (prevId: string, next: Thought | null) => {
      if (next === null) {
        setThoughts((prev) => prev.filter((x) => x.id !== prevId));
        setSelectedIds((s) => {
          if (!s.has(prevId)) return s;
          const ns = new Set(s);
          ns.delete(prevId);
          return ns;
        });
        return;
      }
      // If the card's new archived state no longer matches the panel's
      // view mode (e.g. user just archived a card while looking at
      // active list), drop it from the current view rather than leaving
      // a stale row behind. Search / merge / unrelated edits don't trip
      // this — only archive/unarchive does.
      const fitsView =
        viewMode === 'archived'
          ? next.archived === true
          : next.archived !== true;
      if (!fitsView) {
        setThoughts((prev) => prev.filter((x) => x.id !== prevId));
        setSelectedIds((s) => {
          if (!s.has(prevId)) return s;
          const ns = new Set(s);
          ns.delete(prevId);
          return ns;
        });
        return;
      }
      setThoughts((prev) => prev.map((x) => (x.id === prevId ? next : x)));
    },
    [viewMode],
  );

  const enterSelectMode = useCallback((seedId?: string) => {
    setSelectMode(true);
    if (seedId) setSelectedIds(new Set([seedId]));
    else setSelectedIds(new Set());
  }, []);

  const exitSelectMode = useCallback(() => {
    setSelectMode(false);
    setSelectedIds(new Set());
  }, []);

  const toggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // Esc key exits select mode (matches the panel's other "close current
  // mode" affordances). Listener only attaches while in select mode so
  // we don't compete with other Escape consumers (e.g. open dialogs).
  useEffect(() => {
    if (!selectMode || refreshKey === '0') return;
    const handler = (e: KeyboardEvent) => {
      if (isImeComposingEvent(e)) return;
      if (e.key === 'Escape' && !e.defaultPrevented && !confirmDeleteOpen && !recordInputBlocked()) {
        e.preventDefault();
        e.stopImmediatePropagation();
        exitSelectMode();
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [selectMode, refreshKey, confirmDeleteOpen, exitSelectMode]);

  // Resetting selection on filter change avoids "I selected 5 thoughts
  // then switched to #维护 and now my action bar says '5 selected' but
  // I only see 2 cards" — a confusing state that's hard to recover from.
  // The ref guards against firing on the initial render after entering
  // select mode (which would wipe the seed thought passed by the ⋯ menu).
  const filterSnapshotRef = useRef({
    tag: activeTag,
    q: query,
    kind: kindFilter,
  });
  useEffect(() => {
    if (!selectMode) {
      filterSnapshotRef.current = {
        tag: activeTag,
        q: query,
        kind: kindFilter,
      };
      return;
    }
    const prev = filterSnapshotRef.current;
    if (
      prev.tag !== activeTag ||
      prev.q !== query ||
      prev.kind !== kindFilter
    ) {
      filterSnapshotRef.current = {
        tag: activeTag,
        q: query,
        kind: kindFilter,
      };
      setSelectedIds(new Set());
    }
  }, [activeTag, kindFilter, query, selectMode]);

  // History-only tag list — drives the search-box tag cloud below, which is
  // an inventory of tags the user has *actually used*. Including agent names
  // here would make the cloud show phantom tags that filter nothing.
  const allTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of thoughts) {
      for (const tag of t.tags) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    for (const record of audioRecords) {
      for (const tag of record.tags) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
  }, [audioRecords, thoughts]);

  // Picker candidates — history tags + user-visible workspace names
  // (sanitized to pass the Rust `#` parser). Workspace names surface as
  // default options even when no thought has used them yet, so a brand-
  // new workspace is discoverable the first time the user presses `#`.
  // Uses `projects` (what the Launcher actually shows) rather than
  // `config.agents` so the candidate list matches the visible workspace
  // inventory 1:1 — including plain workspaces not yet upgraded to
  // Agents, and excluding internal workspaces like `~/.myagents`.
  const { projects } = useConfig();
  const tagCandidates = useThoughtTagCandidates(thoughts, projects);

  const matchesNote = useCallback((note: Thought) =>
    (!activeTag || note.tags.includes(activeTag)) &&
    note.content.toLowerCase().includes(query.trim().toLowerCase()), [query, activeTag]);
  const filtered = useMemo(() => thoughts.filter(matchesNote), [thoughts, matchesNote]);

  // Create and merge can resolve after the user has changed the visible scope.
  const onSavedNote = useRef<(note: Thought, removed?: string[]) => void>(() => {});
  useLayoutEffect(() => {
    onSavedNote.current = (note, removed = []) => {
      const inScope = !!note.archived === (viewMode === 'archived');
      setThoughts(prev => {
        const remaining = prev.filter(row => row.id !== note.id && !removed.includes(row.id));
        return inScope ? [note, ...remaining] : remaining;
      });
      const visible = inScope && kindFilter !== 'audio' && matchesNote(note);
      setNotice(visible ? null : note);
      setRevealId(visible ? note.id : undefined);
    };
  }, [viewMode, kindFilter, matchesNote]);

  const filteredAudio = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return audioRecords.filter((record) => {
      if (activeTag && !record.tags.some((tag) => tag === activeTag))
        return false;
      if (
        needle &&
        !recordSearchHits?.has(record.id) &&
        !record.title.toLowerCase().includes(needle) &&
        !record.tags.some((tag) => tag.toLowerCase().includes(needle))
      )
        return false;
      return true;
    });
  }, [activeTag, audioRecords, query, recordSearchHits]);

  const visibleItems = useMemo(() => {
    const textItems =
      kindFilter === 'audio'
        ? []
        : filtered.map((thought) => ({
            kind: 'text' as const,
            updatedAt: thought.updatedAt,
            thought,
          }));
    const audioItems =
      kindFilter === 'text'
        ? []
        : filteredAudio.map((record) => ({
            kind: 'audio' as const,
            updatedAt: record.updatedAt,
            record,
          }));
    return [...textItems, ...audioItems].sort(
      (left, right) =>
        right.updatedAt - left.updatedAt ||
        (right.kind === 'audio'
          ? right.record.id
          : right.thought.id
        ).localeCompare(
          left.kind === 'audio' ? left.record.id : left.thought.id,
        ),
    );
  }, [filtered, filteredAudio, kindFilter]);

  useEffect(() => {
    if (!revealId || loading || refreshKey === '0') return;
    const index = visibleItems.findIndex(item => item.kind === 'text' && item.thought.id === revealId);
    if (index < 0) return;
    const frame = requestAnimationFrame(() => {
      list.current?.scrollToIndex({ index, align: 'start' });
      setRevealId(undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, [visibleItems, revealId, loading, refreshKey]);

  const audioIdSet = useMemo(
    () => new Set(audioRecords.map((record) => record.id)),
    [audioRecords],
  );
  const selectionContainsAudio = useMemo(
    () => Array.from(selectedIds).some((id) => audioIdSet.has(id)),
    [audioIdSet, selectedIds],
  );

  const clearSearch = useCallback(() => {
    setQuery('');
    searchInputRef.current?.blur();
  }, []);

  const handleMerge = useCallback(async () => {
    if (bulkBusy) return;
    if (selectionContainsAudio) {
      toast.error(t('thoughts.mergeAudioUnsupported'));
      return;
    }
    // Walk the filtered list in display order and pick out selected ids.
    // This makes "merge follows top-to-bottom display order" robust to
    // tag filters and search queries — what the user sees is what gets
    // merged.
    const orderedIds = filtered
      .filter((t) => selectedIds.has(t.id))
      .map((t) => t.id);
    if (orderedIds.length < 2) {
      toast.error(t('thoughts.selectAtLeastTwo'));
      return;
    }
    setBulkBusy(true);
    try {
      const result = await thoughtMerge(orderedIds);
      const { merged, failedSourceDeletes } = result;
      // Drop only the sources that backend successfully removed; surface
      // the rest so the panel still shows them and the user can retry.
      const failedIds = new Set(failedSourceDeletes.map((f) => f.id));
      const successfullyDeletedIds = orderedIds.filter(
        (id) => !failedIds.has(id),
      );
      onSavedNote.current(merged, successfullyDeletedIds);
      setSelectedIds(new Set());
      setSelectMode(false);
      if (failedSourceDeletes.length === 0) {
        toast.success(t('thoughts.merged', { count: orderedIds.length }));
      } else {
        toast.error(
          t('thoughts.mergePartial', { count: failedSourceDeletes.length }),
        );
      }
    } catch (e) {
      // Pre-flight or atomic-create failure — no source touched, no merge.
      toast.error(
        t('thoughts.mergeFailed', {
          message: e instanceof Error ? e.message : String(e),
        }),
      );
    } finally {
      setBulkBusy(false);
    }
  }, [bulkBusy, selectedIds, toast, filtered, selectionContainsAudio, t]);

  // Bulk archive / unarchive — flips every selected thought to the
  // opposite of the current view mode (active view → archive; archived
  // view → unarchive). Like handleBulkDelete, runs in parallel; we collect
  // failures so a single bad write doesn't strand the rest. v0.2.16.
  const handleBulkArchive = useCallback(async () => {
    if (bulkBusy) return;
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    const targetArchived = viewMode !== 'archived';
    setBulkBusy(true);
    try {
      const results = await Promise.allSettled(
        ids.map((id) =>
          audioIdSet.has(id)
            ? recordSetArchived(id, targetArchived)
            : thoughtSetArchived(id, targetArchived),
        ),
      );
      let failures = 0;
      const succeeded: string[] = [];
      results.forEach((r, i) => {
        if (r.status === 'fulfilled') succeeded.push(ids[i]);
        else failures += 1;
      });
      // Drop succeeded rows from the current view — they now belong to
      // the opposite view mode.
      if (succeeded.length > 0) {
        setThoughts((prev) => prev.filter((t) => !succeeded.includes(t.id)));
        setAudioRecords((prev) =>
          prev.filter((record) => !succeeded.includes(record.id)),
        );
      }
      setSelectedIds(new Set());
      setSelectMode(false);
      if (failures === 0) {
        toast.success(
          t(
            targetArchived
              ? 'thoughts.archiveSuccess'
              : 'thoughts.unarchiveSuccess',
            { count: succeeded.length },
          ),
        );
      } else if (succeeded.length === 0) {
        toast.error(
          t(
            targetArchived
              ? 'thoughts.archiveFailed'
              : 'thoughts.unarchiveFailed',
          ),
        );
      } else {
        toast.error(
          t(
            targetArchived
              ? 'thoughts.archivePartial'
              : 'thoughts.unarchivePartial',
            { successCount: succeeded.length, failCount: failures },
          ),
        );
      }
    } finally {
      setBulkBusy(false);
    }
  }, [audioIdSet, bulkBusy, selectedIds, viewMode, toast, t]);

  const handleBulkDelete = useCallback(async () => {
    if (bulkBusy) return;
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    setBulkBusy(true);
    try {
      let failures = 0;
      // Run deletes in parallel — thought.delete is idempotent and
      // independent across ids; serial would just be slower with no
      // additional safety.
      const results = await Promise.allSettled(
        ids.map((id) =>
          audioIdSet.has(id) ? recordDelete(id) : thoughtDelete(id),
        ),
      );
      for (const r of results) if (r.status === 'rejected') failures += 1;
      const succeeded = ids.filter((_, i) => results[i].status === 'fulfilled');
      if (succeeded.length > 0) {
        setThoughts((prev) => prev.filter((t) => !succeeded.includes(t.id)));
        setAudioRecords((prev) =>
          prev.filter((record) => !succeeded.includes(record.id)),
        );
      }
      setConfirmDeleteOpen(false);
      setSelectedIds(new Set());
      setSelectMode(false);
      if (failures === 0) {
        toast.success(t('thoughts.deleteSuccess', { count: succeeded.length }));
      } else if (succeeded.length === 0) {
        toast.error(t('thoughts.deleteFailed'));
      } else {
        toast.error(
          t('thoughts.deletePartial', {
            successCount: succeeded.length,
            failCount: failures,
          }),
        );
      }
    } finally {
      setBulkBusy(false);
    }
  }, [audioIdSet, bulkBusy, selectedIds, toast, t]);

  const handleAudioArchive = useCallback(
    async (id: string, archived: boolean) => {
      try {
        await recordSetArchived(id, archived);
        setAudioRecords((current) =>
          current.filter((record) => record.id !== id),
        );
        toast.success(
          t(archived ? 'records.archiveSuccess' : 'records.unarchiveSuccess'),
        );
      } catch (error) {
        toast.error(
          t('records.mutationFailed', {
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    },
    [t, toast],
  );

  const handleAudioDelete = useCallback(async () => {
    const target = audioDeleteTarget;
    if (!target) return;
    try {
      await recordDelete(target.id);
      setAudioRecords((current) =>
        current.filter((record) => record.id !== target.id),
      );
      setAudioDeleteTarget(null);
      toast.success(t('records.deleteSuccess'));
    } catch (error) {
      toast.error(
        t('records.mutationFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }, [audioDeleteTarget, t, toast]);

  return (
    <div className="record-panel @container relative flex h-full w-full min-w-0 max-w-full flex-col">
      <div className="mb-4 flex shrink-0 flex-wrap items-center gap-2">
        <CustomSelect size="toolbar" popoverClassName="record-menu" popoverMinWidth={152}
          value={viewMode === 'archived' ? 'archived' : kindFilter}
          options={(['all','text','audio','archived'] as const).map(value => ({ value, label: t(`records.scope.${value}`) }))}
          onChange={value => {
            setViewMode(value === 'archived' ? 'archived' : 'active');
            setKindFilter(value === 'text' || value === 'audio' ? value : 'all');
            exitSelectMode();
          }}
          className="record-scope mr-auto shrink-0" />
        <div className="flex min-w-0 flex-1 justify-end @max-[420px]:order-last @max-[420px]:basis-full">
          <SearchPill className="record-field record-search border" inputRef={searchInputRef} value={query} onChange={setQuery} onClear={clearSearch}
            collapsedPx={168} expandedPx={264} placeholder={t('records.searchPlaceholder')} />
        </div>
        {(allTags.length > 0 || activeTag) && <CustomSelect size="toolbar" className="record-tags w-32"
          popoverClassName="record-menu" popoverMinWidth={176} value={activeTag ?? ''}
          options={[{ value: '', label: t('records.tagFilter') },
            ...[...new Set([...(activeTag ? [activeTag] : []), ...allTags.map(([tag]) => tag)])].map(tag => ({ value: tag, label: '#' + tag }))]}
          onChange={tag => setActiveTag(tag || null)} />}
      </div>
      <div className="mb-2 shrink-0">
        <ThoughtInput
          ref={input}
          onCreated={note => onSavedNote.current(note)}
          existingTags={tagCandidates}
          placeholder={t('records.inputHint')}
          autoFocus={autoFocusInput}
          minLines={3}
          recordingActive={!!activeRecordingSnapshot}
          onStartRecording={activeRecordingSnapshot ? () => onOpenRecord?.(activeRecordingSnapshot.recordId, undefined, true) : onStartRecording}
          recordingBusy={recordingBusy}
        />
      </div>

      {notice && <div role="status" className="mb-2 flex items-center justify-between rounded-lg bg-[var(--paper-inset)] px-3 py-2 text-xs">{t('records.savedNote')}
        <button className="text-[var(--accent)]" onClick={() => reveal(notice)}>{t('records.reveal')}</button>
      </div>}
      {limitedSearch && kindFilter !== 'text' && <p role="status" className="mb-2 text-xs text-[var(--ink-muted)]">{t('records.limitedSearch')}</p>}
      {/* Leave room inside the scroll clip for card shadows and focus rings. */}
      <div className="-mx-2 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {loadError && (
          <div
            role="alert"
            className="mx-4 mt-3 flex shrink-0 items-center justify-between gap-3 rounded-[var(--radius-md)] bg-[var(--warning-bg)] px-3 py-2 text-xs text-[var(--ink-secondary)]"
          >
            <span>{t('records.listLoadFailed')}</span>
            <button
              type="button"
              onClick={() => void reload()}
              className="shrink-0 font-semibold text-[var(--accent-warm)] hover:underline"
            >
              {t('records.retryLoad')}
            </button>
          </div>
        )}
        {loading || (searching && !visibleItems.length) ? (
          <div className="py-8 text-center text-sm text-[var(--ink-muted)]">
            {t('common.loading')}
          </div>
        ) : visibleItems.length === 0 ? loadError ? null : (
          <div className="py-12 text-center text-sm text-[var(--ink-muted)]">
            {thoughts.length + audioRecords.length === 0
              ? viewMode === 'archived'
                ? t('records.emptyArchived')
                : t('records.emptyActive')
              : t('records.emptySearch')}
          </div>
        ) : (
          <Virtuoso ref={list}
            data={visibleItems}
            computeItemKey={(_index, item) =>
              item.kind === 'text' ? item.thought.id : item.record.id
            }
            increaseViewportBy={300}
            className="box-border min-h-0 w-full max-w-full flex-1 overflow-x-hidden"
            itemContent={(_index, item) => (
              <div className="box-border w-full min-w-0 max-w-full px-2 pt-1 pb-[7px]">
                {item.kind === 'text' ? (
                  <ThoughtCard
                    thought={item.thought}
                    edit={edits.get(item.thought.id)}
                    onEditChange={next => changeEdit(item.thought.id, next)}
                    onChanged={(next) =>
                      handleCardChanged(item.thought.id, next)
                    }
                    onDispatch={selectMode ? undefined : onDispatchThought}
                    onDiscuss={selectMode ? undefined : onDiscussThought}
                    onTagClick={setActiveTag}
                    searchQuery={query}
                    selectMode={selectMode}
                    selected={selectedIds.has(item.thought.id)}
                    onToggleSelect={() => toggleSelect(item.thought.id)}
                    onEnterSelectMode={() => enterSelectMode(item.thought.id)}
                  />
                ) : (
                  <AudioRecordCard
                    record={item.record}
                    onTagClick={setActiveTag}
                    onOpen={(id, mediaMs, activeRecording) =>
                      onOpenRecord?.(id, mediaMs, activeRecording)
                    }
                    onArchive={handleAudioArchive}
                    onDelete={() => setAudioDeleteTarget(item.record)}
                    onDiscuss={
                      selectMode ||
                      !['ready', 'interrupted'].includes(
                        item.record.audio?.captureStatus ?? '',
                      ) ||
                      (item.record.audio?.sizeBytes ?? 0) <= 0
                        ? undefined
                        : onDiscussAudioRecord
                    }
                    selectMode={selectMode}
                    selected={selectedIds.has(item.record.id)}
                    onToggleSelect={() => toggleSelect(item.record.id)}
                    onEnterSelectMode={() => enterSelectMode(item.record.id)}
                    searchHit={recordSearchHits?.get(item.record.id)}
                    activeRecordingSnapshot={activeRecordingSnapshot}
                  />
                )}
              </div>
            )}
          />
        )}
      </div>

      {/* Floating multi-select bar — bottom-of-screen pill. Only mounted in
          select mode so it doesn't accidentally swallow clicks the rest of
          the time. */}
      {selectMode && (
        <ThoughtBulkBar
          count={selectedIds.size}
          onMerge={() => void handleMerge()}
          onArchive={() => void handleBulkArchive()}
          onDelete={() => setConfirmDeleteOpen(true)}
          onCancel={exitSelectMode}
          viewMode={viewMode}
          busy={bulkBusy}
          mergeDisabledReason={
            selectionContainsAudio
              ? t('thoughts.mergeAudioUnsupported')
              : undefined
          }
        />
      )}

      {/* Delete confirmation — merge does NOT need confirmation per PRD,
          but bulk delete does. */}
      {confirmDeleteOpen && (
        <ConfirmDialog
          title={t('thoughts.deleteConfirmTitle')}
          message={t(
            selectionContainsAudio
              ? 'thoughts.deleteAudioConfirmMessage'
              : 'thoughts.deleteConfirmMessage',
            { count: selectedIds.size },
          )}
          confirmText={t('common.delete')}
          cancelText={t('common.cancel')}
          confirmVariant="danger"
          loading={bulkBusy}
          onConfirm={() => void handleBulkDelete()}
          onCancel={() => setConfirmDeleteOpen(false)}
        />
      )}
      {audioDeleteTarget && (
        <ConfirmDialog
          title={t('records.deleteConfirmTitle')}
          message={t('records.deleteConfirmMessage')}
          confirmText={t('common.delete')}
          cancelText={t('common.cancel')}
          confirmVariant="danger"
          onConfirm={() => void handleAudioDelete()}
          onCancel={() => setAudioDeleteTarget(null)}
        />
      )}
    </div>
  );
}

export default ThoughtPanel;
