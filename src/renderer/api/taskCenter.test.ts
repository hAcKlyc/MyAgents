import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { taskRerun, taskRun } from './taskCenter';

const { invoke, track } = vi.hoisted(() => ({ invoke: vi.fn(), track: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/analytics', () => ({ track }));

describe('desktop task execution without a calling Session', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
    vi.clearAllMocks();
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [taskRun, false],
    [taskRerun, true],
  ] as const)('uses the task owner for %s and counts only its accepted ordinal', async (dispatch, rerun) => {
    const receipt = {
      task: { sessionIds: ['reused'], executionMode: 'scheduled', trigger: { detector: { type: 'command' } } },
      attemptOrdinal: 6, changed: true,
    };
    invoke.mockResolvedValueOnce(receipt);
    await expect(dispatch('task-1')).resolves.toEqual(receipt);
    expect(invoke).toHaveBeenCalledWith('cmd_task_run', { id: 'task-1', rerun });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(track).toHaveBeenCalledExactlyOnceWith('task_run', {
      source: 'desktop', run_count: 6, execution_mode: 'scheduled',
      detector_type: 'command', trigger_cause: rerun ? 'rerun' : 'manual',
    });
  });

  it('reports neither duplicate nor rejected runs as new attempts', async () => {
    invoke.mockResolvedValueOnce({ task: {}, changed: false, attemptOrdinal: null });
    await expect(taskRun('running')).resolves.toMatchObject({ changed: false });
    invoke.mockRejectedValueOnce(new Error('task is busy'));
    await expect(taskRerun('busy')).rejects.toThrow('task is busy');
    expect(track).not.toHaveBeenCalled();
  });
});
