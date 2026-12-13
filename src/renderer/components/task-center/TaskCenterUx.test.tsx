import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMetadata } from '@/api/sessionClient';
import type { Task } from '@/../shared/types/task';

import { OverlayOwnerActiveContext } from '@/context/OverlayOwnerActiveContext';
import { dismissTopmost, registerCloseLayer } from '@/utils/closeLayer';
import { formatTaskTriggerTime } from '@/utils/taskCenterUtils';
import { DispatchTaskDialog } from './DispatchTaskDialog';
import { SidebarOrderDialog, type NavItem } from '../global-sidebar/SidebarOrderDialog';
import { DEFAULT_NAV_ORDER, type NavId } from '@/utils/globalSidebarPreference';
import { TaskEditPanel } from './TaskEditPanel';
import { TaskDocBlock } from './TaskDocBlock';
import { TaskSessionsList } from './TaskSessionsList';
import { TaskStatusBadge } from './TaskStatusBadge';
import { TaskListPanel } from './TaskListPanel';
import TaskCenter from '@/pages/TaskCenter';
import { TaskItemActions } from './views/TaskItemActions';
import { actions, __setTaskCenterSessionsForTest } from '@/hooks/taskCenterStore';

const taskApiMocks = vi.hoisted(() => ({
  getSessions: vi.fn(),
  deleteSession: vi.fn(),
  taskGetRunStats: vi.fn(),
  taskGet: vi.fn(),
  context: vi.fn(),
  comments: vi.fn(),
  createComment: vi.fn(),
  info: vi.fn(),
  taskCreateDirect: vi.fn(),
  taskList: vi.fn(),
  taskRun: vi.fn(),
  taskRerun: vi.fn(),
  taskDelete: vi.fn(),
  taskReadDoc: vi.fn(),
  taskOpenDocsDir: vi.fn(),
  taskUpdate: vi.fn(),
  taskWriteDoc: vi.fn(),
}));

const analyticsMocks = vi.hoisted(() => ({
  track: vi.fn(),
}));

vi.mock('@/api/sessionClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/sessionClient')>();
  return {
    ...actual,
    getSessions: taskApiMocks.getSessions,
    deleteSession: taskApiMocks.deleteSession,
  };
});

vi.mock('@/api/taskCenter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/taskCenter')>();
  return {
    ...actual,
    taskCenterAvailable: () => true,
    taskGetRunStats: taskApiMocks.taskGetRunStats,
    taskGet: taskApiMocks.taskGet,
    taskGetCommentContext: taskApiMocks.context,
    taskListComments: taskApiMocks.comments,
    taskCreateUserComment: taskApiMocks.createComment,
    taskCreateDirect: taskApiMocks.taskCreateDirect,
    taskList: taskApiMocks.taskList,
    taskRun: taskApiMocks.taskRun,
    taskRerun: taskApiMocks.taskRerun,
    taskDelete: taskApiMocks.taskDelete,
    taskReadDoc: taskApiMocks.taskReadDoc,
    taskOpenDocsDir: taskApiMocks.taskOpenDocsDir,
    taskUpdate: taskApiMocks.taskUpdate,
    taskWriteDoc: taskApiMocks.taskWriteDoc,
  };
});

vi.mock('@/components/WorkspaceConfigPanel', async () => {
  const { useCloseLayer } = await import('@/hooks/useCloseLayer');
  function Settings({ onClose }: { onClose: () => void }) {
    useCloseLayer(() => { onClose(); return true; }, 200, { deferNavigation: true });
    return <input aria-label="设置草稿" />;
  }
  return { default: Settings };
});

vi.mock('@/analytics', () => ({
  track: analyticsMocks.track,
}));

const modelProviders = [{
  id: 'grouped', name: 'Model Provider', type: 'api', config: {},
  primaryModel: 'example', models: [{ model: 'example', modelName: 'Example Model' }],
}];
vi.mock('@/hooks/useAvailableProviders', () => ({ useAvailableProviders: () => modelProviders }));
vi.mock('@/hooks/useBrowserResourceReady', () => ({ useBrowserResourceReady: () => false }));
vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    projects: [
      {
        id: 'workspace-1',
        name: 'mino',
        displayName: 'mino',
        path: '/Users/me/mino',
        isHidden: false,
      },
      {
        id: 'workspace-2',
        name: 'research',
        displayName: 'Research Agent',
        path: '/Users/me/research',
        isHidden: false,
      },
    ],
    providers: modelProviders, config: {}, apiKeys: {}, providerVerifyStatus: {},
  }),
}));


vi.mock('@/components/Toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn(), info: taskApiMocks.info }),
}));
vi.mock('@/components/task-center/NotificationConfigEditor', () => ({
  default: () => <div>任务通知配置</div>,
}));
vi.mock('./views/TaskListRow', () => ({
  TaskListRow: ({
    task,
    sessionPath,
    onEdit,
    onWorkspace,
    onRun,
    onRerun,
    onDelete,
  }: {
    task?: Task;
    sessionPath?: string | null;
    onEdit?: () => void;
    onWorkspace?: () => void;
    onRun?: () => void;
    onRerun?: () => void;
    onDelete?: () => void;
  }) => (
    <div>
      <span>{task?.name}</span>
      {task?.nextExecutionAt != null && <span>{formatTaskTriggerTime(task.nextExecutionAt, 'zh-CN')}</span>}
      {onEdit && <button onClick={onEdit}>编辑测试任务</button>}
      <button onClick={onWorkspace}>查看工作区</button>
      {sessionPath && <button type="button">查看会话详情</button>}
      <button type="button" onClick={onDelete}>删除测试任务</button>
      <button type="button" title="更多操作">
        更多操作
      </button>
      {task?.status === 'todo' ? (
        <button type="button" onClick={onRun}>
          立即执行
        </button>
      ) : (
        <button type="button" onClick={onRerun}>
          重新派发
        </button>
      )}
    </div>
  ),
}));

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    name: '每日 AI 行业新闻与暴论',
    executor: 'agent',
    workspaceId: 'workspace-1',
    workspacePath: '/Users/me/mino',
    executionMode: 'recurring',
    runMode: 'new-session',
    sessionIds: [],
    status: 'running',
    tags: [],
    createdAt: Date.parse('2026-06-20T00:00:00+08:00'),
    updatedAt: Date.parse('2026-06-27T11:12:00+08:00'),
    statusHistory: [],
    dispatchOrigin: 'direct',
    ...overrides,
  };
}

function expectedTaskSessionTimestamp(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return d.getFullYear() === now.getFullYear()
    ? `${mm}-${dd} ${hh}:${mi}`
    : `${d.getFullYear()}-${mm}-${dd} ${hh}:${mi}`;
}

