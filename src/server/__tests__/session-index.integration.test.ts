import { existsSync, readdirSync, mkdirSync, readFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fixtures from '../../shared/fixtures/session-transcript-v2.json';
import { createTestIndex, seedRows, storedRows } from '../../test/session-index-fixture.mjs';

let home: string;
let path: string;
let peer: DatabaseSync;
let store: typeof import('../session-index');
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'myagents-index-中文 #%-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.resetModules();
  createTestIndex(home);
  seedRows(home, [
    { id: 'one', agentDir: '/w', title: 'old', projectId: null, extra: { keep: [null, 'a'] } },
    { id: 'two', agentDir: '/w', projectId: 'project' },
    { id: 'legacy', agentDir: '/w' },
  ]);
  path = join(home, '.myagents/sessions.sqlite/index.db');
  peer = new DatabaseSync(path);
  store = await import('../session-index');
});
afterEach(() => {
  store.closeSessionIndex();
  peer.close();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function catalog() {
  return peer.prepare('SELECT seq,last_delete FROM catalog').get();
}

it('consumes a single revision for multiple rows and skips no-op writes', async () => {
  const scope = ['one', 'two'];
  await store.writeMetadata(tx => tx.save(tx.select(scope)));
  expect(catalog()).toEqual({ seq: 1, last_delete: 1 });
  await store.writeMetadata(tx => {
    const rows = tx.select(scope);
    for (const row of rows) row.title = 'renamed';
    tx.save(rows);
  });
  expect(peer.prepare('SELECT rev FROM sessions ORDER BY rowid').all()).toEqual([{ rev: 2 }, { rev: 2 }, { rev: 1 }]);
  expect(store.readMetadata('legacy').map(row => row.id)).toEqual(['legacy']);
  await store.writeMetadata(tx => {
    tx.select(['two']);
    tx.save([]);
  });
  expect(catalog()).toEqual({ seq: 3, last_delete: 3 });
  expect(store.readMetadata(scope)).toEqual([expect.objectContaining({ title: 'renamed', projectId: null, extra: { keep: [null, 'a'] } })]);
});

it('uses one indexed read for a batch regardless of unrelated history', () => {
  seedRows(home, Array.from({ length: 512 }, (_, i) => ({ id: 'id-' + i, agentDir: '/w' })));
  store.readMetadata(['id-0']); // Open and verify the database outside the measurement.
  // A prepared statement can still be executed once per ID.
  const reads = [
    vi.spyOn(StatementSync.prototype, 'all'),
    vi.spyOn(StatementSync.prototype, 'get'),
    vi.spyOn(StatementSync.prototype, 'iterate'),
  ];
  const executions = () => reads.flatMap(read => read.mock.contexts);
  try {
    expect(store.readMetadata([])).toEqual([]);
    expect(executions()).toHaveLength(0);
    const ids = ['id-4', 'id-77', 'id-500'];
    expect(store.readMetadata([...ids, 'missing', ids[0]]).map(row => row.id)).toEqual(ids);
    expect(executions()).toHaveLength(1);
    const [statement] = executions() as StatementSync[];
    // Ask SQLite about the actual bound query. A full scan followed by a JS
    // filter (or a non-indexed WHERE) would return the same three rows.
    const plan = peer.prepare('EXPLAIN QUERY PLAN ' + statement.expandedSQL).all();
    expect(plan.some(row => /\bSEARCH sessions\b/i.test(String(row.detail)))).toBe(true);
  } finally {
    for (const read of reads) read.mockRestore();
  }
});

it('yields on writer contention and merges against the last committed row', async () => {
  const before = store.readMetadata(['one']);
  peer.exec("BEGIN IMMEDIATE; UPDATE catalog SET seq=seq+1; UPDATE sessions SET body=json_set(body,'$.title','peer'),rev=2 WHERE id='one'");
  expect(store.readMetadata(['one'])).toEqual(before);
  const release = setTimeout(() => peer.exec('COMMIT'), 35);
  try {
    await store.writeMetadata(tx => {
      const rows = tx.select(['one']);
      rows[0].userTags = ['Tag'];
      tx.save(rows);
    });
  } finally { clearTimeout(release); }
  expect(storedRows(home)[0]).toMatchObject({ title: 'peer', userTags: ['Tag'] });
  expect(catalog()?.seq).toBe(3);
});

it('rolls back a multi-row write and its version on the second row error', async () => {
  peer.exec("CREATE TRIGGER reject_second BEFORE UPDATE ON sessions WHEN NEW.id='two' BEGIN SELECT RAISE(ABORT,'full'); END");
  const before = storedRows(home);
  const published = vi.fn();
  await expect(store.writeMetadata(tx => {
    tx.afterCommit(published);
    const rows = tx.select(['one', 'two']);
    for (const row of rows) row.title = 'discarded';
    tx.save(rows);
  })).rejects.toThrow('full');
  expect(published).not.toHaveBeenCalled();
  expect(catalog()?.seq).toBe(1);
  expect(storedRows(home)).toEqual(before);
});

it('keeps the v1 snapshot and deletion history when compatibility setup runs again', () => {
  expect(peer.prepare('SELECT * FROM session_compatibility').all()).toEqual([]);
  peer.exec("INSERT INTO session_compatibility VALUES(1,'stamp','digest',1); DELETE FROM sessions WHERE id='two'");
  peer.exec(readFileSync(new URL('../../../src-tauri/src/session_compatibility.sql', import.meta.url), 'utf8'));
  expect(peer.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 });
  expect(peer.prepare('SELECT * FROM session_compatibility').all()).toEqual([
    { id: 1, stamp: 'stamp', digest: 'digest', exported_seq: 1 },
  ]);
  expect(peer.prepare('SELECT id FROM deleted_sessions').all()).toEqual([{ id: 'two' }]);
  expect(() => peer.exec("INSERT INTO session_compatibility VALUES(2,'other','other',2)")).toThrow(/CHECK/);
});

it('records the old ID of a rename without requiring a file removal', async () => {
  await store.writeMetadata(tx => {
    const [row] = tx.select(['one', 'renamed']);
    tx.save([{ ...row, id: 'renamed' }]);
  });
  expect(store.pendingRemovals()).toEqual([]);
  expect(peer.prepare('SELECT id FROM deleted_sessions').all()).toEqual([{ id: 'one' }]);
  expect(store.readMetadata(['renamed'])).toHaveLength(1);
  expect(catalog()).toEqual({ seq: 2, last_delete: 2 });
});

it('refuses replaced or missing stores even if old JSON exists', () => {
  expect(store.readMetadata(['one'])).toHaveLength(1);
  store.closeSessionIndex();
  peer.close();
  writeFileSync(join(home, '.myagents/sessions.json'), '[]');
  renameSync(path, path + '.saved');
  expect(() => store.readMetadata(['one'])).toThrow();
  expect(existsSync(path)).toBe(false);
  renameSync(path + '.saved', path);
  peer = new DatabaseSync(path);
  peer.exec("UPDATE catalog SET store_id='foreign'");
  expect(() => store.readMetadata(['one'])).toThrow(/inconsistent/);
});

it.each(['legacy', 'v2'])('keeps %s history and the row on deferred COMMIT failure', async format => {
  const api = await import('../SessionStore');
  const dir = join(home, '.myagents', format === 'v2' ? 'sessions-v2' : 'sessions');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'one.jsonl');
  writeFileSync(file, 'intact');
  if (format === 'v2') peer.exec("UPDATE sessions SET body=json_set(body,'$.transcriptFormat',2) WHERE id='one'");
  peer.exec(`CREATE TABLE reject(id TEXT REFERENCES sessions(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER reject_commit AFTER DELETE ON sessions BEGIN INSERT INTO reject VALUES(OLD.id); END`);
  expect(await api.deleteSession('one', { kind: 'user-delete' })).toEqual({ deleted: false, reason: 'io-error' });
  expect(readFileSync(file, 'utf8')).toBe('intact');
  expect(store.readMetadata(['one'])).toHaveLength(1);
  expect(store.pendingRemovals()).toHaveLength(0);
  expect(peer.prepare('SELECT id FROM deleted_sessions').all()).toEqual([]);
  expect(catalog()?.seq).toBe(1);
});

