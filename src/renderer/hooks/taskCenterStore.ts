/**
 * Single app-level store for Task Center data (P2).
 *
 * Task-center data (sessions / cronTasks / backgroundSessions /
 * agentStatuses / agents) is app-GLOBAL — none of it is tab-scoped. Previously
 * `useTaskCenterData` owned it PER Launcher mount (its own state + a 6-way
 * Promise.all fan-out + its own Tauri listeners), and C-2 bolted a module-level
 * SWR cache on top to make re-mounts instant. That cache was a band-aid for the
 * real mismatch: global data with a per-instance owner.
 *
 * This store gives that data ONE owner: a single fetch lifecycle, listeners
 * registered ONCE (ref-counted by live subscribers), always-warm state, and
 * `computeSessionTagsMap`/`computeCronBotInfoMap` computed once for everyone.
 * `useTaskCenterData` becomes a thin `useSyncExternalStore` subscriber, so a new
 * Launcher tab subscribes to already-warm data — instant, zero fetch, no
 * spinner — which supersedes and removes `taskCenterCache.ts`.
 *
 * The app-global sidebar is a passive projection over this same authority. It
 * demand-loads only expanded workspace Session slices and keeps one lightweight
 * listener for authoritative Session projection changes, without starting Task
 * polling/listeners. Full Task Center/search reads take over through the same
 * generation fence, then hand current workspace demand back on teardown.
 *
 * Carried-over invariants from C-2:
 *  - tombstones: a deleted session must not resurrect (cross-instance) if a
 *    revalidate transiently re-returns it;
 *  - degraded fetch: a PARTIAL fetch failure must NOT blank a good slice — the
 *    prior value is preserved (better than the old per-instance behaviour).
 *
 * Scope: DISPLAY data only. The Launcher's MCP / provider / agent-config load
 * (first-message correctness) stays in Launcher, eager, and never flows here.
 */

import { apiPostJson } from '@/api/apiFetch';
import {
    deleteSession as deleteSessionApi,
    getSessions,
    updateSession as updateSessionApi,
    type SessionMetadata,
} from '@/api/sessionClient';
import { getAllCronTasks, getBackgroundSessions } from '@/api/cronTaskClient';
import { getUserSchedulerLifecycleSnapshot } from '@/api/tauriClient';
import { loadAppConfig } from '@/config/configService';
import { i18n } from '@/i18n';
import { isTauriEnvironment } from '@/utils/browserMock';
import { listenWithCleanup } from '@/utils/tauriListen';
import { extractPlatformDisplay } from '@/utils/taskCenterUtils';
import { perfMark } from '@/utils/perfMark';
import { RENDERER_PERF_PHASE } from '../../shared/perfTrace';
import { CUSTOM_EVENTS } from '../../shared/constants';
import { isProjectActiveForUser, type Project } from '../../shared/config-types';
import { isManagedScheduledJob } from '../../shared/managedScheduledJob';
import { indexUniqueProjectIdsByWorkspacePath, normalizeWorkspacePathIdentity } from '../../shared/workspacePath';
import { shareEqualJson } from '../../shared/shareEqualJson';
import type { CronTask } from '@/types/cronTask';

function taskText(key: string, options?: Record<string, unknown>): string {
    return String(i18n.t(`task:${key}`, options));
}
import type { AgentConfig } from '../../shared/types/agent';
import type { AgentStatusMap } from '@/hooks/useAgentStatuses';

// ===== Public types (re-exported by useTaskCenterData for back-compat) =====

export type SessionTag =
    | { type: 'im'; platform: string; bindingCount?: number }
    | { type: 'cron' }
    | { type: 'background' }
    | { type: 'floatingBall' };

export interface TaskCenterData {
    sessions: SessionMetadata[];
    /** Persisted ownership for open Chats, independent of the visible history slices. */
    openSessionProjects: ReadonlyMap<string, string | null>;
    cronTasks: CronTask[];
    deleteProtectedSessionIds: ReadonlySet<string>;
    sessionTagsMap: Map<string, SessionTag[]>;
    cronBotInfoMap: Map<string, { name: string; platform: string }>;
    isLoading: boolean;
    isSessionsLoading: boolean;
    error: string | null;
    /** Failure of the authoritative global Session metadata projection. */
    sessionsError: string | null;
    workspaceSessionStates: ReadonlyMap<string, WorkspaceSessionLoadState>;
    refresh: (scope?: TaskCenterRefreshScope, options?: TaskCenterRefreshOptions) => void;
    actions: TaskCenterActions;
}

export interface WorkspaceSessionLoadState {
    isLoading: boolean;
    error: string | null;
}

export type TaskCenterRefreshScope = 'all' | 'sessions' | 'cronTasks' | 'backgroundSessions' | 'agentStatuses';

export interface TaskCenterRefreshOptions {
    force?: boolean;
    minIntervalMs?: number;
    reason?: string;
    silent?: boolean;
}

export interface TaskCenterActions {
    deleteSession: (
        sessionId: string,
        releasableTabIds?: readonly string[],
    ) => ReturnType<typeof deleteSessionApi>;
    setSessionFavorite: (sessionId: string, favorite: boolean) => Promise<boolean>;
    /** Allocate a latest-wins token before issuing a Session metadata mutation. */
    beginSessionMetadataMutation: (sessionId: string, scope?: 'session' | 'global') => number;
    /** Apply a canonical mutation/readback only when its mutation token is current. */
    applySessionMetadata: (session: SessionMetadata, mutationSequence?: number) => boolean;
    refreshSessions: () => void;
    refreshCronTasks: () => void;
}

export const TASK_CENTER_FRESHNESS_TTL_MS = 2_000;

const MAX_AUTO_RETRIES = 3;
const RETRY_DELAY_MS = 2_000;
const BACKGROUND_REFRESH_INTERVAL_MS = 60_000;
const SESSION_METADATA_LISTENER_RETRY_MS = 2_000;

// ===== Pure helpers (unit-tested) =====

export const sortSessionsByLastActive = (data: SessionMetadata[]): SessionMetadata[] =>
    [...data].sort((a, b) => new Date(b.lastActiveAt).getTime() - new Date(a.lastActiveAt).getTime());

/** Drop tombstoned sessions (deleted in any tab); pure. */
export function filterTombstoned(data: SessionMetadata[], deleted: ReadonlySet<string>): SessionMetadata[] {
    if (deleted.size === 0) return data;
    return data.filter((s) => !deleted.has(s.id));
}

/** 悬浮球渠道当前绑定的主 session（gate-aware）。与 IM 标签同语义：标的
 *  是"此刻被渠道绑定的主 session"（live join），不是持久出身——功能关闭
 *  时渠道视为离线、不打标（IM channel offline 同款行为）。Pure. */
export function resolveFloatingBallBoundSession(
    cfg: {
        floatingBallDevGate?: boolean;
        floatingBallEnabled?: boolean;
        floatingBallSessionId?: string;
    } | null,
): string | null {
    if (!cfg || cfg.floatingBallDevGate === false || cfg.floatingBallEnabled !== true) return null;
    return cfg.floatingBallSessionId ?? null;
}

