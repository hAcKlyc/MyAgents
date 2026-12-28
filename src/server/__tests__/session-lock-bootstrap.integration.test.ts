import { createTestIndex } from '../../test/session-index-fixture.mjs';
import { createLegacySession } from './fixtures/session-store';
/**
 * Issue #522 — compose the real SessionStore transcript lock with the single
 * deferred-init terminal owner. The HOME redirect must happen before the
 * dynamic imports because SessionStore binds its paths at module load.
 */

import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { withTranscriptLock } from '../session-transcript/lock';
import type { SessionMessage } from '../types/session';

type SessionStoreModule = typeof import('../SessionStore');
type ReadinessModule = typeof import('../readiness-state');

let testHome: string;
let originalHome: string | undefined;
let originalUserProfile: string | undefined;
let store: SessionStoreModule;
let readiness: ReadinessModule;

async function exitedChildPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const pid = child.pid;
  if (pid === undefined) throw new Error('short-lived child did not expose a pid');
  await once(child, 'exit');
  return pid;
}

function transcriptPath(sessionId: string): string {
  return join(testHome, '.myagents', 'sessions', `${sessionId}.jsonl`);
}

function transcriptLockPath(sessionId: string): string {
  return join(testHome, '.myagents', 'session-locks', `${sessionId}.jsonl.lock`);
}

async function createSeededSession(): Promise<{ id: string; transcript: string }> {
  const session = await createLegacySession(store, join(testHome, 'workspace'));
  const snapshot = await store.loadSessionTranscript(session.id);
  const message: SessionMessage = {
    id: 'issue-522-user-message',
    role: 'user',
    content: 'preserve this transcript',
    timestamp: '2026-08-07T00:00:00.000Z',
  };
  const appended = await store.appendSessionMessages(session.id, snapshot.cursor, [message]);
  expect(appended.ok).toBe(true);
  return { id: session.id, transcript: readFileSync(transcriptPath(session.id), 'utf8') };
}

beforeAll(async () => {
  testHome = mkdtempSync(join(tmpdir(), 'myagents-issue-522-bootstrap-'));
  createTestIndex(testHome);
  originalHome = process.env.HOME;
  originalUserProfile = process.env.USERPROFILE;
  process.env.HOME = testHome;
  process.env.USERPROFILE = testHome;
  vi.resetModules();
  store = await import('../SessionStore');
  readiness = await import('../readiness-state');
});

afterEach(() => {
  readiness.__resetReadinessForTests();
});

afterAll(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  rmSync(testHome, { recursive: true, force: true });
});

