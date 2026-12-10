import { describe, expect, it, vi } from 'vitest';
import { transitionDesktopSession } from './desktopSessionTransition';

describe('transitionDesktopSession', () => {
  it('opens the prepared Session and keeps its birth on success', async () => {
    const target = { newSessionId: 'published', finishBirth: vi.fn() };
    const prepare = vi.fn().mockResolvedValue(target);
    const open = vi.fn().mockResolvedValue(true);
    const report = vi.fn();
    expect(await transitionDesktopSession('source', prepare, open, report)).toBe(true);
    expect(prepare).toHaveBeenCalledWith('source');
    expect(open).toHaveBeenCalledWith('source', target);
    expect(target.finishBirth).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it.each([false, new Error('attach failed')])('releases an unadopted ordinary birth (%s)', async outcome => {
    const target = { newSessionId: 'published', finishBirth: vi.fn() };
    const open = outcome instanceof Error ? vi.fn().mockRejectedValue(outcome) : vi.fn().mockResolvedValue(outcome);
    const report = vi.fn();
    expect(await transitionDesktopSession('source', vi.fn().mockResolvedValue(target), open, report)).toBe(false);
    expect(target.finishBirth).toHaveBeenCalledWith(false);
    expect(report).toHaveBeenCalledTimes(outcome instanceof Error ? 1 : 0);
  });

  it('keeps the source when preparation fails', async () => {
    const open = vi.fn();
    const report = vi.fn();
    expect(await transitionDesktopSession('source', vi.fn().mockRejectedValue(new Error('offline')), open, report)).toBe(false);
    expect(open).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledOnce();
  });
});
