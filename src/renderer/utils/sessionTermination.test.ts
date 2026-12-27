import { describe, expect, it } from 'vitest';

import type { ChatTab } from '@/types/tab';
import { resetTabToLauncher } from './sessionTermination';

const makeChat = (overrides: Partial<ChatTab> = {}): ChatTab => ({
  id: 'tab-x',
  agentDir: '/Users/me/proj',
  sessionId: 'sess-1',
  view: 'chat',
  title: 'Project',
  sidecarConfigDisposition: 'push',
  ...overrides,
});

describe('resetTabToLauncher', () => {
  it('reconstructs an exact Launcher and drops all Chat-only fields', () => {
    const next = resetTabToLauncher(
      makeChat({
        id: 'tab-a',
        sidecarConfigDisposition: 'adopt',
        initialMessage: { text: 'hi' },
        isGenerating: true,
        hasUnread: true,
      }),
    );
    expect(next).toEqual({
      id: 'tab-a',
      view: 'launcher',
      title: 'New Tab',
    });
    expect(next).not.toHaveProperty('sessionId');
    expect(next).not.toHaveProperty('initialMessage');
    expect(next).not.toHaveProperty('isGenerating');
  });
});
