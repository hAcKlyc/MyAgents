import { createSessionMetadata } from '../../types/session';
import type * as SessionStore from '../../SessionStore';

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
  const { mkdirSync } = await import('node:fs');
  const { homedir } = await import('os');
  const { join } = await import('node:path');
  mkdirSync(join(homedir(), '.myagents/sessions'), { recursive: true });
  await writeMetadata(tx => {
    if (metadata.transcriptFormat !== undefined || tx.select([metadata.id]).length) {
      throw new Error('Expected an unpublished legacy fixture');
    }
    tx.save([metadata]);
  });
}
