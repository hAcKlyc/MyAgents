// Only the desktop host can activate a store. Never use SQLite's default
// create-on-open behavior here, even for a previously empty user profile.
import { readFileSync, statSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isValidProductSessionId } from '../shared/transcriptFormat';
import { getToolAttachmentRoot } from './utils/path-safety';
import type { SessionMetadata } from './types/session';

const directory = join(homedir(), '.myagents', 'sessions.sqlite');
const file = join(directory, 'index.db');
let connection: { db: DatabaseSync; inode: number; device: number } | undefined;

function database(): DatabaseSync {
    const { ino, dev } = statSync(file);
    if (connection) {
        if (connection.inode !== ino || connection.device !== dev) throw new Error('Session index changed while in use');
        return connection.db;
    }
    statSync(join(directory, '..', 'sessions.json.pre-sqlite'));
    const identity = readFileSync(join(directory, 'identity'), 'utf8');
    const db = new DatabaseSync(pathToFileURL(file).href + '?mode=rw');
    try {
        db.exec('PRAGMA busy_timeout=0; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON;');
        const state = db.prepare(`SELECT store_id FROM catalog WHERE id=1
            AND (SELECT application_id FROM pragma_application_id)=1296124233
            AND (SELECT user_version FROM pragma_user_version)=1
            AND (SELECT journal_mode FROM pragma_journal_mode)='wal'
            AND (SELECT synchronous FROM pragma_synchronous)=2
            AND (SELECT fullfsync FROM pragma_fullfsync)=1`).get();
        if (!identity || state?.store_id !== identity) throw new Error('Unsupported or inconsistent session index');
        connection = { db, inode: ino, device: dev };
        return db;
    } catch (error) {
        db.close();
        throw error;
    }
}

export function closeSessionIndex(): void {
    connection?.db.close();
    connection = undefined;
}

export type RemovalScope = 'legacy' | 'v2' | 'fork' | 'all';

export function pendingRemovals(id?: string): { id: string; scope: RemovalScope }[] {
    const sql = 'SELECT id,scope FROM pending_removals' + (id ? ' WHERE id=?' : '');
    return database().prepare(sql).all(...(id ? [id] : [])) as { id: string; scope: RemovalScope }[];
}

// The transcript lock covers both observations. Walk attachment trees
// outside the SQLite transaction. An in-place edit need not touch the parent.
async function fileIdentity(path: string): Promise<string | null> {
    const info = await lstat(path, { bigint: true }).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
    });
    if (!info) return null;
    const stamp = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/');
    if (!info.isDirectory()) return stamp;
    const hash = createHash('sha256').update(stamp);
    for (const name of (await readdir(path)).sort()) {
        hash.update(JSON.stringify([name, await fileIdentity(join(path, name))]));
    }
    return hash.digest('hex');
}

export async function captureRemoval(id: string, scope: RemovalScope) {
    if (!isValidProductSessionId(id)) throw new Error('Invalid session removal');
    const root = join(directory, '..');
    const paths = [join(root, 'sessions', id + '.jsonl'), join(root, 'sessions', id + '.json'),
        join(root, 'sessions-v2', id + '.jsonl')];
    if (scope === 'fork' || scope === 'all') paths.push(join(root, 'attachments', id), join(getToolAttachmentRoot(), id));
    return { id, scope, files: await Promise.all(paths.map(fileIdentity)) };
}

type Removal = Awaited<ReturnType<typeof captureRemoval>>;

export function removalUnchanged({ id, files }: Removal): boolean {
    const row = database().prepare('SELECT files FROM removal_evidence WHERE id=?').get(id);
    const expected: unknown = row ? JSON.parse(String(row.files)) : null;
    // A partial cleanup can only make files disappear. Older installations
    // did not record evidence, so never unlink their surviving files.
    return files.every((value, i) => value === null || (Array.isArray(expected) && value === expected[i]));
}

export function assertSessionIdResolved(id: string): void {
    if (database().prepare('SELECT 1 FROM unresolved_sessions WHERE id=?').get(id)) {
        throw new Error('Session history needs recovery');
    }
}

type Scope = readonly string[] | 'all' | 'legacy' | { projects: string[] } | { tagged: string | undefined };
export function readMetadata(scope: Scope): SessionMetadata[] {
    const base = 'SELECT body FROM sessions';
    let sql = base;
    let args: string[] = [];
    if (scope === 'legacy') {
        sql += " WHERE json_extract(body,'$.projectId') IS NULL AND json_type(body,'$.projectId') IS NULL";
    } else if (scope !== 'all') {
        if ('projects' in scope) {
            sql += " WHERE json_extract(body,'$.projectId') IN (SELECT value FROM json_each(?)) OR json_extract(body,'$.projectId') IS NULL";
            args = [JSON.stringify(scope.projects)];
        } else if ('tagged' in scope) {
            sql += " WHERE json_type(body,'$.userTags')='array' OR id=?";
            args = [scope.tagged ?? ''];
        } else {
            if (!scope.length) return [];
            sql += scope.length === 1 ? ' WHERE id=?' : ' WHERE id IN (SELECT value FROM json_each(?))';
            args = [scope.length === 1 ? scope[0] : JSON.stringify(scope)];
        }
    }
    return database().prepare(sql + ' ORDER BY rowid').all(...args).map(row => JSON.parse(String(row.body)) as SessionMetadata);
}

