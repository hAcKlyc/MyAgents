import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { isNetworkReference, sessionSearchResultSchema } from '@myagents/agent-network-protocol';
import { peer, teamScope, readable } from './session-history-visibility';
export { canObserveSession } from './session-history-visibility';
import { isCliProductSessionId } from '../shared/cli-session-scope';
import { isProjectVisibleToUser } from '../shared/config-types';
import { historyRead, historySearch, type HistorySearch } from '../shared/sessionHistoryQuery';
import { workspacePathsEqual } from '../shared/workspacePath';
import type { AdminCaller } from './external-cli-admission';
import {
  getActiveSessionTranscript,
  getAllSessionMetadata,
  getSessionMetadata,
  updateSessionMetadata,
  withSessionReadSource,
} from './SessionStore';
import type { DispatchGuard } from './session-core/turn-queue';
import { getSessionEngine } from './session-engine/selector';
import { resolvePersistedAgentWorkspaceRegistry } from './utils/agent-workspace-identity';
import { managementApi } from './utils/management-api-client';
import { sessionBelongsToWorkspace } from './utils/session-workspace-directories';

type Authority = {
  owner: string;
  scope: string;
  current?: string;
  executing?: boolean;
  remote?: boolean;
};
type LocalAuthority = Authority & { delegation: string; taskScope: string };
type Response = Record<string, unknown>;
type Search = (HistorySearch | { cursor: string }) & { agentId?: string; sessionId?: string };
const unavailable = { success: false, code: 'SESSION_NOT_FOUND', error: 'Session not available.' };
const missing = {
  success: false,
  code: 'SESSION_TARGET_REQUIRED',
  error: 'Specify a real --agent or --session ID, or retry from the active Session.',
};
const invalid = {
  success: false,
  code: 'SESSION_QUERY_INVALID',
  error: 'Invalid history arguments. See myagents session --help.',
};
const denied = {
  success: false,
  code: 'SESSION_HISTORY_UNAVAILABLE',
  error: 'Retry from an authorized Session.',
};
const expired = {
  success: false,
  code: 'SESSION_CURSOR_EXPIRED',
  error: 'Search expired. Repeat the initial query.',
};
const hash = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const bound = (value: unknown): value is string =>
  typeof value === 'string' && /^bound:[^:]+:[0-9a-f]{64}$/.test(value);

export function intersectHistoryScopes(scopes: unknown[]): string {
  let result = 'personal';
  for (const scope of scopes) {
    if (scope === 'personal') continue;
    if ((!peer(scope) && !bound(scope) && !teamScope(scope)) || (result !== 'personal' && result !== scope)) return 'deny';
    result = scope;
  }
  return result;
}

async function hostContext(
  conversation?: { channelId: string; sessionKey: string } | null,
  taskId?: string,
  queueId?: string | null,
  restrictions: string[] = [],
  targetTaskId?: string,
) {
  return managementApi('/api/session/history-context', 'POST', {
    sidecarId: process.env.MYAGENTS_SIDECAR_ID,
    originChannelId: conversation?.channelId,
    originSessionKey: conversation?.sessionKey,
    taskId,
    queueId,
    targetTaskId,
    grants: [...new Set(restrictions.filter(bound))],
  });
}

// IM publishes an empty V2 Session before the first enqueue (including
// /new and settings rotation). metadataBirthPending has already been cleared.
// Verify the actual product history, never a request-supplied freshness flag.
async function emptyChatBirth(id: string) {
  return withSessionReadSource(id, (format, snapshot) => {
    const source = snapshot();
    return format === 2 && source?.metadata.origin?.kind === 'agent-channel'
      && !source.metadata.transcriptRecovery && 'projection' in source.rows
      && source.rows.projection.messages.size === 0 && source.rows.projection.turns.size === 0;
  });
}

export async function recordChatOwnership(id: string, channelId: string, sessionKey: string) {
  const result = await hostContext({ channelId, sessionKey });
  const binding = result.ok === true && result.sessionId === id ? result.binding : undefined;
  const scope = binding === 'primary' || peer(binding) ? binding : 'deny';
  const existing = getSessionMetadata(id);
  if (!existing || existing.historyScope === scope || existing.historyScope === 'deny') return;
  const next = !existing.historyScope && (scope === 'primary' || (peer(scope) && await emptyChatBirth(id)))
    ? scope : 'deny';
  const saved = await updateSessionMetadata(id, { historyScope: next }, current => {
    if (current.historyScope !== existing.historyScope) return false;
    if (!peer(next)) return true;
    const writer = getActiveSessionTranscript(id)?.writer;
    return current.createdAt === existing.createdAt && current.origin?.kind === 'agent-channel'
      && current.transcriptFormat === 2 && (!writer || (writer.status.reason !== 'invalid-history'
        && writer.projection.messages.size === 0 && writer.projection.turns.size === 0));
  });
  if (!saved && !(await updateSessionMetadata(id, { historyScope: 'deny' }, () => true))) {
    throw new Error('Could not isolate changed Session history');
  }
}