/** Compute session→tags map (im / cron / background / floatingBall). Pure. */
export function computeSessionTagsMap(
    sessions: SessionMetadata[],
    cronTasks: CronTask[],
    backgroundSessionIds: string[],
    agentStatuses: AgentStatusMap,
    floatingBallSessionId: string | null,
): Map<string, SessionTag[]> {
    const map = new Map<string, SessionTag[]>();
    const bindings = new Map<string, Map<string, string>>();
    for (const agentStatus of Object.values(agentStatuses)) {
        for (const channel of agentStatus.channels) {
            if (channel.status !== 'online' && channel.status !== 'connecting') continue;
            for (const activeSession of (channel.activeSessions as { sessionKey: string; sessionId: string }[])) {
                const platforms = bindings.get(activeSession.sessionId) ?? new Map<string, string>();
                platforms.set(activeSession.sessionKey, extractPlatformDisplay(activeSession.sessionKey));
                bindings.set(activeSession.sessionId, platforms);
            }
        }
    }
    const cronSessionIds = new Set<string>();
    const bgSessionIds = new Set<string>(backgroundSessionIds);
    for (const t of cronTasks) {
        if (isManagedScheduledJob(t)) continue;
        if (t.status !== 'running') continue;
        const sid = t.internalSessionId || t.sessionId;
        if (t.schedule?.kind === 'at') bgSessionIds.add(sid);
        else cronSessionIds.add(sid);
    }
    for (const session of sessions) {
        const tags: SessionTag[] = [];
        const platforms = bindings.get(session.id);
        if (platforms) {
            const platform = [...platforms.values()].at(-1)!;
            tags.push(platforms.size > 1 ? { type: 'im', platform, bindingCount: platforms.size } : { type: 'im', platform });
        }
        if (floatingBallSessionId && session.id === floatingBallSessionId) {
            tags.push({ type: 'floatingBall' });
        }
        if (cronSessionIds.has(session.id)) tags.push({ type: 'cron' });
        if (bgSessionIds.has(session.id)) tags.push({ type: 'background' });
        if (tags.length > 0) map.set(session.id, tags);
    }
    return map;
}

/** Compute channel-id → {name, platform} from agents[].channels[]. Pure. */
export function computeCronBotInfoMap(agents: AgentConfig[]): Map<string, { name: string; platform: string }> {
    const map = new Map<string, { name: string; platform: string }>();
    for (const agent of agents) {
        for (const channel of (agent.channels ?? [])) {
            map.set(channel.id, { name: channel.name || agent.name, platform: channel.type });
        }
    }
    return map;
}

function filterManagedCronTasks(data: CronTask[]): CronTask[] {
    return data.filter((task) => !isManagedScheduledJob(task));
}

// ===== Store internals =====

interface StoreState {
    sessions: SessionMetadata[];
    openSessionProjects: TaskCenterData['openSessionProjects'];
    cronTasks: CronTask[];
    deleteProtectedSessionIds: string[];
    backgroundSessionIds: string[];
    agentStatuses: AgentStatusMap;
    agents: AgentConfig[];
    /** 悬浮球渠道当前绑定的 session（gate-aware，见 resolveFloatingBallBoundSession）。 */
    floatingBallSessionId: string | null;
    isLoading: boolean;
    isSessionsLoading: boolean;
    error: string | null;
    sessionsError: string | null;
    workspaceSessionStates: ReadonlyMap<string, WorkspaceSessionLoadState>;
}

let state: StoreState = {
    sessions: [],
    openSessionProjects: new Map(),
    cronTasks: [],
    deleteProtectedSessionIds: [],
    backgroundSessionIds: [],
    agentStatuses: {},
    agents: [],
    floatingBallSessionId: null,
    isLoading: true,
    isSessionsLoading: true,
    error: null,
    sessionsError: null,
    workspaceSessionStates: new Map(),
};

const listeners = new Set<() => void>();
const passiveListeners = new Set<() => void>();
const agentStatusListeners = new Set<() => void>();
let agentStatusLoading = true;
let agentStatusSnapshot = { statuses: state.agentStatuses, loading: agentStatusLoading };
let agentStatusRequest: Promise<void> | null = null;
let agentStatusAbort: AbortController | null = null;
let agentStatusInterval: ReturnType<typeof setInterval> | null = null;
const deletedSessionIds = new Set<string>(); // cross-instance tombstones
const loadedWorkspaceSessionKeys = new Set<string>();
const workspaceSessionRequests = new Map<string, Promise<void>>();
const workspaceForceAfterRequest = new Set<string>();
const demandedWorkspaceDirs = new Map<string, string>();
const sidebarWorkspaceDirs = new Map<string, string>();
type WorkspaceCatalogProject = Pick<Project, 'id' | 'path' | 'hidden' | 'internal' | 'archivedAt'>;
let workspacePathsByProject = new Map<string, string>();
let activeProjectIdsByPath: ReadonlyMap<string, string | null> = new Map();
let sidebarOpenSessions: ReadonlyMap<string, string> = new Map();
let openSessionsRevision = 0;
const passiveWorkspaceDemand = new Map<string, { agentDir: string; count: number }>();
let sessionDecorationRequest: Promise<void> | null = null;
let onDemandGeneration = 0;
let fullSessionAuthoritySeq: number | null = null;
let sessionMetadataMutationSeq = 0;
let latestGlobalSessionMetadataMutation = 0;
const latestSessionMetadataMutationById = new Map<string, number>();

interface FavoriteMutation {
    desired: boolean;
    promise: Promise<boolean>;
}

const favoriteMutations = new Map<string, FavoriteMutation>();

let started = false;
let lifecycleGen = 0; // bumped on stop — an in-flight fetch captured before a stop must not apply state or retry
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let intervalTimer: ReturnType<typeof setInterval> | null = null;
const refreshTimers: Record<string, ReturnType<typeof setTimeout> | null> = {};
let cleanupTauriListeners: (() => void) | null = null;
let sessionMetadataListenerAbort: AbortController | null = null;
let sessionMetadataListenerRetryTimer: ReturnType<typeof setTimeout> | null = null;
let lastFullFetchAt = 0;

// per-scope request sequence (latest-wins) — protects against out-of-order async
let seq = 0;
const latestSeqByScope: Partial<Record<TaskCenterRefreshScope, number>> = {};
function startRequest(scope: TaskCenterRefreshScope): number {
    const s = ++seq;
    latestSeqByScope[scope] = s;
    if (scope === 'all') {
        latestSeqByScope.sessions = s;
        latestSeqByScope.cronTasks = s;
        latestSeqByScope.backgroundSessions = s;
        // Agent status has one independent request owner shared with Chat.
        // A full Task Center read must not invalidate that owner's request.
    }
    return s;
}
const isLatest = (scope: TaskCenterRefreshScope, s: number): boolean => latestSeqByScope[scope] === s;

// Memoized derived maps — recomputed only when their inputs change by reference.
let mapsCache: {
    sessions: SessionMetadata[];
    cronTasks: CronTask[];
    backgroundSessionIds: string[];
    agentStatuses: AgentStatusMap;
    agents: AgentConfig[];
    floatingBallSessionId: string | null;
    sessionTagsMap: Map<string, SessionTag[]>;
    cronBotInfoMap: Map<string, { name: string; platform: string }>;
} | null = null;

