import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { RecordSummary } from '@/../shared/types/record';
import { ThoughtPanel } from './ThoughtPanel';

const mocks = vi.hoisted(() => ({
  thoughtList: vi.fn(),
  thoughtCreate: vi.fn(),
  thoughtDelete: vi.fn(),
  thoughtGet: vi.fn(),
  recordList: vi.fn(),
  searchRecords: vi.fn(),
}));

vi.mock('@/api/taskCenter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/taskCenter')>();
  return {
    ...actual,
    taskCenterAvailable: () => false,
    thoughtList: mocks.thoughtList,
    thoughtCreate: mocks.thoughtCreate,
    thoughtDelete: mocks.thoughtDelete,
    thoughtGet: mocks.thoughtGet,
    recordList: mocks.recordList,
  };
});

vi.mock('@/api/searchClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/searchClient')>();
  return { ...actual, searchRecords: mocks.searchRecords };
});

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({ projects: [] }),
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => testToast,
}));

const testToast = { success: vi.fn(), error: vi.fn(), info: vi.fn() };
const NOTE = { id: 'note', content: '访谈摘要', createdAt: 1, updatedAt: 1, tags: [], images: [], convertedTaskIds: [] };

vi.mock('react-virtuoso', () => ({
  Virtuoso: ({
    data,
    itemContent,
    computeItemKey,
  }: {
    data: Array<{
      kind: string;
      thought?: { id: string };
      record?: RecordSummary;
    }>;
    itemContent: (
      index: number,
      item: {
        kind: string;
        thought?: { id: string };
        record?: RecordSummary;
      },
    ) => React.ReactNode;
    computeItemKey: (
      index: number,
      item: {
        kind: string;
        thought?: { id: string };
        record?: RecordSummary;
      },
    ) => React.Key;
  }) => (
    <div data-testid="record-list-virtuoso">
      {data.map((item, index) => (
        <div key={computeItemKey(index, item)}>{itemContent(index, item)}</div>
      ))}
    </div>
  ),
}));

const AUDIO_RECORD: RecordSummary = {
  id: 'record-search',
  kind: 'audio',
  title: 'Weekly sync',
  tags: [],
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  archived: false,
  convertedTaskIds: [],
  revision: 2,
  audio: {
    mediaDurationMs: 90_000,
    captureStatus: 'ready',
    transcriptionStatus: 'ready',
    diarizationStatus: 'ready',
    tracks: ['mixed'],
    sizeBytes: 4096,
  },
};

