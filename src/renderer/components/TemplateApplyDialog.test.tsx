import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import TemplateApplyDialog from './TemplateApplyDialog';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({
    t: (key: string, options?: { name?: string }) => key.split('.').pop() + (options?.name ?? ''),
}) }));
vi.mock('@/config/types', () => ({ PRESET_TEMPLATES: [{ id: 'A', name: 'Alpha', isBuiltin: true }] }));
vi.mock('@/config/services/templateService', () => ({
    loadUserTemplates: async () => [{ id: 'A', name: 'Beta', path: '/template/B', isBuiltin: false }],
}));
vi.mock('@/hooks/useCloseLayer', () => ({ useCloseLayer: vi.fn() }));
vi.mock('@/components/OverlayBackdrop', () => ({ default: ({ children }: React.PropsWithChildren) => children }));
vi.mock('./launcher/WorkspaceIcon', () => ({ default: () => null }));

const dialog = (agentDir: string) => <TemplateApplyDialog agentDir={agentDir} onClose={vi.fn()} />;
const result = { overwrite: ['alpha.txt'], add: [] };
beforeEach(() => invoke.mockReset());

it('pins the preview source and supports a new selection after going back', async () => {
    const pending = Promise.withResolvers<typeof result>();
    invoke.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ overwrite: [], add: ['beta.txt'] });
    render(dialog('/one'));
    const beta = await screen.findByText('Beta');
    fireEvent.click(screen.getByText('next'));
    expect(beta.closest('button')?.disabled).toBe(true);
    fireEvent.click(beta);
    await act(async () => pending.resolve(result));
    expect(screen.getByText('confirmMergeAlpha')).toBeTruthy();
    fireEvent.click(screen.getByTitle('back'));
    fireEvent.click(screen.getByText('Beta'));
    fireEvent.click(screen.getByText('next'));
    await screen.findByText('beta.txt');
    expect(screen.getByText('confirmMergeBeta')).toBeTruthy();
    const apply = screen.getByText('confirmApply');
    await act(async () => { fireEvent.click(apply); fireEvent.click(apply); });
    expect(invoke.mock.calls).toEqual([
        ['cmd_template_apply_preview', { templateId: 'A', destPath: '/one' }],
        ['cmd_template_apply_preview', { sourcePath: '/template/B', destPath: '/one' }],
        ['cmd_apply_template_to_workspace', { sourcePath: '/template/B', destPath: '/one' }],
    ]);
});

it.each([true, false])('discards the old destination even if preview is pending (%s)', async pending => {
    const request = Promise.withResolvers<typeof result>();
    invoke.mockReturnValue(request.promise);
    const { rerender } = render(dialog('/one'));
    await screen.findByText('Beta');
    fireEvent.click(screen.getByText('next'));
    if (!pending) await act(async () => request.resolve(result));
    rerender(dialog('/two'));
    await act(async () => request.resolve(result));
    expect(screen.queryByText('confirmApply')).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);
});