let snapshot!: TaskCenterData; // initialised after `refresh`/`actions` exist (buildSnapshot reads them → avoid TDZ)

function buildSnapshot(): TaskCenterData {
    if (
        !mapsCache ||
        mapsCache.sessions !== state.sessions ||
        mapsCache.cronTasks !== state.cronTasks ||
        mapsCache.backgroundSessionIds !== state.backgroundSessionIds ||
        mapsCache.agentStatuses !== state.agentStatuses ||
        mapsCache.agents !== state.agents ||
        mapsCache.floatingBallSessionId !== state.floatingBallSessionId
    ) {
        mapsCache = {
            sessions: state.sessions,
            cronTasks: state.cronTasks,
            backgroundSessionIds: state.backgroundSessionIds,
            agentStatuses: state.agentStatuses,
            agents: state.agents,
            floatingBallSessionId: state.floatingBallSessionId,
            sessionTagsMap: computeSessionTagsMap(
                state.sessions,
                state.cronTasks,
                state.backgroundSessionIds,
                state.agentStatuses,
                state.floatingBallSessionId,
            ),
            cronBotInfoMap: computeCronBotInfoMap(state.agents),
        };
    }
    return {
        sessions: state.sessions,
        openSessionProjects: state.openSessionProjects,
        cronTasks: state.cronTasks,
        deleteProtectedSessionIds: new Set(state.deleteProtectedSessionIds),
        sessionTagsMap: mapsCache.sessionTagsMap,
        cronBotInfoMap: mapsCache.cronBotInfoMap,
        isLoading: state.isLoading,
        isSessionsLoading: state.isSessionsLoading,
        error: state.error,
        sessionsError: state.sessionsError,
        workspaceSessionStates: state.workspaceSessionStates,
        refresh,
        actions,
    };
}

function setState(patch: Partial<StoreState>): void {
    if (patch.agentStatuses) {
        patch = { ...patch, agentStatuses: shareEqualJson(state.agentStatuses, patch.agentStatuses) };
    }
    if (Object.entries(patch).every(([key, value]) => state[key as keyof StoreState] === value)) return;
    state = { ...state, ...patch };
    snapshot = buildSnapshot();
    publishAgentStatusSnapshot();
    for (const l of listeners) l();
    for (const l of passiveListeners) l();
}

function publishAgentStatusSnapshot(): void {
    if (agentStatusSnapshot.statuses === state.agentStatuses && agentStatusSnapshot.loading === agentStatusLoading) return;
    agentStatusSnapshot = { statuses: state.agentStatuses, loading: agentStatusLoading };
    for (const listener of agentStatusListeners) listener();
}

/** All Agent status reads publish here, never through a delayed full-fetch result. */
function requestAgentStatuses(force = false): Promise<void> {
    if (agentStatusRequest && !force) return agentStatusRequest;
    if (!isTauriEnvironment()) {
        agentStatusLoading = false;
        publishAgentStatusSnapshot();
        return Promise.resolve();
    }
    const requestSeq = startRequest('agentStatuses');
    const request = import('@tauri-apps/api/core')
        .then(({ invoke }) => invoke<AgentStatusMap>('cmd_all_agents_status'))
        .then(data => {
            if (isLatest('agentStatuses', requestSeq)) setState({ agentStatuses: data });
        })
        .catch(() => { /* Keep the last healthy display projection; the next event/poll retries. */ })
        .finally(() => {
            if (isLatest('agentStatuses', requestSeq)) {
                agentStatusLoading = false;
                publishAgentStatusSnapshot();
            }
            if (agentStatusRequest === request) agentStatusRequest = null;
        });
    agentStatusRequest = request;
    return request;
}

/** A full/demand Task Center read reuses the fast Chat cadence when present. */
function ensureAgentStatuses(): Promise<void> {
    return agentStatusListeners.size > 0
        ? agentStatusRequest ?? Promise.resolve()
        : requestAgentStatuses();
}

export function refreshAgentStatuses(): void {
    // Explicit invalidation may supersede a pending read that predates it.
    void requestAgentStatuses(true);
}

function syncAgentStatusLifecycle(): void {
    const hasDemand = started || agentStatusListeners.size > 0;
    if (hasDemand && !agentStatusAbort && isTauriEnvironment()) {
        agentStatusAbort = new AbortController();
        void listenWithCleanup('agent:status-changed', () => {
            refreshAgentStatuses();
            if (started) {
                debounced('sessions', refreshSessionsNow, 1000);
                debounced('cron', refreshCronTasksNow, 100);
            }
        }, agentStatusAbort.signal);
    }
    if (agentStatusListeners.size > 0 && !agentStatusInterval && isTauriEnvironment()) {
        agentStatusInterval = setInterval(() => { void requestAgentStatuses(); }, 5000);
    } else if (agentStatusListeners.size === 0 && agentStatusInterval) {
        clearInterval(agentStatusInterval);
        agentStatusInterval = null;
    }
    if (!hasDemand) {
        agentStatusAbort?.abort();
        agentStatusAbort = null;
        // Detach request reuse, not the app-level read's publication authority:
        // an existing sidebar/search reader can still receive its completion.
        // A new mount starts a new sequence, which fences this old response.
        agentStatusRequest = null;
    }
}

/** Narrow subscription: no Session/Task/config fan-out or Task Center timers. */
export function subscribeAgentStatuses(listener: () => void): () => void {
    const first = agentStatusListeners.size === 0;
    agentStatusListeners.add(listener);
    syncAgentStatusLifecycle();
    if (first) void requestAgentStatuses();
    return () => {
        agentStatusListeners.delete(listener);
        syncAgentStatusLifecycle();
    };
}

export function getAgentStatusesSnapshot() {
    return agentStatusSnapshot;
}

function patchSessionFavorite(sessionId: string, favorite: boolean): void {
    setState({
        sessions: state.sessions.map((session) =>
            session.id === sessionId ? { ...session, favorite } : session,
        ),
    });
}

function beginSessionMetadataMutation(sessionId: string, scope: 'session' | 'global' = 'session'): number {
    const mutationSequence = ++sessionMetadataMutationSeq;
    latestSessionMetadataMutationById.set(sessionId, mutationSequence);
    if (scope === 'global') latestGlobalSessionMetadataMutation = mutationSequence;
    return mutationSequence;
}

function applyCanonicalSessionMetadata(
    session: SessionMetadata,
    mutationSequence?: number,
): boolean {
    if (mutationSequence !== undefined) {
        if (latestSessionMetadataMutationById.get(session.id) !== mutationSequence) return false;
        // A global rename/delete changes every Session assignment. Responses
        // from Session-local intents issued before it cannot be re-published.
        if (mutationSequence < latestGlobalSessionMetadataMutation) return false;
    }
    // A mutation response is newer than every request that started before it.
    // Fence both global and workspace readers before publishing that response
    // so a late projection cannot briefly roll the Tag state back.
    startRequest('sessions');
    onDemandGeneration++;
    workspaceSessionRequests.clear();
    workspaceForceAfterRequest.clear();
    setState({
        sessions: sortSessionsByLastActive([
            ...state.sessions.filter((candidate) => candidate.id !== session.id),
            session,
        ]),
    });
    // Advancing the shared generation invalidates every in-flight workspace
    // reader, not only the mutated Session's workspace. Re-arm all live
    // demands so unrelated slices cannot remain loading or absent forever.
    resumeDemandedWorkspaceSessions(true);
    return true;
}

