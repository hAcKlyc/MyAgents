import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Provider } from '@/config/types';
import { i18n } from '@/i18n';
import { dispatchHelperRequest } from '@/utils/dispatchHelperRequest';
import SettingsHelperInbox from './SettingsHelperInbox';

const state = vi.hoisted(() => ({
    projects: [] as { internal: boolean; path: string }[],
    ensureWorkspace: vi.fn(),
    shortcut: 'enter',
}));
vi.mock('@/config/useConfigData', () => ({
    useConfigData: () => ({
        projects: state.projects, config: { chatSendShortcut: state.shortcut }, managedCodexRuntimeModels: [],
    }),
}));
vi.mock('@/config/useConfigActions', () => ({ useConfigActions: () => ({}) }));
vi.mock('@/config/configService', async importOriginal => ({
    ...await importOriginal<typeof import('@/config/configService')>(),
    ensureSelfAwarenessWorkspace: state.ensureWorkspace,
}));
vi.mock('@/utils/dispatchHelperRequest', () => ({ dispatchHelperRequest: vi.fn() }));
vi.mock('@/components/SessionHistoryDropdown', () => ({
    default: ({ isOpen, onSelectSession }: { isOpen: boolean; onSelectSession: (id: string) => void }) =>
        isOpen ? <button onClick={() => onSelectSession('prior')}>Previous session</button> : null,
}));

const provider: Provider = {
    id: 'sample', name: 'Sample', vendor: 'Sample', cloudProvider: 'Sample', type: 'api', config: {},
    isBuiltin: false, primaryModel: 'first', models: [{ model: 'first', modelName: 'First', modelSeries: 'test' }],
};
const props = { providers: [provider], providerVerifyStatus: {}, apiKeys: { sample: 'test' }, appVersion: 'test' };
const dialog = () => within(screen.getByRole('dialog', { name: 'AI 小助理' }));

function reportLaunch(launched: boolean) {
    const request = vi.mocked(dispatchHelperRequest).mock.lastCall?.[0];
    if (!request || request.scenario === 'space_tool_install' || !request.onLaunchResult) throw new Error('Missing launch callback');
    act(() => request.onLaunchResult?.(launched));
}

describe('SettingsHelperInbox', () => {
    beforeEach(async () => {
        await i18n.changeLanguage('zh-CN');
        vi.clearAllMocks();
        state.projects = [];
        state.shortcut = 'enter';
    });

    it('keeps a compact entry and preserves the draft across collapse, section switches and backdrop dismissal', async () => {
        const user = userEvent.setup();
        const view = render(<SettingsHelperInbox {...props} />);
        expect(screen.queryByRole('textbox')).toBeNull();
        const entry = screen.getByRole('button', { name: /提问/ });
        await user.click(entry);
        const input = dialog().getByRole('textbox');
        expect(input).toHaveFocus();
        expect(dialog().getByRole('button', { name: '发送' })).toBeDisabled();
        expect(dialog().queryByText(/MB|Enter/)).toBeNull();
        await user.hover(dialog().getByRole('button', { name: '添加图片' }));
        expect(await screen.findByRole('tooltip')).toHaveTextContent('10 MB');
        await user.type(input, 'draft');
        await user.click(dialog().getByRole('button', { name: '收起' }));
        expect(entry).toHaveFocus();
        expect(entry).toHaveTextContent('草稿 · draft');
        view.rerender(<SettingsHelperInbox {...props} visible={false} />);
        expect(screen.queryByRole('button')).toBeNull();
        view.rerender(<SettingsHelperInbox {...props} />);
        await user.click(screen.getByText('继续编辑'));
        expect(dialog().getByRole('textbox')).toHaveValue('draft');
        fireEvent.mouseDown(screen.getByRole('dialog').closest('[data-overlay-backdrop]')!);
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(dispatchHelperRequest).not.toHaveBeenCalled();
    });

    it('honors IME and the send preference, blocks repeated submits, and clears only on launch success', async () => {
        const user = userEvent.setup();
        state.shortcut = 'modEnter';
        render(<SettingsHelperInbox {...props} />);
        await user.click(screen.getByText('提问'));
        const input = dialog().getByRole('textbox');
        await user.type(input, '配置模型');
        fireEvent.compositionStart(input);
        fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
        fireEvent.compositionEnd(input);
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(dispatchHelperRequest).not.toHaveBeenCalled();
        fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
        fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
        expect(dispatchHelperRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            description: '配置模型', providerId: 'sample', model: 'first', assistantEntry: 'settings',
        }));
        reportLaunch(false);
        expect(input).toHaveValue('配置模型');
        await user.click(dialog().getByRole('button', { name: '发送' }));
        reportLaunch(true);
        expect(screen.queryByRole('dialog')).toBeNull();
        await user.click(screen.getByText('提问'));
        expect(dialog().getByRole('textbox')).toHaveValue('');
    });

    it('accepts dropped and pasted images, preserves previews and sends an image-only request', async () => {
        const user = userEvent.setup();
        render(<SettingsHelperInbox {...props} />);
        const first = new File(['a'], 'first.png', { type: 'image/png' });
        const second = new File(['b'], 'second.png', { type: 'image/png' });
        fireEvent.drop(screen.getByText('提问'), { dataTransfer: { files: [first] } });
        await user.click(await dialog().findByAltText('first.png'));
        expect(document.querySelectorAll('[data-overlay-backdrop]')).toHaveLength(2);
        await user.keyboard('{Escape}');
        expect(document.querySelectorAll('[data-overlay-backdrop]')).toHaveLength(1);
        fireEvent.paste(dialog().getByRole('textbox'), { clipboardData: { items: [{ kind: 'file', getAsFile: () => second }] } });
        expect(await dialog().findByAltText('second.png')).toBeInTheDocument();
        await user.click(dialog().getByRole('button', { name: '移除图片 1' }));
        await user.keyboard('{Escape}');
        await user.click(screen.getByText('草稿 · 1 张图片'));
        await user.click(dialog().getByRole('button', { name: '发送' }));
        expect(dispatchHelperRequest).toHaveBeenCalledWith(expect.objectContaining({
            description: '', images: [expect.objectContaining({ file: second })],
        }));
        reportLaunch(false);
        expect(dialog().getByAltText('second.png')).toBeInTheDocument();
    });

    it('opens history on demand and resumes a prior session without auto-sending the draft', async () => {
        const user = userEvent.setup();
        const workspace = { internal: true, path: '/mock/helper' };
        state.ensureWorkspace.mockResolvedValue(workspace);
        const view = render(<SettingsHelperInbox {...props} />);
        expect(state.ensureWorkspace).not.toHaveBeenCalled();
        await user.click(screen.getByText('历史'));
        expect(state.ensureWorkspace).toHaveBeenCalledOnce();
        state.projects = [workspace];
        view.rerender(<SettingsHelperInbox {...props} />);
        await user.click(screen.getByText('Previous session'));
        expect(screen.queryByRole('textbox')).toBeNull();
        await user.click(screen.getByText('提问'));
        await user.type(dialog().getByRole('textbox'), 'keep');
        await user.click(dialog().getByRole('button', { name: '历史' }));
        await user.click(screen.getByText('Previous session'));
        expect(dispatchHelperRequest).toHaveBeenLastCalledWith({ description: '', appVersion: 'test', resumeSessionId: 'prior' });
        expect(screen.getByText('草稿 · keep')).toBeInTheDocument();
        expect(state.ensureWorkspace).toHaveBeenCalledOnce();
    });
});
