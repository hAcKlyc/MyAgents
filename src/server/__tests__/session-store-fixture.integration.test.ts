import { existsSync } from 'node:fs';
import { expect, it } from 'vitest';
import { failWrites } from '../../test/session-index-fixture.mjs';
import { openTestSessionStore } from './fixtures/session-store';

it('reports a failed drain after stopping the writer and removing its temporary home', async () => {
  const previous = process.env.HOME;
  const { store, home, dispose } = await openTestSessionStore();
  failWrites(home, true);
  const session = await store.createSession(home);
  const owner = store.getActiveSessionTranscript(session.id)!;
  await expect(dispose()).rejects.toThrow('Session history is still saving');
  expect(owner.isRevoked).toBe(true);
  expect(existsSync(home)).toBe(false);
  expect(process.env.HOME).toBe(previous);
});
