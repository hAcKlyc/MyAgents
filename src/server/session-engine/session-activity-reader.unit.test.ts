import { describe, expect, it, vi } from 'vitest';
import { runningWorkerSessions } from './session-activity-reader';

const mocks = vi.hoisted(() => ({ list: vi.fn(), activity: vi.fn() }));
vi.mock('../SessionStore', () => ({ getSessionMetadataBatch: mocks.list, isHistoryVisibleSession: (row: { hidden?: boolean }) => !row.hidden }));
vi.mock('../utils/management-api-client', () => ({ managementApi: mocks.activity }));

describe('worker activity', () => {
  it('batches 24 identities and excludes inactive, mismatched and removed owners', async () => {
    const rows = Array.from({ length: 24 }, (_, i) => ({ id: String(i), workerOrigin: i !== 0 }));
    mocks.list.mockReturnValueOnce(rows).mockReturnValueOnce(rows.slice(3, 23).map(row => ({ ...row, hidden: row.id === '22' })));
    mocks.activity.mockImplementation(async (_url, _method, { sessionId }) => {
      if (sessionId === '1') return { ok: true, active: false };
      return { ok: true, active: true, result: { success: true, session: {
        sessionId: sessionId === '2' ? 'wrong' : sessionId, state: 'running',
      } } };
    });
    expect(await runningWorkerSessions(rows.map(row => row.id))).toEqual(rows.slice(3, 22).map(row => row.id));
    expect(mocks.activity).toHaveBeenCalledTimes(23);
    expect(mocks.list).toHaveBeenCalledTimes(2);
  });
});
