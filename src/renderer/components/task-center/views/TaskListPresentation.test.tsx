import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { Task } from '@/../shared/types/task';

import { TaskListRow } from './TaskListRow';

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-row',
    name: '每日 AI 行业新闻与暴论',
    executor: 'agent',
    workspaceId: 'workspace-1',
    workspacePath: '/Users/me/mino',
    executionMode: 'recurring',
    runMode: 'new-session',
    sessionIds: ['session-1'],
    status: 'running',
    tags: [],
    createdAt: Date.parse('2026-08-20T00:00:00+08:00'),
    updatedAt: Date.parse('2026-08-22T11:00:00+08:00'),
    statusHistory: [],
    dispatchOrigin: 'direct',
    ...overrides,
  };
}

describe('Task list presentation', () => {
  it('shows schedule and status with a separate session action', () => {
    const onOpen = vi.fn();
    const { container } = render(
      <TaskListRow
        task={task()}
        onOpen={onOpen}
        onEdit={vi.fn()}
        onStop={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    expect(screen.queryByText('进行中')).not.toBeInTheDocument();
    expect(screen.getByText('周期执行')).toBeVisible();
    expect(screen.getByText('已启用')).toBeVisible();
    expect(screen.getByText('暂无记录')).toBeVisible();

    const sessionButton = screen.getByRole('button', { name: '查看会话详情' });
    expect(sessionButton.parentElement).toHaveClass(
      'opacity-0',
      'group-hover:opacity-100',
      'group-focus:opacity-100',
      'focus-within:opacity-100',
    );
    fireEvent.click(sessionButton);
    expect(onOpen).not.toHaveBeenCalled();

    const row = container.firstElementChild;
    expect(row).toHaveAttribute('role', 'button');
    expect(row).toHaveAttribute('tabindex', '0');
    fireEvent.keyDown(row!, { key: 'Enter' });
    fireEvent.keyDown(row!, { key: ' ' });
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('keeps the prior settled result visible while running a command', () => {
    render(<TaskListRow task={task({
      executionState: 'running',
      trigger: { source: { type: 'time' }, detector: { type: 'command', command: { executable: 'node', args: ['check.js'] } } },
      lastExecution: { at: Date.now(), durationMs: 200, trigger: 'scheduled', success: false },
      statusHistory: [{ from: 'running', to: 'blocked', actor: 'system', source: 'crash', at: 12, message: 'interruption details' }],
    })} onOpen={vi.fn()} />);
    expect(screen.getByText(/命令触发/)).toBeVisible();
    expect(screen.getByText('执行中')).toBeVisible();
    expect(screen.getByText('失败')).toBeVisible();
    expect(screen.queryByText('interruption details')).not.toBeInTheDocument();
  });
});