function patchWorkspaceSessionState(key: string, patch: Partial<WorkspaceSessionLoadState>): void {
    const current = state.workspaceSessionStates.get(key) ?? { isLoading: false, error: null };
    const next = new Map(state.workspaceSessionStates);
    next.set(key, { ...current, ...patch });
    setState({ workspaceSessionStates: next });
}

/**
 * Transfer Session/decorations request authority from passive workspace reads
 * to a full Task Center/search read. Outstanding promises cannot be cancelled,
 * so the shared generation makes their eventual writes no-ops.
 */
function beginFullSessionAuthority(requestSeq: number): void {
    onDemandGeneration++;
    workspaceSessionRequests.clear();
    workspaceForceAfterRequest.clear();
    sessionDecorationRequest = null;
    fullSessionAuthoritySeq = requestSeq;
    if (demandedWorkspaceDirs.size > 0) {
        const next = new Map(state.workspaceSessionStates);
        for (const key of demandedWorkspaceDirs.keys()) {
            next.set(key, {
                isLoading: !loadedWorkspaceSessionKeys.has(key),
                error: null,
            });
        }
        setState({ workspaceSessionStates: next });
    }
}

function adoptFullSessionIndexForDemand(): void {
    if (demandedWorkspaceDirs.size === 0) return;
    const next = new Map(state.workspaceSessionStates);
    for (const key of demandedWorkspaceDirs.keys()) {
        loadedWorkspaceSessionKeys.add(key);
        next.set(key, { isLoading: false, error: null });
    }
    setState({ workspaceSessionStates: next });
}

function resumeDemandedWorkspaceSessions(force = true): void {
    if (started || fullSessionAuthoritySeq !== null || demandedWorkspaceDirs.size === 0) return;
    ensureWorkspaceSessions([...demandedWorkspaceDirs.values()], force);
}

async function runFavoriteMutation(sessionId: string, previous: boolean, mutation: FavoriteMutation): Promise<boolean> {
    let lastPersisted = previous;
    try {
        while (true) {
            const next = mutation.desired;
            patchSessionFavorite(sessionId, next);
            const updated = await updateSessionApi(sessionId, { favorite: next });
            if (!updated) {
                patchSessionFavorite(sessionId, lastPersisted);
                return false;
            }

            lastPersisted = !!updated.favorite;
            patchSessionFavorite(sessionId, lastPersisted);
            if (mutation.desired === lastPersisted) {
                if (started) refresh('sessions', { force: true, reason: 'set-session-favorite', silent: true });
                return true;
            }
        }
    } catch (err) {
        console.warn('[taskCenterStore] Failed to update session favorite:', err);
        patchSessionFavorite(sessionId, lastPersisted);
        return false;
    } finally {
        if (favoriteMutations.get(sessionId) === mutation) {
            favoriteMutations.delete(sessionId);
        }
    }
}

// ===== Fetch + refreshers =====

async function fetchData(retryCount = 0, silent = false): Promise<void> {
    const requestSeq = startRequest('all');
    const gen = lifecycleGen;
    beginFullSessionAuthority(requestSeq);
    let retryScheduled = false;
    let fullSucceeded = false;
    if (retryCount === 0 && !silent) {
        setState({
            isLoading: true,
            isSessionsLoading: state.sessions.length === 0,
            error: null,
        });
    }

    try {
        // getSessions is the CRITICAL slice: NOT caught, so a sessions failure
        // rejects the whole fetch → retry/error (an initial total failure must
        // not become a silent empty state). The other sources are best-effort:
        // a PARTIAL failure preserves the prior slice (`ok.*` false → skipped).
        const ok = { cron: true, lifecycle: true, bg: true, agents: true };
        const sessionsPromise = getSessions().then((sessionsData) => {
            if (gen !== lifecycleGen) return sessionsData;
            if (!isLatest('all', requestSeq) || !isLatest('sessions', requestSeq)) return sessionsData;
            if (deletedSessionIds.size > 0) {
                const liveIds = new Set(sessionsData.map((s) => s.id));
                for (const id of [...deletedSessionIds]) if (!liveIds.has(id)) deletedSessionIds.delete(id);
            }
            setState({
                sessions: sortSessionsByLastActive(filterTombstoned(sessionsData, deletedSessionIds)),
                isSessionsLoading: false,
                sessionsError: null,
            });
            // Session availability should not wait for slower cron/config/tag
            // decoration slices. Empty-but-loaded workspaces are complete too.
            adoptFullSessionIndexForDemand();
            return sessionsData;
        });
        const [sessionsData, cronData, schedulerLifecycle, bgSessions, , appConfig] = await Promise.all([
            sessionsPromise,
            getAllCronTasks().then(filterManagedCronTasks).catch(() => { ok.cron = false; return state.cronTasks; }),
            getUserSchedulerLifecycleSnapshot().catch(() => {
                ok.lifecycle = false;
                return { runningTaskCount: 0, deleteProtectedSessionIds: state.deleteProtectedSessionIds };
            }),
            getBackgroundSessions().catch(() => { ok.bg = false; return state.backgroundSessionIds; }),
            ensureAgentStatuses(),
            loadAppConfig().catch(() => { ok.agents = false; return null; }),
        ]);

        if (gen !== lifecycleGen) return; // store stopped (last subscriber left) mid-fetch
        if (!isLatest('all', requestSeq)) return; // superseded by a newer full fetch

        // Prune tombstones the backend no longer returns (delete is now durable)
        // so the set can't grow unbounded.
        if (deletedSessionIds.size > 0) {
            const liveIds = new Set(sessionsData.map((s) => s.id));
            for (const id of [...deletedSessionIds]) if (!liveIds.has(id)) deletedSessionIds.delete(id);
        }

        // Per-slice latest-wins: skip a slice whose scope was refreshed by a
        // newer PARTIAL request that already landed (its scope seq moved past
        // this full request) — otherwise an older full fetch would clobber it.
        const patch: Partial<StoreState> = {};
        if (isLatest('sessions', requestSeq)) patch.sessions = sortSessionsByLastActive(filterTombstoned(sessionsData, deletedSessionIds));
        if (isLatest('sessions', requestSeq)) {
            patch.isSessionsLoading = false;
            patch.sessionsError = null;
        }
        if (ok.cron && isLatest('cronTasks', requestSeq)) patch.cronTasks = filterManagedCronTasks(cronData);
        if (ok.lifecycle && isLatest('cronTasks', requestSeq)) {
            patch.deleteProtectedSessionIds = schedulerLifecycle.deleteProtectedSessionIds;
        }
        if (ok.bg && isLatest('backgroundSessions', requestSeq)) patch.backgroundSessionIds = bgSessions;
        if (ok.agents) {
            patch.agents = appConfig?.agents ?? [];
            patch.floatingBallSessionId = resolveFloatingBallBoundSession(appConfig);
        }
        patch.isLoading = false;
        if (!silent) patch.error = null;
        setState(patch);
        fullSucceeded = true;
        lastFullFetchAt = Date.now();
        perfMark(RENDERER_PERF_PHASE.tabDataReady, { surface: 'taskcenter' });
    } catch (err) {
        if (gen !== lifecycleGen) return; // stopped mid-fetch → don't retry with zero subscribers
        console.error('[taskCenterStore] Failed to load data:', err);
        if (!silent && retryCount < MAX_AUTO_RETRIES) {
            retryScheduled = true;
            retryTimer = setTimeout(() => { void fetchData(retryCount + 1, silent); }, RETRY_DELAY_MS);
        } else if (!silent) {
            setState({
                isLoading: false,
                isSessionsLoading: false,
                error: taskText('tasks.loadFailedRetry'),
                sessionsError: taskText('tasks.loadFailedRetry'),
            });
        } else {
            setState({
                isLoading: false,
                isSessionsLoading: false,
                sessionsError: taskText('tasks.loadFailedRetry'),
            });
        }
    } finally {
        if (fullSessionAuthoritySeq === requestSeq && !retryScheduled) {
            fullSessionAuthoritySeq = null;
            if (!fullSucceeded) resumeDemandedWorkspaceSessions(true);
        }
    }
}

