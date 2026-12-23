import { existsSync, mkdirSync, readFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
  await store.writeMetadata(tx => {
    tx.select(['one']);
    tx.save([]);
    tx.reserveRemoval('one', 'all');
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
