import { describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_TITLE_TIMEOUT_MS,
  buildExternalTitleSessionOptions,
  extractTitleTextFromSdkMessage,
  generateTitleWithRuntimeQuery,
} from './title-generator';

describe('generateTitleWithRuntimeQuery', () => {
  const rounds = [{ user: '查 Redis', assistant: '已连接' }, { user: '查延迟', assistant: '5ms' }];
  it('passes only the title prompts and a deadline, and cleans the answer', async () => {
    const query = vi.fn().mockResolvedValue('标题：Redis 延迟分析。');
    const title = await generateTitleWithRuntimeQuery(rounds, query);
    expect(query).toHaveBeenCalledWith({
      prompt: expect.stringContaining('[Round 2]\nUser: 查延迟\nAssistant: 5ms'),
      systemPrompt: expect.stringContaining('title generator'),
      signal: expect.any(AbortSignal),
    });
    expect(title).toBe('Redis 延迟分析');
  });

  it('silently ignores provider failures and cancelled requests', async () => {
    await expect(generateTitleWithRuntimeQuery(rounds, async () => 'API Error: 400 invalid request')).resolves.toBeNull();
    await expect(generateTitleWithRuntimeQuery(rounds, async () => { throw new Error('closed'); })).resolves.toBeNull();
  });
});

describe('extractTitleTextFromSdkMessage', () => {
  it('reads text even when a thinking block precedes it', () => {
    expect(extractTitleTextFromSdkMessage({
      type: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: 'hidden reasoning' },
          { type: 'text', text: '会话标题' },
        ],
      },
    })).toBe('会话标题');
  });

  it('joins multiple assistant text blocks and ignores non-text blocks', () => {
    expect(extractTitleTextFromSdkMessage({
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'MyAgents ' },
          { type: 'tool_use', id: 'toolu_1' },
          { type: 'text', text: '标题修复' },
        ],
      },
    })).toBe('MyAgents 标题修复');
  });

  it('falls back to the last assistant message from a success result', () => {
    expect(extractTitleTextFromSdkMessage({
      type: 'result',
      subtype: 'success',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'prompt' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'first draft' }] },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: '最终标题' }] },
      ],
    })).toBe('最终标题');
  });

  it('reads the SDK 0.3 result.result field when no assistant message is present', () => {
    expect(extractTitleTextFromSdkMessage({
      type: 'result',
      subtype: 'success',
      result: 'Result 字段标题',
    })).toBe('Result 字段标题');
  });

  it('returns null for whitespace-only or failed result messages', () => {
    expect(extractTitleTextFromSdkMessage({
      type: 'assistant',
      message: { content: [{ type: 'text', text: '   ' }] },
    })).toBeNull();
    expect(extractTitleTextFromSdkMessage({
      type: 'result',
      subtype: 'error_during_execution',
      messages: [{ role: 'assistant', content: [{ type: 'text', text: 'ignored' }] }],
    })).toBeNull();
  });
});

describe('BUILTIN_TITLE_TIMEOUT_MS', () => {
  it('keeps builtin title generation within the same 30s budget as external title generation', () => {
    expect(BUILTIN_TITLE_TIMEOUT_MS).toBe(30_000);
  });
});

describe('buildExternalTitleSessionOptions', () => {
  const base = {
    sessionId: 'title-session',
    workspacePath: '/workspace',
    userPrompt: 'Write the title',
    clientUserMessageId: 'title-user-message',
    runtimeType: 'codex' as const,
    model: 'gpt-5.6-sol',
  };

  it('keeps Managed Codex identity while disabling workspace MCP for the utility turn', () => {
    const options = buildExternalTitleSessionOptions({
      ...base,
      runtimeSource: 'managed-provider',
    });

    expect(options).toMatchObject({
      runtimeSource: 'managed-provider',
      mcpServers: [],
      permissionMode: 'suggest',
      reasoningEffort: 'low',
      ephemeral: true,
      maxTurns: 1,
      scenario: { type: 'desktop' },
    });
    expect(options).not.toHaveProperty('initialTurn');
  });

  it('preserves system-cli ownership without pretending an empty injected set clears user config', () => {
    const options = buildExternalTitleSessionOptions({
      ...base,
      runtimeSource: 'system-cli',
    });

    expect(options).toMatchObject({
      runtimeSource: 'system-cli',
    });
    expect(options).not.toHaveProperty('initialTurn');
    expect(options).not.toHaveProperty('mcpServers');
    expect(options).not.toHaveProperty('reasoningEffort');
    expect(options).not.toHaveProperty('ephemeral');
  });

  it('preserves the Claude Code initial-turn contract', () => {
    expect(buildExternalTitleSessionOptions({ ...base, runtimeType: 'claude-code' }).initialTurn)
      .toEqual({ message: 'Write the title', clientUserMessageId: 'title-user-message' });
  });
});