/** All reads and writes here share the same synchronous BEGIN IMMEDIATE.
 * Deletion is limited to rows selected by this operation. */
export class MetadataTransaction {
    private revision?: number;
    private before = new Map<string, string>();
    private scope?: Scope;
    private readonly callbacks: (() => void | Promise<void>)[] = [];

    constructor(private readonly db: DatabaseSync) {}

    select(scope: Scope): SessionMetadata[] {
        if (this.scope !== undefined) throw new Error('Duplicate metadata selection');
        this.scope = scope;
        const rows = readMetadata(scope);
        this.before = new Map(rows.map(row => [row.id, JSON.stringify(row)]));
        return rows;
    }

    latestPin(): number {
        let latest = 0;
        for (const row of this.db.prepare("SELECT json_extract(body,'$.pinnedAt') AS pin FROM sessions WHERE json_type(body,'$.pinnedAt')='text'").iterate()) {
            const time = Date.parse(String(row.pin));
            if (Number.isFinite(time)) latest = Math.max(latest, time);
        }
        return latest;
    }

    private version(): number {
        return this.revision ??= Number(this.db.prepare('UPDATE catalog SET seq=seq+1 WHERE id=1 RETURNING seq').get()?.seq);
    }

    save(rows: SessionMetadata[]): void {
        const next = new Map(rows.map(row => [row.id, JSON.stringify(row)]));
        if (!this.scope || next.size !== rows.length) throw new Error('Invalid metadata write');
        for (const [id, body] of next) {
            if (this.before.get(id) === body) continue;
            if (this.before.has(id)) {
                if (this.db.prepare('UPDATE sessions SET body=?,rev=? WHERE id=?').run(body, this.version(), id).changes !== 1) {
                    throw new Error('Session update lost its target');
                }
            } else {
                if (!Array.isArray(this.scope) || !this.scope.includes(id)) throw new Error('Unexpected session creation');
                this.db.prepare('INSERT INTO sessions(id,body,rev) VALUES(?,?,?)').run(id, body, this.version());
            }
        }
        for (const id of this.before.keys()) {
            if (next.has(id)) continue;
            if (!Array.isArray(this.scope) || this.db.prepare('DELETE FROM sessions WHERE id=?').run(id).changes !== 1) {
                throw new Error('Invalid session deletion');
            }
            this.db.prepare('UPDATE catalog SET last_delete=? WHERE id=1').run(this.version());
        }
        this.before = next;
    }

    reserveRemoval({ id, scope, files }: Removal): void {
        if (!Array.isArray(this.scope) || !this.scope.includes(id) || this.before.has(id)) {
            throw new Error('Unexpected session removal');
        }
        this.db.prepare('INSERT INTO pending_removals VALUES(?,?)').run(id, scope);
        this.db.prepare('INSERT INTO removal_evidence VALUES(?,?)').run(id, JSON.stringify(files));
    }

    finishRemoval(id: string): void {
        this.db.prepare('DELETE FROM pending_removals WHERE id=?').run(id);
    }

    afterCommit(callback: () => void | Promise<void>): void { this.callbacks.push(callback); }
    async published(): Promise<void> {
        for (const callback of this.callbacks) await callback();
    }
}

export async function writeMetadata<T>(work: (tx: MetadataTransaction) => T): Promise<T> {
    const deadline = performance.now() + 5000;
    let db: DatabaseSync;
    for (let wait = 2; ; wait = Math.min(wait * 2, 50)) {
        try {
            db = database();
            db.exec('BEGIN IMMEDIATE');
            break;
        } catch (error) {
            if (((error as { errcode?: number }).errcode ?? 0) % 256 !== 5 || performance.now() >= deadline) throw error;
            await delay(wait + Math.random() * 3);
        }
    }
    const tx = new MetadataTransaction(db);
    let result: T;
    try {
        result = work(tx);
        if (result instanceof Promise) throw new Error('Metadata transactions must be synchronous');
        db.exec('COMMIT');
    } catch (error) {
        try {
            if (db.isTransaction) db.exec('ROLLBACK');
        } catch {
            closeSessionIndex();
        }
        throw error;
    }
    await tx.published();
    return result;
}
