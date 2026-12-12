import { createRef } from 'react';
import { i18n } from '@/i18n';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import SystemPromptsPanel, { type SystemPromptsPanelRef } from './SystemPromptsPanel';

const mocks = vi.hoisted(() => ({ get: vi.fn(), readClaudeMd: vi.fn() }));

vi.mock('@/api/apiFetch', () => ({ apiGetJson: mocks.get, apiPostJson: vi.fn(), apiPutJson: vi.fn(), apiDelete: vi.fn() }));
vi.mock('@/hooks/useWorkspaceFileService', () => ({ useWorkspaceFileService: () => ({ readClaudeMd: mocks.readClaudeMd }) }));
vi.mock('@/components/Toast', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn() }) }));
vi.mock('@/components/MonacoEditor', () => ({ default: () => null }));

it('keeps the current document in place when selecting the same file again', async () => {
  mocks.get.mockImplementation(async (path: string) => path.startsWith('/api/rules?')
    ? { success: true, files: ['rule.md'] }
    : { success: true, exists: true, content: 'Current rule text' });
  mocks.readClaudeMd.mockResolvedValue({ exists: true, content: 'Current workspace instructions' });
  const { rerender } = render(<SystemPromptsPanel agentDir="/workspace" />);

  const instructions = await screen.findByText('Current workspace instructions');
  fireEvent.click(screen.getByRole('button', { name: 'CLAUDE.md' }));
  expect(screen.getByText('Current workspace instructions')).toBe(instructions);
  expect(mocks.readClaudeMd).toHaveBeenCalledOnce();

  const rule = await screen.findByText('rule.md');
  fireEvent.click(rule);
  const ruleText = await screen.findByText('Current rule text');
  fireEvent.click(rule);
  rerender(<SystemPromptsPanel agentDir="/workspace/" />);
  expect(screen.getByText('Current rule text')).toBe(ruleText);
  expect(mocks.readClaudeMd).toHaveBeenCalledOnce();
  expect(mocks.get.mock.calls.filter(([path]) => path.startsWith('/api/rules/rule.md'))).toHaveLength(1);
});

it('shows a persistent rules group in the sidebar and protects pending file edits', async () => {
  await i18n.changeLanguage('en-US');
  mocks.get.mockImplementation(async (path: string) => path.startsWith('/api/rules?')
    ? { success: true, files: ['writing.md', 'notes.md'] }
    : { success: true, exists: true, content: 'Writing guidance' });
  mocks.readClaudeMd.mockResolvedValue({ exists: true, content: 'Project guidelines' });
  const ref = createRef<SystemPromptsPanelRef>();
  const { container } = render(<div />);
  render(<SystemPromptsPanel ref={ref} fileSlot={container} agentDir="/workspace" />);
  const sidebar = within(container);
  const rules = await sidebar.findByRole('group', { name: 'rules' });
  expect(within(rules).getAllByRole('button')).toHaveLength(2);
  expect(sidebar.queryByRole('button', { name: 'rules' })).not.toBeInTheDocument();
  const writing = sidebar.getByRole('button', { name: 'writing.md' });
  fireEvent.click(writing);
  await screen.findByText('Writing guidance');
  fireEvent.click(screen.getByRole('button', { name: 'New rule' }));
  expect(ref.current?.isEditing()).toBe(true);
  fireEvent.click(sidebar.getByRole('button', { name: 'notes.md' }));
  expect(writing).toHaveAttribute('aria-current', 'true');
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
  expect(ref.current?.isEditing()).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  fireEvent.click(sidebar.getByRole('button', { name: 'CLAUDE.md' }));
  expect(ref.current?.isEditing()).toBe(true);
  expect(writing).toHaveAttribute('aria-current', 'true');
});
