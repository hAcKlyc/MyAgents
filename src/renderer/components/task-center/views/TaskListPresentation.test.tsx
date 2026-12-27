import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { Task } from '@/../shared/types/task';

import { SummaryCard } from '../SummaryCard';
import { TaskListRow } from './TaskListRow';

vi.mock('@/hooks/useConfig', () => ({ useConfig: () => ({ projects: [], config: {} }) }));
vi.mock('@/hooks/useAgentStatuses', () => ({ useAgentStatuses: () => ({ statuses: {} }) }));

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

  it('shows a pending AI retry as the next run even on a command schedule', () => {
    render(<TaskListRow task={task({
      trigger: { source: { type: 'time' }, detector: { type: 'command', command: { executable: 'node', args: ['check.js'] } } },
      nextExecutionAt: Date.now() + 60000,
      nextExecutionKind: 'ai',
    })} scoped onOpen={vi.fn()} />);
    expect(screen.getByText('下次')).toBeVisible();
    expect(screen.queryByText('下次检查')).toBeNull();
  });

  it('separates workspace navigation, command checks and settled failures', () => {
    const onOpen = vi.fn();
    const onWorkspace = vi.fn();
    const project = { id: 'workspace-1', name: 'mino', path: '/Users/me/mino', providerId: null, permissionMode: null };
    render(<TaskListRow task={task({
      trigger: { source: { type: 'time' }, detector: { type: 'command', command: { executable: 'node', args: ['check.js'] } } },
      lastExecution: { at: Date.now(), durationMs: 200, trigger: 'scheduled', success: false },
      nextExecutionAt: Date.now() + 60000,
    })} project={project} workspaceName="mino" onOpen={onOpen} onWorkspace={onWorkspace} />);
    for (const button of screen.getAllByRole('button', { name: 'mino' })) fireEvent.click(button);
    expect(onWorkspace).toHaveBeenCalledTimes(2);
    expect(onOpen).not.toHaveBeenCalled();
    expect(screen.getByText('下次检查')).toBeVisible();
    expect(screen.getByText('失败')).toBeVisible();
    expect(screen.getByText('已启用')).toBeVisible();
  });

  it('shows an interrupted run neutrally in both views and keeps diagnostics in the details only', async () => {
    const stopped = task({
      status: 'stopped', executionMode: 'once', executionCount: 1,
      lastExecution: { at: Date.now(), durationMs: 0, trigger: 'manual', success: false, interrupted: true, error: 'private reason' },
    });
    const { rerender } = render(<TaskListRow task={stopped} onOpen={vi.fn()} />);
    expect(screen.getByText('已停止')).toBeVisible();
    expect(screen.getByText('已中断')).not.toHaveClass('text-[var(--error)]');
    expect(screen.getByText('已中断').querySelector('svg')).toBeNull();
    expect(screen.queryByText('private reason')).toBeNull();

    rerender(<SummaryCard task={stopped} stats={null} />);
    expect(await screen.findByText('一次性')).toBeVisible();
    expect(screen.getByText('已中断')).not.toHaveClass('text-[var(--error)]');
    expect(screen.queryByText('失败')).toBeNull();
    expect(screen.queryByText('0.0s')).toBeNull();
    expect(screen.getByText('private reason')).not.toBeVisible();
    fireEvent.click(screen.getByText('中断详情'));
    expect(screen.getByText('private reason')).toBeVisible();
  });

  it('keeps a previous failure when stopped without an interrupted run', async () => {
    const stopped = task({
      status: 'stopped', executionMode: 'once',
      lastExecution: { at: Date.now(), durationMs: 2300, trigger: 'manual', success: false, error: 'provider error' },
    });
    const { rerender } = render(<TaskListRow task={stopped} onOpen={vi.fn()} />);
    expect(screen.getByText('失败')).toHaveClass('text-[var(--error)]');
    rerender(<SummaryCard task={stopped} stats={null} />);
    expect(await screen.findByText('一次性')).toBeVisible();
    expect(screen.getByText('失败')).toHaveClass('text-[var(--error)]');
    expect(screen.getByText('2.3s')).toBeVisible();
    expect(screen.getByText('错误详情')).toBeVisible();
  });

  it('shows safe recovery hints and keeps the previous result independent of stop failure', () => {
    const blocked = task({ status: 'blocked', lastExecution: {
      at: Date.now(), durationMs: 0, trigger: 'scheduled', success: false, interrupted: true,
    }, statusHistory: [{
      from: 'running', to: 'blocked', at: 12, actor: 'system', source: 'crash', message: 'private crash log',
    }] });
    const { rerender } = render(<TaskListRow task={blocked} scoped onOpen={vi.fn()} />);
    expect(screen.getByText('上次运行因应用重启中断')).toBeVisible();
    expect(screen.getByText('已中断')).toBeVisible();
    expect(screen.queryByText('mino')).toBeNull();
    expect(screen.queryByText(/private/)).toBeNull();
    rerender(<TaskListRow task={task({
      executionState: 'stop_failed', executionError: 'private stderr',
      lastExecution: { at: Date.now(), durationMs: 200, trigger: 'scheduled', success: true },
    })} scoped onOpen={vi.fn()} />);
    expect(screen.getByText('未确认停止，请重试')).toBeVisible();
    expect(screen.getByText('成功')).toBeVisible();
    expect(screen.queryByText(/private/)).toBeNull();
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
