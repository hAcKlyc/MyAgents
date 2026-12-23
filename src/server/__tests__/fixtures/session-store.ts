import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { createTestIndex } from '../../../test/session-index-fixture.mjs';
import { createSessionMetadata } from '../../types/session';
import type * as SessionStore from '../../SessionStore';

// Use the same module instances from opening the index through the final
// writer flush. Restoring HOME first can send a late retry into the next suite.
export async function openTestSessionStore() {
  const home = mkdtempSync(join(tmpdir(), 'myagents-session-store-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.resetModules();
  let index: typeof import('../../session-index') | undefined;
  const cleanup = () => {
    try {
      index?.closeSessionIndex();
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  };
  try {
    createTestIndex(home);
    index = await import('../../session-index');
    const store = await import('../../SessionStore');
    const created = new Set<string>();
    return {
      home,
      store: {
        ...store,
        async createSession(...args: Parameters<typeof store.createSession>) {
          const session = await store.createSession(...args);
          created.add(session.id);
          return session;
        },
      },
      async dispose() {
        try {
          await store.drainSessionTranscripts();
        } catch (error) {
          // A failed product drain keeps owners alive for retry. A disposable
          // fixture must instead stop them and wait for physical IO to settle.
          await Promise.allSettled([...created].map(id => store.getActiveSessionTranscript(id)?.revoke()));
          throw error;
        } finally {
          cleanup();
        }
      },
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** Historical files must remain V1 fixtures after the production default
 * changes. This is test seeding, not an application format-selection API. */
export async function createLegacySession(_store: typeof SessionStore, ...args: Parameters<typeof SessionStore.createSession>) {
  const metadata = createSessionMetadata(...args);
  delete metadata.transcriptFormat;
  await insertLegacyRow(metadata);
  return metadata;
}

/** Represents a Session already published to the global history index. */
export async function createPublishedSession(store: typeof SessionStore, ...args: Parameters<typeof SessionStore.createSession>) {
  const metadata = await store.createSession(...args);
  if (!await store.publishSessionForHandoff(metadata.id)) throw new Error('Fixture could not publish V2 birth');
  return store.getSessionMetadata(metadata.id)!;
}

/** V1 only enters a current profile through import, never through a stale save. */
export async function insertLegacyRow(metadata: Parameters<typeof SessionStore.saveSessionMetadata>[0]): Promise<void> {
  const { writeMetadata } = await import('../../session-index');
  const { homedir } = await import('os');
  mkdirSync(join(homedir(), '.myagents/sessions'), { recursive: true });
  await writeMetadata(tx => {
    if (metadata.transcriptFormat !== undefined || tx.select([metadata.id]).length) {
      throw new Error('Expected an unpublished legacy fixture');
    }
    tx.save([metadata]);
  });
}
