import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { afterEach, expect, it, vi } from 'vitest';
import { agentImSyncOffer, markAgentImSyncAttempt, observeAgentImDefaults } from '@/config/agentImSyncChanges';
import { DEFAULT_CONFIG } from '@/config/types';
import settings from '@/i18n/locales/zh-CN/settings.json';
import AgentImSyncPrompt from './AgentImSyncPrompt';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/components/ConfirmDialog', () => ({
    default: ({ onConfirm, onCancel }: { onConfirm: () => void; onCancel: () => void }) =>
        <div role="dialog">
            <button onClick={onConfirm}>confirm replacement</button>
            <button onClick={onCancel}>cancel replacement</button>
        </div>,
}));

const i18n = createInstance();
await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { settings } }, interpolation: { escapeValue: false } });
const prompt = (channels?: Parameters<typeof AgentImSyncPrompt>[0]['channels']) => (
    <I18nextProvider i18n={i18n}><AgentImSyncPrompt agentId="agent" channels={channels} /></I18nextProvider>
);
const renderPrompt = (channels?: Parameters<typeof AgentImSyncPrompt>[0]['channels']) => render(prompt(channels));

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
    const base = { total: 1, replacements: 1, channelIds: [], saved: 0, replaced: 0, failed: 0, deferred: 0, unreadableChannels: 0, runtimePending: 0 };
    invoke.mockResolvedValueOnce({ ...base, preview }).mockResolvedValueOnce({ ...base, replaced: 1 });
    renderPrompt();
    expect(invoke).not.toHaveBeenCalled();
    act(() => commit('next'));
    fireEvent.click(await screen.findByRole('button', { name: '全部同步' }));
    expect(invoke).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'cancel replacement' }));
    expect(invoke).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '全部同步' }));
    fireEvent.click(screen.getByRole('button', { name: 'confirm replacement' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('1 个已切换到新会话'));
    expect(invoke).toHaveBeenLastCalledWith('cmd_sync_agent_im_defaults', {
        agentId: 'agent', fields: ['model'], preview, allowReplacement: true,
    });
});

it('merges committed edits before the settings page opens and cancels only the offer', async () => {
    commit('previous');
    commit('next');
    commit('next', ['plugin']);
    invoke.mockResolvedValue({ total: 1, replacements: 0, channelIds: [] });
    renderPrompt();
    fireEvent.click(await screen.findByRole('button', { name: '取消' }));
    expect(invoke).toHaveBeenCalledExactlyOnceWith('cmd_sync_agent_im_defaults', {
        agentId: 'agent', fields: ['model', 'plugins'], allowReplacement: false,
    });
    expect(screen.queryByRole('button', { name: '全部同步' })).toBeNull();
});

it('keeps the same prompt in place across edits while only the latest preview can sync', async () => {
    commit('previous');
    const first = { total: 2, replacements: 0, channelIds: ['wechat'], preview: { targets: ['first'] } };
    const latest = { ...first, preview: { targets: ['latest'] } };
    let resolveEarlier!: (result: typeof first) => void;
    let resolveLatest!: (result: typeof latest) => void;
    invoke.mockResolvedValueOnce(first)
        .mockReturnValueOnce(new Promise(resolve => { resolveEarlier = resolve; }))
        .mockReturnValueOnce(new Promise(resolve => { resolveLatest = resolve; }))
        .mockResolvedValueOnce({ saved: 2 });
    renderPrompt([{ id: 'wechat', type: 'openclaw:openclaw-weixin' }]);
    act(() => commit('next'));
    const row = await screen.findByRole('status');
    const text = row.textContent;
    const sync = screen.getByRole('button', { name: '全部同步' });

    act(() => commit('next', ['plugin']));
    act(() => commit('latest', ['plugin']));
    expect(screen.getByRole('status')).toBe(row);
    expect(row.textContent).toBe(text);
    expect(sync).toBeDisabled();
    fireEvent.click(sync);
    expect(invoke).toHaveBeenCalledTimes(3);

    await act(async () => resolveLatest(latest));
    await act(async () => resolveEarlier({ ...first, total: 5 }));
    expect(screen.getByRole('status')).toBe(row);
    expect(row.textContent).toBe(text);
    expect(sync).toBeEnabled();
    fireEvent.click(sync);
    expect(invoke).toHaveBeenLastCalledWith('cmd_sync_agent_im_defaults', {
        agentId: 'agent', fields: ['model', 'plugins'], preview: latest.preview, allowReplacement: false,
    });
    await waitFor(() => expect(row).toHaveTextContent('2 个已同步'));
});

