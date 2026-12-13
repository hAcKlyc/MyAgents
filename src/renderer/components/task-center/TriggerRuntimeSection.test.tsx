import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { OverlayOwnerActiveContext } from '@/context/OverlayOwnerActiveContext';
import { registerCloseLayer } from '@/utils/closeLayer';
import type { Task } from '@/../shared/types/task';
import { TaskDetailOverlay, TriggerRuntimeSection } from './TaskDetailOverlay';

const detailApiMocks = vi.hoisted(() => ({
  taskRunNow: vi.fn(),
  taskDelete: vi.fn(),
  taskCheckNow: vi.fn(),
  taskGet: vi.fn(),
  taskGetRunStats: vi.fn(),
  taskResetCheckpoint: vi.fn(),
}));

vi.mock('@/api/taskCenter', () => ({
  taskArchive: vi.fn(),
  taskDelete: detailApiMocks.taskDelete,
  taskGet: detailApiMocks.taskGet,
  taskGetRunStats: detailApiMocks.taskGetRunStats,
  taskCheckNow: detailApiMocks.taskCheckNow,
  taskRerun: vi.fn(),
  taskResetCheckpoint: detailApiMocks.taskResetCheckpoint,
  taskRun: vi.fn(),
  taskRunNow: detailApiMocks.taskRunNow,
  taskTriggerTestTask: vi.fn(),
  taskUpdateStatus: vi.fn(),
}));
vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({ config: { agents: [] }, projects: [] }),
}));
vi.mock('@/hooks/useAgentStatuses', () => ({ useAgentStatuses: () => ({ statuses: [] }) }));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/utils/tauriListen', () => ({ listenWithCleanup: vi.fn() }));
vi.mock('@/config/services/agentConfigService', () => ({ patchAgentConfig: vi.fn() }));
vi.mock('@/components/OverlayBackdrop', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('./TaskSessionsList', () => ({ TaskSessionsList: () => <div /> }));
vi.mock('./SummaryCard', () => ({ SummaryCard: ({ trigger }: { trigger?: React.ReactNode }) => <div>{trigger}</div> }));
vi.mock('./TaskDocBlock', () => ({
  TaskDocBlock: ({ doc }: { doc: string }) => <div>doc:{doc}</div>,
}));
vi.mock('./TaskEditPanel', () => ({ TaskEditPanel: ({ conflict, onCancel }: { conflict?: boolean; onCancel: () => void }) =>
  <button onClick={onCancel}>{conflict ? '草稿冲突' : '编辑中'}</button> }));
vi.mock('./TaskCommentTimeline', () => ({
  TaskCommentTimeline: ({
    targetCommentId,
    onTargetReady,
    children,
  }: {
    targetCommentId?: string | null;
    onTargetReady?: (found: boolean) => void;
    children?: React.ReactNode;
  }) => (
    <div>
      {children}
      <button type="button" onClick={() => onTargetReady?.(true)}>
        comment target: {targetCommentId ?? 'none'}
      </button>
    </div>
  ),
}));

function commandTask(): Task {
  return {
    id: 'task-sensor',
    name: '等待构建完成',
    executor: 'agent',
    workspaceId: 'workspace-1',
    workspacePath: '/Users/me/感知 项目',
    executionMode: 'recurring',
    runMode: 'single-session',
    preselectedSessionId: 'session-existing',
    intervalMinutes: 5,
    trigger: {
      source: { type: 'time' },
      detector: {
        type: 'command',
        command: { executable: 'node', args: ['detector.js', '--fixture', 'failed build.json'] },
        timeoutMs: 30_000,
      },
    },
    triggerState: {
      protocolVersion: 1,
      checkpoint: { cursor: 318 },
      checkpointRevision: 7,
      checkpointUpdatedAt: Date.parse('2026-08-03T09:00:00+08:00'),
      checkCount: 19,
      lastCheckedAt: Date.parse('2026-08-03T09:30:00+08:00'),
      lastOutcome: 'activate',
      lastReason: { code: 'build_failed', message: '构建失败' },
      lastActivatedAt: Date.parse('2026-08-03T09:30:00+08:00'),
      consecutiveFailures: 2,
      lastError: {
        code: 'detector_timeout',
        message: 'Detector timed out',
        occurredAt: Date.parse('2026-08-03T09:25:00+08:00'),
        exitCode: 137,
        signal: 'SIGKILL',
        timedOut: true,
        stderrTail: 'last stderr line',
      },
      pendingActivation: {
        event: { id: 'build-319', kind: 'ci.failed', occurredAt: '2026-08-03T09:29:00+08:00' },
        reason: { code: 'build_failed', message: '构建失败' },
        handoff: { summary: 'Build 319 failed' },
        invocationCause: 'scheduled',
        detectedAt: Date.parse('2026-08-03T09:30:00+08:00'),
        taskUpdatedAt: Date.parse('2026-08-03T09:00:00+08:00'),
        deliveryState: 'dispatching',
        queueId: 'queue-319',
      },
      recentEventIds: [],
    },
    sessionIds: ['session-existing'],
    status: 'running',
    tags: [],
    createdAt: 1,
    updatedAt: 2,
    executionCount: 3,
    statusHistory: [],
    dispatchOrigin: 'direct',
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  detailApiMocks.taskGetRunStats.mockResolvedValue({ executionCount: 3 });
});

describe('TriggerRuntimeSection', () => {
  it('leaves the Agent drawer when an updated task belongs to another workspace', async () => {
    const task = commandTask();
    const onClose = vi.fn();
    detailApiMocks.taskGet.mockResolvedValue({ ...task, workspaceId: 'another' });
    render(<TaskDetailOverlay task={task} inWorkspace={next => next.workspaceId === task.workspaceId} onClose={onClose} />);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it('keeps an editor open on external reassignment until its draft is dismissed', async () => {
    const task = commandTask();
    const onClose = vi.fn();
    detailApiMocks.taskGet.mockResolvedValue({ ...task, workspaceId: 'another' });
    render(<TaskDetailOverlay task={task} startEditing inWorkspace={next => next.workspaceId === task.workspaceId} onClose={onClose} />);
    const cancel = await screen.findByText('草稿冲突');
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(cancel);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('dismisses the drawer before settings when the owner tab is restored', () => {
    const task = commandTask();
    const onClose = vi.fn();
    const closeSettings = vi.fn(() => true);
    detailApiMocks.taskGet.mockResolvedValue(task);
    const tree = (active: boolean) => <OverlayOwnerActiveContext.Provider value={active}>
      <TaskDetailOverlay task={task} onClose={onClose} />
    </OverlayOwnerActiveContext.Provider>;
    const view = render(tree(true));
    fireEvent.click(screen.getByTitle('更多操作'));
    expect(screen.getByTitle('更多操作')).toHaveAttribute('aria-expanded', 'true');
    view.rerender(tree(false));
    view.rerender(tree(true));
    expect(screen.getByTitle('更多操作')).toHaveAttribute('aria-expanded', 'false');
    const cleanup = registerCloseLayer(closeSettings, 200);
    try {
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledOnce();
      expect(closeSettings).not.toHaveBeenCalled();
    } finally { cleanup(); }
  });

  it('requires the same confirmation from the command panel and keeps cancel side-effect free', async () => {
    const task = { ...commandTask(), triggerState: undefined };
    detailApiMocks.taskGet.mockResolvedValue(task);
    detailApiMocks.taskRunNow.mockResolvedValue(undefined);
    render(<TaskDetailOverlay task={task} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '立即执行 AI' }));
    expect(screen.getByText('立刻执行一次？')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(detailApiMocks.taskRunNow).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '立即执行 AI' }));
    fireEvent.click(screen.getByRole('button', { name: '立刻执行' }));
    await waitFor(() => expect(detailApiMocks.taskRunNow).toHaveBeenCalledExactlyOnceWith(task.id));
  });

  it('dismisses the actual overflow menu before the detail drawer', async () => {
    const task = commandTask();
    detailApiMocks.taskGet.mockResolvedValue(task);
    const onClose = vi.fn();
    render(<TaskDetailOverlay task={task} onClose={onClose} />);
    const more = screen.getByTitle('更多操作');
    fireEvent.click(more);
    expect(more).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(more).toHaveAttribute('aria-expanded', 'false');
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it('confirms a run-now from the menu without changing the schedule or rerunning the lifecycle', async () => {
    const task = { ...commandTask(), triggerState: undefined };
    detailApiMocks.taskGet.mockResolvedValue(task);
    detailApiMocks.taskRunNow.mockResolvedValue(undefined);
    render(<TaskDetailOverlay task={task} onClose={vi.fn()} />);
    fireEvent.click(screen.getByTitle('更多操作'));
    fireEvent.click(screen.getByRole('button', { name: '立刻执行' }));
    expect(screen.getByText('立刻执行一次？')).toBeInTheDocument();
    expect(detailApiMocks.taskRunNow).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '立刻执行' }));
    await waitFor(() => expect(detailApiMocks.taskRunNow).toHaveBeenCalledExactlyOnceWith(task.id));
  });
  it.each(['running', 'checking', 'stopping', 'stop_failed'] as const)('disables menu run-now during %s', executionState => {
    const task = { ...commandTask(), triggerState: undefined, executionState };
    detailApiMocks.taskGet.mockResolvedValue(task);
    render(<TaskDetailOverlay task={task} onClose={vi.fn()} />);
    fireEvent.click(screen.getByTitle('更多操作'));
    expect(screen.getByRole('button', { name: '立刻执行' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '编辑' })).toBeEnabled();
    expect(detailApiMocks.taskRunNow).not.toHaveBeenCalled();
  });

  it('shows a properties button only when the panel cannot fit both columns', () => {
    const task = commandTask();
    detailApiMocks.taskGet.mockResolvedValue(task);
    const resize = (width: number) => {
      vi.stubGlobal('innerWidth', width);
      fireEvent.resize(window);
    };
    try {
      resize(1200);
      render(<TaskDetailOverlay task={task} onClose={vi.fn()} />);
      expect(screen.queryByRole('button', { name: '任务信息' })).toBeNull();
      resize(900);
      const toggle = screen.getByRole('button', { name: '任务信息' });
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      resize(980);
      expect(screen.queryByRole('button', { name: '任务信息' })).toBeNull();
      expect(screen.getByTestId('trigger-runtime-section')).toBeVisible();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uncovers the focused notification comment under narrow properties', () => {
    vi.stubGlobal('innerWidth', 790);
    try {
      const task = commandTask();
      detailApiMocks.taskGet.mockResolvedValue(task);
      const view = (target?: string) => (
        <TaskDetailOverlay task={task} targetCommentId={target} onClose={vi.fn()} />
      );
      const { rerender } = render(view());
      const toggle = screen.getByRole('button', { name: '任务信息' });
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      rerender(view('comment-exact'));
      fireEvent.click(screen.getByRole('button', { name: 'comment target: comment-exact' }));
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('renders Task detail as one accessible Drawer and passes the exact comment target', async () => {
    const task = {
      ...commandTask(),
      externalSource: {
        type: 'space-issue' as const,
        issueId: 'ISSUE-42',
      },
    };
    const onTargetReady = vi.fn();
    detailApiMocks.taskGet.mockResolvedValue(task);

    render(
      <TaskDetailOverlay
        task={task}
        targetCommentId="comment-exact"
        onTargetCommentReady={onTargetReady}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole('dialog', { name: '任务详情' })).toHaveAttribute('aria-modal', 'true');
    const header = screen.getByRole('heading', { name: task.name }).closest('header');
    expect(header).not.toBeNull();
    expect(within(header!).getByRole('button', { name: '中止' })).toBeInTheDocument();
    expect(within(header!).getByTitle('更多操作')).toBeInTheDocument();
    expect(within(header!).getByRole('button', { name: /关闭/ })).toBeInTheDocument();
    expect(within(header!).queryByText('命令感知')).not.toBeInTheDocument();
    expect(within(header!).queryByText(/Space Issue/)).not.toBeInTheDocument();
    expect(screen.getByText('Space Issue · ISSUE-42')).toBeInTheDocument();
    expect(screen.getByText('doc:task')).toBeInTheDocument();
    expect(screen.queryByText('doc:verify')).not.toBeInTheDocument();
    expect(screen.queryByText('doc:progress')).not.toBeInTheDocument();
    expect(screen.queryByText(/状态变更记录/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'comment target: comment-exact' }));
    expect(onTargetReady).toHaveBeenCalledWith(true);
  });

  it('keeps routine diagnostics folded until requested', () => {
    render(
      <TriggerRuntimeSection
        task={{ ...commandTask(), triggerState: undefined }}
        action={null}
        testResult={null}
        onTest={vi.fn()}
        onCheck={vi.fn()}
        onRun={vi.fn()}
        onReset={vi.fn()}
      />,
    );
    const section = screen.getByTestId('trigger-runtime-section');
    expect(section).not.toHaveAttribute('open');
    fireEvent.click(screen.getByText('命令检测'));
    expect(section).toHaveAttribute('open');
  });

  it('shows health, split statistics, checkpoint, pending event, and error', () => {
    render(
      <TriggerRuntimeSection
        task={commandTask()}
        action={null}
        testResult={null}
        onTest={vi.fn()}
        onCheck={vi.fn()}
        onRun={vi.fn()}
        onReset={vi.fn()}
      />,
    );

    expect(screen.getByText('待投送')).toBeInTheDocument();
    expect(screen.getByText('19')).toBeInTheDocument();
    expect(screen.getByText('3')).toBeInTheDocument();
    expect(screen.getByText('build-319 · ci.failed')).toBeInTheDocument();
    expect(screen.getByText('Detector timed out')).toBeInTheDocument();
    expect(screen.getByText('137')).toBeInTheDocument();
    expect(screen.getByText('SIGKILL')).toBeInTheDocument();
    expect(screen.getByText('是')).toBeInTheDocument();
    expect(screen.getByText('last stderr line')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '立即执行 AI' })).toBeDisabled();
    fireEvent.click(screen.getByText('命令配置与 checkpoint'));
    expect(screen.getByText(/"cursor": 318/)).toBeInTheDocument();
    expect(screen.getByText('["detector.js","--fixture","failed build.json"]')).toBeInTheDocument();
  });

  it('keeps test, check-now, and run-now as separate actions', () => {
    const onTest = vi.fn();
    const onCheck = vi.fn();
    const onRun = vi.fn();
    render(
      <TriggerRuntimeSection
        task={{ ...commandTask(), triggerState: { ...commandTask().triggerState!, pendingActivation: undefined } }}
        action={null}
        testResult={null}
        onTest={onTest}
        onCheck={onCheck}
        onRun={onRun}
        onReset={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '测试 Detector' }));
    fireEvent.click(screen.getByRole('button', { name: '立即检查' }));
    fireEvent.click(screen.getByRole('button', { name: '立即执行 AI' }));
    expect(onTest).toHaveBeenCalledOnce();
    expect(onCheck).toHaveBeenCalledOnce();
    expect(onRun).toHaveBeenCalledOnce();
  });

  it('requires confirmation before resetting the platform checkpoint', async () => {
    const task = {
      ...commandTask(),
      status: 'stopped' as const,
      triggerState: { ...commandTask().triggerState!, pendingActivation: undefined },
    };
    detailApiMocks.taskGet.mockResolvedValue(task);
    detailApiMocks.taskGetRunStats.mockResolvedValue({ executionCount: 3 });
    detailApiMocks.taskResetCheckpoint.mockResolvedValue(undefined);

    render(<TaskDetailOverlay task={task} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '重置 checkpoint' }));

    expect(screen.getByText('重置平台 checkpoint？')).toBeInTheDocument();
    expect(detailApiMocks.taskResetCheckpoint).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '确认重置' }));
    await waitFor(() => expect(detailApiMocks.taskResetCheckpoint).toHaveBeenCalledWith(task.id));
  });

  it('shows check-now loading/error and ignores a late result after unmount', async () => {
    const task = {
      ...commandTask(),
      status: 'stopped' as const,
      triggerState: { ...commandTask().triggerState!, pendingActivation: undefined },
    };
    detailApiMocks.taskGet.mockResolvedValue(task);
    const pendingCheck = deferred<Awaited<ReturnType<typeof import('@/api/taskCenter').taskCheckNow>>>();
    detailApiMocks.taskCheckNow.mockReturnValueOnce(pendingCheck.promise);
    const onChanged = vi.fn();
    const view = render(
      <TaskDetailOverlay task={task} onClose={vi.fn()} onChanged={onChanged} />,
    );
    await waitFor(() => expect(detailApiMocks.taskGet).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: '立即检查' }));
    expect(screen.getByRole('button', { name: '立即检查' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '立即执行 AI' })).toBeDisabled();
    view.unmount();
    pendingCheck.resolve({
      outcome: 'error',
      state: {
        ...task.triggerState!,
        lastOutcome: 'error',
        lastError: {
          code: 'detector_timeout',
          message: 'late timeout',
          occurredAt: 1,
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(detailApiMocks.taskGet).toHaveBeenCalledTimes(1);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('surfaces a structured check-now program failure', async () => {
    const task = {
      ...commandTask(),
      status: 'stopped' as const,
      triggerState: { ...commandTask().triggerState!, pendingActivation: undefined },
    };
    detailApiMocks.taskGet.mockResolvedValue(task);
    detailApiMocks.taskCheckNow.mockResolvedValue({
      outcome: 'error',
      state: {
        ...task.triggerState!,
        lastOutcome: 'error',
        lastError: {
          code: 'detector_timeout',
          message: 'Detector exceeded 30 seconds',
          occurredAt: 1,
          timedOut: true,
        },
      },
      queueId: 'queue-error',
    });

    render(<TaskDetailOverlay task={task} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '立即检查' }));

    expect(await screen.findByText('Detector exceeded 30 seconds')).toBeInTheDocument();
  });

  it('requires confirmation before deleting the Task and its trigger state', async () => {
    const task = {
      ...commandTask(),
      status: 'stopped' as const,
      triggerState: { ...commandTask().triggerState!, pendingActivation: undefined },
    };
    const onClose = vi.fn();
    detailApiMocks.taskGet.mockResolvedValue(task);
    detailApiMocks.taskGetRunStats.mockResolvedValue({ executionCount: 3 });
    detailApiMocks.taskDelete.mockResolvedValue(undefined);

    render(<TaskDetailOverlay task={task} onClose={onClose} />);
    fireEvent.click(screen.getByTitle('更多操作'));
    fireEvent.click(screen.getByRole('button', { name: '删除' }));

    expect(screen.getByText('删除任务')).toBeInTheDocument();
    expect(detailApiMocks.taskDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    await waitFor(() => expect(detailApiMocks.taskDelete).toHaveBeenCalledWith(task.id));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('ignores a late delete result after the detail overlay unmounts', async () => {
    const task = {
      ...commandTask(),
      status: 'stopped' as const,
      triggerState: { ...commandTask().triggerState!, pendingActivation: undefined },
    };
    const deletion = deferred<void>();
    const onClose = vi.fn();
    const onChanged = vi.fn();
    detailApiMocks.taskGet.mockResolvedValue(task);
    detailApiMocks.taskDelete.mockReturnValueOnce(deletion.promise);

    const view = render(
      <TaskDetailOverlay task={task} onClose={onClose} onChanged={onChanged} />,
    );
    fireEvent.click(screen.getByTitle('更多操作'));
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    await waitFor(() => expect(detailApiMocks.taskDelete).toHaveBeenCalledWith(task.id));

    view.unmount();
    deletion.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(onChanged).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
