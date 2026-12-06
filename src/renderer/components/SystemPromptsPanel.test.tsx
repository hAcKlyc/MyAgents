import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import SystemPromptsPanel from './SystemPromptsPanel';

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
