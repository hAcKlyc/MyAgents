import { createTestIndex, failWrites, seedRows, storedRows } from '../../test/session-index-fixture.mjs';
import { mkdtemp, readFile, rm, writeFile, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { insertLegacyRow, createLegacySession } from '../__tests__/fixtures/session-store';
import type { SessionMessage, SessionMetadata } from '../types/session';
import fixtures from '../../shared/fixtures/session-transcript-v2.json';
import { transcriptMessages } from '../../shared/sessionTranscript';

const testState = vi.hoisted(() => ({ home: '', failSyncStorage: false, beforeTranscriptPublish: undefined as undefined | (() => Promise<void>) }));
vi.mock('os', async original => ({ ...await original<typeof import('os')>(), homedir: () => testState.home }));
vi.mock('../utils/fs-utils', async original => {
  const actual = await original<typeof import('../utils/fs-utils')>();
  return { ...actual, ensureDirSync: (...args: Parameters<typeof actual.ensureDirSync>) => {
    if (testState.failSyncStorage) throw Object.assign(new Error('sync product IO forbidden during birth'), { code: 'EACCES' });
    return actual.ensureDirSync(...args);
  } };
});
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: async (...args: Parameters<typeof actual.rename>) => {

      if (testState.beforeTranscriptPublish && String(args[1]).includes('sessions-v2') && String(args[1]).endsWith('.jsonl')) await testState.beforeTranscriptPublish();
      return actual.rename(...args);
    },
  };
});

let store: typeof import('../SessionStore');
let owned: string[];
beforeEach(async () => {
  testState.home = await mkdtemp(join(process.cwd(), '.tmp-v2-store-'));
  createTestIndex(testState.home);
  failWrites(testState.home, false);
  testState.failSyncStorage = false;
  testState.beforeTranscriptPublish = undefined;
  owned = [];
  vi.resetModules();
  store = await import('../SessionStore');
});
afterEach(async () => {
  failWrites(testState.home, false);
  testState.failSyncStorage = false;
  await Promise.all(owned.map(id => store.getActiveSessionTranscript(id)?.revoke()));
  (await import('../session-index')).closeSessionIndex();
  await rm(testState.home, { recursive: true, force: true });
});

async function create(patch: Partial<SessionMetadata> = {}) {
  const metadata = await store.createSession('/workspace', patch);
  owned.push(metadata.id);
  return { metadata, active: store.getActiveSessionTranscript(metadata.id)! };
}

