// Tab restore persistence (Issue #232 / PRD 0.2.25).
//
// Persists the list of open chat / Record tabs to localStorage so they can be
// restored after an app restart / update. This module is the PURE core:
// serialize / deserialize / save / load with no React or sidecar coupling,
// so the filtering + dedup + validation invariants are unit-testable in the
// fast pool (see tabPersistence.test.ts).
//
// Design (PRD 0.2.25, codex-reviewed):
//  - Chat tabs need a REAL sessionId; Record tabs need a stable recordId.
//    Launcher tabs, pending sessions, and other views are dropped.
//  - De-duped by owned identity: a Session / Record can only live in one tab.
//  - persist-on-mutation: callers write synchronously on every structural
//    change. We do NOT rely on `beforeunload` (unreliable in Tauri WKWebView;
//    update install exits from the Rust side — see App.handleRestartAndUpdate).
//  - Hydration creates normal live Tab shapes. App owns validation, merge,
//    Session materialization, and rollback.

import { MAX_TABS, type Tab } from '@/types/tab';
import { builtinTabModules } from '@/tab-workspace/builtinComposition';
import {
  hydrateRegisteredTab,
  parseRegisteredTab,
  serializeRegisteredTab,
  type RegisteredPersistenceWire,
  type TabPersistenceProjection,
} from '@/tab-workspace/registry';

export type { PersistedChatTab } from '@/features/chat/tabPersistence';
export type { PersistedRecordTab } from '@/features/record/tabPersistence';

const PERSIST_KEY = 'myagents.openTabs.v1';
const PERSIST_VERSION = 1 as const;

/** Whitelisted persisted shapes. Runtime-only fields (recording snapshots,
 *  seek intents, generation state, sidecar disposition, drafts) never cross
 *  this boundary. */
export type PersistedTab = RegisteredPersistenceWire<typeof builtinTabModules>;

export interface PersistedTabState {
  version: typeof PERSIST_VERSION;
  tabs: PersistedTab[];
  activeTabId: string | null;
}

/**
 * Reduce the live tab list to the persisted shape. Returns null when there is
 * nothing worth persisting (so callers can clear the key instead of writing an
 * empty record).
 *
 * Invariants:
 *  - only restorable chat / Record tabs
 *  - field whitelist (no runtime-only fields leak to disk)
 *  - de-duped by Session / Record identity, first occurrence wins
 *  - live layouts capped at MAX_TABS; pending offers may exceed live capacity
 *  - activeTabId is preserved only if it survives filtering; otherwise falls
 *    back to the first surviving tab
 */
export function serializeTabs(tabs: readonly Tab[], activeTabId: string | null, maxTabs = MAX_TABS): PersistedTabState | null {
  const seenResources = new Set<string>();
  const seenIds = new Set<string>();
  const persisted: PersistedTab[] = [];
  for (const tab of tabs) {
    const projection = serializeRegisteredTab(builtinTabModules, tab);
    if (!projection) continue;
    const entry = projection.value;
    const identity = projection.resourceIdentity;
    // Duplicate ids collide as React keys and owner ids; duplicate resource
    // identities violate the existing single-instance navigation contract.
    if (seenResources.has(identity) || seenIds.has(tab.id)) continue;
    seenResources.add(identity);
    seenIds.add(tab.id);
    persisted.push(entry);
    if (persisted.length >= maxTabs) break;
  }
  if (persisted.length === 0) return null;

  const activeSurvives = activeTabId != null && persisted.some((t) => t.id === activeTabId);
  return {
    version: PERSIST_VERSION,
    tabs: persisted,
    activeTabId: activeSurvives ? activeTabId : persisted[0].id,
  };
}

function normalizePersistedTab(value: unknown): TabPersistenceProjection<PersistedTab> | null {
  return parseRegisteredTab(builtinTabModules, value);
}

/**
 * Parse a raw localStorage string back into a validated PersistedTabState.
 * Returns null on ANY problem (bad JSON, version mismatch, no valid tabs) so
 * the caller cleanly falls back to a fresh launcher tab — never throws.
 *
 * Re-applies dedup + cap defensively in case the stored payload was written by
 * an older/buggy build or hand-edited.
 */
