import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { FileBusyError, waitForLegacyLockRelease } from '../utils/file-lock';

const TIMEOUT_MS = 5000;

/**
 * One independent OS-backed SQLite writer reservation per transcript. No tables
 * or rows: BEGIN IMMEDIATE takes the lock without writing any pages. Closing
 * the connection (including process death) releases it. Never unlink a guard:
 * a waiter could still have the old file open while a new writer opens another.
 *
 * The callback can itself publish metadata, so the reservation must not be a
 * transaction on the session index. Other sessions remain independent too.
 */
export async function withTranscriptLock<T>(
    directory: string,
    sessionId: string,
    work: () => Promise<T>,
    timeoutMs = TIMEOUT_MS,
): Promise<T> {
    const name = sessionId.replace(/[^a-zA-Z0-9-]/g, '_');
    const legacy = join(directory, `${name}.jsonl.lock`);
    const guards = join(directory, 'guards');
    await mkdir(guards, { recursive: true });
    const path = join(guards, `${name}.db`);
    const deadline = performance.now() + timeoutMs;
    const guard = new DatabaseSync(path);
    try {
        guard.exec('PRAGMA busy_timeout=0');
        for (;;) {
            try {
                guard.exec('BEGIN IMMEDIATE');
                break;
            } catch (error) {
                // SQLite extended BUSY codes share the same low byte.
                if (((error as { errcode?: number }).errcode ?? 0) % 256 !== 5) throw error;
                const remaining = deadline - performance.now();
                if (remaining <= 0) throw new FileBusyError(path, timeoutMs);
                await delay(Math.min(50, remaining));
            }
        }
        // Activation fences pre-SQLite writers. Respect any surviving legacy
        // owner, but never create a PID lock on the normal execution path.
        await waitForLegacyLockRelease(legacy, deadline);
        return await work();
    } finally {
        guard.close();
    }
}
