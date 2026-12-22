import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TreeListItem, VisibleTreeRow } from '../workspace-tree/treeTypes';
import DirectoryPanel from './DirectoryPanel';

const mocks = vi.hoisted(() => ({
  toastError: vi.fn(),
  files: {
    isAvailable: true,
    dirTree: vi.fn(),
    dirExpand: vi.fn(),
    gitBranch: vi.fn().mockResolvedValue({ branch: null }),
    readPreview: vi.fn(),
  },
}));
vi.mock('@/hooks/useWorkspaceFileService', () => ({ useWorkspaceFileService: () => mocks.files }));
vi.mock('@/context/TabContext', () => ({ useTabApi: () => ({}) }));
vi.mock('@/context/ImagePreviewContext', () => ({ useImagePreview: () => ({ openPreview: vi.fn() }) }));
vi.mock('@/hooks/useWorkspaceChangeSignal', () => ({ useWorkspaceChangeSignal: () => 0 }));
vi.mock('@/components/Toast', () => ({ useToast: () => ({ error: mocks.toastError }) }));
vi.mock('../AgentCapabilitiesPanel', () => ({ default: () => null }));
// Replace virtual layout, while exercising the actual directory click/routing.
vi.mock('../workspace-tree/WorkspaceTreeViewport', () => ({
  WorkspaceTreeViewport: ({ items, onRowClick }: {
    items: TreeListItem[];
    onRowClick: (row: VisibleTreeRow, event: React.MouseEvent) => void;
  }) => <>{items.map(item => item.kind === 'node' &&
    <button key={item.row.path} onClick={event => onRowClick(item.row, event)}>{item.row.data.name}</button>)}</>,
}));

describe('directory preview delegation', () => {
  beforeEach(() => {
    mocks.files.dirTree.mockResolvedValue({
      root: '/workspace', summary: { totalFiles: 1, totalDirs: 0 }, truncated: false,
      tree: { id: 'root', name: 'workspace', path: '', type: 'dir', children: [
        { id: 'report', name: 'report.html', path: 'report.html', type: 'file' },
      ] },
    });
    mocks.files.readPreview.mockRejectedValue('max 2 MiB');
  });

  it('retries on return after a read error and waits for a slow tree before revealing', async () => {
    mocks.files.dirTree.mockClear().mockRejectedValueOnce(new Error('transient'));
    const view = render(<DirectoryPanel agentDir="/workspace" />);
    await act(async () => {});
    view.rerender(<DirectoryPanel agentDir="/workspace" presentationActive={false} />);
    let finish!: () => void;
    const data = await mocks.files.dirTree.getMockImplementation()!();
    mocks.toastError.mockClear();
    mocks.files.dirTree.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(data); }));
    view.rerender(<DirectoryPanel agentDir="/workspace" externalRevealRequest={{ id: 1, path: 'report.html' }} />);
    expect(mocks.files.dirTree).toHaveBeenCalledTimes(2);
    const frames = vi.spyOn(window, 'requestAnimationFrame');
    try {
      await act(async () => { await Promise.resolve(); });
      expect(frames).not.toHaveBeenCalled();
    } finally {
      frames.mockRestore();
    }
    await act(async () => { finish(); });
    expect(await screen.findByRole('button', { name: 'report.html' })).toBeInTheDocument();
    expect(mocks.toastError).not.toHaveBeenCalled();
    view.unmount();
  });

  it.each([0, 1])('checks a new root file once even with watcher trigger %i', async trigger => {
    const view = render(<DirectoryPanel agentDir="/workspace" />);
    await screen.findByRole('button', { name: 'report.html' });
    const data = structuredClone(await mocks.files.dirTree.getMockImplementation()!());
    data.summary.totalFiles++;
    data.tree.children.push({ id: 'added', path: 'added.md', name: 'added.md', type: 'file' });
    mocks.files.dirTree.mockClear().mockResolvedValue(data);
    mocks.toastError.mockClear();
    view.rerender(<DirectoryPanel agentDir="/workspace" refreshTrigger={trigger}
      externalRevealRequest={{ id: 7, path: 'added.md' }} />);
    expect(await screen.findByRole('button', { name: 'added.md' })).toBeInTheDocument();
    expect(mocks.files.dirTree).toHaveBeenCalledTimes(1);
    expect(mocks.toastError).not.toHaveBeenCalled();
    view.unmount();
  });

  it('rechecks a missing child in a folded directory with a retained empty cache', async () => {
    const folder = { id: 'dir', type: 'dir', name: 'folder', path: 'folder' };
    const data = { root: '/workspace', truncated: false, summary: { totalFiles: 0, totalDirs: 1 },
      tree: { id: 'root', type: 'dir', name: 'workspace', path: '', children: [{ ...folder, loaded: true, children: [] }] } };
    mocks.files.dirTree.mockResolvedValueOnce(data).mockResolvedValue({
      ...data, tree: { ...data.tree, children: [{ ...folder, loaded: false }] },
    });
    mocks.files.dirExpand.mockResolvedValue({ loaded: true,
      children: [{ id: 'new', type: 'file', name: 'deep.md', path: 'folder/deep.md' }] });
    const view = render(<DirectoryPanel agentDir="/workspace" />);
    await screen.findByRole('button', { name: 'folder' });
    view.rerender(<DirectoryPanel agentDir="/workspace" externalRevealRequest={{ id: 8, path: 'folder/deep.md' }} />);
    expect(await screen.findByRole('button', { name: 'deep.md' })).toBeInTheDocument();
    expect(mocks.files.dirExpand).toHaveBeenCalledWith({ path: 'folder' });
    view.unmount();
  });

  it('keeps 12 panels mounted but only refreshes the visible tree', async () => {
    vi.useFakeTimers();
    mocks.files.dirTree.mockClear();
    const panels = (active: number, trigger: number) => Array.from({ length: 12 }, (_, index) =>
      <DirectoryPanel key={index} agentDir="/workspace" presentationActive={index === active} refreshTrigger={trigger} />);
    try {
      const view = render(<>{panels(0, 0)}</>);
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(mocks.files.dirTree).toHaveBeenCalledTimes(1);
      view.rerender(<>{panels(0, 1)}</>);
      view.rerender(<>{panels(-1, 1)}</>);
      await act(() => vi.advanceTimersByTimeAsync(240000));
      expect(mocks.files.dirTree).toHaveBeenCalledTimes(1);
      view.rerender(<>{panels(0, 1)}</>);
      await act(() => vi.advanceTimersByTimeAsync(120301));
      expect(mocks.files.dirTree).toHaveBeenCalledTimes(3);
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends an HTML target to Chat without a source-read gate', async () => {
    const preview = vi.fn();
    render(<DirectoryPanel agentDir="/workspace" onFilePreviewExternal={preview} />);
    fireEvent.click(await screen.findByRole('button', { name: 'report.html' }));
    await waitFor(() => expect(preview).toHaveBeenCalledWith(
      { name: 'report.html', path: 'report.html' },
      expect.objectContaining({ isCurrent: expect.any(Function) }),
    ));
    expect(mocks.files.readPreview).not.toHaveBeenCalled();
  });
});