export function deserializeTabs(raw: string | null, maxTabs = MAX_TABS): PersistedTabState | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== PERSIST_VERSION) return null;
  if (!Array.isArray(obj.tabs)) return null;

  const seenResources = new Set<string>();
  const seenIds = new Set<string>();
  const tabs: PersistedTab[] = [];
  for (const candidate of obj.tabs) {
    const projection = normalizePersistedTab(candidate);
    if (!projection) continue;
    const tab = projection.value;
    if (seenResources.has(projection.resourceIdentity) || seenIds.has(tab.id)) continue;
    seenResources.add(projection.resourceIdentity);
    seenIds.add(tab.id);
    tabs.push(tab);
    if (tabs.length >= maxTabs) break;
  }
  if (tabs.length === 0) return null;

  const activeTabId =
    typeof obj.activeTabId === 'string' && tabs.some((t) => t.id === obj.activeTabId) ? obj.activeTabId : tabs[0].id;

  return { version: PERSIST_VERSION, tabs, activeTabId };
}

/** Synchronous persist-on-mutation. Clears the key when there's nothing to
 *  store. Swallows storage errors (quota / private mode) — persistence is
 *  best-effort and must never break the app. */
export function saveOpenTabs(
  tabs: readonly Tab[], activeTabId: string | null,
  pendingRestore: { tabs: readonly Tab[]; activeTabId: string | null } | null = null,
): void {
  try {
    const state = serializeTabs(tabs, activeTabId);
    const pending = pendingRestore && serializeTabs(pendingRestore.tabs, pendingRestore.activeTabId, Infinity);
    if (state === null && !pending) {
      window.localStorage.removeItem(PERSIST_KEY);
    } else {
      window.localStorage.setItem(PERSIST_KEY, JSON.stringify({
        ...(state ?? { version: PERSIST_VERSION, tabs: [], activeTabId: null }),
        ...(pending ? { pendingRestore: pending } : {}),
      }));
    }
  } catch {
    // ignore — localStorage unavailable / quota exceeded
  }
}

/** Read + validate the persisted state. Returns null when nothing restorable
 *  is stored (caller falls back to a fresh launcher tab). */
export function loadPersistedTabs(): PersistedTabState | null {
  try {
    return deserializeTabs(window.localStorage.getItem(PERSIST_KEY));
  } catch {
    return null;
  }
}

/** The unaccepted previous-session offer has a different lifetime from live
 * Tabs. Keep it in the same snapshot until acceptance/dismissal, even while
 * the user works in a fresh Launcher. Older v1 readers ignore this field. */
export function loadPendingRestoredTabs(): ReturnType<typeof buildRestoredTabs> {
  try {
    const raw = window.localStorage.getItem(PERSIST_KEY);
    const pending = raw && deserializeTabs(JSON.stringify(JSON.parse(raw).pendingRestore), Infinity);
    return pending ? hydratePersistedState(pending) : null;
  } catch {
    return null;
  }
}

/** Hydrate a validated snapshot without mounting it. App validates and mounts
 *  survivors after native replacement or explicit restore acceptance. */
export function hydratePersistedState(state: PersistedTabState): {
  tabs: Tab[];
  activeTabId: string | null;
} {
  const tabs = state.tabs.flatMap((tab) => {
    const hydrated = hydrateRegisteredTab<Tab, typeof builtinTabModules>(builtinTabModules, tab);
    return hydrated ? [hydrated] : [];
  });
  return { tabs, activeTabId: state.activeTabId };
}

/** Read + hydrate the localStorage-persisted tabs. Returns null when there's
 *  nothing to restore (caller falls back to a fresh launcher tab). */
export function buildRestoredTabs(): {
  tabs: Tab[];
  activeTabId: string | null;
} | null {
  const state = loadPersistedTabs();
  if (!state) return null;
  return hydratePersistedState(state);
}

/** Keep overflow/retry entries across another restart. Current tabs have
 * priority over duplicate resources in the older offer. The cap applies
 * when opening tabs, never when carrying unaccepted entries forward. */
export function mergeRestoreCandidates(
  live: ReturnType<typeof buildRestoredTabs>,
  pending: ReturnType<typeof buildRestoredTabs>,
): ReturnType<typeof buildRestoredTabs> {
  if (!live) return pending;
  if (!pending) return live;
  const combined = serializeTabs([...live.tabs, ...pending.tabs], live.activeTabId ?? pending.activeTabId, Infinity);
  return combined ? hydratePersistedState(combined) : null;
}