function refreshSessionsNow(): void {
    const s = startRequest('sessions');
    const gen = lifecycleGen;
    beginFullSessionAuthority(s);
    let succeeded = false;
    getSessions().then((data) => {
        if (gen !== lifecycleGen || fullSessionAuthoritySeq !== s) return;
        if (!isLatest('sessions', s)) return;
        setState({
            sessions: sortSessionsByLastActive(filterTombstoned(data, deletedSessionIds)),
            sessionsError: null,
        });
        adoptFullSessionIndexForDemand();
        succeeded = true;
    }).catch((err) => {
        console.warn('[taskCenterStore] refresh sessions failed:', err);
        if (gen === lifecycleGen && fullSessionAuthoritySeq === s && isLatest('sessions', s)) {
            setState({ sessionsError: taskText('tasks.loadFailedRetry') });
        }
    })
        .finally(() => {
            if (fullSessionAuthoritySeq !== s) return;
            fullSessionAuthoritySeq = null;
            if (!succeeded) resumeDemandedWorkspaceSessions(true);
        });
}
function refreshCronTasksNow(): void {
    const s = startRequest('cronTasks');
    Promise.all([getAllCronTasks(), getUserSchedulerLifecycleSnapshot()])
        .then(([data, lifecycle]) => {
            if (isLatest('cronTasks', s)) {
                setState({
                    cronTasks: filterManagedCronTasks(data),
                    deleteProtectedSessionIds: lifecycle.deleteProtectedSessionIds,
                });
            }
        })
        .catch((err) => console.warn('[taskCenterStore] refresh cron failed:', err));
}
function refreshBackgroundNow(): void {
    const s = startRequest('backgroundSessions');
    getBackgroundSessions().then((data) => { if (isLatest('backgroundSessions', s)) setState({ backgroundSessionIds: data }); })
        .catch((err) => console.warn('[taskCenterStore] refresh background failed:', err));
}
function refreshAgentStatusNow(): void {
    refreshAgentStatuses();
}

async function refreshSessionDecorationsOnDemand(): Promise<void> {
    if (sessionDecorationRequest) return sessionDecorationRequest;
    const generation = onDemandGeneration;
    sessionDecorationRequest = (async () => {
        const [cronData, schedulerLifecycle, bgSessions, , appConfig] = await Promise.all([
            getAllCronTasks().then(filterManagedCronTasks).catch(() => state.cronTasks),
            getUserSchedulerLifecycleSnapshot().catch(() => ({
                runningTaskCount: 0,
                deleteProtectedSessionIds: state.deleteProtectedSessionIds,
            })),
            getBackgroundSessions().catch(() => state.backgroundSessionIds),
            ensureAgentStatuses(),
            loadAppConfig().catch(() => null),
        ]);
        if (generation !== onDemandGeneration) return;
        setState({
            cronTasks: cronData,
            deleteProtectedSessionIds: schedulerLifecycle.deleteProtectedSessionIds,
            backgroundSessionIds: bgSessions,
            ...(appConfig ? {
                agents: appConfig.agents ?? [],
                floatingBallSessionId: resolveFloatingBallBoundSession(appConfig),
            } : {}),
        });
    })().finally(() => {
        if (generation === onDemandGeneration) sessionDecorationRequest = null;
    });
    return sessionDecorationRequest;
}

function mergeWorkspaceSessions(agentDir: string, sessions: SessionMetadata[]): void {
    const targetKey = normalizeWorkspacePathIdentity(agentDir);
    const incomingIds = new Set(sessions.map(session => session.id));
    const retained = state.sessions.filter(session => {
        if (incomingIds.has(session.id)) return false;
        if (session.origin?.kind === 'registered-agent' || session.projectId === null) return true;
        const workspace = session.projectId === undefined ? session.agentDir : workspacePathsByProject.get(session.projectId);
        return workspace === undefined || normalizeWorkspacePathIdentity(workspace) !== targetKey;
    });
    setState({
        sessions: sortSessionsByLastActive(filterTombstoned([...retained, ...sessions], deletedSessionIds)),
    });
}

/**
 * Demand-load only the Session metadata for workspaces whose trees are open.
 * This writes into the same Task Center store authority without activating its
 * full tasks/cron/session polling lifecycle.
 */
export function ensureWorkspaceSessions(agentDirs: readonly string[], force = false): void {
    const unique = new Map<string, string>();
    for (const agentDir of agentDirs) {
        const key = normalizeWorkspacePathIdentity(agentDir);
        if (key) unique.set(key, agentDir);
    }
    if (unique.size === 0) return;

    if (started || fullSessionAuthoritySeq !== null) return;

    void refreshSessionDecorationsOnDemand();
    for (const [key, agentDir] of unique) {
        if (!force && loadedWorkspaceSessionKeys.has(key)) continue;
        if (workspaceSessionRequests.has(key)) {
            if (force) workspaceForceAfterRequest.add(key);
            continue;
        }
        patchWorkspaceSessionState(key, { isLoading: true, error: null });
        const generation = onDemandGeneration;
        const request: Promise<void> = getSessions(agentDir)
            .then((sessions) => {
                if (generation !== onDemandGeneration || workspaceSessionRequests.get(key) !== request) return;
                loadedWorkspaceSessionKeys.add(key);
                mergeWorkspaceSessions(agentDir, sessions);
                patchWorkspaceSessionState(key, { isLoading: false, error: null });
            })
            .catch((err) => {
                if (generation !== onDemandGeneration || workspaceSessionRequests.get(key) !== request) return;
                console.warn(`[taskCenterStore] workspace sessions failed (${agentDir}):`, err);
                patchWorkspaceSessionState(key, {
                    isLoading: false,
                    error: taskText('tasks.loadFailedRetry'),
                });
            })
            .finally(() => {
                if (generation !== onDemandGeneration || workspaceSessionRequests.get(key) !== request) return;
                workspaceSessionRequests.delete(key);
                if (workspaceForceAfterRequest.delete(key)) {
                    // A caller that explicitly queued a forced refresh owns
                    // that one follow-up even when it is not a long-lived
                    // sidebar/Chat demand.
                    ensureWorkspaceSessions([demandedWorkspaceDirs.get(key) ?? agentDir], true);
                }
            });
        workspaceSessionRequests.set(key, request);
    }
}