it('resumes abandoned DSH removal and reserves the filename until all files are gone', async () => {
  const api = await import('../SessionStore');
  const files = ['sessions/one.jsonl', 'sessions/one.json', 'sessions-v2/one.jsonl',
    'attachments/one/test', 'generated/tool-attachments/one/test'].map(name => join(home, '.myagents', name));
  for (const file of files) {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, 'old');
  }
  const [old] = store.readMetadata(['one']);
  const removal = await store.captureRemoval('one', 'all');
  await store.writeMetadata(tx => {
    tx.select(['one']);
    tx.save([]);
    tx.reserveRemoval(removal);
  });
  store.closeSessionIndex();
  await expect(store.writeMetadata(tx => {
    tx.select(['ONE']);
    tx.save([{ ...old, id: 'ONE' }]);
  })).rejects.toThrow('pending');
  await api.resumeSessionRemovals();
  await api.resumeSessionRemovals();
  expect(store.pendingRemovals()).toHaveLength(0);
  expect(files.filter(file => existsSync(file))).toEqual([]);
  expect(store.readMetadata(['two'])).toHaveLength(1);
  expect(peer.prepare('SELECT id FROM deleted_sessions WHERE id=?').get('ONE')).toEqual({ id: 'one' });

  // A compatibility import must skip this name, but a normal birth can reuse
  // it after cleanup. Deleting the new row keeps a single case-insensitive ID.
  await store.writeMetadata(tx => {
    tx.select(['ONE']);
    tx.save([{ ...old, id: 'ONE' }]);
  });
  await store.writeMetadata(tx => {
    tx.select(['ONE']);
    tx.save([]);
  });
  expect(peer.prepare('SELECT id FROM deleted_sessions').all()).toEqual([{ id: 'one' }]);
});

