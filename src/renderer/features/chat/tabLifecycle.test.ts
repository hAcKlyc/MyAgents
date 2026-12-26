import { describe, expect, it, vi } from 'vitest';

import type { ChatTab } from '@/types/tab';
import { createChatTabLifecycle } from './tabLifecycle';

const tab = (overrides: Partial<ChatTab> = {}): ChatTab => ({
  id: 'tab-1',
  view: 'chat',
  title: 'Chat',
  agentDir: '/workspace',
  sessionId: 'session-1',
  sidecarConfigDisposition: 'push',
  ...overrides,
});

function setup() {
  const dependencies = {
    isGenerating: vi.fn(() => false),
    flushFileEdits: vi.fn(async () => true),
    startBackgroundCompletion: vi.fn(async () => ({ started: false })),
    stopSseProxy: vi.fn(async () => {}),
    releaseTabSession: vi.fn(async () => {}),
    stopLegacyTabSidecar: vi.fn(async () => {}),
    notifyBackgroundContinuation: vi.fn(),
    notifyHandoffFailed: vi.fn(),
    log: vi.fn(),
  };
  return { ...dependencies, lifecycle: createChatTabLifecycle(dependencies) };
}

describe('Chat tab close lifecycle', () => {
  it('saves pending edits before attempting handoff and blocks close on failure', async () => {
    const sut = setup();
    sut.flushFileEdits.mockResolvedValueOnce(false);
    expect(await sut.lifecycle.prepareClose?.(tab(), 'user')).toBe('blocked');
    expect(sut.startBackgroundCompletion).not.toHaveBeenCalled();
    expect(await sut.lifecycle.prepareClose?.(tab(), 'user')).toBe('allow');
    expect(sut.flushFileEdits).toHaveBeenCalledWith('tab-1');
    expect(sut.startBackgroundCompletion).toHaveBeenCalledExactlyOnceWith('session-1');
  });

  it.each(['edit', 'generation'])('keeps the tab if a new %s needs protection during handoff', async kind => {
    const sut = setup();
    sut.startBackgroundCompletion.mockImplementationOnce(async () => {
      if (kind === 'edit') sut.flushFileEdits.mockResolvedValue(false);
      else sut.isGenerating.mockReturnValue(true);
      return { started: false };
    });
    expect(await sut.lifecycle.prepareClose?.(tab({ isGenerating: false }), 'user')).toBe('blocked');
    expect(sut.notifyBackgroundContinuation).not.toHaveBeenCalled();
    expect(sut.releaseTabSession).not.toHaveBeenCalled();
  });

  it('blocks close when activity cannot be checked, even if the UI appeared idle', async () => {
    const sut = setup();
    sut.startBackgroundCompletion.mockRejectedValueOnce(new Error('timeout'));
    expect(await sut.lifecycle.prepareClose?.(tab({ isGenerating: false }), 'user')).toBe('blocked');
    expect(sut.notifyHandoffFailed).toHaveBeenCalledOnce();
    expect(sut.notifyBackgroundContinuation).not.toHaveBeenCalled();
    expect(sut.stopSseProxy).not.toHaveBeenCalled();
    expect(sut.releaseTabSession).not.toHaveBeenCalled();
  });

  it.each([
    { isGenerating: true, started: false },
    { isGenerating: false, started: true },
  ])('uses the confirmed handoff result when the visible state has changed ($started)', async ({ isGenerating, started }) => {
    const sut = setup();
    const target = tab({ isGenerating });
    sut.startBackgroundCompletion.mockResolvedValueOnce({ started });
    const admission = await sut.lifecycle.prepareClose?.(target, 'user');
    expect(sut.startBackgroundCompletion).toHaveBeenCalledWith('session-1');
    expect(sut.notifyBackgroundContinuation).not.toHaveBeenCalled();
    expect(sut.stopSseProxy).not.toHaveBeenCalled();
    if (typeof admission === 'object') admission.onDetached();
    else expect(admission).toBe('allow');
    await sut.lifecycle.afterDetach?.(target, 'user');
    expect(sut.startBackgroundCompletion).toHaveBeenCalledOnce();
    expect(sut.notifyBackgroundContinuation).toHaveBeenCalledTimes(started ? 1 : 0);
    expect(sut.stopSseProxy).toHaveBeenCalledBefore(sut.releaseTabSession);
    expect(sut.releaseTabSession).toHaveBeenCalledExactlyOnceWith('session-1', 'tab-1');
    expect(sut.stopLegacyTabSidecar).not.toHaveBeenCalled();
  });

  it('uses legacy fallback only when exact release fails', async () => {
    const sut = setup();
    sut.releaseTabSession.mockRejectedValueOnce(new Error('release failed'));
    await sut.lifecycle.afterDetach?.(tab(), 'user');
    expect(sut.stopLegacyTabSidecar).toHaveBeenCalledWith('tab-1');
  });

  it('keeps the legacy no-session agent path after stopping SSE', async () => {
    const sut = setup();
    const target = tab({ sessionId: null });
    expect(await sut.lifecycle.prepareClose?.(target, 'user')).toBe('allow');
    await sut.lifecycle.afterDetach?.(target, 'user');
    expect(sut.startBackgroundCompletion).not.toHaveBeenCalled();
    expect(sut.stopSseProxy).toHaveBeenCalledBefore(sut.stopLegacyTabSidecar);
    expect(sut.releaseTabSession).not.toHaveBeenCalled();
  });
});