describe('ThoughtPanel Record search', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.thoughtList.mockResolvedValue([]);
    mocks.recordList.mockResolvedValue([AUDIO_RECORD]);
    mocks.searchRecords.mockResolvedValue({
      hits: [
        {
          recordId: AUDIO_RECORD.id,
          kind: 'audio',
          title: AUDIO_RECORD.title,
          snippet: 'Alice: roadmap decision',
          mediaMs: 42_000,
        },
      ],
      total: 1,
      queryTimeMs: 2,
    });
  });

  it('keeps the composer, search and inline editor on the records focus styles', async () => {
    mocks.thoughtList.mockResolvedValue([{ ...NOTE, tags: ['访谈'] }]);
    render(<ThoughtPanel />);
    const note = await screen.findByText(NOTE.content);
    expect(screen.getByPlaceholderText('此刻的想法是…').closest('.record-field')).toBeTruthy();
    expect(screen.getByPlaceholderText('搜索记录…').closest('.record-field')).toBeTruthy();
    const tags = screen.getByRole('button', { name: '全部标签' });
    fireEvent.click(tags);
    expect(await screen.findByText('#访谈')).toBeVisible();
    expect(tags).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(tags, { key: 'Escape' });
    expect(tags).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(note);
    expect(screen.getByDisplayValue(NOTE.content).closest('.record-edit')).toBeTruthy();
  });

  it('never focuses or submits the composer behind a delete confirmation', async () => {
    mocks.thoughtList.mockResolvedValue([NOTE]);
    mocks.recordList.mockResolvedValue([]);
    const view = render(<ThoughtPanel />);
    await screen.findByText(NOTE.content);
    const composer = screen.getByPlaceholderText('此刻的想法是…');
    fireEvent.change(composer, { target: { value: '保留草稿' } });
    fireEvent.click(screen.getByTitle('更多操作'));
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    fireEvent.keyDown(document, { key: '/', metaKey: true });
    expect(composer).not.toHaveFocus();
    view.rerender(<ThoughtPanel autoFocusInput />);
    await new Promise(resolve => requestAnimationFrame(resolve));
    expect(composer).not.toHaveFocus();
    fireEvent.keyDown(composer, { key: 'Enter', metaKey: true });
    expect(mocks.thoughtCreate).not.toHaveBeenCalled();
    expect(mocks.thoughtDelete).not.toHaveBeenCalled();
    expect(composer).toHaveValue('保留草稿');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
  });

  it('does not clear selection in a background records tab on Escape', async () => {
    const view = render(<ThoughtPanel refreshKey="1" />);
    await screen.findByText(AUDIO_RECORD.title);
    fireEvent.click(screen.getByTitle('更多操作'));
    fireEvent.click(screen.getByRole('button', { name: '多选' }));
    view.rerender(<ThoughtPanel refreshKey="0" />);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('button', { name: '删除' })).toBeEnabled();
    view.rerender(<ThoughtPanel refreshKey="1" />);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: '删除' })).toBeNull();
  });

  it('restores inline drafts by note id after navigating to an archived source and back', async () => {
    const archived = { ...NOTE, id: 'archived', archived: true, content: '另一条来源' };
    mocks.recordList.mockResolvedValue([]);
    mocks.thoughtList.mockImplementation(async ({ archived: scope }) => [scope === 'archived' ? archived : NOTE]);
    mocks.thoughtGet.mockImplementation(async id => id === archived.id ? archived : NOTE);
    const view = render(<ThoughtPanel />);
    fireEvent.click(await screen.findByText(NOTE.content));
    fireEvent.change(screen.getByDisplayValue(NOTE.content), { target: { value: '保留本地编辑' } });
    view.rerender(<ThoughtPanel target={{ id: archived.id, generation: 1 }} />);
    await screen.findByText(archived.content);
    expect(screen.queryByDisplayValue('保留本地编辑')).toBeNull();
    view.rerender(<ThoughtPanel target={{ id: NOTE.id, generation: 2 }} />);
    expect(await screen.findByDisplayValue('保留本地编辑')).toBeVisible();
  });

  it('uses the existing Record index and opens a hit at its media time', async () => {
    const onOpenRecord = vi.fn();
    render(<ThoughtPanel onOpenRecord={onOpenRecord} />);

    await screen.findByText(AUDIO_RECORD.title);
    fireEvent.change(screen.getByPlaceholderText('搜索记录…'), {
      target: { value: 'roadmap' },
    });

    await waitFor(() =>
      expect(mocks.searchRecords).toHaveBeenCalledWith('roadmap', 200),
    );
    expect(
      await screen.findByText('Alice: roadmap decision'),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Weekly sync/ }));
    expect(onOpenRecord).toHaveBeenCalledWith(AUDIO_RECORD.id, 42_000, false);
  });

  it('names every deleted audio artifact in the bulk confirmation', async () => {
    render(<ThoughtPanel />);

    await screen.findByText(AUDIO_RECORD.title);
    fireEvent.click(screen.getByTitle('更多操作'));
    fireEvent.click(screen.getByRole('button', { name: '多选' }));
    fireEvent.click(screen.getByRole('button', { name: '删除' }));

    expect(
      await screen.findByText(/音频、转写、笔记和重点标记/),
    ).toBeInTheDocument();
  });

  it('keeps a late save out of the archived view and provides a reveal action', async () => {
    let finish!: (note: typeof NOTE) => void;
    mocks.thoughtCreate.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    mocks.recordList.mockResolvedValue([]);
    render(<ThoughtPanel />);
    const composer = screen.getByPlaceholderText('此刻的想法是…');
    fireEvent.change(composer, { target: { value: NOTE.content } });
    fireEvent.keyDown(composer, { key: 'Enter', metaKey: true });
    fireEvent.click(screen.getByText('全部记录'));
    fireEvent.click(await screen.findByText('已归档'));
    await screen.findByText('还没有已归档的记录');
    await act(async () => finish(NOTE));
    expect(screen.queryByText(NOTE.content)).toBeNull();
    expect(screen.getByText('查看')).toBeVisible();
  });

  it('waits for transcript hits before announcing an empty search', async () => {
    mocks.searchRecords.mockImplementationOnce(() => new Promise(() => {}));
    const view = render(<ThoughtPanel />);
    await screen.findByText(AUDIO_RECORD.title);
    fireEvent.change(screen.getByPlaceholderText('搜索记录…'), { target: { value: 'roadmap' } });
    expect(screen.queryByText('没有匹配的记录')).toBeNull();
    expect(screen.getByText('加载中…')).toBeVisible();
    view.rerender(<ThoughtPanel refreshKey="returned" />);
    expect(await screen.findByText('Alice: roadmap decision')).toBeInTheDocument();
  });

  it('preserves the last usable records when one side of a refresh fails', async () => {
    const { rerender } = render(<ThoughtPanel refreshKey="initial" />);
    await screen.findByText(AUDIO_RECORD.title);

    mocks.recordList.mockRejectedValueOnce(
      new Error('record list unavailable'),
    );
    rerender(<ThoughtPanel refreshKey="retry" />);

    expect(await screen.findByRole('alert')).toHaveTextContent(/暂时未能加载/);
    expect(screen.getByText(AUDIO_RECORD.title)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /重试/ })).toBeEnabled();
  });

  it('does not carry active records into the archived view after a partial failure', async () => {
    render(<ThoughtPanel />);
    await screen.findByText(AUDIO_RECORD.title);

    mocks.recordList.mockRejectedValueOnce(
      new Error('archived records unavailable'),
    );
    fireEvent.click(screen.getByText('全部记录'));
    fireEvent.click(await screen.findByText('已归档'));

    expect(await screen.findByRole('alert')).toHaveTextContent(/暂时未能加载/);
    expect(screen.queryByText(AUDIO_RECORD.title)).not.toBeInTheDocument();
    expect(screen.queryByText('还没有已归档的记录')).toBeNull();
  });
});