function rebuildDemandedWorkspaceDirs(): void {
    demandedWorkspaceDirs.clear();
    for (const [key, agentDir] of sidebarWorkspaceDirs) {
        demandedWorkspaceDirs.set(key, agentDir);
    }
    for (const [key, demand] of passiveWorkspaceDemand) {
        demandedWorkspaceDirs.set(key, demand.agentDir);
    }
}

/** Replace the App Shell's current expansion demand without starting full polling. */
export function setSidebarWorkspaceSessionDemand(
    agentDirs: readonly string[],
    projects?: readonly WorkspaceCatalogProject[],
): void {
    if (projects) updateWorkspaceCatalog(projects);
    const next = new Map<string, string>();
    for (const agentDir of agentDirs) {
        const key = normalizeWorkspacePathIdentity(agentDir);
        if (key) next.set(key, agentDir);
    }
    sidebarWorkspaceDirs.clear();
    for (const [key, agentDir] of next) sidebarWorkspaceDirs.set(key, agentDir);
    rebuildDemandedWorkspaceDirs();
    resumeDemandedWorkspaceSessions(false);
}

function updateWorkspaceCatalog(projects: readonly WorkspaceCatalogProject[]): void {
    const nextPaths = new Map(projects.map(project => [project.id, normalizeWorkspacePathIdentity(project.path)]));
    const nextOwners = indexUniqueProjectIdsByWorkspacePath(projects.filter(isProjectActiveForUser));
    const affectedPaths = new Set<string>();
    for (const [id, path] of workspacePathsByProject) {
        if (nextPaths.get(id) !== path) affectedPaths.add(path);
    }
    for (const [id, path] of nextPaths) {
        if (workspacePathsByProject.get(id) !== path) affectedPaths.add(path);
    }
    workspacePathsByProject = nextPaths;
    for (const path of affectedPaths) {
        loadedWorkspaceSessionKeys.delete(path);
        workspaceSessionRequests.delete(path);
        workspaceForceAfterRequest.delete(path);
    }
    const ownersChanged = nextOwners.size !== activeProjectIdsByPath.size
        || [...nextOwners].some(([path, id]) => activeProjectIdsByPath.get(path) !== id);
    activeProjectIdsByPath = nextOwners;
    if (ownersChanged) refreshOpenSessionProjects();
}

function refreshOpenSessionProjects(): void {
    const revision = ++openSessionsRevision;
    if (sidebarOpenSessions.size === 0) return;
    void getSessions(undefined, [...sidebarOpenSessions.keys()]).then(sessions => {
        if (revision !== openSessionsRevision) return;
        const next = new Map<string, string | null>();
        for (const session of filterTombstoned(sessions, deletedSessionIds)) {
            // Resolve legacy path ownership as part of this read. A later catalog
            // update must not reinterpret older data against a path's new owner.
            const projectId = session.projectId === undefined
                ? activeProjectIdsByPath.get(normalizeWorkspacePathIdentity(session.agentDir)) ?? null
                : session.projectId;
            next.set(session.id, session.origin?.kind === 'registered-agent' ? null : projectId);
        }
        const current = state.openSessionProjects;
        if (next.size !== current.size || [...next].some(([id, projectId]) => current.get(id) !== projectId)) {
            setState({ openSessionProjects: next });
        }
    }).catch(error => {
        if (revision === openSessionsRevision) console.warn('[taskCenterStore] open Session metadata failed:', error);
    });
}

/** Track open Chat metadata by Product Session ID, including when its history is collapsed. */
export function setSidebarOpenSessionDemand(sessions: ReadonlyMap<string, string>): void {
    if (sessions.size === sidebarOpenSessions.size && [...sessions].every(([id, dir]) => sidebarOpenSessions.get(id) === dir)) return;
    sidebarOpenSessions = sessions;
    if ([...state.openSessionProjects.keys()].some(id => !sessions.has(id))) {
        setState({ openSessionProjects: new Map([...state.openSessionProjects].filter(([id]) => sessions.has(id))) });
    }
    refreshOpenSessionProjects();
}

/**
 * Ref-count a narrow Session projection for non-sidebar consumers such as an
 * open Chat header. This shares the one metadata watcher and never starts the
 * Task Center polling lifecycle.
 */
export function registerPassiveWorkspaceSessionDemand(agentDir: string): () => void {
    const key = normalizeWorkspacePathIdentity(agentDir);
    if (!key) return () => undefined;
    const current = passiveWorkspaceDemand.get(key);
    passiveWorkspaceDemand.set(key, {
        agentDir,
        count: (current?.count ?? 0) + 1,
    });
    rebuildDemandedWorkspaceDirs();
    ensureWorkspaceSessions([agentDir]);
    return () => {
        const active = passiveWorkspaceDemand.get(key);
        if (!active) return;
        if (active.count <= 1) passiveWorkspaceDemand.delete(key);
        else passiveWorkspaceDemand.set(key, { ...active, count: active.count - 1 });
        rebuildDemandedWorkspaceDirs();
    };
}

interface SessionMetadataChangedPayload {
    agentDirs?: string[];
}

/**
 * Invalidate the passive workspace cache from the persisted projection owner,
 * not from whichever Runtime/channel happened to author the write.
 */
function handleSessionMetadataChanged(payload: SessionMetadataChangedPayload): void {
    const changedKeys = new Set(
        (payload.agentDirs ?? [])
            .map(normalizeWorkspacePathIdentity)
            .filter(Boolean),
    );
    if (changedKeys.size === 0 || [...sidebarOpenSessions.values()].some(dir => changedKeys.has(normalizeWorkspacePathIdentity(dir)))) {
        refreshOpenSessionProjects();
    }
    if (changedKeys.size === 0) {
        loadedWorkspaceSessionKeys.clear();
    } else {
        for (const key of changedKeys) loadedWorkspaceSessionKeys.delete(key);
    }

    // Active Task Center/search surfaces own a complete global snapshot. A
    // newer global request also supersedes any full read that raced this event.
    if (started || fullSessionAuthoritySeq !== null) {
        refreshSessionsNow();
        return;
    }

    const affectedDemand = [...demandedWorkspaceDirs]
        .filter(([key]) => changedKeys.size === 0 || changedKeys.has(key))
        .map(([, agentDir]) => agentDir);
    if (affectedDemand.length > 0) ensureWorkspaceSessions(affectedDemand, true);
}