/** A peer may not see a worker's earlier transcript after another origin
 * contributes to it. This transition is monotonic across concurrent drains. */
export async function guardHistoryMix(id: string, incoming?: string) {
  const meta = getSessionMetadata(id);
  const previous = meta?.historyScope;
  // The desktop main chat is never readable by another team Session. Its
  // workers and Tasks, like peer workers, lose read eligibility on a mix.
  const teamWork = teamScope(previous) && (meta?.workerOrigin || meta?.origin?.kind === 'automation');
  if ((!peer(previous) && !teamWork) || previous === incoming) return;
  const saved = await updateSessionMetadata(id, { historyScope: 'deny' }, current => current.historyScope === previous);
  if (!saved && getSessionMetadata(id)?.historyScope !== 'deny') {
    throw new Error('Could not isolate mixed Session history');
  }
}

// Preserve the existing handoff / notification authority and its late
// commit checks. Merely trying to enqueue an event must not taint history.
export function historyDispatchGuard(id: string, incoming?: string, preceding?: DispatchGuard): DispatchGuard {
  const check = async (authorize?: DispatchGuard) => {
    const decision = await authorize?.() ?? { accepted: true };
    if (!decision.accepted) return decision;
    const current = decision.validateAtCommit?.();
    if (current && !current.accepted) return current;
    await guardHistoryMix(id, incoming);
    return decision;
  };
  const late = preceding?.recheckBeforeAdmission;
  const guard: DispatchGuard = late && preceding ? () => preceding() : () => check(preceding);
  if (late) guard.recheckBeforeAdmission = () => check(late);
  guard.cancel = preceding?.cancel;
  return guard;
}

export async function historyAuthority(caller: AdminCaller, credential?: string, targetTaskId?: string): Promise<LocalAuthority> {
  if (caller.kind === 'external-cli') {
    return { scope: 'personal', delegation: 'personal', taskScope: 'personal', owner: hash(['external', credential]) };
  }
  const reject = { scope: 'deny', delegation: 'deny', taskScope: 'deny', owner: '' };
  const engine = getSessionEngine();
  const { sessionId: current, sessionMeta } = engine.getCurrentSessionContext();
  if (!current || !isCliProductSessionId(current) || process.env.MYAGENTS_SIDECAR_ROLE !== 'session')
    return reject;
  const queueId = engine.getExecutionTurnId();
  const turn = engine.getCurrentTurnIdentity();
  // Native execution can outlive the JS queue and V1 has no product writer.
  // Capture activity before awaiting the host. A missing boundary while busy
  // must exclude this session, even when only a queued input is observable.
  const executing = Boolean(queueId || turn || engine.isBusy() || activeBoundary(current));
  const task = turn?.owner.kind === 'task' ? turn.owner.id : undefined;
  const conversation = engine.getHistoryOrigin();
  const restrictions = [...engine.getHistoryRestrictions()];
  const original = (getSessionMetadata(current) ?? sessionMeta)?.historyScope;
  const result = await hostContext(conversation, task, queueId,
    original ? [...restrictions, original] : restrictions, targetTaskId);
  if (
    result.ok !== true ||
    result.sessionId !== current ||
    engine.getExecutionTurnId() !== queueId ||
    engine.getCurrentSessionContext().sessionId !== current
  )
    return reject;
  const meta = getSessionMetadata(current) ?? sessionMeta;
  if (!meta || original !== meta.historyScope || meta.id !== current || meta.origin?.kind === 'registered-agent') return reject;
  const binding = result.binding;
  let primaryGrant: string | undefined;
  if (binding === 'primary') {
    if (teamScope(meta.historyScope) || peer(meta.historyScope) || meta.historyScope === 'deny') return reject;
    if (conversation) {
      if (!queueId || !bound(result.grant) || !result.grant.startsWith(`bound:${current}:`)) return reject;
      primaryGrant = result.grant;
    }
  } else if (teamScope(binding)) {
    // The host owns the live role. A persisted scope alone never grants it.
    if (conversation || meta.historyScope !== binding) return reject;
    restrictions.push(binding);
  } else if (peer(binding)) {
    if (meta.historyScope && meta.historyScope !== binding && meta.historyScope !== 'deny') return reject;
    restrictions.push(binding);
  } else if (
    binding !== null ||
    conversation ||
    meta.origin?.kind === 'agent-channel' ||
    (meta.source && meta.source !== 'desktop') ||
    meta.historyScope === 'primary'
  )
    return reject;
  // A verified chat can search its other unmixed history. A mixed target
  // itself remains invisible, and a worker without live binding stays denied.
  if (meta.historyScope && meta.historyScope !== 'primary' && !(peer(binding) && meta.historyScope === 'deny'))
    restrictions.push(meta.historyScope);
  if (
    (meta.workerOrigin || meta.origin?.kind === 'session-inbox') &&
    !meta.historyScope &&
    !restrictions.length
  )
    return reject;
  // A single-session Task may have reused a personal desktop Session.
  // Its historical association cannot turn later desktop turns into tasks.
  if (!task && meta.origin?.kind === 'automation' && meta.source !== 'desktop' &&
      meta.cronTaskId && !meta.historyScope && !restrictions.length)
    return reject;
  if (task) restrictions.push(typeof result.taskScope === 'string' ? result.taskScope : 'deny');
  // A verified primary DM manages tasks like the desktop. Keep its revocable
  // grant for handoffs and never discard restrictions inherited from other work.
  const taskScope = intersectHistoryScopes(restrictions);
  const delegation = primaryGrant ? intersectHistoryScopes([taskScope, primaryGrant]) : taskScope;
  if (taskScope === 'personal' && (teamScope(result.targetScope) || peer(result.targetScope))) return reject;
  if (delegation === 'deny' || (targetTaskId && taskScope !== 'personal' && result.targetScope !== taskScope)) return reject;
  return {
    owner: hash(['session', current, process.env.MYAGENTS_SIDECAR_GENERATION, delegation, queueId]),
    delegation,
    taskScope,
    current,
    scope: bound(delegation) ? 'personal' : delegation,
    executing,
  };
}