it('waits for the V2 deletion outcome when the writer is busy for over two seconds', async () => {
  const api = await import('../SessionStore');
  peer.exec("UPDATE sessions SET body=json_set(body,'$.transcriptFormat',2) WHERE id='one'; BEGIN IMMEDIATE");
  const release = setTimeout(() => peer.exec('COMMIT'), 2500);
  try {
    expect(await api.deleteSession('one', { kind: 'user-delete' })).toEqual({ deleted: true });
    expect(store.readMetadata(['one'])).toHaveLength(0);
  } finally {
    clearTimeout(release);
    if (peer.isTransaction) peer.exec('ROLLBACK');
  }
}, 8000);

it('intersects exact HTTP fallback IDs with workspace ownership before projection', async () => {
  const api = await import('../SessionStore');
  expect(api.listStoredSessions(null, [])).toEqual([]);
  expect(api.listStoredSessions('/other', ['legacy'])).toEqual([]);
  expect(api.listStoredSessions('/w', ['legacy', 'legacy', 'two']).map(row => row.id)).toEqual(['legacy']);
  expect(api.listStoredSessions(null, ['two']).map(row => row.id)).toEqual(['two']);
  expect(api.listStoredSessions('/w', ['one'])).toEqual([]); // explicit null is not a legacy path claim
});

function transcript(name: string, body: string): string {
  const file = join(home, '.myagents', name);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, body);
  return file;
}