describe('Space #37 — transcript lock lifetime', () => {
  it('keeps the fallback writer usable while Global exports the same session', async () => {
    const { id } = await createSeededSession();
    const { TranscriptFile } = await import('../session-transcript/file');
    const publish = vi.spyOn(TranscriptFile.prototype, 'replace').mockRejectedValueOnce(new Error('volume busy'));
    try {
      expect(await store.activateSessionTranscript(id)).toBeUndefined();
    } finally {
      publish.mockRestore();
    }
    const { cursor } = await store.loadSessionTranscript(id);
    // A second process sees a writable V2 directory while the original owner still has a V1 cursor.
    await promisify(execFile)(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { handleSessionReadRoute } from './src/server/routes/session-read.ts';
      const url = new URL('http://localhost/sessions/' + process.argv[1]);
      const response = await handleSessionReadRoute(url.pathname, new Request(url), url);
      assert.equal((await response.json()).session.messages[0].id, 'issue-522-user-message');
    `, id], { env: { PATH: process.env.PATH, HOME: testHome, USERPROFILE: testHome, MYAGENTS_SIDECAR_ROLE: 'global' }, timeout: 8000 });
    expect(store.getSessionMetadata(id)?.transcriptFormat).toBeUndefined();
    expect((await store.appendSessionMessages(id, cursor, [
      { id: 'reply', role: 'assistant', content: 'saved', timestamp: 't' },
    ])).ok).toBe(true);
    const restored = await store.activateSessionTranscript(id);
    expect([...restored!.writer.projection.messages.keys()]).toEqual(['issue-522-user-message', 'reply']);
    await store.releaseSessionTranscriptForBinding(id);
  }, 12000);

  it('excludes a second writer until process death, then restores the original history without a PID probe', async () => {
    const session = await createSeededSession();
    const directory = join(testHome, '.myagents', 'session-locks');
    const moduleUrl = new URL('../session-transcript/lock.ts', import.meta.url).href;
    const child = spawn(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', `
      import { withTranscriptLock } from ${JSON.stringify(moduleUrl)};
      await withTranscriptLock(process.argv[1], process.argv[2], async () => {
        process.send('held');
        await new Promise(resolve => setTimeout(resolve, 15000));
      });
    `, directory, session.id], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const exit = once(child, 'exit');
    try {
      const [ready] = await Promise.race([once(child, 'message'), exit]);
      expect(ready).toBe('held');
      expect(existsSync(transcriptLockPath(session.id))).toBe(false);
      let restored = false;
      const pending = store.loadSessionTranscript(session.id).then(result => {
        restored = true;
        return result;
      });
      // A contender for this transcript must yield the event loop without
      // monopolizing the metadata index or blocking a different transcript.
      await createSeededSession();
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(restored).toBe(false);
      child.kill('SIGKILL');
      await exit;
      expect((await pending).messages.map(m => m.id)).toEqual(['issue-522-user-message']);
      expect(readFileSync(transcriptPath(session.id), 'utf8')).toBe(session.transcript);
      expect(existsSync(transcriptLockPath(session.id))).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exit;
    }
  }, 15_000);

  it('times out behind a live reservation without substituting empty history or taking its lock', async () => {
    const session = await createSeededSession();
    const directory = join(testHome, '.myagents', 'session-locks');
    await withTranscriptLock(directory, session.id, async () => {
      await expect(store.loadSessionTranscript(session.id)).rejects.toMatchObject({ code: 'FILE_BUSY' });
      expect(readFileSync(transcriptPath(session.id), 'utf8')).toBe(session.transcript);
    });
    expect((await store.loadSessionTranscript(session.id)).messages).toHaveLength(1);
  }, 15_000);

  it('serializes same-process contenders and releases on errors without replaying work', async () => {
    const directory = join(testHome, '.myagents', 'session-locks');
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const events: string[] = [];
    const first = withTranscriptLock(directory, 'shared', async () => {
      events.push('enter');
      entered.resolve();
      await gate.promise;
      events.push('throw');
      throw Object.assign(new Error('failed operation'), { errcode: 5 });
    });
    await entered.promise;
    const next = withTranscriptLock(directory, 'shared', async () => { events.push('next'); });
    await new Promise(resolve => setTimeout(resolve, 100));
    gate.resolve();
    await expect(first).rejects.toThrow('failed operation');
    await next;
    expect(events).toEqual(['enter', 'throw', 'next']);
  });
});

describe('issue #522 — replacement bootstrap transcript lock', () => {
  it('recovers a fresh dead-owner lock on the first SessionStore bootstrap attempt', async () => {
    const session = await createSeededSession();
    const deadPid = await exitedChildPid();
    const lockPath = transcriptLockPath(session.id);
    mkdirSync(lockPath, { recursive: true });
    writeFileSync(join(lockPath, 'owner'), `node:${deadPid}\n`, 'utf8');

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const warnings: string[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    });

    try {
      let restoredMessages = 0;
      await readiness.runDeferredInit(
        async () => {
          restoredMessages = (await store.loadSessionTranscript(session.id)).messages.length;
        },
        () => 'session-restore',
      );
      await new Promise<void>(resolveImmediate => setImmediate(resolveImmediate));

      expect(restoredMessages).toBe(1);
      expect(readiness.getDeferredInitState()).toEqual({ kind: 'ready' });
      expect(existsSync(lockPath)).toBe(false);
      expect(readFileSync(transcriptPath(session.id), 'utf8')).toBe(session.transcript);
      expect(warnings.filter(line => line.includes('Breaking orphaned lock'))).toHaveLength(1);
      expect(warnings.some(line => line.includes('FileBusyError'))).toBe(false);
      expect(unhandled).toEqual([]);
    } finally {
      warnSpy.mockRestore();
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('keeps a live-owner lock and records one structured failed terminal', async () => {
    const session = await createSeededSession();
    const lockPath = transcriptLockPath(session.id);
    mkdirSync(lockPath, { recursive: true });
    writeFileSync(join(lockPath, 'owner'), `node:${process.pid}:1\n`, 'utf8');

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      await readiness.runDeferredInit(
        async () => {
          await store.loadSessionTranscript(session.id);
        },
        () => 'session-restore',
      );
      await new Promise<void>(resolveImmediate => setImmediate(resolveImmediate));

      expect(readiness.buildReadyResponseBody()).toMatchObject({
        status: 503,
        body: {
          state: 'failed',
          phase: 'session-restore',
          retryable: false,
        },
      });
      expect(String(readiness.buildReadyResponseBody().body.error)).toContain('File busy');
      expect(existsSync(lockPath)).toBe(true);
      expect(readFileSync(transcriptPath(session.id), 'utf8')).toBe(session.transcript);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      rmSync(lockPath, { recursive: true, force: true });
    }
  }, 15_000);
});