describe('Task Center UX refinements', () => {
  it('requires UI confirmation before deleting, supports cancellation and keeps a failed delete retryable', async () => {
    taskApiMocks.taskList.mockResolvedValue([task({ status: 'done' })]);
    taskApiMocks.taskDelete.mockRejectedValueOnce(new Error('delete failed')).mockResolvedValueOnce(undefined);
    // Tauri can expose confirm as async; its Promise must not authorize deletion.
    const confirm = vi.spyOn(window, 'confirm').mockImplementation(() => Promise.resolve(false) as unknown as boolean);
    try {
      render(<TaskListPanel onCreateTask={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: /已完成/ }));
      fireEvent.click(await screen.findByRole('button', { name: '删除测试任务' }));
      expect(taskApiMocks.taskDelete).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: '取消' }));
      expect(taskApiMocks.taskDelete).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: '删除测试任务' }));
      fireEvent.click(screen.getByRole('button', { name: '删除' }));
      await waitFor(() => expect(taskApiMocks.taskDelete).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.getByRole('button', { name: '删除' })).toBeEnabled());
      fireEvent.click(screen.getByRole('button', { name: '删除' }));
      await waitFor(() => expect(taskApiMocks.taskDelete).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.queryByRole('button', { name: '删除测试任务' })).not.toBeInTheDocument());
      expect(confirm).not.toHaveBeenCalled();
    } finally { confirm.mockRestore(); }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.setItem('myagents:task-center:view', 'list');
    taskApiMocks.taskGetRunStats.mockResolvedValue({ executionCount: 0 });
    taskApiMocks.taskList.mockResolvedValue([]);
    taskApiMocks.getSessions.mockResolvedValue([]);
    taskApiMocks.taskReadDoc.mockResolvedValue('# Task body');
    taskApiMocks.taskOpenDocsDir.mockResolvedValue(undefined);
    taskApiMocks.taskUpdate.mockImplementation(async (input) =>
      task({
        status: 'stopped',
        workspaceId: input.workspaceId ?? 'workspace-1',
        workspacePath: input.workspacePath ?? '/Users/me/mino',
      }),
    );
    __setTaskCenterSessionsForTest([]);
  });

  it.each([null,'card'])('always renders the list and ignores the old preference %s', async value => {
    if (value) window.localStorage.setItem('myagents:task-center:view', value);
    else window.localStorage.removeItem('myagents:task-center:view');
    taskApiMocks.taskList.mockResolvedValue([task({ name: '列表任务' })]);
    render(<TaskListPanel onCreateTask={vi.fn()} />);
    expect(await screen.findByText('列表任务')).toBeVisible();
    expect(screen.queryByTitle(/列表视图|卡片视图|List view|Card view/)).toBeNull();
    expect(window.localStorage.getItem('myagents:task-center:view')).toBe(value);
  });

  it('separates recoverable work and reveals completed rows ten at a time', async () => {
    const completed = Array.from({ length: 12 }, (_, index) =>
      task({
        id: `done-${index + 1}`,
        name: `已完成任务 ${index + 1}`,
        status: 'done',
        executionMode: 'once',
        updatedAt: Date.parse('2026-08-22T12:00:00+08:00') - index * 1_000,
      }),
    );
    taskApiMocks.taskList.mockResolvedValueOnce([
      task({ id: 'active', name: '正在运行任务', status: 'running' }),
      task({ id: 'stopped', name: '等待恢复任务', status: 'stopped' }),
      task({ id: 'blocked', name: '受阻任务', status: 'blocked' }),
      ...completed,
      task({ id: 'planned', name: '尚未启动任务', status: 'todo' }),
    ]);

    render(<TaskListPanel onCreateTask={vi.fn()} />);

    expect(await screen.findByText('等待恢复任务')).toBeInTheDocument();
    expect(screen.getByText('尚未启动任务')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^待恢复/ })).toBeNull();
    expect(screen.getByRole('button', { name: /当前任务\s*4/ })).toBeVisible();
    const toggle = screen.getByRole('button', { name: /需要处理\s*1/ });
    expect(screen.getAllByText('受阻任务')).toHaveLength(1);
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('受阻任务')).toBeNull();
    expect(screen.getByText('等待恢复任务')).toBeVisible();
    fireEvent.change(screen.getByPlaceholderText(/搜索任务/), { target: { value: '受阻' } });
    expect(screen.getByText('受阻任务')).toBeVisible();
    fireEvent.change(screen.getByPlaceholderText(/搜索任务/), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /已完成/ }));
    expect(screen.getByText('已完成任务 10')).toBeInTheDocument();
    expect(screen.queryByText('已完成任务 11')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));

    expect(screen.getByText('已完成任务 11')).toBeInTheDocument();
    expect(screen.getByText('已完成任务 12')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: '加载更多' }),
    ).not.toBeInTheDocument();
  });

  it('keeps the recovery group scoped to the Agent and removes it after recovery', async () => {
    const stopped = task({ id: 'manual', name: '主动停止', status: 'stopped' });
    const failed = task({ id: 'stop', name: '需重试', status: 'stopped', executionState: 'stop_failed' });
    const other = task({ id: 'other', name: '另一个项目', workspaceId: 'workspace-2', workspacePath: '/Users/me/research', status: 'blocked' });
    taskApiMocks.taskList.mockResolvedValueOnce([stopped, failed, other]);
    const props = { onCreateTask: vi.fn(), workspaceId: 'workspace-1', workspacePath: '/Users/me/mino' };
    const { rerender } = render(<TaskListPanel {...props} />);
    const toggle = await screen.findByRole('button', { name: /需要处理\s*1/ });
    expect(screen.queryByText('另一个项目')).toBeNull();
    expect(screen.queryByRole('button', { name: /^待恢复/ })).toBeNull();
    fireEvent.click(toggle);
    expect(screen.queryByText('需重试')).toBeNull();
    expect(screen.getByText('主动停止')).toBeVisible();
    taskApiMocks.taskList.mockResolvedValueOnce([stopped, { ...failed, executionState: undefined }, other]);
    rerender(<TaskListPanel {...props} refreshKey={2} />);
    expect(await screen.findByText('需重试')).toBeVisible();
    expect(screen.queryByRole('button', { name: /需要处理/ })).toBeNull();
  });

  it('relabels tomorrow at local midnight without reloading the task list', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 59));
      taskApiMocks.taskList.mockResolvedValueOnce([task({ nextExecutionAt: new Date(2027, 0, 1, 9).getTime() })]);
      const view = render(<TaskListPanel onCreateTask={vi.fn()} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByText(/明天 09:00/)).toBeVisible();
      const reads = taskApiMocks.taskList.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(screen.getByText(/今天 09:00/)).toBeVisible();
      expect(taskApiMocks.taskList).toHaveBeenCalledTimes(reads);
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('merges the sections on explicit sort and returns to the top on view changes', async () => {
    taskApiMocks.taskList.mockResolvedValueOnce([
      task({ id: 'blocked', name: '待查看', status: 'blocked' }),
      task({ id: 'scheduled', name: '定时检查', nextExecutionAt: 100 }),
    ]);
    render(<TaskListPanel onCreateTask={vi.fn()} />);
    const toggle = await screen.findByRole('button', { name: /需要处理/ });
    const viewport = toggle.closest<HTMLElement>('[tabindex="-1"]')!;
    viewport.scrollTop = 240;
    fireEvent.click(screen.getByRole('button', { name: '默认排序' }));
    fireEvent.click(await screen.findByText('下次触发'));
    expect(viewport.scrollTop).toBe(0);
    expect(screen.queryByRole('button', { name: /需要处理/ })).toBeNull();
    expect(screen.getAllByText(/^(定时检查|待查看)$/).map(el => el.textContent)).toEqual(['定时检查', '待查看']);
    viewport.scrollTop = 180;
    fireEvent.change(screen.getByPlaceholderText(/搜索任务/), { target: { value: '定时' } });
    expect(viewport.scrollTop).toBe(0);
  });

  it('shows all matching completed rows while searching and resets the list limit afterwards', async () => {
    taskApiMocks.taskList.mockResolvedValueOnce(
      Array.from({ length: 12 }, (_, index) =>
        task({
          id: `report-${index + 1}`,
          name: `归档报告 ${index + 1}`,
          status: 'done',
          executionMode: 'once',
          updatedAt: Date.parse('2026-08-22T12:00:00+08:00') - index * 1_000,
        }),
      ),
    );

    render(<TaskListPanel onCreateTask={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /已完成/ }));
    await screen.findByText('归档报告 10');
    expect(screen.queryByText('归档报告 11')).not.toBeInTheDocument();
    const search = screen.getByPlaceholderText(/搜索任务|Search tasks/);
    fireEvent.change(search, { target: { value: '归档报告' } });
    expect(screen.getByText('归档报告 12')).toBeInTheDocument();

    fireEvent.change(search, { target: { value: '' } });
    expect(screen.queryByText('归档报告 11')).not.toBeInTheDocument();
  });

  it('tracks a run only after using the ordinal accepted by the Task owner', async () => {
    const accepted = task({
      status: 'running',
      executionMode: 'once',
      sessionIds: ['shared-session'],
    });
    taskApiMocks.taskList.mockResolvedValueOnce([
      task({
        status: 'todo',
        executionMode: 'once',
        sessionIds: [],
      }),
    ]);
    taskApiMocks.taskRun.mockResolvedValueOnce({
      task: accepted,
      attemptOrdinal: 6,
    });

    render(<TaskListPanel onCreateTask={vi.fn()} />);

    await screen.findByText('每日 AI 行业新闻与暴论');
    fireEvent.click(screen.getByTitle(/更多操作|More actions/));
    fireEvent.click(screen.getByText('立即执行'));

    await waitFor(() =>
      expect(taskApiMocks.taskRun).toHaveBeenCalledWith('task-1'),
    );
    expect(analyticsMocks.track).toHaveBeenCalledWith('task_run', {
      source: 'desktop',
      run_count: 6,
    });
  });

  it('does not track a run rejected before admission', async () => {
    taskApiMocks.taskList.mockResolvedValueOnce([
      task({ status: 'todo', executionMode: 'once' }),
    ]);
    taskApiMocks.taskRun.mockRejectedValueOnce(new Error('task is busy'));

    render(<TaskListPanel onCreateTask={vi.fn()} />);

    await screen.findByText('每日 AI 行业新闻与暴论');
    fireEvent.click(screen.getByTitle(/更多操作|More actions/));
    fireEvent.click(screen.getByText('立即执行'));

    await waitFor(() =>
      expect(taskApiMocks.taskRun).toHaveBeenCalledWith('task-1'),
    );
    expect(analyticsMocks.track).not.toHaveBeenCalled();
  });

  it('tracks rerun with the same accepted ordinal contract', async () => {
    const stopped = task({
      status: 'stopped',
      executionMode: 'once',
      sessionIds: [],
    });
    taskApiMocks.taskList.mockResolvedValueOnce([stopped]);
    taskApiMocks.taskRerun.mockResolvedValueOnce({
      task: { ...stopped, status: 'running' },
      attemptOrdinal: 5,
    });

    render(<TaskListPanel onCreateTask={vi.fn()} />);

    await screen.findByText('每日 AI 行业新闻与暴论');
    fireEvent.click(screen.getByTitle(/更多操作|More actions/));
    fireEvent.click(screen.getByText('重新派发'));

    await waitFor(() =>
      expect(taskApiMocks.taskRerun).toHaveBeenCalledWith('task-1'),
    );
    expect(analyticsMocks.track).toHaveBeenCalledWith('task_run', {
      source: 'desktop',
      run_count: 5,
    });
  });

  it('projects a failed stop separately from the persisted stopped status', () => {
    render(<TaskStatusBadge status="stopped" executionState="stop_failed" />);

    expect(screen.getByText('停止未确认')).toBeInTheDocument();
  });

  it('uses a stronger neutral surface for paused detail status', () => {
    render(<TaskStatusBadge status="stopped" />);

    expect(screen.getByText('已停止')).toHaveClass(
      'bg-[var(--line-strong)]',
      'text-[var(--ink-secondary)]',
    );
  });

  it.each(['stopped', 'blocked'] as const)('offers stop during a manual check of a %s task', status => {
    const onStop = vi.fn();
    render(<TaskItemActions variant="task" status={status} executionState="checking"
      onStop={onStop} onRerun={vi.fn()} onOpenDetail={vi.fn()} />);
    fireEvent.click(screen.getByTitle('更多操作'));
    expect(screen.queryByText('重新派发')).toBeNull();
    fireEvent.click(screen.getByText('中止'));
    expect(onStop).toHaveBeenCalledOnce();
  });

  it('offers retry-stop but no generic rerun for terminal attached work', () => {
    const retryStop = vi.fn();
    const { rerender } = render(
      <TaskItemActions
        variant="task"
        status="stopped"
        executionState="stop_failed"
        canRerun={false}
        onStop={retryStop}
        onOpenDetail={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTitle(/更多操作|More actions/));
    expect(screen.queryByText('删除')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('重试中止'));
    expect(retryStop).toHaveBeenCalledOnce();

    rerender(
      <TaskItemActions
        variant="task"
        status="done"
        canRerun={false}
        onRerun={vi.fn()}
        onOpenDetail={vi.fn()}
        onEdit={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTitle(/更多操作|More actions/));
    expect(screen.queryByText('重新派发')).not.toBeInTheDocument();
  });

  it('uses launcher session title fallback and keeps execution timestamps on one line', async () => {
    const session: SessionMetadata = {
      id: 'session-1',
      agentDir: '/Users/me/mino',
      title: 'New Chat',
      lastMessagePreview: '每日 AI 行业新闻采集与总结',
      createdAt: '2026-06-27T03:12:00.000Z',
      lastActiveAt: '2026-06-27T03:12:00.000Z',
    };
    taskApiMocks.getSessions.mockResolvedValueOnce([session]);

    render(<TaskSessionsList task={task({ sessionIds: ['session-1'] })} />);

    expect(
      await screen.findByText('每日 AI 行业新闻采集与总结'),
    ).toBeInTheDocument();
    expect(screen.queryByText('New Chat')).not.toBeInTheDocument();

    const timestamp = screen.getByText(
      expectedTaskSessionTimestamp(session.lastActiveAt),
    );
    expect(timestamp).toHaveClass('whitespace-nowrap', 'tabular-nums');
    expect(taskApiMocks.getSessions).toHaveBeenCalledWith();
  });

  it('keeps workspace settings mounted until the owner closes them before revealing a linked task', async () => {
    const current = task();
    const other = task({ id: 'other', name: '另一任务' });
    taskApiMocks.taskList.mockResolvedValue([current]);
    taskApiMocks.taskGet.mockResolvedValue(other);
    taskApiMocks.comments.mockResolvedValue({ items: [] });
    const consume = vi.fn();
    const { rerender } = render(<TaskCenter isActive tabId="tasks" />);
    fireEvent.click(await screen.findByText('查看工作区'));
    const draft = await screen.findByLabelText('设置草稿');
    fireEvent.change(draft, { target: { value: '未保存正文' } });
    rerender(<TaskCenter isActive tabId="tasks" target={{ id: other.id, generation: 5 }} onTargetConsumed={consume} />);
    expect(screen.getByLabelText('设置草稿')).toHaveValue('未保存正文');
    expect(consume).not.toHaveBeenCalled();
    expect(taskApiMocks.taskGet).not.toHaveBeenCalled();
    act(() => { dismissTopmost(); });
    await waitFor(() => expect(consume).toHaveBeenCalledExactlyOnceWith('tasks', 5));
    expect(screen.getByText(other.name)).toBeVisible();
  });

  it.each(['task-1', 'task-2'])('waits for the dirty guard before navigating to a comment on %s', async taskId => {
    const current = task({ status: 'stopped', executionMode: 'once' });
    taskApiMocks.taskList.mockResolvedValue([current]);
    taskApiMocks.taskGet.mockImplementation(async id => ({ ...current, id }));
    taskApiMocks.comments.mockResolvedValue({ items: [] });
    taskApiMocks.context.mockRejectedValue(new Error('comment not found'));
    const consume = vi.fn();
    const { rerender } = render(<TaskListPanel onCreateTask={vi.fn()} />);
    fireEvent.click(await screen.findByText('编辑测试任务'));
    fireEvent.change(await screen.findByDisplayValue('# Task body'), { target: { value: '未保存的修改' } });
    rerender(<TaskListPanel onCreateTask={vi.fn()} onRouteConsumed={consume} pendingRoute={{
      generation: 8, route: { version: 1, name: 'task.comment', params: { taskId, commentId: 'comment-8' } },
    }} />);
    expect(taskApiMocks.info).toHaveBeenCalledWith('关闭当前面板后，将打开目标任务。');
    fireEvent.keyDown(document, { key: 'Escape' });
    await screen.findByRole('button', { name: '继续编辑' });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: '继续编辑' })).toBeNull();
    expect(screen.getByDisplayValue('未保存的修改')).toBeVisible();
    expect(taskApiMocks.context).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
    act(() => { dismissTopmost(); });
    fireEvent.click(await screen.findByRole('button', { name: '放弃' }));
    await waitFor(() => expect(consume).toHaveBeenCalledExactlyOnceWith(8));
    expect(taskApiMocks.context).toHaveBeenCalledExactlyOnceWith(taskId, 'comment-8');
  });

  it('returns to the latest timeline when the notification comment is gone', async () => {
    const linked = task();
    taskApiMocks.taskList.mockResolvedValue([linked]);
    taskApiMocks.taskGet.mockResolvedValue(linked);
    taskApiMocks.context.mockRejectedValue(new Error('comment not found'));
    taskApiMocks.comments.mockResolvedValue({ items: [] });
    taskApiMocks.createComment.mockResolvedValue({
      id: 'new', body: '收到', author: { kind: 'user' }, createdAt: Date.now(),
    });
    const consume = vi.fn();
    render(<TaskListPanel onCreateTask={vi.fn()} onRouteConsumed={consume} pendingRoute={{
      generation: 4,
      route: { version: 1, name: 'task.comment', params: { taskId: linked.id, commentId: 'missing' } },
    }} />);
    await waitFor(() => expect(consume).toHaveBeenCalledExactlyOnceWith(4));
    expect(taskApiMocks.info).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(taskApiMocks.comments).toHaveBeenCalled());
    // jsdom lacks the reading viewport's scrolling API.
    const viewport = screen.getByRole('main').querySelector<HTMLElement>('.overflow-y-auto')!;
    viewport.scrollTo = vi.fn();
    fireEvent.change(screen.getByPlaceholderText('补充信息或回复 Agent…'), { target: { value: '收到' } });
    fireEvent.click(screen.getByRole('button', { name: '发送评论' }));
    expect(await screen.findAllByText('收到')).toHaveLength(1);
    expect(taskApiMocks.context).toHaveBeenCalledTimes(1);
  });

  it('removes a deleted session shortcut without switching tabs or reloading the page', async () => {
    const id = 'foreground-session';
    taskApiMocks.taskList.mockResolvedValue([task({ sessionIds: [id], status: 'done' })]);
    taskApiMocks.getSessions.mockResolvedValueOnce([{ id, agentDir: '/work' }]);
    taskApiMocks.deleteSession.mockResolvedValueOnce({ deleted: true });
    render(<TaskListPanel onCreateTask={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: /已完成\s*1/ }));
    await screen.findByRole('button', { name: '查看会话详情' });
    await act(async () => { await actions.deleteSession(id); });
    expect(screen.queryByRole('button', { name: '查看会话详情' })).toBeNull();
    expect(taskApiMocks.getSessions).toHaveBeenCalledTimes(1);
  });

  it('hides an obsolete Agent task shortcut while checking the returning tab', async () => {
    const linked = task({ sessionIds: ['removed'] });
    taskApiMocks.taskList.mockResolvedValue([linked]);
    taskApiMocks.getSessions.mockResolvedValueOnce([{ id: 'removed', agentDir: '/work' }]).mockResolvedValueOnce([]);
    const panel = (active: boolean) => (
      <OverlayOwnerActiveContext.Provider value={active}>
        <TaskListPanel workspaceId={linked.workspaceId} workspacePath={linked.workspacePath} onCreateTask={vi.fn()} />
      </OverlayOwnerActiveContext.Provider>
    );
    const { rerender } = render(panel(true));
    await screen.findByRole('button', { name: '查看会话详情' });
    rerender(panel(false));
    rerender(panel(true));
    expect(screen.queryByRole('button', { name: '查看会话详情' })).toBeNull();
    await waitFor(() => expect(taskApiMocks.getSessions).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('button', { name: '查看会话详情' })).toBeNull();
    expect(screen.getByText(linked.name)).toBeVisible();
  });

  it('rechecks all drawer links when a session is deleted in another tab', async () => {
    const session = { id: 'session-1', agentDir: '/work', title: 'Prior run' };
    taskApiMocks.getSessions.mockResolvedValueOnce([session]).mockResolvedValueOnce([]);
    const onLatestResolved = vi.fn();
    const onAvailableSessions = vi.fn();
    const linked = task({ sessionIds: [session.id], lastExecution: { sessionId: session.id, at: 100, success: true, trigger: 'manual', durationMs: 20 } });
    const drawer = (active: boolean) => (
      <OverlayOwnerActiveContext.Provider value={active}>
        <TaskSessionsList task={linked} onLatestResolved={onLatestResolved} onAvailableSessions={onAvailableSessions} />
      </OverlayOwnerActiveContext.Provider>
    );
    const { rerender } = render(drawer(true));
    await screen.findByText(session.title);
    await waitFor(() => expect(onLatestResolved).toHaveBeenLastCalledWith(session));
    expect(onAvailableSessions).toHaveBeenLastCalledWith(new Set([session.id]));
    rerender(drawer(false));
    expect(onLatestResolved).toHaveBeenLastCalledWith(null);
    expect(onAvailableSessions).toHaveBeenLastCalledWith(new Set());
    rerender(drawer(true));
    expect(screen.queryByText(session.title)).not.toBeInTheDocument();
    await screen.findByText('相关 session 记录已不存在');
    expect(onLatestResolved).toHaveBeenLastCalledWith(null);
    expect(onAvailableSessions).toHaveBeenLastCalledWith(new Set());
  });

  it('reveals Task execution sessions five at a time with compact row typography', async () => {
    const sessions: SessionMetadata[] = Array.from(
      { length: 12 },
      (_, index) => ({
        id: `session-${index + 1}`,
        agentDir: '/Users/me/mino',
        title: `Execution ${index + 1}`,
        createdAt: new Date(Date.UTC(2026, 5, 27, 3, index)).toISOString(),
        lastActiveAt: new Date(Date.UTC(2026, 5, 27, 3, index)).toISOString(),
      }),
    );
    taskApiMocks.getSessions.mockResolvedValueOnce(sessions);

    render(
      <TaskSessionsList
        task={task({ sessionIds: sessions.map((session) => session.id) })}
      />,
    );

    expect(await screen.findByText('Execution 12')).toHaveClass('text-xs');
    expect(screen.getByText('Execution 8')).toBeInTheDocument();
    expect(screen.queryByText('Execution 7')).not.toBeInTheDocument();

    const expandMore = screen.getByRole('button', { name: '展开更多' });
    expect(expandMore).toHaveClass('w-full', 'justify-between');
    expect(expandMore.querySelector('svg')).toBeInTheDocument();
    fireEvent.click(expandMore);
    expect(screen.getByText('Execution 7')).toBeInTheDocument();
    expect(screen.queryByText('Execution 2')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '展开更多' }));
    expect(screen.getByText('Execution 1')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: '展开更多' }),
    ).not.toBeInTheDocument();
  });

  it('shows task.md with the full path on demand', async () => {
    const taskWithDocs = task({
      docs: {
        dir: '/Users/zhihu/.myagents/tasks/task-1',
        taskMd: '/Users/zhihu/.myagents/tasks/task-1/task.md',
      },
    });

    render(
      <TaskDocBlock
        task={taskWithDocs}
        doc="task"
        emptyHint="empty"
        collapsible={false}
        onError={vi.fn()}
      />,
    );

    expect(
      await screen.findByRole('button', {
        name: 'task.md',
      }),
    ).toHaveAttribute('title', '~/.myagents/tasks/task-1/task.md');
    expect(screen.getByText('任务内容')).toBeVisible();
    expect(screen.queryByText('task.md · 执行 Prompt')).not.toBeInTheDocument();
    expect(
      screen.queryByText('/Users/zhihu/.myagents/tasks/task-1/task.md'),
    ).not.toBeInTheDocument();
  });

  it('keeps sidebar customization above a task editor on tab reactivation', async () => {
    const close = vi.fn();
    const items = Object.fromEntries<NavItem>(DEFAULT_NAV_ORDER.map(label => [
      label, { label, icon: null, open: vi.fn() },
    ])) as Record<NavId, NavItem>;
    render(<>
      <SidebarOrderDialog order={[...DEFAULT_NAV_ORDER]} items={items} onClose={close}
        onSave={() => true} onChange={vi.fn()} />
      <TaskEditPanel task={task({ status: 'stopped', executionMode: 'once' })}
        onSaved={vi.fn()} onCancel={vi.fn()} />
    </>);
    fireEvent.change(await screen.findByDisplayValue('# Task body'), { target: { value: '未保存的修改' } });
    fireEvent.keyDown(document, { key: 'Enter', metaKey: true });
    await act(async () => {});
    expect(taskApiMocks.taskUpdate).not.toHaveBeenCalled();
    act(() => { dismissTopmost(); });
    expect(close).toHaveBeenCalledOnce();
  });

  it.each(['Escape', 'submit'])('keeps %s available with an idle chat selection menu', async action => {
    const unregister = registerCloseLayer(() => false, 300);
    try {
      const cancel = vi.fn();
      render(<TaskEditPanel task={task({ status: 'stopped', executionMode: 'once' })}
        onSaved={vi.fn()} onCancel={cancel} />);
      const doc = await screen.findByDisplayValue('# Task body');
      if (action === 'Escape') {
        fireEvent.keyDown(doc, { key: 'Escape' });
        expect(cancel).toHaveBeenCalledTimes(1);
      } else {
        fireEvent.change(doc, { target: { value: '新的任务内容' } });
        fireEvent.keyDown(doc, { key: 'Enter', ctrlKey: true });
        await waitFor(() => expect(taskApiMocks.taskUpdate).toHaveBeenCalledTimes(1));
      }
    } finally {
      unregister();
    }
  });

  it.each(['Escape', 'close-layer', 'submit'])('routes %s only to the top creation dialog over a reactivated editor', async action => {
    const close = vi.fn();
    render(
      <>
        <DispatchTaskDialog initialMode="manual" defaultWorkspacePath="/Users/me/mino"
          onClose={close} onDispatched={vi.fn()} onDiscuss={vi.fn()} />
        <TaskEditPanel task={task({ status: 'stopped', executionMode: 'once' })}
          onSaved={vi.fn()} onCancel={vi.fn()} />
      </>,
    );
    fireEvent.change(await screen.findByDisplayValue('# Task body'), { target: { value: '未保存的修改' } });
    expect(screen.getByRole('button', { name: '保存' })).toBeEnabled();
    if (action === 'close-layer') act(() => { dismissTopmost(); });
    else if (action === 'submit') fireEvent.keyDown(document, { key: 'Enter', metaKey: true });
    else fireEvent.keyDown(document, { key: 'Escape' });
    await act(async () => {});
    expect(close).toHaveBeenCalledTimes(action === 'submit' ? 0 : 1);
    expect(screen.queryByRole('button', { name: '继续编辑' })).toBeNull();
    expect(taskApiMocks.taskUpdate).not.toHaveBeenCalled();
    expect(taskApiMocks.taskWriteDoc).not.toHaveBeenCalled();
  });

  it('starts the manual create form with one canonical task document and workspace configuration', async () => {
    render(
      <DispatchTaskDialog
        defaultWorkspacePath="/Users/me/mino"
        initialMode="manual"
        onClose={vi.fn()}
        onDispatched={vi.fn()}
        onDiscuss={vi.fn()}
      />,
    );

    expect(screen.queryByText('基本信息')).not.toBeInTheDocument();
    expect(screen.queryByText('简短描述')).not.toBeInTheDocument();
    expect(screen.queryByText('标签')).not.toBeInTheDocument();
    expect(
      screen.queryByPlaceholderText('以逗号分隔，例如 MyAgents, 维护'),
    ).not.toBeInTheDocument();
    expect(screen.getByText('任务内容')).toBeInTheDocument();
    expect(
      screen.queryByText(
        '描述要做的事、执行要求和交付结果…',
      ),
    ).not.toBeInTheDocument();
    expect(
      screen.getByPlaceholderText(
        '描述要做的事、执行要求和交付结果…',
      ),
    ).toBeInTheDocument();

    const name = screen.getByText('任务名称');
    const taskDemand = screen.getByText('任务内容');
    const workspace = screen.getByText('Agent 工作区');
    expect(screen.queryByText('验收清单')).not.toBeInTheDocument();

    await waitFor(() => {
      expect(
        name.compareDocumentPosition(taskDemand) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        taskDemand.compareDocumentPosition(workspace) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });
  });

  it('shows conversation strategy and pre-trigger checks only for recurring creation', () => {
    render(
      <DispatchTaskDialog
        defaultWorkspacePath="/Users/me/mino"
        initialMode="manual"
        onClose={vi.fn()}
        onDispatched={vi.fn()}
        onDiscuss={vi.fn()}
      />,
    );

    expect(screen.queryByText('会话策略')).not.toBeInTheDocument();
    expect(screen.queryByText('触发前检测')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '定时一次' }));
    expect(screen.queryByText('会话策略')).not.toBeInTheDocument();
    expect(screen.queryByText('触发前检测')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '周期触发' }));
    expect(screen.getByText('会话策略')).toBeInTheDocument();
    expect(screen.getByText('触发前检测')).toBeInTheDocument();
  });

  it('leaves an untouched recurring task without a discard prompt or a write', async () => {
    const onCancel = vi.fn();
    render(<TaskEditPanel task={task({ intervalMinutes: 45 })} onSaved={vi.fn()} onCancel={onCancel} />);
    await screen.findByDisplayValue('# Task body');
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onCancel).toHaveBeenCalledOnce();
    expect(taskApiMocks.taskUpdate).not.toHaveBeenCalled();
  });

  it('edits an armed task from its list without stopping or creating a second dialog', async () => {
    const current = task({ intervalMinutes: 45 });
    taskApiMocks.taskList.mockResolvedValue([current]);
    taskApiMocks.taskGet.mockResolvedValue(current);
    render(<TaskListPanel onCreateTask={vi.fn()} />);
    fireEvent.click(await screen.findByText('编辑测试任务'));
    await screen.findByDisplayValue('# Task body');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    fireEvent.change(screen.getByLabelText('任务名称'), { target: { value: '周报' } });
    expect(taskApiMocks.taskUpdate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(taskApiMocks.taskUpdate).toHaveBeenCalledTimes(1));
    expect(taskApiMocks.taskUpdate).toHaveBeenCalledWith(expect.objectContaining({ name: '周报' }));
    for (const field of ['prompt', 'endConditions', 'notification', 'intervalMinutes', 'cronTimezone']) {
      expect(taskApiMocks.taskUpdate.mock.calls[0][0]).not.toHaveProperty(field);
    }
  });

  it('does not rebind a session when renaming a task after changing the main directory', async () => {
    const oldPath = '/Users/me/original';
    taskApiMocks.getSessions.mockResolvedValue([{ id: 'original', projectId: 'workspace-1', agentDir: oldPath,
      title: 'Original', createdAt: '2026-08-02T01:00:00.000Z', lastActiveAt: '2026-08-02T02:00:00.000Z' }]);
    const current = task({ intervalMinutes: 45, workspacePath: oldPath, runMode: 'single-session', preselectedSessionId: 'original' });
    render(<TaskEditPanel task={current} onSaved={vi.fn()} onCancel={vi.fn()} />);
    await screen.findByDisplayValue('# Task body');
    await screen.findByText(/Original/);
    fireEvent.change(screen.getByLabelText('任务名称'), { target: { value: '改名' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(taskApiMocks.taskUpdate).toHaveBeenCalledOnce());
    expect(taskApiMocks.taskUpdate.mock.calls[0][0]).not.toHaveProperty('workspacePath');
  });

  it('keeps the draft if a scheduler claim wins the save race, then saves once after release', async () => {
    const current = task({ intervalMinutes: 45 });
    const claimed = { ...current, executionState: 'running' as const };
    const refreshTask = vi.fn().mockResolvedValue(claimed);
    const onSaved = vi.fn();
    taskApiMocks.taskUpdate.mockRejectedValueOnce(new Error('task_editor_execution_busy'));
    const props = { refreshTask, onSaved, onCancel: vi.fn() };
    const view = render(<TaskEditPanel {...props} task={current} />);
    fireEvent.change(await screen.findByDisplayValue('# Task body'), { target: { value: '更新正文' } });
    refreshTask.mockImplementationOnce(async () => {
      view.rerender(<TaskEditPanel {...props} task={claimed} />);
      return claimed;
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await screen.findByRole('button', { name: '撤回保存' });
    expect(onSaved).not.toHaveBeenCalled();
    expect(taskApiMocks.taskUpdate).toHaveBeenCalledTimes(1);
    view.rerender(<TaskEditPanel {...props} task={current} />);
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(taskApiMocks.taskUpdate).toHaveBeenCalledTimes(2);
    expect(taskApiMocks.taskUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: '更新正文' }));
  });

  it.each(['running', 'checking'] as const)('preserves edits during %s and only applies an explicit save after release', async executionState => {
    const props = { onSaved: vi.fn(), onCancel: vi.fn(), onError: vi.fn() };
    const current = task({ intervalMinutes: 30 });
    const view = render(<TaskEditPanel {...props} task={current} />);
    fireEvent.change(await screen.findByDisplayValue('# Task body'), { target: { value: '修改正文' } });
    view.rerender(<TaskEditPanel {...props} task={{ ...current, executionState }} />);
    expect(props.onCancel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(taskApiMocks.taskUpdate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '撤回保存' }));
    view.rerender(<TaskEditPanel {...props} task={current} />);
    expect(taskApiMocks.taskUpdate).not.toHaveBeenCalled();
    view.rerender(<TaskEditPanel {...props} task={{ ...current, executionState }} />);
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    view.rerender(<TaskEditPanel {...props} task={{ ...current, executionCount: 2 }} />);
    await waitFor(() => expect(props.onSaved).toHaveBeenCalledTimes(1));
    expect(taskApiMocks.taskUpdate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: '修改正文', expectedPrompt: '# Task body' }));
  });

  it('retains the draft on a concurrent task.md edit', async () => {
    taskApiMocks.taskUpdate.mockRejectedValueOnce(new Error('task_editor_conflict'));
    const onSaved = vi.fn();
    render(<TaskEditPanel task={task()} onSaved={onSaved} onCancel={vi.fn()} />);
    fireEvent.change(await screen.findByDisplayValue('# Task body'), { target: { value: '我的草稿' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText(/任务配置已在别处修改/)).toBeVisible();
    expect(screen.getByDisplayValue('我的草稿')).toBeVisible();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('keeps Task edit fields and mode-specific controls aligned with manual creation', async () => {
    render(
      <TaskEditPanel
        task={task({
          status: 'stopped',
          executionMode: 'once',
          description: 'legacy description',
          tags: ['legacy-tag'],
        })}
        onSaved={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    await screen.findByDisplayValue('# Task body');
    expect(screen.queryByText('简短描述')).not.toBeInTheDocument();
    expect(screen.queryByText('标签')).not.toBeInTheDocument();

    const taskDocument = screen.getByText('任务内容');
    const workspace = screen.getByText('Agent 工作区');
    const advanced = screen.getAllByText('高级配置')[0];
    expect(
      taskDocument.compareDocumentPosition(workspace) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      workspace.compareDocumentPosition(advanced) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    expect(screen.queryByText('会话策略')).not.toBeInTheDocument();
    expect(screen.queryByText('触发前检测')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '定时一次' }));
    expect(screen.queryByText('会话策略')).not.toBeInTheDocument();
    expect(screen.queryByText('触发前检测')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '周期触发' }));
    expect(screen.getByText('会话策略')).toBeInTheDocument();
    expect(screen.getByText('触发前检测')).toBeInTheDocument();
  });

  it('clears a fixed task model only when the edited task is saved', async () => {
    const props = { task: task({ status: 'stopped', executionMode: 'once', providerId: 'grouped', model: 'example' }),
      onSaved: vi.fn(), onCancel: vi.fn(), onError: vi.fn() };
    for (const action of ['取消', '保存']) {
      const view = render(<TaskEditPanel {...props} />);
      await screen.findByDisplayValue('# Task body');
      fireEvent.click(screen.getByRole('button', { name: /Model Provider.*Example Model/ }));
      expect(screen.getByRole('button', { current: true })).toHaveTextContent('Example Model');
      fireEvent.click(screen.getByRole('button', { name: '跟随 Agent 工作区' }));
      expect(taskApiMocks.taskUpdate).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: action }));
      if (action === '取消') expect(taskApiMocks.taskUpdate).not.toHaveBeenCalled();
      else await waitFor(() => expect(taskApiMocks.taskUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ clearProviderOverride: true })));
      view.unmount();
    }
  });

  it.each(['follow', 'empty', 'cancel'])('edits a task MCP override with %s as its outcome', async outcome => {
    const taskToEdit = task({ status: 'stopped', executionMode: 'once', mcpEnabledServers: ['ddg-search'] });
    const tree = (active: boolean) => (
      <OverlayOwnerActiveContext.Provider value={active}>
        <TaskEditPanel task={taskToEdit} onSaved={vi.fn()} onCancel={vi.fn()} />
      </OverlayOwnerActiveContext.Provider>
    );
    const view = render(tree(true));
    await screen.findByDisplayValue('# Task body');
    const trigger = screen.getByRole('button', { name: /^MCP 工具 · DuckDuckGo/ });
    expect(screen.queryByRole('checkbox', { name: /DuckDuckGo/ })).toBeNull();
    fireEvent.click(trigger);
    const follow = screen.getByRole('button', { name: '跟随 Agent 设置', pressed: false });
    const ddg = screen.getByRole('checkbox', { name: /DuckDuckGo/ });
    expect(ddg).toBeChecked();
    fireEvent.click(ddg);
    expect(follow).toHaveAttribute('aria-pressed', 'false');
    expect(trigger).toHaveTextContent('0');
    if (outcome === 'follow') {
      fireEvent.click(follow);
      expect(trigger).toHaveTextContent('跟随 Agent 设置');
    } else {
      view.rerender(tree(false));
      fireEvent.keyDown(document, { key: 'Enter', ctrlKey: true });
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(taskApiMocks.taskUpdate).not.toHaveBeenCalled();
      expect(screen.queryByRole('checkbox', { name: /DuckDuckGo/ })).toBeNull();
      view.rerender(tree(true));
      const restored = screen.getByRole('checkbox', { name: /DuckDuckGo/ });
      expect(restored).not.toBeChecked();
      expect(trigger).toHaveTextContent('0');
      fireEvent.keyDown(restored, { key: 'Escape' });
      expect(trigger).toHaveFocus();
    }
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(taskApiMocks.taskUpdate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: outcome === 'cancel' ? '取消' : '保存' }));
    if (outcome === 'cancel') expect(taskApiMocks.taskUpdate).not.toHaveBeenCalled();
    else await waitFor(() => expect(taskApiMocks.taskUpdate).toHaveBeenCalledWith(
      expect.objectContaining(outcome === 'follow' ? { clearMcpOverride: true } : { mcpEnabledServers: [] })));
  });

  it('requires explicit reassignment when a different project now uses the old path', async () => {
    render(<TaskEditPanel task={task({ workspaceId: 'removed', status: 'stopped' })}
      onSaved={vi.fn()} onCancel={vi.fn()} />);
    await screen.findByDisplayValue('# Task body');
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '选择工作区' }));
    fireEvent.click(screen.getByRole('button', { name: 'mino' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(taskApiMocks.taskUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'workspace-1' })));
  });

  it('persists workspace reassignment as one pair and normalizes hidden once-only state', async () => {
    const onSaved = vi.fn();
    render(
      <TaskEditPanel
        task={task({
          status: 'stopped',
          executionMode: 'once',
          runMode: 'single-session',
          preselectedSessionId: 'legacy-session',
          trigger: {
            source: { type: 'time' },
            detector: {
              type: 'command',
              command: { executable: 'node', args: ['detector.js'] },
            },
          },
        })}
        onSaved={onSaved}
        onCancel={vi.fn()}
      />,
    );

    await screen.findByDisplayValue('# Task body');
    fireEvent.click(screen.getByRole('button', { name: 'mino' }));
    fireEvent.click(screen.getByRole('button', { name: 'Research Agent' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() =>
      expect(taskApiMocks.taskUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: 'workspace-2',
          workspacePath: '/Users/me/research',
          executionMode: 'once',
          runMode: 'new-session',
          preselectedSessionId: '',
          clearTrigger: true,
        }),
      ),
    );
    const payload = taskApiMocks.taskUpdate.mock.calls[0][0];
    expect(payload).not.toHaveProperty('description');
    expect(payload).not.toHaveProperty('tags');
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it('defaults to the accessible smart flow and retains its draft when launch is rejected', async () => {
    const onClose = vi.fn();
    const onDiscuss = vi.fn().mockResolvedValue(false);
    render(
      <DispatchTaskDialog
        defaultWorkspacePath="/Users/me/mino"
        onClose={onClose}
        onDispatched={vi.fn()}
        onDiscuss={onDiscuss}
      />,
    );

    expect(
      screen.getByRole('dialog', { name: '新建任务' }),
    ).toBeInTheDocument();
    const smartTab = screen.getByRole('tab', { name: '智能' });
    expect(smartTab).toHaveAttribute('aria-selected', 'true');
    const prompt = screen.getByPlaceholderText(/想让 Agent 帮你做什么/);
    fireEvent.change(prompt, { target: { value: '每天检查高危依赖' } });
    fireEvent.click(screen.getByRole('button', { name: '与 AI 讨论' }));

    await waitFor(() =>
      expect(onDiscuss).toHaveBeenCalledWith(
        expect.objectContaining({
          content: '每天检查高危依赖',
          workspaceId: 'workspace-1',
          workspacePath: '/Users/me/mino',
        }),
      ),
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '与 AI 讨论' })).toBeEnabled(),
    );
    expect(prompt).toHaveValue('每天检查高危依赖');
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(smartTab, { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: '手动' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it('keeps the same creation dialog alive until the submitted run settles', async () => {
    const onClose = vi.fn();
    const onDispatched = vi.fn();
    let finish!: () => void;
    taskApiMocks.taskCreateDirect.mockResolvedValue(task());
    taskApiMocks.taskRun.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    render(<DispatchTaskDialog defaultWorkspacePath="/Users/me/mino" initialMode="manual"
      onClose={onClose} onDispatched={onDispatched} onDiscuss={vi.fn()} />);
    const name = screen.getByLabelText('任务名称');
    fireEvent.change(name, { target: { value: '整理交付清单' } });
    fireEvent.change(screen.getByLabelText('任务内容'), { target: { value: '清单' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(taskApiMocks.taskRun).toHaveBeenCalled());
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.mouseDown(name.closest('[data-overlay-backdrop]')!);
    act(() => expect(dismissTopmost()).toBe(true));
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => finish());
    expect(onDispatched).toHaveBeenCalledOnce();
  });

  it('submits the manual task.md directly as the canonical task document', async () => {
    taskApiMocks.taskCreateDirect.mockResolvedValue(
      task({
        name: '整理交付清单',
        executionMode: 'once',
        status: 'todo',
      }),
    );
    taskApiMocks.taskRun.mockResolvedValue(true);
    render(
      <DispatchTaskDialog
        defaultWorkspacePath="/Users/me/mino"
        initialMode="manual"
        onClose={vi.fn()}
        onDispatched={vi.fn()}
        onDiscuss={vi.fn().mockResolvedValue(true)}
      />,
    );

    fireEvent.change(
      screen.getByLabelText('任务名称'),
      {
        target: { value: '整理交付清单' },
      },
    );
    fireEvent.change(
      screen.getByPlaceholderText(
        '描述要做的事、执行要求和交付结果…',
      ),
      {
        target: { value: '# 目标\n整理本周交付。' },
      },
    );
    fireEvent.click(screen.getByText('高级配置'));
    fireEvent.click(screen.getByRole('button', { name: '跟随 Agent 工作区' }));
    const taskName = screen.getByDisplayValue('整理交付清单');
    fireEvent.mouseDown(taskName.closest('[data-overlay-backdrop]')!);
    expect(screen.queryByRole('button', { name: 'Example Model' })).toBeNull();
    expect(taskName).toHaveValue('整理交付清单');
    fireEvent.click(screen.getByRole('button', { name: '跟随 Agent 工作区' }));
    expect(screen.getByRole('button', { current: true })).toHaveTextContent('跟随 Agent');
    fireEvent.click(screen.getByRole('button', { name: 'Example Model' }));
    const mcp = screen.getByRole('button', { name: 'MCP 工具 · 跟随 Agent 设置' });
    fireEvent.click(mcp);
    const follow = screen.getByRole('button', { name: '跟随 Agent 设置', pressed: true });
    fireEvent.click(screen.getByRole('checkbox', { name: /DuckDuckGo/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Edge TTS/ }));
    expect(follow).toHaveAttribute('aria-pressed', 'false');
    act(() => expect(dismissTopmost()).toBe(true));
    expect(mcp).toHaveFocus();
    expect(mcp).toHaveTextContent('2');
    expect(taskApiMocks.taskCreateDirect).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));

    await waitFor(() =>
      expect(taskApiMocks.taskCreateDirect).toHaveBeenCalledWith(
        expect.objectContaining({
          providerId: 'grouped', model: 'example', mcpEnabledServers: ['ddg-search', 'edge-tts'],
          taskMdContent: '# 目标\n整理本周交付。',
        }),
      ),
    );
    expect(taskApiMocks.taskWriteDoc).not.toHaveBeenCalled();
  });

  it('creates a blank task without exposing or synthesizing tags', async () => {
    taskApiMocks.taskCreateDirect.mockResolvedValue(
      task({
        name: '整理交付清单',
        executionMode: 'once',
        status: 'todo',
      }),
    );
    taskApiMocks.taskRun.mockResolvedValue(true);

    render(
      <DispatchTaskDialog
        defaultWorkspacePath="/Users/me/mino"
        initialMode="manual"
        onClose={vi.fn()}
        onDispatched={vi.fn()}
        onDiscuss={vi.fn()}
      />,
    );

    fireEvent.change(
      screen.getByLabelText('任务名称'),
      {
        target: { value: '整理交付清单' },
      },
    );
    fireEvent.change(
      screen.getByPlaceholderText(
        '描述要做的事、执行要求和交付结果…',
      ),
      {
        target: { value: '整理本周交付内容并输出检查清单。' },
      },
    );
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));

    await waitFor(() => {
      expect(taskApiMocks.taskCreateDirect).toHaveBeenCalledWith(
        expect.objectContaining({
          tags: [],
          runMode: 'new-session',
          preselectedSessionId: undefined,
          trigger: undefined,
        }),
      );
    });
  });

  it('materializes an existing Session when continuous conversation is selected', async () => {
    const existing: SessionMetadata = {
      id: 'session-existing',
      agentDir: '/Users/me/mino',
      title: '构建排障上下文',
      createdAt: '2026-08-03T01:00:00.000Z',
      lastActiveAt: '2026-08-03T02:00:00.000Z',
    };
    const other: SessionMetadata = {
      id: 'session-other',
      agentDir: '/Users/me/mino',
      title: '其他排障上下文',
      createdAt: '2026-08-02T01:00:00.000Z',
      lastActiveAt: '2026-08-02T02:00:00.000Z',
    };
    __setTaskCenterSessionsForTest([other, existing]);
    taskApiMocks.taskCreateDirect.mockResolvedValue(
      task({
        executionMode: 'recurring',
        runMode: 'single-session',
        preselectedSessionId: existing.id,
        status: 'todo',
      }),
    );
    taskApiMocks.taskRun.mockResolvedValue(true);

    render(
      <DispatchTaskDialog
        defaultWorkspacePath="/Users/me/mino"
        currentSessionId="session-existing"
        initialMode="manual"
        onClose={vi.fn()}
        onDispatched={vi.fn()}
        onDiscuss={vi.fn()}
      />,
    );
    fireEvent.change(
      screen.getByLabelText('任务名称'),
      {
        target: { value: '等待构建完成' },
      },
    );
    fireEvent.change(
      screen.getByPlaceholderText(
        '描述要做的事、执行要求和交付结果…',
      ),
      {
        target: { value: '构建失败后分析日志。' },
      },
    );
    fireEvent.click(screen.getByRole('button', { name: '周期触发' }));
    fireEvent.click(screen.getByRole('button', { name: '连续对话' }));
    // The actual current Session is selected by default; opening that selector
    // must still expose the distinction from other workspace Sessions.
    fireEvent.click(
      screen.getByRole('button', { name: '当前 Session · 构建排障上下文' }),
    );
    const currentSessionButtons = screen.getAllByRole('button', {
      name: '当前 Session · 构建排障上下文',
    });
    expect(currentSessionButtons).toHaveLength(2);
    expect(
      screen.getByRole('button', { name: '其他 Session · 其他排障上下文' }),
    ).toBeInTheDocument();
    fireEvent.click(currentSessionButtons[1]);
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));

    await waitFor(() =>
      expect(taskApiMocks.taskCreateDirect).toHaveBeenCalledWith(
        expect.objectContaining({
          runMode: 'single-session',
          preselectedSessionId: 'session-existing',
        }),
      ),
    );
  });
});