it.each(['changed', 'untracked', 'busy', 'nested-add', 'nested-edit'])('retains %s pending files and still finishes an independent delete', async mode => {
  const api = await import('../SessionStore');
  const file = transcript('sessions-v2/one.jsonl', 'old');
  const other = transcript('sessions/two.jsonl', 'old');
  const attachment = transcript('generated/tool-attachments/one/turn/file', 'old');
  const first = await store.captureRemoval('one', 'all');
  const second = await store.captureRemoval('two', 'legacy');
  await store.writeMetadata(tx => {
    tx.select(['one', 'two']);
    tx.save([]);
    tx.reserveRemoval(first);
    tx.reserveRemoval(second);
  });
  if (mode === 'nested-add') transcript('generated/tool-attachments/one/turn/new', 'new attachment');
  if (mode === 'nested-edit') writeFileSync(attachment, 'changed in place');
  if (mode === 'changed') writeFileSync(file, 'old + new turn from a downgraded writer');
  if (mode === 'untracked') peer.exec("DELETE FROM removal_evidence WHERE id='one'");
  if (mode === 'busy') mkdirSync(join(home, '.myagents/session-locks/one.jsonl.lock'), { recursive: true });
  const before = readFileSync(file);
  await api.resumeSessionRemovals();
  expect(readFileSync(file)).toEqual(before);
  expect(readFileSync(attachment, 'utf8')).toBe(mode === 'nested-edit' ? 'changed in place' : 'old');
  expect(existsSync(other)).toBe(false);
  expect(store.pendingRemovals()).toEqual([{ id: 'one', scope: 'all' }]);
  expect(peer.prepare("SELECT id FROM removal_evidence WHERE id='two'").get()).toBeUndefined();
});

it('never represents a reserved identity as a deleted session', async () => {
  const api = await import('../SessionStore');
  peer.exec("INSERT INTO unresolved_sessions VALUES('ambiguous')");
  expect(() => api.getSessionMetadata('Ambiguous')).toThrow('recovery');
  expect(api.getSessionMetadata('missing')).toBeNull();
  expect(api.getSessionMetadata('two')?.id).toBe('two');
});

it('keeps a reverse conflict from resolving a pending rewind or changing the native binding', async () => {
  const api = await import('../SessionStore');
  const row = { ...store.readMetadata(['one'])[0], runtimeSessionId: 'before', pendingConversationMutation: {
    schemaVersion: 1, kind: 'codex-rewind', sourceRuntimeSessionId: 'before', replacementRuntimeSessionId: 'after',
    sourceMessageCount: 2, targetMessageCount: 1,
  } };
  peer.prepare("UPDATE sessions SET body=? WHERE id='one'").run(JSON.stringify(row));
  const legacy = transcript('sessions/one.jsonl', '{"role":"user","content":"one"}\n');
  const v2 = transcript('sessions-v2/one.jsonl', 'other');
  expect(await api.resolvePendingConversationMutation('one')).toMatchObject({ success: false, reason: 'storage_consistency_error' });
  expect(store.readMetadata(['one'])[0]).toEqual(row);
  expect(existsSync(legacy) && existsSync(v2)).toBe(true);
});

it('reads legacy history without migrating, masking bad records or losing valid neighbors', async () => {
  const api = await import('../SessionStore');
  const good = '{"role":"user","content":"kept"}';
  const bad = transcript('sessions/one.json', '{"messages":{"unknown":"important"}}');
  const healthy = transcript('sessions/two.json', '{"messages":[' + good + ']}');
  const partial = transcript('sessions/legacy.jsonl', good + '\nnull\n{bad\n' + good);
  const all = await Promise.all(api.getAllSessionMetadata().map(row => api.getSessionDataFromMetadata(row)));
  expect(all[0]).toMatchObject({ transcriptRecovery: 'unavailable', messages: [] });
  expect(all[1].messages).toHaveLength(1);
  expect(all[2].transcriptRecovery).toBe('incomplete');
  expect(all[2].messages).toHaveLength(2);
  await expect(api.loadSessionTranscript('one')).rejects.toThrow();
  expect(readFileSync(bad, 'utf8')).toContain('important');
  expect(existsSync(healthy)).toBe(true);
  expect(readFileSync(partial, 'utf8')).toContain('{bad');
});