function ensureSessionMetadataListener(): void {
    if (
        sessionMetadataListenerAbort ||
        !isTauriEnvironment() ||
        (listeners.size === 0 && passiveListeners.size === 0)
    ) return;
    if (sessionMetadataListenerRetryTimer) {
        clearTimeout(sessionMetadataListenerRetryTimer);
        sessionMetadataListenerRetryTimer = null;
    }
    const ac = new AbortController();
    sessionMetadataListenerAbort = ac;
    void listenWithCleanup<SessionMetadataChangedPayload>(
        'session:metadata-changed',
        (event) => handleSessionMetadataChanged(event.payload ?? {}),
        ac.signal,
    ).then((registration) => {
        if (sessionMetadataListenerAbort !== ac || ac.signal.aborted) return;
        if (!registration.isRegistered()) {
            ac.abort();
            sessionMetadataListenerAbort = null;
            if (listeners.size > 0 || passiveListeners.size > 0) {
                sessionMetadataListenerRetryTimer = setTimeout(() => {
                    sessionMetadataListenerRetryTimer = null;
                    ensureSessionMetadataListener();
                }, SESSION_METADATA_LISTENER_RETRY_MS);
            }
            return;
        }

        // Tauri events are edge-triggered and are not replayed. Re-read the
        // persisted authority after registration to close both the async
        // install window and any zero-subscriber interval before this mount.
        handleSessionMetadataChanged({});
    });
}

function maybeStopSessionMetadataListener(): void {
    if (listeners.size > 0 || passiveListeners.size > 0) return;
    sessionMetadataListenerAbort?.abort();
    sessionMetadataListenerAbort = null;
    if (sessionMetadataListenerRetryTimer) {
        clearTimeout(sessionMetadataListenerRetryTimer);
        sessionMetadataListenerRetryTimer = null;
    }
}

function debounced(key: string, fn: () => void, delayMs: number): void {
    if (refreshTimers[key]) clearTimeout(refreshTimers[key]!);
    refreshTimers[key] = setTimeout(() => { refreshTimers[key] = null; fn(); }, delayMs);
}

export const refresh = (scope: TaskCenterRefreshScope = 'all', options: TaskCenterRefreshOptions = {}): void => {
    if (!options.force && options.minIntervalMs && scope === 'all') {
        if (Date.now() - lastFullFetchAt < options.minIntervalMs) return;
    }
    switch (scope) {
        case 'sessions': return refreshSessionsNow();
        case 'cronTasks': return refreshCronTasksNow();
        case 'backgroundSessions': return refreshBackgroundNow();
        case 'agentStatuses': return refreshAgentStatusNow();
        default: void fetchData(0, options.silent ?? false);
    }
};

/** Search pages may carry metadata before a sidebar slice loads. Absence from
 * that slice is not deletion; consult the existing deletion authority. */
export const isSessionDeleted = (sessionId: string): boolean => deletedSessionIds.has(sessionId);

/** A query can outlive the store's tombstones. Copy these IDs when notified,
 * including during an outstanding read, without exposing the mutable set. */
export const deletedSessionKeys = (): Iterable<string> => deletedSessionIds.values();

export const actions: TaskCenterActions = {
    deleteSession: async (sessionId: string, releasableTabIds = []) => {
        const result = await deleteSessionApi(sessionId, releasableTabIds);
        if (!result.deleted && result.reason !== 'not-found') {
            if (result.reason === 'in-use') {
                refresh('cronTasks', { force: true, reason: 'delete-session-in-use', silent: true });
            }
            return result;
        }
        deletedSessionIds.add(sessionId); // tombstone — survives across all subscribers
        const openSessionProjects = new Map(state.openSessionProjects);
        openSessionProjects.delete(sessionId);
        setState({ sessions: state.sessions.filter((s) => s.id !== sessionId), openSessionProjects });
        if (started) refresh('sessions', { force: true, reason: 'delete-session', silent: true });
        return result.deleted ? result : { deleted: true };
    },
    setSessionFavorite: async (sessionId: string, favorite: boolean) => {
        const existing = favoriteMutations.get(sessionId);
        if (existing) {
            existing.desired = favorite;
            patchSessionFavorite(sessionId, favorite);
            return existing.promise;
        }

        const previous = state.sessions.find((session) => session.id === sessionId)?.favorite ?? false;
        const mutation: FavoriteMutation = {
            desired: favorite,
            promise: Promise.resolve(false),
        };
        favoriteMutations.set(sessionId, mutation);
        mutation.promise = runFavoriteMutation(sessionId, previous, mutation);
        return mutation.promise;
    },
    beginSessionMetadataMutation,
    applySessionMetadata: applyCanonicalSessionMetadata,
    refreshSessions: () => refresh('sessions', { force: true, silent: true }),
    refreshCronTasks: () => refresh('cronTasks', { force: true, silent: true }),
};

// First snapshot — built now that `refresh` and `actions` are defined
// (buildSnapshot references them; building at the top-level declaration would
// hit the temporal dead zone).
snapshot = buildSnapshot();

// ===== Lifecycle (ref-counted by subscribers) =====

function registerTauriListeners(): void {
    if (!isTauriEnvironment()) return;
    const ac = new AbortController();
    const onSessionTitle = () => debounced('sessions', refreshSessionsNow, 300);
    window.addEventListener(CUSTOM_EVENTS.SESSION_TITLE_CHANGED, onSessionTitle);

    void listenWithCleanup('session:background-complete', () => {
        debounced('background', refreshBackgroundNow, 500);
        debounced('sessions', refreshSessionsNow, 500);
        debounced('cron', refreshCronTasksNow, 100);
    }, ac.signal);
    void listenWithCleanup('cron:task-stopped', () => debounced('cron', refreshCronTasksNow, 500), ac.signal);
    void listenWithCleanup('cron:task-started', () => debounced('cron', refreshCronTasksNow, 500), ac.signal);
    void listenWithCleanup('cron:execution-complete', () => {
        debounced('cron', refreshCronTasksNow, 500);
        debounced('sessions', refreshSessionsNow, 500);
    }, ac.signal);
    void listenWithCleanup('cron:scheduler-started', () => {
        debounced('cron', refreshCronTasksNow, 500);
        debounced('sessions', refreshSessionsNow, 500);
    }, ac.signal);
    void listenWithCleanup('cron:task-deleted', () => debounced('cron', refreshCronTasksNow, 500), ac.signal);
    void listenWithCleanup('cron:task-updated', () => debounced('cron', refreshCronTasksNow, 500), ac.signal);
    void listenWithCleanup('goal:changed', () => debounced('cron', refreshCronTasksNow, 200), ac.signal);
    void listenWithCleanup('task:status-changed', () => {
        debounced('cron', refreshCronTasksNow, 100);
    }, ac.signal);
    void listenWithCleanup('task:session-rebound', () => {
        debounced('sessions', refreshSessionsNow, 100);
        debounced('cron', refreshCronTasksNow, 100);
    }, ac.signal);

    cleanupTauriListeners = () => {
        ac.abort();
        window.removeEventListener(CUSTOM_EVENTS.SESSION_TITLE_CHANGED, onSessionTitle);
    };
}

function ensureStarted(): void {
    if (started) return;
    started = true;
    syncAgentStatusLifecycle();
    registerTauriListeners();
    void fetchData(0); // initial load (once; subsequent subscribers get warm data)
    intervalTimer = setInterval(() => { void fetchData(0, true); }, BACKGROUND_REFRESH_INTERVAL_MS);
}

