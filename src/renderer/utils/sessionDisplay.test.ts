import { describe, expect, it } from 'vitest';

import { formatMessagePreview, getFullSessionDisplayText, getSessionDisplayText } from './sessionDisplay';

describe('formatMessagePreview', () => {
  it.each([
    ['我是 Mino ⚡，当前用的是 **GPT-6**。', '我是 Mino ⚡，当前用的是 GPT-6。'],
    ['当前用的是 **GP', '当前用的是 GP'],
    ['## 结果\n- [报告](https://example.org/a(b))\n- `report_v2.md`', '结果 报告 report_v2.md'],
    ['[更新日志](https://exam', '更新日志'],
    ['```ts\nconst rate = 2 * 3;\n```', 'const rate = 2 * 3;'],
    ['```js const n = 2 ** 3; ```', 'const n = 2 ** 3;'],
    ['__状态__ *完成* UPDATE_MEMORY.md', '状态 完成 UPDATE_MEMORY.md'],
  ])('renders a single line for %s', (excerpt, expected) => {
    expect(formatMessagePreview(excerpt)).toBe(expected);
  });
});

describe('getSessionDisplayText', () => {
  it('uses the session title for every surface when it is meaningful', () => {
    expect(getSessionDisplayText({
      title: 'MyAgents 多缺陷根因修复',
      lastMessagePreview: 'assistant preview should not win',
    })).toBe('MyAgents 多缺陷根因修复');
  });

  it('falls back to the last real user query for generic titles', () => {
    expect(getSessionDisplayText({
      title: 'New Chat',
      lastMessagePreview: '之前的问题到底是啥啊？',
    })).toBe('之前的问题到底是啥啊？');
  });

  it('normalizes system-reminder titles before display', () => {
    expect(getSessionDisplayText({
      title: '<system-reminder>\n<CRON_TASK>\n执行任务：# GitHub Issue 自动化处理\n</CRON_TASK>\n</system-reminder>',
      lastMessagePreview: '我会先确认本机时间',
    })).toBe('GitHub Issue 自动化处理');
  });

  it('uses the same 35-character truncation for titles and previews', () => {
    expect(getSessionDisplayText({
      title: 'New Chat',
      lastMessagePreview: 'a'.repeat(40),
    })).toBe(`${'a'.repeat(35)}...`);
  });

  it('keeps the normalized full title available to overflow affordances', () => {
    const fullTitle = 'A historical conversation title that is longer than the compact list projection';
    expect(getFullSessionDisplayText({
      title: fullTitle,
      lastMessagePreview: 'preview should not win',
    })).toBe(fullTitle);
  });
});