it.each(['jsonl', 'json'])('reads and continues V2 without touching a newer legacy .%s copy', async ext => {
  const api = await import('../SessionStore');
  const id = 'fixture-session';
  const row = { id, agentDir: '/w', transcriptFormat: 2 };
  peer.prepare('INSERT INTO sessions VALUES(?,?,1)').run(id, JSON.stringify(row));
  const wire = fixtures.cases.find(item => item.name === 'interrupted-open-turn')!.wire;
  const file = transcript('sessions-v2/' + id + '.jsonl', wire);
  const stamp = api.historyFileStamp(id, 2);
  const messages = [{ id: 'other', role: 'user', content: 'only in V1' }];
  const original = ext === 'json' ? JSON.stringify({ messages }) : JSON.stringify(messages[0]) + '\n';
  const legacy = transcript('sessions/' + id + '.' + ext, original);
  expect(api.historyFileStamp(id, 2)).toBe(stamp);
  const cold = await api.getSessionData(id);
  expect(cold?.transcriptRecovery).toBeUndefined();
  expect(cold?.messages.map(m => m.id)).toEqual(['u1', 'a1']);
  const { cursor } = await api.loadSessionTranscript(id);
  expect((await api.appendSessionMessages(id, cursor, [{
    id: 'new-turn', role: 'user', content: 'continued on V2', timestamp: new Date().toISOString(),
  }])).ok).toBe(true);
  expect(api.getActiveSessionTranscript(id)?.writer.status.state).toBe('healthy');
  await api.releaseSessionTranscriptForBinding(id);
  expect((await api.getSessionData(id))?.messages.map(m => m.id)).toEqual(['u1', 'a1', 'new-turn']);
  expect(readFileSync(file, 'utf8')).toContain('continued on V2');
  expect(readFileSync(legacy, 'utf8')).toBe(original);
  expect(await api.deleteSession(id, { kind: 'user-delete' })).toEqual({ deleted: true });
  expect(existsSync(file)).toBe(false);
  expect(readFileSync(legacy, 'utf8')).toBe(original);
});

it.each(['invalid-header', 'invalid-tail'])('opens %s history quietly and retains new content separately on retirement', async mode => {
  const api = await import('../SessionStore');
  const { readTranscriptFile } = await import('../session-transcript/file');
  const id = 'fixture-session';
  const row = { id, agentDir: '/w', transcriptFormat: 2 };
  peer.prepare('INSERT INTO sessions VALUES(?,?,1)').run(id, JSON.stringify(row));
  const wire = fixtures.cases.find(item => item.name === 'interrupted-open-turn')!.wire;
  const source = mode === 'invalid-header' ? 'bad header\n' : wire + '{"invalid":true}\n';
  const file = transcript('sessions-v2/' + id + '.jsonl', source);
  const legacy = transcript('sessions/' + id + '.jsonl', '{"role":"user","content":"only in V1"}\n');
  const active = (await api.activateSessionTranscript(id))!;
  expect(active.writer.caughtUp).toBe(true);
  expect((await api.getSessionData(id))?.transcriptRecovery).toBe(mode === 'invalid-header' ? 'unavailable' : 'incomplete');
  expect((await api.getSessionData('two'))?.id).toBe('two');
  const notify = vi.fn();
  const unsubscribe = api.subscribeTranscriptSaveStatus(notify);
  active.writer.observe({ kind: 'message-create', message: {
    id: 'new-turn', role: 'user', content: 'new content', timestamp: new Date().toISOString(),
  } });
  expect(notify).toHaveBeenCalledOnce();
  unsubscribe();
  await expect(api.drainSessionTranscripts()).rejects.toThrow('still saving');
  await api.releaseSessionTranscriptForBinding(id);
  const dir = join(home, '.myagents/sessions-v2');
  const copies = readdirSync(dir).filter(name => name.endsWith('.recovery'));
  expect(copies).toHaveLength(1);
  const saved = await readTranscriptFile(join(dir, copies[0]), id);
  expect(saved.projection.messages.get('new-turn')?.content).toBe('new content');
  expect(readFileSync(file, 'utf8')).toEqual(source);
  expect(readFileSync(legacy, 'utf8')).toContain('only in V1');
  expect(store.readMetadata([id])[0]).toEqual(row);
});