// Check live channel membership again while draining the target queue.
export async function taskTargetStillVisible(id: string, task: string, queue: string, scope: string) {
  const meta = getSessionMetadata(id);
  if (!meta || scope === 'deny') return false;
  const live = await hostContext(undefined, task, queue, [scope]);
  if (!live.ok || live.sessionId !== id || live.taskScope !== scope) return false;
  // A mixed peer transcript is unreadable. The fixed task may still run
  // in that exact chat while its queue, task owner and binding agree.
  if (peer(live.binding)) return live.binding === scope &&
    (!meta.historyScope || meta.historyScope === scope || meta.historyScope === 'deny');
  if (meta.historyScope === 'deny') return false;
  if (teamScope(scope) || teamScope(meta.historyScope) || teamScope(live.binding))
    return meta.historyScope === scope && (live.binding === null || live.binding === scope);
  if (peer(scope)) return meta.historyScope === scope && meta.origin?.kind !== 'agent-channel';
  return !peer(meta.historyScope);
}

export function canBindTaskSession(id: string, auth: LocalAuthority) {
  if (auth.taskScope === 'deny') return false;
  const meta = getSessionMetadata(id);
  return !!meta && (id === auth.current || readable(meta, { ...auth, scope: auth.taskScope }, true));
}

/** A desktop selection identifies the evidence. It never expands the
 * executing Agent's scope. Recheck after queueing, including on retry. */
export async function guardDesktopQuotes(
  id: string, quotes: import('../shared/sessionQuotes').SessionQuote[], previous?: DispatchGuard, retryScope?: string,
): Promise<DispatchGuard> {
  const check = async () => {
    const auth = await historyAuthority({ kind: 'internal' });
    if (auth.current !== id || auth.scope !== 'personal' || (retryScope && retryScope !== 'personal')) throw new Error('SESSION_HISTORY_UNAVAILABLE');
    const { readHistoryWindow } = await import('./history-window');
    for (const sessionId of new Set(quotes.map(q => q.sessionId))) {
      const meta = getSessionMetadata(sessionId);
      if (!meta || !readable(meta, auth, true)) throw new Error('SESSION_NOT_FOUND');
      await readHistoryWindow({ sessionId, verify: quotes.filter(q => q.sessionId === sessionId) });
    }
  };
  await check();
  const guarded = async (prior?: DispatchGuard) => {
    try { await check(); } catch { return { accepted: false, code: 'SESSION_HISTORY_CHANGED', error: 'History reference is no longer available.' }; }
    return prior ? prior() : { accepted: true };
  };
  const guard: DispatchGuard = () => guarded(previous);
  guard.cancel = previous?.cancel;
  if (previous?.recheckBeforeAdmission) guard.recheckBeforeAdmission = () => guarded(previous.recheckBeforeAdmission);
  return guard;
}