function maybeStop(): void {
    if (listeners.size > 0) return;
    // No live subscribers → stop background work, but KEEP data warm so the next
    // mount is still instant.
    started = false;
    syncAgentStatusLifecycle();
    lifecycleGen++; // invalidate any in-flight fetch so it won't apply state or schedule a retry after stop
    cleanupTauriListeners?.();
    cleanupTauriListeners = null;
    if (intervalTimer) { clearInterval(intervalTimer); intervalTimer = null; }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    for (const k of Object.keys(refreshTimers)) {
        if (refreshTimers[k]) { clearTimeout(refreshTimers[k]!); refreshTimers[k] = null; }
    }
    // Hand Session authority back to the always-mounted App Shell projection.
    // Any full request from the just-unmounted Task Center is now stale by
    // lifecycleGen; the demand generation below owns the next write.
    fullSessionAuthoritySeq = null;
    resumeDemandedWorkspaceSessions(true);
}

export function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    ensureSessionMetadataListener();
    ensureStarted();
    return () => {
        listeners.delete(listener);
        maybeStop();
        maybeStopSessionMetadataListener();
    };
}

/** Subscribe to the shared snapshot without starting the full Task Center lifecycle. */
export function subscribePassive(listener: () => void): () => void {
    passiveListeners.add(listener);
    ensureSessionMetadataListener();
    return () => {
        passiveListeners.delete(listener);
        maybeStopSessionMetadataListener();
    };
}

export function getSnapshot(): TaskCenterData {
    return snapshot;
}

/** Test-only: reset all module state between cases. */
export function __resetTaskCenterStoreForTest(): void {
    onDemandGeneration++;
    openSessionsRevision++;
    lifecycleGen++;
    state = { sessions: [], openSessionProjects: new Map(), cronTasks: [], deleteProtectedSessionIds: [], backgroundSessionIds: [], agentStatuses: {}, agents: [], floatingBallSessionId: null, isLoading: true, isSessionsLoading: true, error: null, sessionsError: null, workspaceSessionStates: new Map() };
    listeners.clear();
    passiveListeners.clear();
    agentStatusListeners.clear();
    agentStatusAbort?.abort();
    agentStatusAbort = null;
    if (agentStatusInterval) clearInterval(agentStatusInterval);
    agentStatusInterval = null;
    agentStatusRequest = null;
    agentStatusLoading = true;
    agentStatusSnapshot = { statuses: state.agentStatuses, loading: true };
    deletedSessionIds.clear();
    loadedWorkspaceSessionKeys.clear();
    workspaceSessionRequests.clear();
    workspaceForceAfterRequest.clear();
    demandedWorkspaceDirs.clear();
    sidebarWorkspaceDirs.clear();
    workspacePathsByProject = new Map();
    activeProjectIdsByPath = new Map();
    sidebarOpenSessions = new Map();
    passiveWorkspaceDemand.clear();
    sessionDecorationRequest = null;
    fullSessionAuthoritySeq = null;
    favoriteMutations.clear();
    latestSessionMetadataMutationById.clear();
    sessionMetadataMutationSeq = 0;
    latestGlobalSessionMetadataMutation = 0;
    mapsCache = null;
    snapshot = buildSnapshot();
    started = false;
    lastFullFetchAt = 0;
    // Keep request IDs monotonic: a late pre-reset promise must not match a
    // newly issued request after this test reset clears the per-scope fences.
    cleanupTauriListeners?.();
    cleanupTauriListeners = null;
    sessionMetadataListenerAbort?.abort();
    sessionMetadataListenerAbort = null;
    if (sessionMetadataListenerRetryTimer) {
        clearTimeout(sessionMetadataListenerRetryTimer);
        sessionMetadataListenerRetryTimer = null;
    }
    if (intervalTimer) { clearInterval(intervalTimer); intervalTimer = null; }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    for (const k of Object.keys(refreshTimers)) {
        if (refreshTimers[k]) { clearTimeout(refreshTimers[k]!); refreshTimers[k] = null; }
    }
    for (const k of Object.keys(latestSeqByScope)) delete latestSeqByScope[k as TaskCenterRefreshScope];
}

/** Test-only: seed sessions without starting the subscriber fetch lifecycle. */
export function __setTaskCenterSessionsForTest(sessions: SessionMetadata[]): void {
    setState({ sessions });
}

// Worker rows use the existing passive workspace Session projection. A single
// shared activity refresh covers only Session IDs requested by visible drawers.
const workerActivityDemands = new Map<symbol, readonly string[]>();
const workerActivityListeners = new Set<() => void>();
let runningWorkers = new Set<string>();
let workerActivityTimer: ReturnType<typeof setTimeout> | undefined;
let workerActivityInFlight = false;
let workerActivityOffset = 0;

function publishWorkerActivity(running: Set<string>) {
    if (running.size === runningWorkers.size && [...running].every(id => runningWorkers.has(id))) return;
    runningWorkers = running;
    for (const listener of workerActivityListeners) listener();
}

async function refreshWorkerActivity() {
    workerActivityTimer = undefined;
    const ids = [...new Set([...workerActivityDemands.values()].flat())];
    if (!ids.length) return;
    const offset = workerActivityOffset % ids.length;
    const batch = [...ids.slice(offset), ...ids.slice(0, offset)].slice(0, 24);
    workerActivityOffset = (offset + batch.length) % ids.length;
    workerActivityInFlight = true;
    try {
        const { running } = await apiPostJson<{ running: string[] }>('/api/session/worker-activity', { sessionIds: batch });
        const currentIds = new Set([...workerActivityDemands.values()].flat());
        const checked = new Set(batch);
        publishWorkerActivity(new Set([...runningWorkers].filter(id => currentIds.has(id) && !checked.has(id))
            .concat(running.filter(id => currentIds.has(id)))));
    } catch {
        const checked = new Set(batch);
        publishWorkerActivity(new Set([...runningWorkers].filter(id => !checked.has(id))));
    } finally {
        workerActivityInFlight = false;
        scheduleWorkerActivity(3_000);
    }
}

function scheduleWorkerActivity(delay: number) {
    if (!workerActivityInFlight && !workerActivityTimer && workerActivityDemands.size) {
        workerActivityTimer = setTimeout(() => { void refreshWorkerActivity(); }, delay);
    }
}

export function registerWorkerActivityDemand(ids: readonly string[]): () => void {
    if (!ids.length) return () => undefined;
    const demand = Symbol();
    workerActivityDemands.set(demand, ids);
    scheduleWorkerActivity(0);
    return () => {
        workerActivityDemands.delete(demand);
        if (!workerActivityDemands.size) {
            clearTimeout(workerActivityTimer);
            workerActivityTimer = undefined;
            workerActivityOffset = 0;
            publishWorkerActivity(new Set());
        }
    };
}

export function subscribeWorkerActivity(listener: () => void) {
    workerActivityListeners.add(listener);
    return () => { workerActivityListeners.delete(listener); };
}

export function getWorkerActivitySnapshot(): ReadonlySet<string> { return runningWorkers; }
