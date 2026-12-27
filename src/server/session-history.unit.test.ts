import { beforeEach, describe, expect, it, vi } from 'vitest';
import { historyRead, historySearch } from '../shared/sessionHistoryQuery';
import { taskNotificationContext } from './session-engine/task-notification';
import { getSessionEngine } from './session-engine/selector';

const mocks = vi.hoisted(() => ({
  manage: vi.fn(),
  store: vi.fn(),
  transcript: vi.fn(),
  snapshot: vi.fn(),
  get: vi.fn(),
  list: vi.fn(),
  update: vi.fn(),
  engine: vi.fn(),
  registry: vi.fn(),
}));
vi.mock('./SessionStore', () => ({
  getAllSessionMetadata: mocks.store,
  getSessionMetadata: (id: string) => mocks.store().find((row: { id: string }) => row.id === id),
  getActiveSessionTranscript: mocks.transcript,
  withSessionReadSource: mocks.snapshot,
  isHistoryVisibleSession: (row: { hidden?: boolean }) => !row.hidden,
  updateSessionMetadata: mocks.update,
}));
vi.mock('./session-engine/selector', () => ({ getSessionEngine: mocks.engine }));
vi.mock('./utils/agent-workspace-identity', () => ({
  resolvePersistedAgentWorkspaceRegistry: mocks.registry,
}));
vi.mock('./utils/management-api-client', () => ({ managementApi: mocks.manage }));
vi.mock('./admin-api', () => ({ handleSessionGet: mocks.get, projectSessionList: mocks.list }));
import {
  canBindTaskSession,
  canObserveSession,
  taskTargetStillVisible,
  guardHistoryMix,
  historyAuthority,
  historyDispatchGuard,
  handleHistoryRoute,
  intersectHistoryScopes,
  openCursor,
  recordChatOwnership,
  sealCursor,
} from './session-history';

