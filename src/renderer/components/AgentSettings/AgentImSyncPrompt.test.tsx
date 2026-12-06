import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { agentImSyncOffer, markAgentImSyncAttempt, observeAgentImDefaults } from '@/config/agentImSyncChanges';
import { DEFAULT_CONFIG } from '@/config/types';
import AgentImSyncPrompt from './AgentImSyncPrompt';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ConfirmDialog', () => ({
    default: ({ onConfirm, onCancel }: { onConfirm: () => void; onCancel: () => void }) =>
        <div role="dialog">
            <button onClick={onConfirm}>confirm replacement</button>
            <button onClick={onCancel}>cancel replacement</button>
        </div>,
}));

const commit = (model: string, enabledPluginIds: string[] = []) => observeAgentImDefaults({
    ...DEFAULT_CONFIG,
    agents: [{ id: 'agent', name: 'Agent', enabled: false, permissionMode: 'plan', channels: [], model, enabledPluginIds }],
});

afterEach(() => {
    cleanup();
    observeAgentImDefaults({ ...DEFAULT_CONFIG, agents: [] });
    invoke.mockReset();
});

it('does not write before confirmation and submits exactly the previewed bindings', async () => {
    commit('previous');
    const preview = { targets: [{ session: 'seen-session' }] };
    const base = { total: 1, replacements: 1, saved: 0, replaced: 0, failed: 0, deferred: 0, unreadableChannels: 0, runtimePending: 0 };
    invoke.mockResolvedValueOnce({ ...base, preview }).mockResolvedValueOnce({ ...base, replaced: 1 });
    render(<AgentImSyncPrompt agentId="agent" />);
    expect(invoke).not.toHaveBeenCalled();
    act(() => commit('next'));
    fireEvent.click(await screen.findByRole('button', { name: 'sync' }));
    expect(invoke).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'cancel replacement' }));
    expect(invoke).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'sync' }));
    fireEvent.click(screen.getByRole('button', { name: 'confirm replacement' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('replaced'));
    expect(invoke).toHaveBeenLastCalledWith('cmd_sync_agent_im_defaults', {
        agentId: 'agent', fields: ['model'], preview, allowReplacement: true,
    });
});

it('merges committed edits before the settings page opens and cancels only the offer', async () => {
    commit('previous');
    commit('next');
    commit('next', ['plugin']);
    invoke.mockResolvedValue({ total: 1, replacements: 0 });
    render(<AgentImSyncPrompt agentId="agent" />);
    fireEvent.click(await screen.findByRole('button', { name: 'cancel' }));
    expect(invoke).toHaveBeenCalledExactlyOnceWith('cmd_sync_agent_im_defaults', {
        agentId: 'agent', fields: ['model', 'plugins'], allowReplacement: false,
    });
    expect(screen.queryByRole('button', { name: 'sync' })).toBeNull();
});

it('keeps the field eligible when the Agent reverts after an attempted sync', () => {
    commit('previous');
    commit('next');
    markAgentImSyncAttempt(agentImSyncOffer('agent')!);
    commit('previous');
    expect(agentImSyncOffer('agent')?.fields).toEqual(['model']);
});

it('discards a pending retry preview if the Agent settings revert', async () => {
    commit('previous');
    let completePreview!: (result: unknown) => void;
    const retryPreview = new Promise(resolve => { completePreview = resolve; });
    invoke.mockRejectedValueOnce(new Error('Preview unavailable')).mockReturnValueOnce(retryPreview);
    render(<AgentImSyncPrompt agentId="agent" />);
    act(() => commit('next'));
    fireEvent.click(await screen.findByRole('button', { name: 'retry' }));
    act(() => commit('previous'));
    await act(async () => completePreview({ total: 1, replacements: 0, preview: { targets: ['obsolete'] } }));
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('status')).toBeNull();
});