async function resolveSelection(auth: Authority, agentId?: string, sessionId?: string) {
  const registry = await resolvePersistedAgentWorkspaceRegistry();
  const rows = getAllSessionMetadata();
  const selected = sessionId ?? (!agentId ? auth.current : undefined);
  const anchor = selected && rows.find((row) => row.id === selected);
  if (selected && (!anchor || (sessionId && !readable(anchor, auth)))) return null;
  const identities = registry.agentProjections.filter(
    (item) =>
      (!item.project || isProjectVisibleToUser(item.project)) &&
      !registry.diagnostics.some((diagnostic) => diagnostic.agentIds.includes(item.agentId)),
  );
  const candidates = anchor
    ? identities.filter((item) =>
        sessionBelongsToWorkspace(anchor, item.projectId ?? undefined, item.workspacePath),
      )
    : identities.filter((item) => item.agentId === agentId);
  const target = candidates[0];
  if (candidates.length !== 1 || !target || (agentId && target.agentId !== agentId)) return null;
  const unique =
    registry.agentProjections.filter((item) => workspacePathsEqual(item.workspacePath, target.workspacePath))
      .length === 1;
  const sessions = rows.filter(row =>
    (!sessionId || row.id === sessionId) &&
    (row.projectId !== undefined || unique) &&
    sessionBelongsToWorkspace(row, target.projectId ?? undefined, target.workspacePath) &&
    readable(row, auth),
  );
  if (sessionId && !sessions.length) return null;
  return {
    target,
    sessions,
    scope: {
      agentId: target.agentId,
      workspaceId: target.projectId ?? null,
      ...(sessionId ? { sessionId } : {}),
    },
  };
}

/** The execution queue ID is not a transcript ID. Exclude everything from the
 * running product root, including insertions and partially persisted output. */
function activeBoundary(current: string) {
  const transcript = getActiveSessionTranscript(current);
  if (!transcript) return undefined;
  const running = [...transcript.writer.projection.turns.values()].filter(
    (turn) => turn.status === 'running',
  );
  const turn = running[0];
  if (running.length !== 1 || !turn) return undefined;
  const messages = [...transcript.writer.projection.messages.values()];
  const first = messages.findIndex((m) => m.id === turn.rootUserMessageId || m.turnId === turn.id);
  if (first < 0) return undefined;
  return messages.slice(0, first).map((m) => m.id);
}

export async function searchLocal(input: Search, auth: Authority, signal?: AbortSignal): Promise<Response> {
  const { agentId, sessionId, ...query } = input;
  const validated = 'cursor' in input ? historySearch.safeParse(query) : historySearch.safeParse(input);
  if (!validated.success) return invalid;
  const selection = await resolveSelection(auth, agentId, sessionId);
  if (!selection) return unavailable;
  const { scope } = selection;
  const allowed = selection.sessions.map(row => row.id);
  const current = auth.executing && auth.current && allowed.includes(auth.current) ? auth.current : undefined;
  const prior = current ? activeBoundary(current) : undefined;
  const uncertain = Boolean(current && !prior);
  if (uncertain && sessionId)
    return {
      success: false,
      code: 'SESSION_TURN_UNKNOWN',
      error: 'Cannot establish the active turn. Retry after this turn completes.',
    };
  const result = await managementApi(
    '/api/session/search',
    'POST',
    {
      ...query,
      scope,
      owner: auth.owner,
      current,
      prior,
      uncertain,
      remote: auth.remote,
      allowed: uncertain ? allowed.filter((id) => id !== current) : allowed,
    },
    { parentSignal: signal, timeoutMs: 15_000 },
  );
  if (!result.ok) {
    if (result.code === expired.code) return expired;
    if (result.code === invalid.code)
      return { ...invalid, error: 'Use 1–8 searchable keywords. Split long identifiers into shorter terms.' };
    const code =
      result.code === 'transport_outcome_unknown'
        ? 'SESSION_SEARCH_TIMEOUT'
        : (result.code ?? 'SESSION_INDEX_NOT_READY');
    return { success: false, code, error: 'History search unavailable. Retry the search later.' };
  }
  const page = sessionSearchResultSchema.safeParse(result.data);
  if (!page.success)
    return { success: false, code: 'SESSION_PROJECTION_INVALID', error: 'Invalid search result.' };
  const check = await resolveSelection(auth, scope.agentId, sessionId);
  if (
    !check ||
    check.scope.workspaceId !== scope.workspaceId ||
    page.data.hits.some((hit) => !check.sessions.some(row => row.id === hit.sessionId))
  )
    return expired;
  return { success: true, data: page.data };
}

