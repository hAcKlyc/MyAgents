import { createTestIndex, seedRows, storedRows } from '../../test/session-index-fixture.mjs';
import { createLegacySession } from './fixtures/session-store';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

type SessionStoreModule = typeof import('../SessionStore');

let home: string;
let originalHome: string | undefined;
let originalUserProfile: string | undefined;
let store: SessionStoreModule;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'myagents-session-data-from-metadata-'));
  createTestIndex(home);
  originalHome = process.env.HOME;
  originalUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  vi.resetModules();
  store = await import('../SessionStore');
});

afterAll(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  rmSync(home, { recursive: true, force: true });
});

describe('SessionStore bulk-read path', () => {
  it('assembles SessionData from caller-owned metadata without rereading the index', async () => {
    const metadata = await createLegacySession(store, '/tmp/usage-stats-workspace');
    const message = {
      id: 'message-1',
      role: 'user' as const,
      content: 'usage stats',
      timestamp: '2026-07-17T00:00:00.000Z',
    };
    const snapshot = await store.loadSessionTranscript(metadata.id);
    expect((await store.appendSessionMessages(metadata.id, snapshot.cursor, [message])).ok).toBe(true);

    const persistedIndex = storedRows(home);
    seedRows(home, []);

    expect((await store.getSessionData(metadata.id))).toBeNull();
    expect((await store.getSessionDataFromMetadata(metadata))).toMatchObject({
      id: metadata.id,
      messages: [message],
    });

    seedRows(home, persistedIndex);
  });
});