/** Decide whether the durable-handoff snapshot (fsync'd to disk right before an
 *  abrupt update-restart — see tabPersistenceDurable) should override the
 *  synchronous localStorage boot read.
 *
 *  localStorage is written on every structural change AND flushed on a clean
 *  quit, so whenever it yields a restore it is at least as fresh as the durable
 *  handoff — trust it. The durable snapshot only wins when localStorage came up
 *  EMPTY, i.e. its asynchronous WebView disk-flush was lost to the abrupt exit
 *  (the exact failure this backstop exists to fix). Returns the state to adopt,
 *  or null to keep the localStorage result. */
export function pickDurableOverride(
  hadLocalRestore: boolean,
  durable: PersistedTabState | null,
): PersistedTabState | null {
  if (hadLocalRestore) return null;
  if (!durable || durable.tabs.length === 0) return null;
  return durable;
}

export function restoreResourceIdentity(tab: Tab): string | null {
  if (tab.view === 'chat' && tab.sessionId) return `chat:${tab.sessionId}`;
  if (tab.view === 'record' && tab.recordId) return `record:${tab.recordId}`;
  // App may replace a missing persisted Record with the existing Record-list
  // surface at the same tab id. It is a one-restore fallback, not persisted.
  if (tab.view === 'taskcenter' || tab.view === 'records') return tab.view;
  return null;
}

/** Plan how clicking the restore pill (Issue #309) merges the previous tabs
 *  into the currently-open tabs. Replaces a still-pristine lone launcher (the
 *  boot default); otherwise APPENDS candidate tabs — de-duped by Session or
 *  Record identity and capped at MAX_TABS — so it never
 *  disturbs work the user already started.
 *
 *  Crucially the merged list AND the surviving `activeTabId` are computed from
 *  the SAME merge: the active id is the candidate's active tab if it survived
 *  the dedup + cap, else the first restored tab still in the list, else the last
 *  tab. This avoids the "two same-render setState from divergent bases" bug
 *  (App computing setActiveTabId independently of the setTabs reducer would let
 *  the active id point at a tab that got sliced/deduped out → blank content).
 *  Returns null when there is nothing to restore. Pure + unit-tested. */
export function planRestoreTabs(
  prev: readonly Tab[],
  candidate: { tabs: readonly Tab[]; activeTabId: string | null },
  maxTabs: number = MAX_TABS,
): { tabs: Tab[]; activeTabId: string } | null {
  if (candidate.tabs.length === 0) return null;
  const onlyPristineLauncher = prev.length === 1 && prev[0]?.view === 'launcher' && prev[0].replaceOnRestore;
  const base = onlyPristineLauncher ? [] : prev;
  const openResources = new Set(base.map(restoreResourceIdentity).filter(Boolean));
  const openTabIds = new Set(base.map((tab) => tab.id));
  const toAdd = candidate.tabs.filter((tab) => {
    const identity = restoreResourceIdentity(tab);
    if (identity == null || openResources.has(identity) || openTabIds.has(tab.id)) {
      return false;
    }
    openResources.add(identity);
    openTabIds.add(tab.id);
    return true;
  });
  if (toAdd.length === 0) return null; // everything is already open — nothing to bring back

  const tabs = [...base, ...toAdd].slice(0, maxTabs);
  const addedIds = new Set(toAdd.map((t) => t.id));
  // If the cap left no room for ANY restored tab (base already at maxTabs),
  // the restore would be a visual no-op → signal "nothing happened".
  if (!tabs.some((t) => addedIds.has(t.id))) return null;

  const inList = (id: string | null | undefined): id is string => id != null && tabs.some((t) => t.id === id);
  // Active id from the SAME merge: candidate's active if it survived dedup+cap,
  // else the first restored tab still in the list (guaranteed to exist), else
  // the last tab. Never points outside `tabs`.
  const firstRestoredInList = tabs.find((t) => addedIds.has(t.id))!.id;
  const activeTabId = inList(candidate.activeTabId) ? candidate.activeTabId : firstRestoredInList;
  return { tabs, activeTabId };
}