// Only the target stores the query. A new CLI invocation needs the routing
// selector and snapshot position, authenticated to the original calling host.
const cursorKey = randomBytes(32);
export function sealCursor(
  owner: string,
  selector: { agentId?: string; sessionId?: string },
  cursor: string,
) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', cursorKey, iv);
  cipher.setAAD(Buffer.from(owner));
  const body = cipher.update(
    JSON.stringify({ agentId: selector.agentId, sessionId: selector.sessionId, cursor }),
  );
  return Buffer.concat([iv, body, cipher.final(), cipher.getAuthTag()]).toString('base64url');
}

export function openCursor(owner: string, value: string): Search | null {
  try {
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.toString('base64url') !== value) return null;
    const decipher = createDecipheriv('aes-256-gcm', cursorKey, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(owner));
    decipher.setAuthTag(bytes.subarray(-16));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString());
  } catch {
    return null;
  }
}

export async function handleHistoryRoute(
  route: string,
  payload: Response,
  caller: AdminCaller,
  signal?: AbortSignal,
  credential?: string,
): Promise<Response> {
  const auth = await historyAuthority(caller, credential);
  if (auth.scope === 'deny') return denied;
  const result = await readHistory(route, payload, caller, auth, signal);
  if (caller.kind === 'internal' && (await historyAuthority(caller)).owner !== auth.owner) return denied;
  return result;
}

async function readHistory(
  route: string,
  payload: Response,
  caller: AdminCaller,
  auth: Authority,
  signal?: AbortSignal,
): Promise<Response> {
  const search = route === 'session/search';
  if (search) {
    const parsed = historySearch.safeParse(payload);
    if (!parsed.success) return invalid;
    const input = 'cursor' in parsed.data ? openCursor(auth.owner, parsed.data.cursor) : parsed.data;
    if (!input) return expired;
    if (input.sessionId === 'current') {
      if (!auth.current) return missing;
      input.sessionId = auth.current;
    }
    if (!input.sessionId && !input.agentId && !auth.current) return missing;
    payload = input;
  } else if (route === 'session/get') {
    const parsed = historyRead.safeParse(payload);
    if (!parsed.success) return invalid;
    payload = parsed.data;
  }
  const agentId = typeof payload.agentId === 'string' ? payload.agentId.trim() : undefined;
  const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : undefined;
  let response: Response;
  if ((agentId && isNetworkReference(agentId)) || (sessionId && isNetworkReference(sessionId))) {
    if (auth.scope !== 'personal') return unavailable;
    const { routeNetworkRequest } = await import('./agent-network/source');
    response =
      (await routeNetworkRequest(
        route,
        payload,
        caller.kind === 'external-cli' ? caller.kind : 'internal-session',
        signal,
        auth.scope,
      )) ?? invalid;
  } else if (search) {
    response = await searchLocal(payload as Search, auth, signal);
  } else {
    const api = await import('./admin-api');
    if (route === 'session/list') {
      if (!agentId) return missing;
      const selection = await resolveSelection(auth, agentId);
      if (!selection) return unavailable;
      const result = api.projectSessionList(selection.target, selection.sessions, payload.limit);
      return result.success || auth.scope === 'personal' ? result : unavailable;
    }
    if (!sessionId || !isCliProductSessionId(sessionId)) return unavailable;
    const canRead = () => {
      const meta = getSessionMetadata(sessionId);
      return meta ? readable(meta, auth, true) : auth.scope === 'personal' && auth.current === sessionId;
    };
    if (!canRead()) return unavailable;
    const result = await api.handleSessionGet(payload);
    return canRead() && result.code !== 'SESSION_NOT_FOUND' ? result : unavailable;
  }
  if (search && response.success) {
    const data = response.data as {
      nextCursor: string | null;
      scope: { agentId: string; sessionId?: string };
    };
    if (data.nextCursor) data.nextCursor = sealCursor(auth.owner, data.scope, data.nextCursor);
    if (Buffer.byteLength(JSON.stringify(response)) + 1 > 12 * 1024)
      return { success: false, code: 'SESSION_RESULT_TOO_LARGE', error: 'Narrow the search.' };
  }
  return response;
}
