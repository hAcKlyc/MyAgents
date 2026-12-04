import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { ExitPlanModePrompt } from './ExitPlanModePrompt';

describe('ExitPlanModePrompt admission', () => {
    it('keeps the same feedback draft available after the park or restore gate reopens', () => {
        const request = { requestId: 'pending-plan' };
        const onApprove = vi.fn();
        const onReject = vi.fn();
        const view = render(
            <ExitPlanModePrompt request={request} responseBlocked onApprove={onApprove} onReject={onReject} />,
        );
        const feedback = screen.getByRole('textbox');
        fireEvent.change(feedback, { target: { value: 'Keep the first step' } });

        const approve = screen.getByRole('button', { name: i18n.t('chat:shell.planPrompt.approve') });
        const submit = screen.getByRole('button', { name: i18n.t('chat:shell.planPrompt.submitFeedback') });
        expect(approve).toBeDisabled();
        expect(submit).toBeDisabled();
        fireEvent.click(approve);
        fireEvent.click(submit);
        fireEvent.keyDown(feedback, { key: 'Enter' });
        expect(onApprove).not.toHaveBeenCalled();
        expect(onReject).not.toHaveBeenCalled();

        view.rerender(<ExitPlanModePrompt request={request} onApprove={onApprove} onReject={onReject} />);
        expect(feedback).toHaveValue('Keep the first step');
        expect(submit).toBeEnabled();
        fireEvent.keyDown(feedback, { key: 'Enter' });
        expect(onReject).toHaveBeenCalledExactlyOnceWith('Keep the first step');
    });

    it('releases the submit lock when admission rejects feedback before projection changes', async () => {
        const onReject = vi.fn<(feedback?: string) => Promise<boolean>>()
            .mockResolvedValueOnce(false)
            .mockResolvedValueOnce(true);
        render(<ExitPlanModePrompt request={{ requestId: 'pending-plan' }} onApprove={vi.fn()} onReject={onReject} />);
        const feedback = screen.getByRole('textbox');
        fireEvent.change(feedback, { target: { value: 'Keep the first step' } });

        await act(async () => { fireEvent.keyDown(feedback, { key: 'Enter' }); });
        expect(onReject).toHaveBeenCalledExactlyOnceWith('Keep the first step');
        expect(feedback).toHaveValue('Keep the first step');

        await act(async () => { fireEvent.keyDown(feedback, { key: 'Enter' }); });
        expect(onReject).toHaveBeenCalledTimes(2);
        expect(onReject).toHaveBeenLastCalledWith('Keep the first step');
    });
});
