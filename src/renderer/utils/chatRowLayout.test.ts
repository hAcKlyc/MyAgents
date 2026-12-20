import { composeQueryReminder } from '../../shared/agentMentions';
import { describe, expect, it } from 'vitest';

import {
  buildHeightEstimateSeed,
  buildMessageLayoutFingerprint,
  estimateMessageRowHeight,
  type RowLayoutContract,
} from './chatRowLayout';
import type { Message } from '@/types/chat';

function message(partial: Partial<Message> & Pick<Message, 'id' | 'role' | 'content'>): Message {
  return {
    timestamp: new Date('2026-07-02T00:00:00Z'),
    ...partial,
  };
}

describe('chatRowLayout', () => {
  it('keeps short user messages near the short-row range', () => {
    const estimate = estimateMessageRowHeight(
      message({ id: 'u1', role: 'user', content: 'short question' }),
      900,
    );

    expect(estimate.estimatedHeight).toBe(82);
    expect(estimate.likelyUserCollapsed).toBe(false);
  });

  it('sizes quote cards and one attachment strip without folding a short prompt behind hidden instructions', () => {
    const desktopQuery = {
      visibleText: '请校对原文。',
      sessionQuotes: [{ kind: 'session' as const, sessionId: 'source-session', title: 'Source' }],
    };
    const row = message({
      id: 'quoted', role: 'user', desktopQuery, content: composeQueryReminder(desktopQuery),
      attachments: [{ id: 'img', name: 'image.png', mimeType: 'image/png', size: 64 }],
    });
    const estimate = estimateMessageRowHeight(row, 800);
    expect(estimate.likelyUserCollapsed).toBe(false);
    expect(estimate.estimatedHeight).toBeGreaterThan(200);
    expect(estimate.estimatedHeight).toBeLessThan(300);
    const multi = { ...row, attachments: Array(5).fill(row.attachments?.[0]) };
    expect(estimateMessageRowHeight(multi, 800).estimatedHeight).toBe(estimate.estimatedHeight);
    const long = { ...desktopQuery, visibleText: '一行很长的正文\n'.repeat(90) };
    expect(estimateMessageRowHeight({ ...row, desktopQuery: long, content: composeQueryReminder(long) }, 800).likelyUserCollapsed).toBe(true);
  });

  it('includes the action bar and turn spacing in both reply shapes', () => {
    for (const content of ['reply', [{ type: 'text' as const, text: 'reply' }]]) {
      const reply = message({ id: 'a', role: 'assistant', content });
      expect(estimateMessageRowHeight(reply, 900).estimatedHeight).toBe(26 + 36 + 40);
    }
  });

  it('predicts obvious long user messages as initially collapsed', () => {
    const longText = Array.from({ length: 90 }, (_, i) => `line ${i + 1}`).join('\n');
    const estimate = estimateMessageRowHeight(
      message({ id: 'u2', role: 'user', content: longText }),
      800,
    );

    expect(estimate.likelyUserCollapsed).toBe(true);
    expect(estimate.growthClass).toBe('can-grow');
    expect(estimate.estimatedHeight).toBeLessThan(650);
  });

  it('estimates long fenced code well above the default item height', () => {
    const sql = [
      '```sql',
      ...Array.from({ length: 70 }, (_, i) => `select ${i} as value;`),
      '```',
    ].join('\n');
    const estimate = estimateMessageRowHeight(
      message({ id: 'a1', role: 'assistant', content: sql }),
      900,
    );

    expect(estimate.containsLongCodeBlock).toBe(true);
    expect(estimate.estimatedHeight).toBeGreaterThan(1000);
  });

  it('accounts for assistant content blocks and growing tool state', () => {
    const estimate = estimateMessageRowHeight(
      message({
        id: 'a2',
        role: 'assistant',
        content: [
          { type: 'text', text: 'Here is the plan' },
          { type: 'thinking', thinking: 'still thinking', isComplete: false },
          {
            type: 'tool_use',
            tool: {
              id: 'tool-1',
              name: 'Task',
              input: {},
              streamIndex: 0,
              isLoading: true,
            },
          },
        ],
      }),
      900,
    );

    expect(estimate.growthClass).toBe('can-grow');
    expect(estimate.estimatedHeight).toBeGreaterThan(160);
  });

  it('builds a seed with the same length as data', () => {
    const messages = [
      message({ id: 'u1', role: 'user', content: 'one' }),
      message({ id: 'a1', role: 'assistant', content: 'two' }),
    ];
    const layout = new Map<string, RowLayoutContract>(
      messages.map(msg => [msg.id, estimateMessageRowHeight(msg, 800)]),
    );

    expect(buildHeightEstimateSeed(messages, layout)).toHaveLength(messages.length);
  });

  it('scans an unchanged message row once across streaming commits (#634)', () => {
    let contentReads = 0;
    const history = message({ id: 'a1', role: 'assistant', content: [] });
    const blocks = [{ type: 'text' as const, text: 'x\n'.repeat(50_000) }];
    Object.defineProperty(history, 'content', {
      get: () => { contentReads += 1; return blocks; },
    });

    const first = buildMessageLayoutFingerprint(history, 900);
    const estimate = estimateMessageRowHeight(history, 900);
    const readsAfterFirstCommit = contentReads;
    expect(buildMessageLayoutFingerprint(history, 900)).toBe(first);
    expect(estimateMessageRowHeight(history, 900)).toBe(estimate);
    expect(contentReads).toBe(readsAfterFirstCommit);

    // Viewport changes are real layout inputs and recompute.
    buildMessageLayoutFingerprint(history, 400);
    expect(contentReads).toBeGreaterThan(readsAfterFirstCommit);
  });
});
