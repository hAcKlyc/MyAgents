import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import IntroductionPanel from './IntroductionPanel';

const files = vi.hoisted(() => ({ readSettingsFile: vi.fn(), saveSettingsFile: vi.fn() }));
vi.mock('@/hooks/useWorkspaceFileService', () => ({ useWorkspaceFileService: () => files }));
vi.mock('@/components/Toast', () => ({ useToast: () => ({ error: vi.fn(), success: vi.fn() }) }));
vi.mock('@/components/Markdown', () => ({ default: ({ children }: { children: string }) => <p>{children}</p> }));
vi.mock('@/components/MonacoEditor', () => ({
  default: ({ value, onChange }: { value: string; onChange: (text: string) => void }) =>
    <textarea value={value} onChange={e => onChange(e.target.value)} />,
}));

describe('IntroductionPanel', () => {
  beforeEach(() => vi.clearAllMocks());

  it('offers retry on read error and creates exclusively only after confirmed absence', async () => {
    files.readSettingsFile.mockRejectedValueOnce('unavailable').mockResolvedValueOnce(null);
    render(<IntroductionPanel agentDir="/workspace" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('无法读取 INTRODUCTION.md');
    expect(screen.queryByText('手动创建')).toBeNull();
    fireEvent.click(screen.getByText('重试'));
    fireEvent.click(await screen.findByText('手动创建'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'new' } });
    fireEvent.click(screen.getByText('保存'));
    expect(await screen.findByText('new', { selector: 'p' })).toBeVisible();
    expect(files.saveSettingsFile).toHaveBeenCalledWith({ path: 'INTRODUCTION.md', content: 'new', expectedContent: null });
  });

  it('retains a draft after conflicting with an originally empty file, including on failed reload', async () => {
    files.readSettingsFile.mockResolvedValueOnce('').mockRejectedValueOnce('unavailable').mockResolvedValueOnce('external');
    files.saveSettingsFile.mockRejectedValueOnce('File changed externally');
    render(<IntroductionPanel agentDir="/workspace" />);
    fireEvent.click(await screen.findByText('编辑'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'draft' } });
    fireEvent.click(screen.getByText('保存'));
    fireEvent.click(await screen.findByText('放弃修改并重新加载'));
    expect(await screen.findByRole('textbox')).toHaveValue('draft');
    expect(files.saveSettingsFile).toHaveBeenCalledWith({ path: 'INTRODUCTION.md', content: 'draft', expectedContent: '' });
    fireEvent.click(screen.getByText('放弃修改并重新加载'));
    expect(await screen.findByText('external')).toBeVisible();
    expect(files.saveSettingsFile).toHaveBeenCalledOnce();
  });
});
