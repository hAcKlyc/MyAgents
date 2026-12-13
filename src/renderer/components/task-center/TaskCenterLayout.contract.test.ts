import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../../../..');

function source(relativePath: string): string {
  return readFileSync(resolve(root, relativePath), 'utf8');
}

describe('Task Center layout contract', () => {
  it('splits the two tab surfaces and uses a single adaptive task list', () => {
    const page = source('src/renderer/pages/TaskCenter.tsx');
    const panel = source('src/renderer/components/task-center/TaskListPanel.tsx');
    expect(page).toContain('recordsOnly ?');
    expect(page).not.toContain('w-[480px]');
    expect(panel).toContain('<TaskListRow');
    expect(panel).not.toMatch(/TaskCardItem|ViewToggle|myagents:task-center:view/);
    expect(panel).toContain('workspacePath ? create');
  });

  it('keeps Task Center thought prose compact without shrinking the Launcher composer', () => {
    const input = source('src/renderer/components/task-center/ThoughtInput.tsx');
    const card = source('src/renderer/components/task-center/ThoughtCard.tsx');
    const compactVariant = input.slice(
      input.indexOf('compact: {'),
      input.indexOf('launcher: {'),
    );
    const launcherVariant = input.slice(input.indexOf('launcher: {'));

    expect(compactVariant).toContain('pxPerLine: 24');
    expect(compactVariant).toContain("textareaClass: 'text-base leading-6'");
    expect(launcherVariant).toContain('pxPerLine: 26');
    expect(launcherVariant).toContain("textareaClass: 'text-base leading-relaxed'");
    expect(input).toContain(
      "variant === 'launcher' ? 'h-8 px-2.5' : 'h-7 px-2'",
    );
    expect(card).toContain(
      'bg-transparent text-sm leading-relaxed text-[var(--ink)]',
    );
    expect(card).toContain(
      'break-words text-sm leading-relaxed text-[var(--ink-secondary)]',
    );
    expect(card).toContain(
      'bg-[var(--accent-warm-subtle)] px-1 text-xs text-[var(--accent-warm)]',
    );
  });

  it('keeps Task Center as the idea surface and starts recording through App', () => {
    const taskCenter = source('src/renderer/pages/TaskCenter.tsx');
    const thoughtPanel = source('src/renderer/components/task-center/ThoughtPanel.tsx');
    const app = source('src/renderer/App.tsx');

    expect(thoughtPanel).toContain("t(`records.scope.");
    expect(thoughtPanel).toContain("t('records.inputHint')");
    expect(taskCenter).toContain(
      'onStartRecording ? handleRequestRecording : undefined',
    );
    expect(app).toContain("tab.id === tabId && tab.view === 'records'");
    expect(app).toContain('openInNewTab,');
  });
});