describe('SessionStore V2 ownership and compatibility', () => {
  it('preserves active and revoked owners in a deduplicated batch lookup', async () => {
    const { active, metadata } = await create();
    const ids = [metadata.id, 'missing', metadata.id];
    expect(store.getSessionMetadataBatch(ids)).toEqual([store.getSessionMetadata(metadata.id)]);
    await active.revoke();
    expect(store.getSessionMetadataBatch(ids)).toEqual([]);
  });

  it.each(['V1', 'V2'])('persists visible turn summaries across append, fork and rewind (%s)', async format => {
    const { createSessionMetadata } = await import('../types/session');
    const metadata = format === 'V1' ? await createLegacySession(store, '/workspace') : (await create()).metadata;
    const user = (id: string, content: string): SessionMessage => ({ id, role: 'user', timestamp: 't', content });
    const assistant = (id: string, content: string): SessionMessage => ({
      id, role: 'assistant', timestamp: 't', completedAt: 't', content,
    });
    const append = async (rows: SessionMessage[]) => {
      const { cursor } = await store.loadSessionTranscript(metadata.id);
      expect((await store.appendSessionMessages(metadata.id, cursor, rows)).ok).toBe(true);
    };
    const prefix = [user('first', '<system-reminder>context</system-reminder>\nfirst  question'),
      assistant('answer', JSON.stringify([{ type: 'thinking', thinking: 'private' }, { type: 'text', text: 'first' }, { type: 'text', text: 'answer' }]))];
    await append(prefix);
    const firstSummary = { lastTurnPreview: 'first answer', recentUserQueries: ['first question'] };
    expect(store.getSessionMetadata(metadata.id)).toMatchObject(firstSummary);
    await append([
      ...['HEARTBEAT', 'MEMORY_UPDATE'].map(tag => user(tag, `<system-reminder><${tag}>hidden</${tag}></system-reminder>`)),
      user('empty', '    '), user('raw', '<HEARTBEAT>hidden</HEARTBEAT>'),
      ...['HEARTBEAT_OK', 'NO_REPLY', '<NO_REPLY>', ' '].map((text, i) => assistant(`ack-${i}`, text)),
      { ...assistant('failure', 'error text'), terminalStatus: 'error' },
      { ...assistant('partial', 'partial reply'), completionState: 'partial' },
      { ...assistant('diagnostic', 'diagnostic'), messageKind: 'diagnostic' },
    ]);
    expect(store.getSessionMetadata(metadata.id)).toMatchObject(firstSummary);
    const literal = '[{"type":"text","text":"hi"}]';
    await append([user('literal', literal)]);
    expect(store.getSessionMetadata(metadata.id)).toMatchObject({ lastTurnPreview: literal, recentUserQueries: ['first question', literal] });
    await append([user('relay', '<system-reminder><HEARTBEAT>relay</HEARTBEAT></system-reminder>visible event')]);
    const relaySummary = { lastTurnPreview: 'visible event', recentUserQueries: ['first question', literal] };
    expect(store.getSessionMetadata(metadata.id)).toMatchObject(relaySummary);
    const rewindIndex = (await store.loadSessionTranscript(metadata.id)).messages.length;
    const long = '😀'.repeat(90);
    await append(['q1', 'q2', 'q3', 'q4', 'q5', long].map((text, i) => user(`query-${i}`, text)));
    const queries = ['q2', 'q3', 'q4', 'q5', '😀'.repeat(30)];
    expect(store.getSessionMetadata(metadata.id)).toMatchObject({ lastTurnPreview: '😀'.repeat(80), recentUserQueries: queries });
    await append([assistant('long-answer', 'a'.repeat(90))]);
    expect(store.getSessionMetadata(metadata.id)).toMatchObject({ lastTurnPreview: 'a'.repeat(80), recentUserQueries: queries });

    const fork = createSessionMetadata('/workspace');
    await store.publishForkSession(fork, prefix, metadata.id);
    expect(store.getSessionMetadata(fork.id)).toMatchObject(firstSummary);
    // Only the owner opening the source may upgrade it.
    expect((await store.activateSessionTranscript(metadata.id))?.metadata.transcriptFormat).toBe(2);
    const { cursor } = await store.loadSessionTranscript(metadata.id);
    expect((await store.mutateSessionTranscript(metadata.id, cursor, {
      kind: 'builtin-rewind', targetMessageId: 'query-0', targetMessageCount: rewindIndex,
    })).ok).toBe(true);
    const active = store.getActiveSessionTranscript(metadata.id);
    if (active) expect(await active.writer.flush()).toBe(true);
    const index: SessionMetadata[] = storedRows(testState.home);
    expect(index.find(row => row.id === metadata.id)).toMatchObject(relaySummary);
  });

  it.each(['V1', 'V2'])('uses heartbeat delivery rules across separate %s appends', async format => {
    const metadata = format === 'V1' ? await createLegacySession(store, '/workspace') : (await create()).metadata;
    let { cursor } = await store.loadSessionTranscript(metadata.id);
    const append = async (id: string, role: SessionMessage['role'], content: string) => {
      const result = await store.appendSessionMessages(metadata.id, cursor, [{
        id, role, content, timestamp: 't', ...(role === 'assistant' ? { completedAt: 't' } : {}),
      }]);
      if (!result.ok) throw new Error(result.error);
      cursor = result.cursor;
    };
    const heartbeat = '<system-reminder><HEARTBEAT>check</HEARTBEAT></system-reminder>';
    await append('question', 'user', 'normal question');
    await append('answer', 'assistant', 'previous answer');
    for (const [index, body] of ['all clear', 'a'.repeat(300), 'b'.repeat(301)].entries()) {
      await append(`heartbeat-${index}`, 'user', heartbeat);
      if (index === 1) ({ cursor } = await store.loadSessionTranscript(metadata.id));
      await append(`ack-${index}`, 'assistant', `HEARTBEAT_OK ${body}`);
      expect(store.getSessionMetadata(metadata.id)).toMatchObject({
        lastTurnPreview: body.length > 300 ? body.slice(0, 80) : 'previous answer',
        recentUserQueries: ['normal question'],
      });
    }
    const split = (left: string, right: string) => JSON.stringify([
      { type: 'text', text: left }, { type: 'text', text: right },
    ]);
    for (const [i, reply] of [
      split('HEARTBEAT_OK ' + 'a'.repeat(150), 'a'.repeat(150)),
      split('HEARTBEAT_', 'OK all clear'),
    ].entries()) {
      await append(`split-input-${i}`, 'user', heartbeat);
      await append(`split-answer-${i}`, 'assistant', reply);
      expect(store.getSessionMetadata(metadata.id)?.lastTurnPreview).toBe('b'.repeat(80));
    }
    await append('long-split-input', 'user', heartbeat);
    await append('long-split-answer', 'assistant', split('HEARTBEAT_OK short', 'alert' + 'c'.repeat(301)));
    expect(store.getSessionMetadata(metadata.id)?.lastTurnPreview).toBe(('shortalert' + 'c'.repeat(301)).slice(0, 80));
    const { heartbeatReminderOpen } = await import('../utils/heartbeat-response');
    await append('custom', 'user', `<system-reminder>${heartbeatReminderOpen(0)}check</HEARTBEAT></system-reminder>`);
    await append('custom-ack', 'assistant', 'HEARTBEAT_OK short alert');
    expect(store.getSessionMetadata(metadata.id)?.lastTurnPreview).toBe('short alert');
    await append('normal', 'user', 'explain the token');
    await append('literal', 'assistant', 'HEARTBEAT_OK all clear');
    expect(store.getSessionMetadata(metadata.id)?.lastTurnPreview).toBe('HEARTBEAT_OK all clear');
  });

  it.each(['active', 'cold'])('preserves legacy V2 turn evidence in a fork from the %s source', async source => {
    const { createSessionMetadata } = await import('../types/session');
    const { metadata, active } = await create();
    const prefix: SessionMessage[] = [
      { id: 'u', role: 'user', turnId: 'first', content: 'question', timestamp: 't' },
      { id: 'a', role: 'assistant', turnId: 'first', content: 'older answer', timestamp: 't' },
    ];
    for (const message of prefix) active.writer.observe({ kind: 'message-create', message });
    active.writer.observe({ kind: 'turn-update', turn: { id: 'first', rootUserMessageId: 'u', startedAt: 't', status: 'complete' } });
    const expected = { lastTurnPreview: 'older answer', recentUserQueries: ['question'] };
    expect(active.metadata).toMatchObject(expected);
    active.writer.observe({ kind: 'message-create', message: { ...prefix[0], id: 'later', turnId: 'later', content: 'later question' } });
    active.writer.observe({ kind: 'turn-update', turn: { id: 'later', rootUserMessageId: 'later', startedAt: 't', status: 'complete' } });
    expect(await active.writer.flush()).toBe(true);
    if (source === 'cold') await store.releaseSessionTranscriptForBinding(metadata.id);

    const fork = createSessionMetadata('/workspace');
    await store.publishForkSession(fork, prefix, metadata.id);
    expect(store.getSessionMetadata(fork.id)).toMatchObject(expected);
    const reopened = await store.activateSessionTranscript(fork.id);
    owned.push(fork.id);
    expect(reopened?.metadata).toMatchObject(expected);
    expect([...reopened!.writer.projection.turns.keys()]).toEqual(['first']);
  });

  it.each(['V1', 'V2'])('seeds missing summary fields from an older %s transcript', async format => {
    const metadata = format === 'V1' ? await createLegacySession(store, '/workspace') : (await create()).metadata;
    const source = await store.loadSessionTranscript(metadata.id);
    const first = { id: 'old', role: 'user' as const, content: 'old query', timestamp: 't' };
    expect((await store.appendSessionMessages(metadata.id, source.cursor, [first])).ok).toBe(true);
    await store.releaseSessionTranscriptForBinding(metadata.id);
    const rows: SessionMetadata[] = storedRows(testState.home);
    delete rows[0].recentUserQueries;
    delete rows[0].lastTurnPreview;
    seedRows(testState.home, rows);
    expect(store.getSessionMetadata(metadata.id)?.lastTurnPreview).toBeUndefined();
    const restored = await store.loadSessionTranscript(metadata.id);
    expect((await store.appendSessionMessages(metadata.id, restored.cursor, [{ ...first, id: 'new', content: 'new query' }])).ok).toBe(true);
    expect(store.getSessionMetadata(metadata.id)).toMatchObject({
      lastTurnPreview: 'new query', recentUserQueries: ['old query', 'new query'],
    });
  });

  it('publishes a newer query only after its own body revision is durable', async () => {
    const { metadata, active } = await create();
    const append = active.file.append.bind(active.file);
    let firstPublication: SessionMetadata | undefined;
    vi.spyOn(active.file, 'append').mockImplementationOnce(async (...args) => {
      active.writer.observe({ kind: 'message-create', message: { id: 'later', role: 'user', content: 'later', timestamp: 't' } });
      await append(...args);
      [firstPublication] = storedRows(testState.home);
    });
    expect(await active.writer.flush()).toBe(true);
    expect(firstPublication?.id).toBe(metadata.id);
    expect(firstPublication?.lastTurnPreview).toBeUndefined();
    expect(firstPublication?.recentUserQueries).toBeUndefined();
    expect(await active.writer.flush()).toBe(true);
    const [latest] = storedRows(testState.home);
    expect(latest).toMatchObject({ lastTurnPreview: 'later', recentUserQueries: ['later'] });
  });

  it('does not create product directories during cold identity and empty transcript reads', async () => {
    testState.failSyncStorage = true;
    expect(store.getAllSessionMetadata()).toEqual([]);
    expect(store.getSessionMetadata('cold-birth')).toBeNull();
    expect((await store.loadSessionTranscript('cold-birth')).messages).toEqual([]);
    expect(await readdir(join(testState.home, '.myagents'))).toEqual(['sessions.json.pre-sqlite', 'sessions.sqlite']);
    const { metadata, active } = await create({ id: 'cold-birth' });
    expect(metadata.transcriptFormat).toBe(2);
    active.writer.observe({ kind: 'message-create', message: { id: 'u', role: 'user', content: 'admitted', timestamp: 't' } });
    expect((await store.getSessionData(metadata.id))?.messages[0].content).toBe('admitted');
  });

  it('captures full history synchronously and reads paged metadata after flushing the live overlay', async () => {
    const { metadata, active } = await create();
    const add = (id: string) => active.writer.observe({ kind: 'message-create',
      message: { id, role: 'user', content: id, timestamp: 't' } });
    add('first');
    const revision = active.writer.status.liveRevision;
    const full = store.getSessionDataFromMetadata(metadata);
    add('second');
    expect(await full).toMatchObject({ messages: [{ id: 'first' }], transcriptSaveStatus: { liveRevision: revision } });
    const page = await store.withSessionReadSource(metadata.id, (_, snapshot) => {
      add('overlay');
      const source = snapshot()!;
      if (!('projection' in source.rows)) throw Error('Expected V2 projection');
      return { last: [...source.rows.projection.messages.keys()].at(-1), revision: source.metadata.transcriptSaveStatus?.liveRevision };
    });
    expect(page).toEqual({ last: 'overlay', revision: active.writer.status.liveRevision });
  });

  async function preparedBinding() {
    const binding = await import('../session-engine/product-session-binding');
    const source = await create({ id: 'pending-retiring' });
    await binding.resetProductSessionBinding({ sessionId: source.metadata.id, allowLazySessionMaterialization: true });
    const target = await create({ materializationState: 'prepared', materializationSourceSessionId: source.metadata.id });
    binding.setPendingProductSessionMaterialization({
      priorSessionId: source.metadata.id, targetSessionId: target.metadata.id,
      reusingNativeSession: false, snapshotKind: 'owned',
    });
    return { binding, source, target };
  }

  it('waits for writer retirement before claiming a target and runs afterBind under the new identity', async () => {
    const { binding, source, target } = await preparedBinding();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const retire = source.active.retire.bind(source.active);
    const paused = vi.spyOn(source.active, 'retire').mockImplementation(async timeout => { await gate; return retire(timeout); });
    const afterBind = vi.fn(() => { expect(binding.getCurrentProductSessionId()).toBe(target.metadata.id); });
    let settled = false;
    const commit = binding.commitPendingProductSession({ afterBind }).finally(() => { settled = true; });
    try {
      await vi.waitFor(() => expect(paused).toHaveBeenCalled());
      expect(settled).toBe(false);
      expect(afterBind).not.toHaveBeenCalled();
      expect(binding.getCurrentProductSessionId()).toBe(source.metadata.id);
      expect(store.getSessionMetadata(target.metadata.id)?.materializationState).toBe('prepared');
      release();
      await expect(commit).resolves.toMatchObject({ success: true, sessionId: target.metadata.id });
      expect(afterBind).toHaveBeenCalledOnce();
      expect(binding.getPendingProductSessionMaterialization()).toBeNull();
    } finally { release(); await commit.catch(() => undefined); paused.mockRestore(); }
  });

  it.each(['retry', 'rollback'] as const)('keeps an explicit materialization timeout recoverable through %s while source AI content continues', async recovery => {
    const { binding, source, target } = await preparedBinding();
    expect(await source.active.writer.flush()).toBe(true);
    const append = source.active.file.append.bind(source.active.file);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const stalled = vi.spyOn(source.active.file, 'append').mockImplementation(async (...args) => { await gate; return append(...args); });
    source.active.writer.observe({ kind: 'message-create', message: { id: 'u1', role: 'user', content: 'before', timestamp: 't' } });
    expect(await source.active.writer.flush(20)).toBe(false);
    const retire = source.active.retire.bind(source.active);
    const deadline = vi.spyOn(source.active, 'retire').mockImplementation(() => retire(20));
    const afterBind = vi.fn();
    try {
      await expect(binding.commitPendingProductSession({ afterBind })).rejects.toThrow('still finishing');
      expect(afterBind).not.toHaveBeenCalled();
      expect(binding.getCurrentProductSessionId()).toBe(source.metadata.id);
      expect(store.getSessionMetadata(target.metadata.id)?.materializationState).toBe('prepared');
      expect(binding.getPendingProductSessionMaterialization()?.targetSessionId).toBe(target.metadata.id);
      source.active.writer.observe({ kind: 'message-create', message: { id: 'u2', role: 'user', content: 'still usable', timestamp: 't' } });
      expect(source.active.writer.projection.messages.has('u2')).toBe(true);
      release();
      expect(await source.active.writer.flush()).toBe(true);
      if (recovery === 'retry') {
        await expect(binding.commitPendingProductSession({ afterBind })).resolves.toMatchObject({ success: true });
        expect(binding.getCurrentProductSessionId()).toBe(target.metadata.id);
        expect(afterBind).toHaveBeenCalledOnce();
      } else {
        await expect(binding.rollbackPendingProductSession(target.metadata.id)).resolves.toMatchObject({ success: true });
        expect(store.getSessionMetadata(target.metadata.id)).toBeNull();
        expect(binding.getCurrentProductSessionId()).toBe(source.metadata.id);
      }
    } finally { release(); stalled.mockRestore(); deadline.mockRestore(); }
  });

  it('does not claim a target when rollback wins during previous-writer retirement', async () => {
    const { binding, source, target } = await preparedBinding();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const retire = source.active.retire.bind(source.active);
    const paused = vi.spyOn(source.active, 'retire').mockImplementation(async timeout => { await gate; return retire(timeout); });
    const afterBind = vi.fn();
    const commit = binding.commitPendingProductSession({ afterBind });
    try {
      await vi.waitFor(() => expect(paused).toHaveBeenCalled());
      await expect(binding.rollbackPendingProductSession(target.metadata.id)).resolves.toMatchObject({ success: true });
      release();
      await expect(commit).resolves.toMatchObject({ success: false, status: 409 });
      expect(afterBind).not.toHaveBeenCalled();
      expect(binding.getCurrentProductSessionId()).toBe(source.metadata.id);
      expect(store.getSessionMetadata(target.metadata.id)).toBeNull();
    } finally { release(); await commit.catch(() => undefined); paused.mockRestore(); }
  });

  it.each(['complete', 'stopped', 'error'] as const)('returns the assistant own %s terminal from cold V2 history', async status => {
    const { metadata, active } = await create();
    const { ProductTranscriptContent } = await import('./content');
    const content = new ProductTranscriptContent(active.writer);
    content.admitUser({ id: 'u', role: 'user', content: 'query', timestamp: 't' });
    content.append(content.block('text', 'text', { text: '' }), 'text', 'partial');
    expect(active.metadata.lastTurnPreview).toBe('query');
    content.finishTurn(status);
    expect(active.metadata.lastTurnPreview).toBe(status === 'complete' ? 'partial' : 'query');
    expect(await active.writer.flush()).toBe(true);
    await store.releaseSessionTranscriptForBinding(metadata.id);
    const { readLatestSessionResult } = await import('../session-observation');
    expect(await readLatestSessionResult(metadata.id)).toMatchObject({
      text: 'partial', source: 'history', turnId: 'u', terminalStatus: status,
    });
  });

  it('derives user counts, preview and usage once across steered segments, live and on disk', async () => {
    const { metadata, active } = await create();
    const { ProductTranscriptContent } = await import('./content');
    const content = new ProductTranscriptContent(active.writer);
    for (const id of ['u1', 'u2']) {
      content.admitUser({ id, role: 'user', content: id, timestamp: 't' });
      content.append(content.block('text', 'text', { text: '' }), 'text', 'answer');
    }
    content.finishTurn('complete', { usage: { inputTokens: 10, outputTokens: 20 } });
    const expected = { stats: { messageCount: 2, totalInputTokens: 10, totalOutputTokens: 20 }, lastMessagePreview: 'u2' };
    expect(store.getSessionMetadata(metadata.id)).toMatchObject(expected);
    expect(await active.writer.flush()).toBe(true);
    expect(storedRows(testState.home)[0]).toMatchObject(expected);
    content.admitUser({ id: 'u3', role: 'user', content: 'latest query', timestamp: 't' });
    content.append(content.block('next', 'text', { text: '' }), 'text', 'last answer');
    content.finishTurn('complete', { usage: { inputTokens: 3, outputTokens: 4 } });
    expect(store.getSessionMetadata(metadata.id)).toMatchObject({ stats: { messageCount: 3, totalInputTokens: 13, totalOutputTokens: 24 }, lastMessagePreview: 'latest query' });
  });

  it('titles two complete human turns once across interruptions and background activity', async () => {
    const { metadata, active } = await create({ runtime: 'dsh' });
    const { ProductTranscriptContent } = await import('./content');
    const { maybeGenerateTitleAfterTurn } = await import('../session-title-service');
    const content = new ProductTranscriptContent(active.writer);
    const query = vi.fn().mockResolvedValue('标题：修复登录凭据。');
    const trigger = () => maybeGenerateTitleAfterTurn(metadata.id, 'dsh', undefined, undefined, query);
    const turn = (id: string, text: string, answer: string, status: 'stopped' | 'complete' = 'complete') => {
      content.admitUser({ id, role: 'user', content: text, timestamp: 't' });
      content.append(content.block('reply', 'text'), 'text', answer);
      content.finishTurn(status);
    };
    turn('stop', '无关问题', '未完成', 'stopped');
    turn('first', '排查登录', '缺少凭据');
    await trigger();
    expect(query).not.toHaveBeenCalled();
    for (let i = 0; i < 22; i++) {
      turn(`hb-${i}`, '<system-reminder><HEARTBEAT>后台检查</HEARTBEAT></system-reminder>', 'HEARTBEAT_OK');
    }
    turn('second', '怎么修复', '配置凭据');
    await trigger();
    turn('third', '再验证', '已通过');
    await trigger();
    expect(query).toHaveBeenCalledOnce();
    const { prompt } = query.mock.calls[0][0];
    expect(prompt).toContain('排查登录');
    expect(prompt).toContain('配置凭据');
    expect(prompt).not.toMatch(/未完成|后台检查|HEARTBEAT/);
    expect(await active.writer.flush()).toBe(true);
    expect(store.getSessionMetadata(metadata.id)).toMatchObject({
      title: '修复登录凭据', titleSource: 'auto', titleGenAttempts: 1,
    });
  });

  it('checks auto-title CAS against the fresh durable row written by another owner', async () => {
    const { metadata, active } = await create();
    expect(await active.writer.flush()).toBe(true);
    // A separate SessionStore module represents Global Sidecar's own overlay.
    vi.resetModules();
    const globalStore = await import('../SessionStore');
    await globalStore.updateSessionMetadata(metadata.id, { title: 'user choice', titleSource: 'user' });
    expect(store.getSessionMetadata(metadata.id)?.titleSource).not.toBe('user');
    expect(await store.updateSessionMetadata(metadata.id, { title: 'late auto title', titleSource: 'auto' }, current => current.titleSource !== 'user')).toBeNull();
    expect(await active.writer.flush()).toBe(true);
    expect(globalStore.getSessionMetadata(metadata.id)).toMatchObject({ title: 'user choice', titleSource: 'user' });
  });

  it('admits a legitimate birth before any synchronous product directory or metadata access', async () => {
    testState.failSyncStorage = true;
    failWrites(testState.home, true);
    const { metadata, active } = await create();
    const { ProductTranscriptContent } = await import('./content');
    const content = new ProductTranscriptContent(active.writer);
    content.admitUser({ id: 'first', role: 'user', content: 'still usable', timestamp: 't' });
    expect(store.getSessionMetadata(metadata.id)?.id).toBe(metadata.id);
    expect(active.writer.projection.messages.has('first')).toBe(true);
    // A flush deadline only ends the wait; the injected IO failure may settle later.
    await vi.waitFor(() => expect(active.writer.status.state).not.toBe('healthy'));
  });

  it('rejects corrupt live fork sources before publishing a target, while content keeps advancing', async () => {
    const { metadata, active } = await create();
    expect(await active.writer.flush()).toBe(true);
    await store.releaseSessionTranscriptForBinding(metadata.id);
    const path = join(testState.home, '.myagents', 'sessions-v2', `${metadata.id}.jsonl`);
    await writeFile(path, 'invalid transcript header\n');
    const resumed = (await store.activateSessionTranscript(metadata.id))!;
    const { ProductTranscriptContent } = await import('./content');
    const content = new ProductTranscriptContent(resumed.writer);
    content.admitUser({ id: 'new', role: 'user', content: 'continue', timestamp: 't' });
    content.append(content.block('reply', 'text', { text: '' }), 'text', 'new live reply');
    content.finishTurn('complete', { sdkUuid: 'valid-native-anchor' });
    const { createSessionMetadata } = await import('../types/session');
    const fork = createSessionMetadata('/workspace');
    await expect(store.assertCompleteSessionForkSource(metadata.id)).rejects.toThrow('incompletely');
    await expect(store.publishForkSession(fork, transcriptMessages(resumed.writer.projection), metadata.id)).rejects.toThrow('incompletely');
    expect(store.getSessionMetadata(fork.id)).toBeNull();
    content.admitUser({ id: 'next', role: 'user', content: 'still continue', timestamp: 't' });
    expect(resumed.writer.projection.messages.has('next')).toBe(true);
  });

  it('drains the newest revision and owners admitted during the last append before releasing them', async () => {
    const first = await create();
    const { writer } = first.active;
    writer.observe({ kind: 'message-create', message: { id: 'a', role: 'assistant', timestamp: 't', content: 'first' } });
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const append = first.active.file.append.bind(first.active.file);
    const writes = vi.spyOn(first.active.file, 'append').mockImplementationOnce(async (...args) => {
      await blocked;
      await append(...args);
    });
    const saved = vi.fn();
    const draining = store.drainSessionTranscripts().then(saved);
    let second: Awaited<ReturnType<typeof create>>;
    try {
      await vi.waitFor(() => expect(writes).toHaveBeenCalledOnce());
      writer.observe({ kind: 'text-append', messageId: 'a', field: 'text', offset: 5, text: ' again' });
      second = await create();
      second.active.writer.observe({ kind: 'message-create', message: { id: 'b', role: 'user', timestamp: 't', content: 'last' } });
      expect(saved).not.toHaveBeenCalled();
    } finally {
      release();
      await draining;
    }
    expect(first.active.isRevoked).toBe(true);
    expect(second.active.isRevoked).toBe(true);
    // A drained owner stays revoked. Reopen the durable history as on restart.
    (await import('../session-index')).closeSessionIndex();
    vi.resetModules();
    store = await import('../SessionStore');
    expect((await store.getSessionData(first.metadata.id))?.messages.map(m => m.content)).toEqual(['first again']);
    expect((await store.getSessionData(second.metadata.id))?.messages.map(m => m.content)).toEqual(['last']);
  });

  it('retires an outgoing writer before binding changes and retains it if IO is hung', async () => {
    const { metadata, active } = await create();
    expect(await active.writer.flush()).toBe(true);
    let finish!: () => void;
    const realAppend = active.file.append.bind(active.file);
    const append = vi.spyOn(active.file, 'append').mockImplementationOnce(async (...args) => {
      await new Promise<void>(resolve => { finish = resolve; });
      await realAppend(...args);
    });
    active.writer.observe({ kind: 'message-create', message: { id: 'a', role: 'assistant', timestamp: 't', content: 'first' } });
    const flushing = active.writer.flush(10);
    await vi.waitFor(() => expect(append).toHaveBeenCalledOnce());
    await expect(store.releaseSessionTranscriptForBinding(metadata.id, 10)).rejects.toThrow('still finishing');
    expect(store.getActiveSessionTranscript(metadata.id)).toBe(active);
    active.writer.observe({ kind: 'text-append', messageId: 'a', field: 'text', offset: 5, text: ' continues' });
    expect(active.writer.projection.messages.get('a')?.content).toBe('first continues');
    finish();
    await flushing;
    await store.releaseSessionTranscriptForBinding(metadata.id);
    expect(store.getActiveSessionTranscript(metadata.id)).toBeUndefined();
    expect(active.isRevoked).toBe(true);
    expect((await store.getSessionData(metadata.id))?.messages[0].content).toBe('first continues');
    const calls = append.mock.calls.length;
    active.writer.observe({ kind: 'text-append', messageId: 'a', field: 'text', offset: 15, text: ' stale' });
    await new Promise(resolve => setTimeout(resolve, 120));
    expect(append).toHaveBeenCalledTimes(calls);
  });

  it('marks only orphaned cold work interrupted without dropping its observed results', async () => {
    const { metadata, active } = await create();
    active.writer.observe({ kind: 'message-create', message: { id: 'a', role: 'assistant', timestamp: 't', transcriptState: 'streaming', content: [
      { id: 't', type: 'tool_use', tool: { id: 'tool', name: 'Agent', isLoading: true, result: 'partial', subagentCalls: [{ id: 'child', name: 'Read', isLoading: true, result: 'observed' }], subagentLifecycle: { status: 'running', startedAt: 1 } } },
    ] } });
    expect(await active.writer.flush()).toBe(true);
    await store.releaseSessionTranscriptForBinding(metadata.id);
    const restored = await store.activateSessionTranscript(metadata.id);
    const row = restored!.writer.projection.messages.get('a')!;
    expect(row.transcriptState).toBe('interrupted');
    expect(Array.isArray(row.content) && row.content[0].tool).toMatchObject({ isLoading: false, result: 'partial', resultMeta: { status: 'interrupted' }, subagentLifecycle: { status: 'interrupted' }, subagentCalls: [{ isLoading: false, result: 'observed' }] });
  });

  it('publishes a complete fork baseline and hands it off without a source-side target writer', async () => {
    const { createSessionMetadata } = await import('../types/session');
    const legacy: SessionMetadata = { id: 'fork-source', agentDir: '/workspace', title: 'old', createdAt: 't', lastActiveAt: 't' };
    await insertLegacyRow(legacy);
    const rows = [
      { id: 'u', role: 'user' as const, content: 'question', timestamp: 't' },
      { id: 'a', role: 'assistant' as const, content: 'x'.repeat(1024 * 1024), timestamp: 't', sdkUuid: 'native-anchor' },
    ];
    const source = await store.loadSessionTranscript(legacy.id);
    expect((await store.appendSessionMessages(legacy.id, source.cursor, rows)).ok).toBe(true);
    const sourcePath = join(testState.home, '.myagents', 'sessions', `${legacy.id}.jsonl`);
    const sourceBytes = await readFile(sourcePath);
    const target = createSessionMetadata('/workspace', { runtime: 'builtin' });
    // The source may acquire its stable owner while native fork work is running.
    await store.bindLegacyWorkspaceSessions('project-before-promotion', legacy.agentDir);
    testState.beforeTranscriptPublish = async () => {
      expect(store.isHistoryVisibleSession(store.getSessionMetadata(target.id)!)).toBe(false);
      expect(store.getActiveSessionTranscript(target.id)).toBeUndefined();
      await expect(readFile(join(testState.home, '.myagents', 'sessions-v2', `${target.id}.jsonl`))).rejects.toMatchObject({ code: 'ENOENT' });
    };
    await store.publishForkSession(target, rows, legacy.id);
    expect(store.getSessionMetadata(legacy.id)?.transcriptFormat).toBeUndefined();
    expect(store.isHistoryVisibleSession(store.getSessionMetadata(target.id)!)).toBe(true);
    expect(store.getSessionMetadata(target.id)?.projectId).toBe('project-before-promotion');
    expect((await store.getSessionData(target.id))?.messages).toEqual(rows);
    expect(store.getActiveSessionTranscript(target.id)).toBeUndefined();
    expect((await readFile(sourcePath)).equals(sourceBytes)).toBe(true);
    await expect(store.publishForkSession(target, rows, legacy.id)).rejects.toThrow('fresh V2');
  });

  it('waits for healthy slow fork IO and publishes the same target', async () => {
    await insertLegacyRow({ id: 'source', agentDir: '/workspace', title: 'source', createdAt: 't', lastActiveAt: 't' });
    const { createSessionMetadata } = await import('../types/session');
    const target = createSessionMetadata('/workspace');
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    testState.beforeTranscriptPublish = async () => { entered(); await gate; };
    let settled = false;
    const publishing = store.publishForkSession(target, [{ id: 'u', role: 'user', content: 'question', timestamp: 't' }], 'source')
      .finally(() => { settled = true; });
    try {
      await started;
      await new Promise(resolve => setTimeout(resolve, 2100));
      expect(settled).toBe(false);
      expect(store.isHistoryVisibleSession(store.getSessionMetadata(target.id)!)).toBe(false);
    } finally { release(); }
    await publishing;
    expect(store.isHistoryVisibleSession(store.getSessionMetadata(target.id)!)).toBe(true);
    expect((await store.getSessionData(target.id))?.messages[0].content).toBe('question');
  });

  it('gives fork user and nested tool attachments independent target copies', async () => {
    await insertLegacyRow({ id: 'source', agentDir: '/workspace', title: 'source', createdAt: 't', lastActiveAt: 't' });
    const { createSessionMetadata } = await import('../types/session');
    const root = join(testState.home, '.myagents');
    const userPath = join(root, 'attachments', 'source', 'image.png');
    const toolPath = join(root, 'generated', 'source.png');
    await mkdir(join(root, 'attachments', 'source'), { recursive: true });
    await mkdir(join(root, 'generated'), { recursive: true });
    await writeFile(userPath, 'user image');
    await writeFile(toolPath, 'tool image');
    const rows = [{ id: 'u', role: 'user' as const, content: 'question', timestamp: 't',
      attachments: [{ id: 'image', name: 'image.png', mimeType: 'image/png', path: 'source/image.png' }],
    }, { id: 'a', role: 'assistant' as const, timestamp: 't', content: JSON.stringify([{ type: 'tool_use', tool: {
      id: 'parent', name: 'Task', input: {}, subagentCalls: [{ id: 'child', name: 'Read', input: {}, attachments: [{
        kind: 'image', mimeType: 'image/png', savedPath: toolPath, refPath: '/api/attachment/tool/source/tool/source.png',
      }] }],
    } }]) }];
    const original = JSON.stringify(rows);
    const target = createSessionMetadata('/workspace');
    await store.publishForkSession(target, rows, 'source');
    expect(JSON.stringify(rows)).toBe(original);
    const data = (await store.getSessionData(target.id))!;
    const copiedUser = data.messages[0].attachments![0].path;
    const copiedTool = JSON.parse(data.messages[1].content)[0].tool.subagentCalls[0].attachments[0];
    expect(copiedUser.startsWith(target.id + '/')).toBe(true);
    expect(copiedTool.refPath).toContain(`/tool/${target.id}/`);
    await rm(join(root, 'attachments', 'source'), { recursive: true });
    await rm(toolPath);
    expect(await readFile(join(root, 'attachments', copiedUser), 'utf8')).toBe('user image');
    expect(await readFile(copiedTool.savedPath, 'utf8')).toBe('tool image');
  });

  it('fixes V2 at birth even when an inherited snapshot omits the format', async () => {
    const { metadata, active } = await create({ transcriptFormat: undefined });
    expect(metadata.transcriptFormat).toBe(2);
    active.writer.observe({ kind: 'message-create', message: { id: 'u', role: 'user', content: 'hello', timestamp: 't' } });
    active.writer.observe({ kind: 'message-create', message: { id: 'a', role: 'assistant', content: '', timestamp: 't', transcriptState: 'streaming' } });
    active.writer.observe({ kind: 'text-append', messageId: 'a', field: 'text', offset: 0, text: 'unfinished' });
    expect(await active.writer.flush()).toBe(true);
    const bytes = await readFile(join(testState.home, '.myagents', 'sessions-v2', `${metadata.id}.jsonl`), 'utf8');
    expect(bytes).toContain('session-transcript');
    await expect(readFile(join(testState.home, '.myagents', 'sessions', `${metadata.id}.jsonl`))).rejects.toMatchObject({ code: 'ENOENT' });
    await active.revoke();
    vi.resetModules();
    store = await import('../SessionStore');
    const cold = await store.getSessionData(metadata.id);
    expect(cold?.messages.map(message => message.content)).toEqual(['hello', 'unfinished']);
    const rebound = await store.activateSessionTranscript(metadata.id);
    expect(transcriptMessages(rebound!.writer.projection)[1].transcriptState).toBe('interrupted');
  });

  it('keeps accepted birth and live content available while metadata publication fails', async () => {
    failWrites(testState.home, true);
    const { metadata, active } = await create({ materializationState: 'prepared', materializationSourceSessionId: 'pending-test' });
    const claim = await store.claimPreparedSessionForTurnAdmission(metadata.id, 'pending-test', { messageText: 'first' });
    expect(claim.status).toBe('claimed');
    active.writer.observe({ kind: 'message-create', message: { id: 'u', role: 'user', content: 'first', timestamp: 't' } });
    await vi.waitFor(() => expect(active.writer.status.state).not.toBe('healthy'));
    expect(await active.writer.flush(40)).toBe(false);
    expect((await store.getSessionData(metadata.id))?.messages[0].content).toBe('first');
    expect(await store.deleteSession(metadata.id, { kind: 'prepared-materialization-rollback', sourceSessionId: 'pending-test' })).toEqual({ deleted: false, reason: 'precondition-failed' });
    failWrites(testState.home, false);
    expect(await active.writer.flush()).toBe(true);
    expect(active.writer.status.state).toBe('healthy');
    const disk = storedRows(testState.home) as SessionMetadata[];
    expect(disk[0].materializationState).toBeUndefined();
  });

  it('lets rollback win before admission and refuses resurrection in the same owner', async () => {
    const { metadata } = await create({ materializationState: 'prepared', materializationSourceSessionId: 'pending-test' });
    expect(await store.deleteSession(metadata.id, { kind: 'prepared-materialization-rollback', sourceSessionId: 'pending-test' })).toEqual({ deleted: true });
    expect(await store.claimPreparedSessionForTurnAdmission(metadata.id, 'pending-test', {})).toEqual({ status: 'not-found' });
    expect(store.getSessionMetadata(metadata.id)).toBeNull();
  });

  it.each(['jsonl', 'json'])('upgrades a selected V1 .%s once, keeps the source, then appends only to V2', async ext => {
    const meta = await createLegacySession(store, '/workspace', { projectId: 'p', title: 'kept' });
    owned.push(meta.id);
    const original = [
      { id: 'u', role: 'user', timestamp: '2026-01-01', content: '问', attachments: [{ name: 'kept.txt' }] },
      { id: 'a', role: 'assistant', timestamp: '2026-01-02', content: JSON.stringify([{ type: 'text', text: '回答' }]) },
    ];
    const source = join(testState.home, '.myagents/sessions', meta.id + '.' + ext);
    const target = join(testState.home, '.myagents/sessions-v2', meta.id + '.jsonl');
    const bytes = ext === 'json' ? JSON.stringify({ messages: original }) : original.map(m => JSON.stringify(m)).join('\n');
    await writeFile(source, bytes);
    expect(store.getAllSessionMetadata()[0].transcriptFormat).toBeUndefined();
    expect(await store.withSessionReadSource(meta.id, format => format)).toBeUndefined();
    await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' });

    const active = await store.activateSessionTranscript(meta.id);
    expect(active?.metadata).toMatchObject({ id: meta.id, projectId: 'p', title: 'kept', transcriptFormat: 2 });
    const data = await store.getSessionData(meta.id);
    expect(data?.messages[0]).toMatchObject(original[0]);
    expect(JSON.parse(data!.messages[1].content)[0]).toMatchObject({ type: 'text', text: '回答' });
    const { cursor } = await store.loadSessionTranscript(meta.id);
    expect((await store.appendSessionMessages(meta.id, cursor, [
      { id: 'new', role: 'user', content: 'after', timestamp: 't' },
    ])).ok).toBe(true);
    await store.releaseSessionTranscriptForBinding(meta.id);
    const published = await readFile(target);
    expect((await store.activateSessionTranscript(meta.id))?.writer.projection.messages.size).toBe(3);
    expect(await readFile(target)).toEqual(published);
    expect(await readFile(source, 'utf8')).toBe(bytes);
  });

  it('keeps cold preview read-only and invalidates it when the owner upgrades', async () => {
    const { localHistoryWindow } = await import('../history-window');
    const row = await createLegacySession(store, '/workspace');
    const file = join(testState.home, '.myagents/sessions', row.id + '.jsonl');
    await writeFile(file, '{"id":"u","role":"user","content":"readable"}\n');
    const result = await localHistoryWindow(row.id, { sessionId: row.id });
    expect(result.window?.rows[0].id).toBe('u');
    expect(store.getSessionMetadata(row.id)?.transcriptFormat).toBeUndefined();
    owned.push(row.id);
    await store.activateSessionTranscript(row.id);
    const version = result.window!.version;
    await expect(localHistoryWindow(row.id, { sessionId: row.id, version })).rejects.toThrow('SESSION_HISTORY_CHANGED');
  });

  it('blocks concurrent owner activations until publication and preserves concurrent metadata', async () => {
    const row = await createLegacySession(store, '/workspace');
    owned.push(row.id);
    await writeFile(join(testState.home, '.myagents/sessions', row.id + '.jsonl'), '{"role":"user","content":"old"}\n');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const publish = vi.fn(async () => { entered.resolve(); await release.promise; });
    testState.beforeTranscriptPublish = publish;
    const first = store.activateSessionTranscript(row.id);
    await entered.promise;
    const ready = vi.fn();
    const owner = store.activateSessionTranscript(row.id).then(ready);
    try {
      await store.updateSessionMetadata(row.id, { title: 'renamed' });
      expect(store.getSessionMetadata(row.id)?.transcriptFormat).toBeUndefined();
      expect(store.getActiveSessionTranscript(row.id)).toBeUndefined();
      expect(ready).not.toHaveBeenCalled();
    } finally {
      release.resolve();
    }
    const active = await first;
    await owner;
    expect(ready).toHaveBeenCalledWith(active);
    expect(ready).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledOnce();
    expect(store.getActiveSessionTranscript(row.id)?.metadata).toMatchObject({ transcriptFormat: 2, title: 'renamed' });
  });

  it('binds a metadata-only legacy session to V2 before its first write', async () => {
    const row = await createLegacySession(store, '/workspace');
    owned.push(row.id);
    const active = await store.activateSessionTranscript(row.id);
    expect(active?.metadata.transcriptFormat).toBe(2);
    const { cursor } = await store.loadSessionTranscript(row.id);
    expect((await store.appendSessionMessages(row.id, cursor, [
      { id: 'first', role: 'user', content: 'hello', timestamp: 't' },
    ])).ok).toBe(true);
    await store.releaseSessionTranscriptForBinding(row.id);
    expect((await store.getSessionData(row.id))?.messages.map(m => m.id)).toEqual(['first']);
    expect(await readdir(join(testState.home, '.myagents/sessions'))).toEqual([]);
  });

  it.each(['stopped', 'error'] as const)('retains a V1 assistant %s result without inventing turn IDs', async terminalStatus => {
    const { readLatestSessionResult } = await import('../session-observation');
    const row = await createLegacySession(store, '/workspace');
    owned.push(row.id);
    const message = { id: 'reply', role: 'assistant', content: 'unfinished', timestamp: 't', completionState: 'partial', terminalStatus };
    await writeFile(join(testState.home, '.myagents/sessions', row.id + '.jsonl'), JSON.stringify(message));
    await store.activateSessionTranscript(row.id);
    await store.releaseSessionTranscriptForBinding(row.id);
    expect(await readLatestSessionResult(row.id)).toMatchObject({ text: 'unfinished', source: 'history', terminalStatus });
  });

  it.each(fixtures.legacySnapshots)('checks legacy JSON ownership on read, upgrade and fallback %j', async ({ snapshot, accepted }) => {
    const row = await createLegacySession(store, '/workspace', { projectId: 'project' });
    const file = join(testState.home, '.myagents/sessions', row.id + '.json');
    const bytes = JSON.stringify({ ...snapshot, messages: [{ id: 'foreign', role: 'user', content: 'foreign' }] });
    await writeFile(file, bytes);
    if (accepted) {
      owned.push(row.id);
      expect((await store.getSessionData(row.id))?.messages).toHaveLength(1);
      expect((await store.activateSessionTranscript(row.id))?.metadata.transcriptFormat).toBe(2);
      expect(await readFile(file, 'utf8')).toBe(bytes);
      return;
    }
    expect((await store.getSessionData(row.id))?.transcriptRecovery).toBe('unavailable');
    expect(await store.activateSessionTranscript(row.id)).toBeUndefined();
    await expect(store.loadSessionTranscript(row.id)).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe(bytes);
    expect(store.getSessionMetadata(row.id)?.transcriptFormat).toBeUndefined();
    await expect(readFile(join(testState.home, '.myagents/sessions-v2', row.id + '.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves the exact JSON snapshot when the fallback writer needs JSONL', async () => {
    const row = await createLegacySession(store, '/workspace', { projectId: 'same' });
    const dir = join(testState.home, '.myagents/sessions');
    const bytes = JSON.stringify({ id: row.id, projectId: 'same', agentDir: '/old', extra: 42,
      messages: [{ id: 'one', role: 'user', content: 'old' }] });
    await writeFile(join(dir, row.id + '.json'), bytes);
    testState.beforeTranscriptPublish = async () => { throw Error('volume busy'); };
    expect(await store.activateSessionTranscript(row.id)).toBeUndefined();
    const snapshot = await store.loadSessionTranscript(row.id);
    expect(snapshot.messages.map(m => m.id)).toEqual(['one']);
    const original = (await readdir(dir)).find(name => name.startsWith(row.id + '.json.') && name.endsWith('.bak'));
    expect(original).toBeDefined();
    expect(await readFile(join(dir, original!), 'utf8')).toBe(bytes);
  });

  it('keeps the fallback writer usable after failed publication and upgrades on next activation', async () => {
    const row = await createLegacySession(store, '/workspace');
    owned.push(row.id);
    const file = join(testState.home, '.myagents/sessions', row.id + '.jsonl');
    await writeFile(file, '{"id":"u","role":"user","timestamp":"t","content":"old"}\n');
    testState.beforeTranscriptPublish = async () => { throw new Error('simulated volume error'); };
    expect(await store.activateSessionTranscript(row.id)).toBeUndefined();
    expect(store.getSessionMetadata(row.id)?.transcriptFormat).toBeUndefined();
    const { cursor } = await store.loadSessionTranscript(row.id);
    testState.beforeTranscriptPublish = undefined;
    expect((await store.appendSessionMessages(row.id, cursor, [
      { id: 'fallback', role: 'user', content: 'kept', timestamp: 't' },
    ])).ok).toBe(true);
    expect(await readdir(join(testState.home, '.myagents/sessions-v2'))).toEqual([]);
    const restored = await store.activateSessionTranscript(row.id);
    expect([...restored!.writer.projection.messages.keys()]).toEqual(['u', 'fallback']);
  });

  it('adopts an interrupted V2 publication without rewriting either file or choosing a newer V1', async () => {
    const row = await createLegacySession(store, '/workspace');
    owned.push(row.id);
    const file = join(testState.home, '.myagents/sessions', row.id + '.jsonl');
    const target = join(testState.home, '.myagents/sessions-v2', row.id + '.jsonl');
    await writeFile(file, '{"id":"u","role":"user","content":"original"}\n');
    failWrites(testState.home, true);
    expect(await store.activateSessionTranscript(row.id)).toBeUndefined();
    expect(store.getSessionMetadata(row.id)?.transcriptFormat).toBeUndefined();
    const published = await readFile(target);
    failWrites(testState.home, false);
    await writeFile(file, '{"id":"u","role":"user","content":"different"}\n');
    const active = await store.activateSessionTranscript(row.id);
    expect(active?.writer.projection.messages.get('u')?.content).toBe('original');
    expect(await readFile(target)).toEqual(published);
    expect(await readFile(file, 'utf8')).toContain('different');
  });

  it.each(['broken', 'duplicate'])('does not publish a partial conversion over a %s source', async kind => {
    const row = await createLegacySession(store, '/workspace');
    const file = join(testState.home, '.myagents/sessions', row.id + '.jsonl');
    const valid = '{"id":"u","role":"user","content":"original"}';
    const source = valid + '\n' + (kind === 'broken' ? '{' : valid);
    await writeFile(file, source);
    expect(await store.activateSessionTranscript(row.id)).toBeUndefined();
    expect(store.getSessionMetadata(row.id)?.transcriptFormat).toBeUndefined();
    expect(await readFile(file, 'utf8')).toBe(source);
    await expect(readFile(join(testState.home, '.myagents/sessions-v2', row.id + '.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves the legacy writer and refuses to reinterpret conflicting V2 evidence', async () => {
    const metadata: SessionMetadata = { id: 'legacy-session', agentDir: '/workspace', title: 'old', createdAt: 't', lastActiveAt: 't' };
    await insertLegacyRow(metadata);
    const snapshot = await store.loadSessionTranscript(metadata.id);
    const row = { id: 'u', role: 'user' as const, content: 'old history', timestamp: 't' };
    expect((await store.appendSessionMessages(metadata.id, snapshot.cursor, [row])).ok).toBe(true);
    expect(await readFile(join(testState.home, '.myagents', 'sessions', `${metadata.id}.jsonl`), 'utf8')).toBe(JSON.stringify(row) + '\n');
    expect((await store.getSessionData(metadata.id))?.messages).toEqual([row]);
    const { metadata: v2, active } = await create();
    expect(await active.writer.flush()).toBe(true);
    await writeFile(join(testState.home, '.myagents', 'sessions-v2', `${metadata.id}.jsonl`), await readFile(join(testState.home, '.myagents', 'sessions-v2', `${v2.id}.jsonl`)));
    await expect(store.loadSessionTranscript(metadata.id)).rejects.toThrow('Conflicting');
    expect((await store.appendSessionMessages(metadata.id, snapshot.cursor, [row])).ok).toBe(false);
  });

  it('commits a new native binding in memory independently of rewind publication', async () => {
    const { metadata, active } = await create({ runtime: 'codex', runtimeSessionId: 'native-old' });
    const rows = ['u1', 'a1', 'u2', 'a2'].map((id, i) => ({ id, role: i % 2 ? 'assistant' as const : 'user' as const, content: id, timestamp: 't' }));
    for (const message of rows) active.writer.observe({ kind: 'message-create', message });
    expect(await active.writer.flush()).toBe(true);
    failWrites(testState.home, true);
    const result = await store.commitCodexConversationRewind({ sessionId: metadata.id, sourceRuntimeSessionId: 'native-old', replacementRuntimeSessionId: 'native-new', sourceMessages: rows, targetMessages: rows.slice(0, 2) });
    expect(result.success).toBe(true);
    expect(store.getSessionMetadata(metadata.id)?.runtimeSessionId).toBe('native-new');
    expect((await store.resolvePendingConversationMutation(metadata.id)).success).toBe(true);
    expect(await active.writer.flush(40)).toBe(false);
    active.writer.observe({ kind: 'message-create', message: { id: 'u3', role: 'user', content: 'continue', timestamp: 't' } });
    expect((await store.getSessionData(metadata.id))?.messages.map(message => message.id)).toEqual(['u1', 'a1', 'u3']);
    failWrites(testState.home, false);
    expect(await active.writer.flush()).toBe(true);
    expect(active.hasPendingMutation).toBe(false);
    const disk = storedRows(testState.home) as SessionMetadata[];
    expect(disk[0]).toMatchObject({ runtimeSessionId: 'native-new' });
    expect(disk[0].pendingConversationMutation).toBeUndefined();
  });
});