const peer = 'peer:' + 'a'.repeat(64);
const other = 'peer:' + 'b'.repeat(64);
const local = { kind: 'internal' } as const;
const external = { kind: 'external-cli' } as const;
const search = (args: Record<string, unknown>) => handleHistoryRoute('session/search', args, local);
const row = (id: string, props = {}) => ({ id, projectId: 'p', agentDir: '/old', ...props });
const identity = { agentId: 'agent', projectId: 'p', workspacePath: '/current' };
const rows = [
  row('a', { historyScope: peer }),
  row('past', { historyScope: peer }),
  row('other', { historyScope: other }),
  row('personal'),
  row('mixed', { historyScope: 'deny' }),
  row('hidden', { hidden: true }),
  row('registered', { origin: { kind: 'registered-agent' } }),
  row('unbound', { projectId: null, agentDir: '/current' }),
  { id: 'legacy', agentDir: '/current' },
];
const engine = {
  getCurrentSessionContext: () => ({ sessionId: 'a' }),
  getExecutionTurnId: () => 'queue',
  isBusy: () => false,
  getHistoryRestrictions: () => [] as string[],
  getHistoryOrigin: () => null,
  getNotificationConversation: () => ({channelId:'default',sessionKey:'not-an-inbound-origin'}),
  getCurrentTurnIdentity: () => null,
};
const host = { ok: true, sessionId: 'a', binding: peer };
function page(scope: { sessionId?: string }, nextCursor: string | null = null) {
  return {
    ok: true,
    data: {
      scope,
      pageUnit: scope.sessionId ? 'turn' : 'session',
      coverage: 'indexed',
      warnings: [],
      hits: [],
      nextCursor,
    },
  };
}
describe('history callers, workspace and snapshot routing', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('MYAGENTS_SIDECAR_ROLE', 'session');
    mocks.engine.mockReturnValue(engine);
    mocks.store.mockReturnValue(rows);
    mocks.registry.mockResolvedValue({ agentProjections: [identity], diagnostics: [] });
    mocks.transcript.mockReturnValue({
      writer: {
        projection: {
          turns: new Map([['turn', { id: 'turn', rootUserMessageId: 'root', status: 'running' }]]),
          messages: new Map(['old', 'root', 'insert', 'assistant'].map((id) => [id, { id }])),
        },
      },
    });
    mocks.manage.mockImplementation(async (path, _method, body) =>
      path.endsWith('history-context') ? host : page(body.scope, body.cursor ? null : 'next'),
    );
  });
  it('applies peer scope before search and list, excluding the running product turn', async () => {
    expect(await search({ query: 'database' })).toMatchObject({ success: true });
    expect(mocks.manage).toHaveBeenCalledWith(
      '/api/session/search',
      'POST',
      expect.objectContaining({
        allowed: ['a', 'past'],
        current: 'a',
        prior: ['old'],
      }),
      expect.anything(),
    );
    mocks.registry.mockClear();
    mocks.list.mockReturnValue({ success: true, data: [] });
    await handleHistoryRoute('session/list', { agentId: 'agent' }, local);
    expect(mocks.registry).toHaveBeenCalledOnce();
    expect(mocks.list).toHaveBeenCalledWith(identity, [rows[0], rows[1]], undefined);
    expect(await search({ sessionId: 'current', query: 'database' })).toMatchObject({
      data: { pageUnit: 'turn', scope: { sessionId: 'a' } },
    });
  });
  it('makes unavailable IDs indistinguishable and rejects remote requests before IO', async () => {
    const get = (sessionId: string) => handleHistoryRoute('session/get', { sessionId }, local);
    const failure = await get('absent');
    for (const id of ['other', 'personal', 'mixed', 'hidden', 'registered', 'ma-session:1:unknown'])
      expect(await get(id)).toEqual(failure);
    expect(mocks.get).not.toHaveBeenCalled();
    expect(await search({ agentId: 'ma-agent:1:unknown', query: 'x' })).toEqual(failure);
    expect(mocks.manage.mock.calls.every(([path]) => path.endsWith('history-context'))).toBe(true);
  });
  it('composes handoff authorization before isolating a mixed chat and preserves commit checks', async () => {
    const preceding = Object.assign(vi.fn().mockResolvedValueOnce({accepted:false}).mockResolvedValue({accepted:true}),
      {cancel:vi.fn()});
    const guard = historyDispatchGuard('a','deny',preceding);
    expect(mocks.update).not.toHaveBeenCalled();
    expect((await guard()).accepted).toBe(false);
    expect(mocks.update).not.toHaveBeenCalled();
    mocks.update.mockResolvedValue(true);
    expect((await guard()).accepted).toBe(true);
    expect(mocks.update).toHaveBeenCalledWith('a',{historyScope:'deny'},expect.any(Function));
    expect(guard.cancel).toBe(preceding.cancel);
    expect(guard.recheckBeforeAdmission).toBeUndefined();
  });
  it('does not mix histories until late binding evidence is valid', async () => {
    const recheckBeforeAdmission = vi.fn().mockResolvedValueOnce({accepted:false})
      .mockResolvedValueOnce({accepted:true,validateAtCommit:()=>({accepted:false})})
      .mockResolvedValue({accepted:true});
    const preceding = Object.assign(vi.fn().mockResolvedValue({accepted:true}),{recheckBeforeAdmission});
    const guard = historyDispatchGuard('a',other,preceding);
    expect((await guard()).accepted).toBe(true);
    expect((await guard.recheckBeforeAdmission!()).accepted).toBe(false);
    expect((await guard.recheckBeforeAdmission!()).accepted).toBe(false);
    expect(mocks.update).not.toHaveBeenCalled();
    mocks.update.mockResolvedValue(true);
    expect((await guard.recheckBeforeAdmission!()).accepted).toBe(true);
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith('a',{historyScope:'deny'},expect.any(Function));
  });
  it('withdraws peer visibility before a different source is admitted', async () => {
    await guardHistoryMix('a', peer);
    expect(mocks.update).not.toHaveBeenCalled();
    await expect(guardHistoryMix('a', other)).rejects.toThrow('isolate mixed');
    mocks.update.mockResolvedValue(true);
    await guardHistoryMix('a', 'personal');
    expect(mocks.update).toHaveBeenCalledWith('a', { historyScope: 'deny' }, expect.any(Function));
  });
  it('requires the existing task to be at least as restricted as its trigger', async () => {
    mocks.manage.mockResolvedValueOnce({ ...host, targetScope: 'personal' });
    expect((await historyAuthority(local, undefined, 'task')).scope).toBe('deny');
    mocks.manage.mockResolvedValueOnce({ ...host, targetScope: peer });
    expect((await historyAuthority(local, undefined, 'task')).scope).toBe(peer);
    expect(mocks.manage).toHaveBeenCalledWith('/api/session/history-context', 'POST',
      expect.objectContaining({ targetTaskId: 'task' }));
  });
  it('keeps desktop turns independent of the last Task and the default private notification target', async () => {
    mocks.store.mockReturnValue([row('a', {origin:{kind:'desktop'}, cronTaskId:'completed'})]);
    mocks.manage.mockResolvedValueOnce({...host,binding:null});
    expect((await historyAuthority(local)).scope).toBe('personal');
    mocks.store.mockReturnValue([row('a',{source:'desktop',origin:{kind:'automation'},cronTaskId:'completed'})]);
    mocks.manage.mockResolvedValueOnce({...host,binding:null});
    expect((await historyAuthority(local)).scope).toBe('personal');
    mocks.manage.mockResolvedValueOnce({...host,binding:'primary'});
    expect(await historyAuthority(local)).toMatchObject({scope:'personal',delegation:'personal'});
    mocks.engine.mockReturnValue({...engine,getHistoryRestrictions:()=>[peer]});
    mocks.manage.mockResolvedValueOnce({...host,binding:'primary'});
    expect((await historyAuthority(local)).scope).toBe(peer);
    expect(mocks.manage).toHaveBeenLastCalledWith('/api/session/history-context','POST',
      expect.objectContaining({originChannelId:undefined,originSessionKey:undefined}));
  });
  const grant = 'bound:a:' + 'c'.repeat(64);
  const origin = { channelId: 'wecom', sessionKey: 'private' };
  const activeChat = { ...engine, getHistoryOrigin: () => origin, getNotificationConversation: () => origin };
  it.each([
    { binding: 'primary', expected: 'personal' },
    { binding: peer, expected: peer },
  ])('uses the task scope of a live $binding chat for creation and edits', async ({ binding, expected }) => {
    vi.stubEnv('MYAGENTS_SIDECAR_ID', 'fixture');
    mocks.engine.mockReturnValue(activeChat);
    mocks.store.mockReturnValue([row('a', { historyScope: binding }), row('desktop')]);
    mocks.manage.mockResolvedValue({ ...host, binding, grant: binding === 'primary' ? grant : undefined, targetScope: expected });
    for (const id of [undefined, 'existing']) {
      const auth = await historyAuthority(local, undefined, id);
      expect(auth.taskScope).toBe(expected);
      expect(auth.delegation).toBe(binding === 'primary' ? grant : peer);
      expect(canBindTaskSession('desktop', auth)).toBe(binding === 'primary');
      const request = taskNotificationContext(getSessionEngine(), { id, historyScope: 'personal' }, local, auth.taskScope);
      expect(request.notificationContext).toEqual({
        sidecarId: 'fixture', queueId: 'queue', conversation: origin, historyScope: expected,
      });
    }
  });
  it('allows a verified primary DM to manage desktop and previous bound tasks until unbound', async () => {
    mocks.engine.mockReturnValue(activeChat);
    mocks.store.mockReturnValue([row('a', { historyScope: 'primary' })]);
    for (const targetScope of ['personal', grant]) {
      mocks.manage.mockResolvedValueOnce({ ...host, binding: 'primary', grant, targetScope });
      expect(await historyAuthority(local, undefined, 'task')).toMatchObject({
        scope: 'personal', taskScope: 'personal', delegation: grant,
      });
    }
    expect(mocks.manage).toHaveBeenLastCalledWith('/api/session/history-context', 'POST',
      expect.objectContaining({ originChannelId: 'wecom', originSessionKey: 'private', targetTaskId: 'task' }));
    for (const result of [
      { ok: false }, { binding: null }, { binding: peer },
      { binding: 'primary' }, { binding: 'primary', grant: 'bound:another:' + 'c'.repeat(64) },
    ]) {
      mocks.manage.mockResolvedValueOnce({ ...host, targetScope: 'personal', ...result });
      expect((await historyAuthority(local, undefined, 'task')).scope).toBe('deny');
    }
    // A stale channel snapshot after the turn ends must not act as the desktop.
    mocks.engine.mockReturnValue({ ...activeChat, getExecutionTurnId: () => null });
    mocks.manage.mockResolvedValueOnce({ ...host, binding: 'primary', grant });
    expect((await historyAuthority(local)).taskScope).toBe('deny');
  });
  it('never elevates an inherited restriction to personal through a primary Session', async () => {
    mocks.store.mockReturnValue([row('a', { historyScope: 'primary' })]);
    mocks.manage.mockResolvedValue({ ...host, binding: 'primary', grant, targetScope: 'personal' });
    for (const restriction of [peer, grant, 'deny']) {
      mocks.engine.mockReturnValue({ ...activeChat, getHistoryRestrictions: () => [restriction] });
      expect((await historyAuthority(local, undefined, 'desktop-task')).taskScope).toBe('deny');
    }
    mocks.engine.mockReturnValue({ ...engine, getHistoryRestrictions: () => [peer] });
    expect((await historyAuthority(local)).taskScope).toBe(peer);
    mocks.engine.mockReturnValue({ ...engine, getCurrentTurnIdentity: () => ({ owner: { kind: 'task', id: 'parent' } }) });
    mocks.manage.mockResolvedValueOnce({ ...host, binding: 'primary', taskScope: peer, targetScope: 'personal' });
    expect((await historyAuthority(local, undefined, 'desktop-task')).taskScope).toBe('deny');
  });
  it('revalidates a primary chat grant on a restarted worker and its descendants', async () => {
    mocks.store.mockReturnValue([row('a', {historyScope: 'primary'})]);
    mocks.engine.mockReturnValue({...engine, getHistoryOrigin: () => ({channelId: 'c',sessionKey: 'key'})});
    mocks.manage.mockResolvedValueOnce({...host, binding:'primary',grant});
    expect(await historyAuthority(local)).toMatchObject({scope:'personal', delegation: grant, taskScope: 'personal'});
    mocks.store.mockReturnValue([row('a', {historyScope: grant})]);
    mocks.engine.mockReturnValue({...engine, getHistoryRestrictions: () => [grant]});
    mocks.manage.mockResolvedValueOnce({...host, binding:null});
    expect(await historyAuthority(local)).toMatchObject({scope:'personal', delegation: grant, taskScope: grant});
    expect(mocks.manage).toHaveBeenLastCalledWith('/api/session/history-context', 'POST',
      expect.objectContaining({ grants: [grant] }));
    mocks.manage.mockResolvedValueOnce({ok:false});
    expect((await historyAuthority(local)).scope).toBe('deny');
    expect(intersectHistoryScopes([grant,peer])).toBe('deny');
  });
  it('rechecks a live peer after a mixed turn without revealing the mixed transcript', async () => {
    mocks.store.mockReturnValue([row('a',{historyScope:'deny'}), row('past',{historyScope:peer})]);
    mocks.engine.mockReturnValue({...engine, getHistoryRestrictions:()=>['deny']});
    expect((await historyAuthority(local)).scope).toBe('deny');
    mocks.engine.mockReturnValue(engine);
    expect((await search({query:'x'})).success).toBe(true);
    expect(mocks.manage).toHaveBeenCalledWith('/api/session/search','POST',
      expect.objectContaining({allowed:['past']}),expect.anything());
    expect((await handleHistoryRoute('session/get',{sessionId:'a'},local)).success).toBe(false);
  });
  it.each([{ workerOrigin: {} }, { origin: { kind:'automation' } }])('revokes mixed team work history %j', async origin => {
    const team = 'team:' + 'e'.repeat(64);
    mocks.store.mockReturnValue([row('work', { historyScope: team, ...origin })]);
    mocks.update.mockResolvedValue(true);
    await guardHistoryMix('work', team);
    expect(mocks.update).not.toHaveBeenCalled();
    await guardHistoryMix('work', peer);
    expect(mocks.update).toHaveBeenCalledWith('work', {historyScope:'deny'}, expect.any(Function));
  });
  it('does not lend a desktop Task the private history of members', async () => {
    mocks.store.mockReturnValue([row('a',{origin:{kind:'automation'}, historyScope:'personal'}),row('member',{historyScope:peer})]);
    mocks.manage.mockResolvedValue({...host,binding:null,taskScope:'personal',targetScope:peer});
    expect(canObserveSession('member', await historyAuthority(local))).toBe(false);
    expect((await historyAuthority(local,undefined,'member-task')).taskScope).toBe('deny');
  });
  it('can execute an existing fixed Task on its own mixed peer without recovering read access', async () => {
    mocks.store.mockReturnValue([row('a', { historyScope: 'deny' })]);
    mocks.manage.mockResolvedValue({ ...host, taskScope: peer });
    expect(await taskTargetStillVisible('a', 'task', 'queue', peer)).toBe(true);
    for (const change of [{ binding: null }, { binding: other }, { taskScope: other }, { ok: false }]) {
      mocks.manage.mockResolvedValueOnce({ ...host, taskScope: peer, ...change });
      expect(await taskTargetStillVisible('a', 'task', 'queue', peer)).toBe(false);
    }
    expect(canObserveSession('a', await historyAuthority(local))).toBe(false);
  });
  it('keeps team primary, member, worker and personal contexts distinct', async () => {
    const team = 'team:' + 'c'.repeat(64);
    mocks.store.mockReturnValue([row('a', { historyScope: team }), ...rows.slice(1),
      row('worker', { historyScope: team, workerOrigin: {} }), row('old', { historyScope: team })]);
    mocks.manage.mockResolvedValue({ ...host, binding: team });
    const auth = await historyAuthority(local);
    expect(auth).toMatchObject({scope:team, delegation:team, taskScope:team});
    expect(canBindTaskSession('a', auth)).toBe(true);
    expect(canObserveSession('worker', auth)).toBe(true);
    for (const id of ['personal','past','other','mixed','old']) {
      expect(canObserveSession(id, auth)).toBe(false);
      expect(canBindTaskSession(id, auth)).toBe(false);
      expect((await handleHistoryRoute('session/get', { sessionId:id }, local)).success).toBe(false);
    }
    expect(mocks.get).not.toHaveBeenCalled();
    expect(canObserveSession('a', {...auth, current:'personal', scope:'personal'})).toBe(false);
    expect(canObserveSession('a', {...auth, current:'worker'})).toBe(false);
    mocks.engine.mockReturnValue({...engine,getHistoryRestrictions:()=>[peer]});
    expect((await historyAuthority(local)).taskScope).toBe('deny');
    mocks.engine.mockReturnValue(engine);
    mocks.manage.mockResolvedValue({...host,binding:'primary'});
    expect((await historyAuthority(local)).scope).toBe('deny');
  });
  it('claims only verified empty V2 chat births, including /new after metadata publication', async () => {
    const metadata = row('a', { origin: {kind:'agent-channel'}, transcriptFormat:2, configSnapshotAt:'ready' });
    mocks.store.mockReturnValue([metadata]);
    const projection = {messages:new Map(), turns:new Map()};
    mocks.transcript.mockReturnValue({writer:{projection,status:{}}});
    mocks.snapshot.mockImplementation((_id, read) => read(2, () => ({metadata,rows:{projection}})));
    mocks.update.mockImplementation((_id,_patch,guard) => guard(metadata));
    await recordChatOwnership('a','connection','key');
    expect(mocks.update).toHaveBeenLastCalledWith('a',{historyScope:peer},expect.any(Function));
    projection.messages.set('old',{});
    await recordChatOwnership('a','connection','key');
    expect(mocks.update).toHaveBeenLastCalledWith('a',{historyScope:'deny'},expect.any(Function));
    projection.messages.clear();
    mocks.snapshot.mockImplementation((_id, read) => {
      const fresh = read(2, () => ({metadata,rows:{projection}}));
      projection.turns.set('concurrent',{});
      return fresh;
    });
    await recordChatOwnership('a','connection','key');
    expect(mocks.update).toHaveBeenLastCalledWith('a',{historyScope:'deny'},expect.any(Function));
  });

  it('never widens auth for a worker, inactive channel or reused binding', async () => {
    expect(intersectHistoryScopes(['personal', peer, peer])).toBe(peer);
    for (const value of ['deny', undefined, other, 'peer:invalid'])
      expect(intersectHistoryScopes([peer, value])).toBe('deny');
    mocks.engine.mockReturnValue({ ...engine, getHistoryRestrictions: () => [other] });
    expect(await search({ query: 'x' })).toMatchObject({ success: false });
    mocks.engine.mockReturnValue(engine);
    for (const binding of [null, 'primary', other]) {
      mocks.manage.mockResolvedValue({ ...host, binding });
      expect(await search({ query: 'x' })).toMatchObject({ success: false });
    }
    mocks.manage.mockResolvedValue(host);
    mocks.update.mockResolvedValue(true);
    await recordChatOwnership('personal', 'connection', 'key');
    expect(mocks.update).toHaveBeenCalledWith('personal', { historyScope: 'deny' }, expect.any(Function));
  });
  it.each(['queue', 'native recovery'])('fails closed without a provable running root (%s)', async mode => {
    mocks.transcript.mockReturnValue(undefined);
    if (mode === 'native recovery') {
      mocks.engine.mockReturnValue({...engine, getExecutionTurnId: () => null, isBusy: () => true});
    }
    expect(await search({ sessionId: 'current', query: 'x' })).toMatchObject({
      code: 'SESSION_TURN_UNKNOWN',
    });
    await search({ query: 'x' });
    expect(mocks.manage).toHaveBeenCalledWith(
      '/api/session/search',
      'POST',
      expect.objectContaining({ uncertain: true, allowed: ['past'] }),
      expect.anything(),
    );
  });
  it('includes an idle session without a product writer after recovery finishes', async () => {
    mocks.engine.mockReturnValue({...engine, getExecutionTurnId: () => null});
    mocks.transcript.mockReturnValue(undefined);
    expect(await search({sessionId:'current', query:'x'})).toMatchObject({success:true});
    expect(mocks.manage).toHaveBeenCalledWith('/api/session/search', 'POST',
      expect.objectContaining({allowed:['a'], uncertain:false}), expect.anything());
  });
  it('accepts explicit external targets, keeps stable projects and uniquely owned legacy paths', async () => {
    for (const args of [{ query: 'x' }, { query: 'x', sessionId: 'current' }])
      expect(await handleHistoryRoute('session/search', args, external)).toMatchObject({
        code: 'SESSION_TARGET_REQUIRED',
      });
    const first = await handleHistoryRoute(
      'session/search',
      { agentId: 'agent', query: 'x' },
      external,
      undefined,
      'one',
    );
    const cursor = (first.data as { nextCursor: string }).nextCursor;
    expect(mocks.manage).toHaveBeenCalledWith(
      '/api/session/search',
      'POST',
      expect.objectContaining({ allowed: ['a', 'past', 'other', 'personal', 'mixed', 'legacy'] }),
      expect.anything(),
    );
    expect(await handleHistoryRoute('session/search', { cursor }, external, undefined, 'two')).toMatchObject({
      code: 'SESSION_CURSOR_EXPIRED',
    });
    expect(await handleHistoryRoute('session/search', { cursor }, external, undefined, 'one')).toMatchObject({
      data: { nextCursor: null },
    });
    mocks.registry.mockResolvedValue({
      agentProjections: [identity, { ...identity, agentId: 'also', projectId: 'q' }],
      diagnostics: [],
    });
    expect(
      await handleHistoryRoute('session/search', { query: 'x', sessionId: 'legacy' }, external),
    ).toMatchObject({ success: false });
  });
  it('does not trust cursor selectors, mixed pagination options, reversed dates or oversized keywords', () => {
    const cursor = sealCursor('actor', { sessionId: 's' }, 'opaque');
    expect(openCursor('actor', cursor)).toEqual({ sessionId: 's', cursor: 'opaque' });
    expect(openCursor('actor', cursor + 'a')).toBeNull();
    expect(openCursor('other', cursor)).toBeNull();
    for (const args of [
      { query: 'x', cursor },
      { query: 'x', since: '2026-01-01' },
      { query: 'x', since: '2026-12-01T12:00Z' },
      { query: 'x', since: '2026-02-01T00:00:00Z', until: '2026-01-01T00:00:00Z' },
      { query: 'a b c d e f g h i' },
      { query: '😀'.repeat(257) },
    ])
      expect(historySearch.safeParse(args).success).toBe(false);
    for (const args of [{ around: 'a', after: 'b' }, { offset: 0 }, { around: 'a', offset: 0, limit: 1 }])
      expect(historyRead.safeParse({ sessionId: 's', ...args }).success).toBe(false);
  });
});
