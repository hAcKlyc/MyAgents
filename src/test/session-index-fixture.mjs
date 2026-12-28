// Isolated database fixtures for tests and local smoke scripts. The desktop
// migration and its interrupted states are exercised separately in Rust.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function fixture(home, run) {
  const db = new DatabaseSync(join(home, '.myagents/sessions.sqlite/index.db'));
  try { return run(db); } finally { db.close(); }
}

export function createTestIndex(home, rows = []) {
  const dir = join(home, '.myagents/sessions.sqlite');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '..', 'sessions.json.pre-sqlite'), '[]', { flag: 'wx' });
  const identity = randomUUID();
  writeFileSync(join(dir, 'identity'), identity, { flag: 'wx' });
  fixture(home, db => {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec(readFileSync(new URL('../../src-tauri/src/session_index.sql', import.meta.url), 'utf8'));
    db.exec(readFileSync(new URL('../../src-tauri/src/session_compatibility.sql', import.meta.url), 'utf8'));
    db.exec(readFileSync(new URL('../../src-tauri/src/session_recovery.sql', import.meta.url), 'utf8'));
    db.prepare('INSERT INTO catalog VALUES(1,?,0,0)').run(identity);
  });
  if (rows.length) seedRows(home, rows);
}

export function seedRows(home, rows) {
  fixture(home, db => {
    db.exec('BEGIN IMMEDIATE; DELETE FROM sessions; UPDATE catalog SET seq=seq+1,last_delete=seq+1;');
    const add = db.prepare('INSERT INTO sessions VALUES(?,?,(SELECT seq FROM catalog))');
    for (const row of rows) add.run(row.id, JSON.stringify(row));
    db.exec('COMMIT');
  });
}

export function storedRows(home) {
  return fixture(home, db => db.prepare('SELECT body FROM sessions ORDER BY rowid').all().map(row => JSON.parse(row.body)));
}

export function failWrites(home, fail, retirementOnly = false) {
  const target = retirementOnly
    ? "sessions WHEN json_extract(OLD.body,'$.pendingDshMutation.kind')='dsh-rewind' AND json_type(NEW.body,'$.pendingDshMutation') IS NULL"
    : 'catalog';
  fixture(home, db => db.exec(fail
    ? `CREATE TRIGGER IF NOT EXISTS write_error BEFORE UPDATE ON ${target} BEGIN SELECT RAISE(ABORT, 'injected metadata failure'); END`
    : 'DROP TRIGGER IF EXISTS write_error'));
}
