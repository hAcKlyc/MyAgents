import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  withSessionReadSource: vi.fn(),
  getSessionMetadata: vi.fn(),
  updateSessionMetadata: vi.fn(),
  broadcast: vi.fn(),
  setPostTurnTitleHook: vi.fn(),
  generateTitle: vi.fn(),
  generateTitleExternal: vi.fn(),
}));

vi.mock('./SessionStore', () => ({
  withSessionReadSource: mocks.withSessionReadSource,
  getSessionMetadata: mocks.getSessionMetadata,
  updateSessionMetadata: mocks.updateSessionMetadata,
}));

vi.mock('./sse', () => ({
  broadcast: mocks.broadcast,
}));

vi.mock('./turn-hooks', () => ({
  setPostTurnTitleHook: mocks.setPostTurnTitleHook,
}));

vi.mock('./title-generator', () => ({
  generateTitle: mocks.generateTitle,
  generateTitleExternal: mocks.generateTitleExternal,
  generateTitleWithRuntimeQuery: vi.fn(),
}));

import { applyRuntimeTitle, generateAndApplyTitle, maybeGenerateTitleAfterTurn } from './session-title-service';

describe('generateAndApplyTitle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSessionMetadata.mockReturnValue({
      id: 'session-1',
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      titleSource: 'default',
    });
    mocks.generateTitleExternal.mockResolvedValue(null);
  });

  it('preserves the Session runtime source for external title generation', async () => {
    const rounds = [{ user: '原始问题', assistant: '回答' }];

    await generateAndApplyTitle(
      'session-1',
      rounds,
      'codex',
      'gpt-5.6-sol',
      undefined,
      '/workspace',
    );

    expect(mocks.generateTitleExternal).toHaveBeenCalledWith(
      rounds,
      'codex',
      'gpt-5.6-sol',
      '/workspace',
      'managed-provider',
    );
  });
});

describe('post-turn auto title', () => {
  const session = { id: 'session-1', titleSource: 'default', agentDir: '/work', stats: { messageCount: 2 } };
  const pair = (user: string, assistant: string) => [{ role: 'user', content: user }, { role: 'assistant', content: assistant }];
  const heartbeat = pair('<system-reminder><HEARTBEAT>后台检查</HEARTBEAT></system-reminder>', 'HEARTBEAT_OK');
  const rounds = [...pair('排查登录', '缺少凭据'), ...pair('怎么修复', '配置凭据')];
  function history(messages: typeof rounds) {
    mocks.withSessionReadSource.mockImplementation(async (_, read) => read(1, () => ({ metadata: session, rows: { messages } })));
  }

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSessionMetadata.mockReturnValue(session);
    mocks.updateSessionMetadata.mockResolvedValue(session);
    history(rounds);
  });

  it('replaces a legacy auto placeholder on the next valid conversation turn', async () => {
    mocks.getSessionMetadata.mockReturnValue({ ...session, title: '新对话', titleSource: 'auto' });
    mocks.generateTitle.mockResolvedValue('修复登录凭据');
    await maybeGenerateTitleAfterTurn(session.id, 'builtin', undefined);
    expect(mocks.broadcast).toHaveBeenCalledWith('chat:session-title-changed', {
      sessionId: session.id, title: '修复登录凭据', titleSource: 'auto',
    });
  });

  it('skips transcript reads for automated sessions', async () => {
    mocks.getSessionMetadata.mockReturnValue({ ...session, origin: { kind: 'automation', surface: 'cron' } });
    await maybeGenerateTitleAfterTurn(session.id, 'builtin', undefined);
    expect(mocks.withSessionReadSource).not.toHaveBeenCalled();
  });

  it('does not spend attempts on DSH without an owner, invalid answers, or heartbeat retries', async () => {
    await maybeGenerateTitleAfterTurn(session.id, 'dsh', undefined);
    history([...pair('问候', 'NO_REPLY'), ...rounds.slice(0, 2)]);
    await maybeGenerateTitleAfterTurn(session.id, 'builtin', undefined);
    history([...rounds, ...heartbeat]);
    await maybeGenerateTitleAfterTurn(session.id, 'builtin', undefined);
    expect(mocks.updateSessionMetadata).not.toHaveBeenCalled();
    expect(mocks.generateTitle).not.toHaveBeenCalled();
    expect(mocks.generateTitleExternal).not.toHaveBeenCalled();
  });

  it('leaves a neutral response retryable and respects a manual rename during generation', async () => {
    mocks.generateTitle.mockResolvedValue('新对话');
    await maybeGenerateTitleAfterTurn(session.id, 'builtin', undefined);
    expect(mocks.updateSessionMetadata).toHaveBeenCalledTimes(1);
    expect(mocks.updateSessionMetadata).toHaveBeenCalledWith(session.id, { titleGenAttempts: 1 });
    await expect(applyRuntimeTitle(session.id, ' New Chat ')).resolves.toBeNull();
    mocks.updateSessionMetadata.mockImplementation(async (_, patch, check) =>
      check({ ...session, titleSource: 'user' }) ? patch : null);
    await expect(applyRuntimeTitle(session.id, '登录问题')).resolves.toBeNull();
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });
});
