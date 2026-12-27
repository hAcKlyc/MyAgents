import { openTestSessionStore } from './fixtures/session-store';
import { storedRows } from '../../test/session-index-fixture.mjs';
import { beforeAll, describe, expect, it } from 'vitest';

import type { RegisteredAgentSessionOrigin } from '../../shared/session-origin';

type SessionStoreModule = typeof import('../SessionStore');

let home: string;
let store: SessionStoreModule;

const exactOrigin: RegisteredAgentSessionOrigin = {
  kind: 'registered-agent',
  surface: 'space_issue_delivery',
  context: { spaceId: 'space-a', registeredAgentId: 'agent-a' },
};

beforeAll(async () => {
  const fixture = await openTestSessionStore();
  store = fixture.store;
  home = fixture.home;
  return fixture.dispose;
});

describe('Registered Agent Session origin persistence', () => {
  it('adopts only the historical context-free origin and persists exact identity', async () => {
    const session = await store.createSession('/tmp/registered-origin', {
      origin: {
        kind: 'registered-agent',
        surface: 'space_issue_delivery',
      } as never,
    });

    await expect(
      store.ensureRegisteredAgentSessionOrigin(session.id, exactOrigin),
    ).resolves.toEqual({
      success: true,
      metadataExists: true,
      adoptedLegacyOrigin: true,
    });
    expect(await store.publishSessionForHandoff(session.id)).toBe(true);
    expect(storedRows(home)).toEqual([expect.objectContaining({ id: session.id, origin: exactOrigin })]);
    expect(store.getPersistedSessionOrigin(session.id)).toEqual(exactOrigin);
    await expect(
      store.ensureRegisteredAgentSessionOrigin(session.id, exactOrigin),
    ).resolves.toEqual({ success: true, metadataExists: true });
  });

  it('fails closed for conflicting or malformed persisted authority', async () => {
    const conflicting = await store.createSession('/tmp/registered-origin', {
      origin: {
        kind: 'registered-agent',
        surface: 'space_issue_delivery',
        context: { spaceId: 'space-b', registeredAgentId: 'agent-b' },
      },
    });
    const malformed = await store.createSession('/tmp/registered-origin', {
      origin: {
        kind: 'registered-agent',
        surface: 'space_issue_delivery',
        context: { spaceId: 'space-a' },
      } as never,
    });
    const missing = await store.createSession('/tmp/registered-origin');
    const explicitNull = await store.createSession('/tmp/registered-origin', {
      origin: null as never,
    });
    const desktop = await store.createSession('/tmp/registered-origin', {
      origin: { kind: 'desktop', surface: 'new_chat_button' },
    });

    await expect(
      store.ensureRegisteredAgentSessionOrigin(conflicting.id, exactOrigin),
    ).resolves.toMatchObject({ success: false });
    await expect(
      store.ensureRegisteredAgentSessionOrigin(malformed.id, exactOrigin),
    ).resolves.toMatchObject({ success: false });
    await expect(
      store.ensureRegisteredAgentSessionOrigin(missing.id, exactOrigin),
    ).resolves.toMatchObject({ success: false });
    await expect(
      store.ensureRegisteredAgentSessionOrigin(explicitNull.id, exactOrigin),
    ).resolves.toMatchObject({ success: false });
    await expect(
      store.ensureRegisteredAgentSessionOrigin(desktop.id, exactOrigin),
    ).resolves.toMatchObject({ success: false });
    await expect(
      store.ensureRegisteredAgentSessionOrigin('missing-session', exactOrigin),
    ).resolves.toEqual({ success: true, metadataExists: false });
  });
});