it('closes an obsolete replacement confirmation and hides the row when the latest plan has no targets', async () => {
    commit('previous');
    let resolveLatest!: (result: unknown) => void;
    invoke.mockResolvedValueOnce({ total: 1, replacements: 1, channelIds: [] })
        .mockReturnValueOnce(new Promise(resolve => { resolveLatest = resolve; }));
    renderPrompt();
    act(() => commit('next'));
    fireEvent.click(await screen.findByRole('button', { name: '全部同步' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    act(() => commit('next', ['plugin']));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('status')).toBeInTheDocument();
    await act(async () => resolveLatest({ total: 0, replacements: 0, channelIds: [] }));
    expect(screen.queryByRole('status')).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(2);
});

it('does not restore a withdrawn preview when a new offer starts', async () => {
    commit('previous');
    let resolveLatest!: (result: unknown) => void;
    invoke.mockResolvedValueOnce({ total: 1, replacements: 0, channelIds: [] })
        .mockReturnValueOnce(new Promise(resolve => { resolveLatest = resolve; }));
    renderPrompt();
    act(() => commit('next'));
    await screen.findByRole('status');

    act(() => commit('previous'));
    expect(screen.queryByRole('status')).toBeNull();
    act(() => commit('another'));
    expect(screen.queryByRole('status')).toBeNull();

    await act(async () => resolveLatest({ total: 2, replacements: 0, channelIds: [] }));
    expect(screen.getByRole('status')).toHaveTextContent('2 个对话');
});

it('names only affected platforms and keeps the full conversation count', async () => {
    commit('previous');
    commit('next');
    invoke.mockResolvedValue({ total: 3, replacements: 0, channelIds: ['work', 'personal-2', 'personal-1'] });
    renderPrompt([
        { id: 'personal-1', type: 'openclaw:openclaw-weixin' },
        { id: 'personal-2', type: 'openclaw:weixin' },
        { id: 'work', type: 'openclaw:wecom' },
        { id: 'unaffected', type: 'feishu' },
    ]);
    expect(await screen.findByText('Agent 设置已变更，是否同步到「微信」、「企业微信」的 3 个对话？')).toBeInTheDocument();
});

it('keeps the preview count without attributing missing channels to the remaining platforms', async () => {
    commit('previous');
    commit('next');
    const personal = { id: 'personal', type: 'openclaw:openclaw-weixin' } as const;
    const work = { id: 'work', type: 'openclaw:wecom' } as const;
    const preview = { targets: ['original'] };
    invoke.mockResolvedValueOnce({ total: 2, replacements: 0, channelIds: ['personal', 'work'], preview })
        .mockResolvedValueOnce({ saved: 2 });
    const { rerender } = renderPrompt([personal, work]);
    await screen.findByText('Agent 设置已变更，是否同步到「微信」、「企业微信」的 2 个对话？');
    rerender(prompt([personal]));
    expect(screen.getByRole('status')).toHaveTextContent('Agent 设置已变更，是否同步到 2 个对话？');
    fireEvent.click(screen.getByRole('button', { name: '全部同步' }));
    expect(invoke).toHaveBeenLastCalledWith('cmd_sync_agent_im_defaults', {
        agentId: 'agent', fields: ['model'], preview, allowReplacement: false,
    });
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('2 个已同步'));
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
    renderPrompt();
    act(() => commit('next'));
    fireEvent.click(await screen.findByRole('button', { name: '重试' }));
    act(() => commit('previous'));
    await act(async () => completePreview({ total: 1, replacements: 0, preview: { targets: ['obsolete'] } }));
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('status')).toBeNull();
});
