import { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { OverlayOwnerActiveContext } from '@/context/OverlayOwnerActiveContext';
import BugReportOverlay from './BugReportOverlay';
import SettingsHelperInbox from './SettingsHelperInbox';
import { ImagePreviewProvider } from '@/context/ImagePreviewContext';
import { dispatchHelperRequest } from '@/utils/dispatchHelperRequest';
import type { Provider } from '@/config/types';
import { describe, expect, it, vi } from 'vitest';
import type { RuntimeOption } from './runtimePresentation';
import { DEFAULT_CONFIG, MANAGED_CODEX_PROVIDER } from '@/config/types';
import { HelperModelPicker, resolveInitialHelperModel } from './HelperModelPicker';
import { i18n } from '@/i18n';

describe('helper managed model selection', () => {
    const provider = { ...MANAGED_CODEX_PROVIDER, runtimeReady: true };

    it('preserves the saved managed model when discovery is unavailable', () => {
        const saved = { providerId: provider.id, model: 'saved-native-model' };
        expect(resolveInitialHelperModel([provider], {}, {}, saved)).toEqual(saved);
    });

    it('does not create a new selection without a concrete model', () => {
        expect(resolveInitialHelperModel([provider], {}, {})).toEqual({ providerId: '', model: '' });
    });
});

const managedCodexRuntimeModels = [
    { value: 'old', displayName: 'Prior Model', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
    { value: 'default-model', displayName: 'Native Default', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
];
vi.mock('@/config/useConfigData', () => ({ useConfigData: () => ({ projects: [], config: {}, managedCodexRuntimeModels }) }));
vi.mock('@/config/useConfigActions', () => ({ useConfigActions: () => ({}) }));
vi.mock('@/utils/dispatchHelperRequest', () => ({ dispatchHelperRequest: vi.fn() }));

it('uses the native default and its effort catalog when the helper follows Managed Codex', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<HelperModelPicker providers={[]} apiKeys={{}} verifyStatus={{}} value={{ providerId: '', model: 'old' }}
        runtimeSelection={{ option: 'managed-codex', config: DEFAULT_CONFIG, onChange: vi.fn() }} onChange={onChange} />);
    await user.click(screen.getByRole('button', { name: 'Prior Model' }));
    await user.click(screen.getByTitle(i18n.t('app:teamAi.defaultModel')));
    expect(onChange).toHaveBeenCalledExactlyOnceWith('', '', managedCodexRuntimeModels);
});

it.each(['feedback', 'settings'])('retains the draft and sends the chosen provider from %s', async surface => {
    const user = userEvent.setup();
    const changed = vi.fn();
    const close = vi.fn();
    const providers: Provider[] = ['First', 'Second'].map(id => ({
        id, name: id, vendor: id, cloudProvider: id, type: 'api', config: {}, isBuiltin: false,
        primaryModel: 'shared', models: [{ model: 'shared', modelName: 'Shared', modelSeries: 'test' }],
    }));
    function Helper() {
        const [provider, setProvider] = useState('First');
        const props = { providers, providerVerifyStatus: {}, appVersion: 'test',
            apiKeys: { First: 'test', Second: 'test' }, initialProviderId: provider, initialModel: 'shared',
            onModelChange: (id: string, model: string) => { changed(id, model); setProvider(id); } };
        return surface === 'feedback'
            ? <BugReportOverlay {...props} onClose={close} onNavigateToProviders={vi.fn()} />
            : <SettingsHelperInbox {...props} />;
    }
    const tree = (active: boolean) => (
        <OverlayOwnerActiveContext.Provider value={active}><ImagePreviewProvider><Helper /></ImagePreviewProvider></OverlayOwnerActiveContext.Provider>
    );
    const view = render(tree(true));
    if (surface === 'settings') await user.click(screen.getByText(i18n.t('settings:helper.ask')));
    const input = screen.getByRole('textbox');
    await user.type(input, 'draft');
    expect(input.closest('[data-overlay-backdrop]')?.parentElement).toBe(document.body);
    view.rerender(tree(false));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(close).not.toHaveBeenCalled();
    view.rerender(tree(true));
    expect(screen.getByRole('textbox')).toHaveValue('draft');
    const trigger = screen.getByRole('button', { name: 'Shared' });
    await user.click(trigger);
    await user.click(screen.getByRole('button', { name: 'Second' }));
    if (surface === 'feedback') {
        fireEvent.mouseDown(input.closest('[data-overlay-backdrop]')!);
        expect(screen.queryByRole('button', { expanded: true })).toBeNull();
        await user.click(trigger);
    }
    await user.keyboard('{Escape}');
    expect(changed).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(input).toHaveValue('draft');
    await user.click(trigger);
    expect(screen.getByRole('button', { expanded: true })).toHaveTextContent('First');
    await user.click(screen.getByRole('button', { name: 'Second' }));
    await user.click(screen.getByTitle('Shared'));
    expect(changed).toHaveBeenCalledExactlyOnceWith('Second', 'shared');
    await user.click(input);
    const image = new File(['a'], 'slow.png', { type: 'image/png' });
    const read = vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementationOnce(() => {});
    try {
        vi.mocked(dispatchHelperRequest).mockClear();
        fireEvent.paste(input, { clipboardData: { items: [{ kind: 'file', getAsFile: () => image }] } });
        await user.keyboard('{Enter}');
        expect(dispatchHelperRequest).not.toHaveBeenCalled();
        expect(close).not.toHaveBeenCalled();
        act(() => (read.mock.contexts[0] as FileReader).readAsDataURL(image));
        await screen.findByAltText(surface === 'feedback' ? i18n.t('settings:helper.attachmentAlt') : 'slow.png');
    } finally {
        read.mockRestore();
    }
    await user.keyboard('{Enter}');
    expect(dispatchHelperRequest).toHaveBeenLastCalledWith(expect.objectContaining({
        description: 'draft', providerId: 'Second', model: 'shared', images: [expect.objectContaining({ file: image })],
    }));
});

it.each(['feedback', 'settings'])('switches runtime and sends the managed native default from %s', async surface => {
    const user = userEvent.setup();
    const close = vi.fn();
    function Helper() {
        const [option, setOption] = useState<RuntimeOption>('builtin');
        const props = {
            providers: [], providerVerifyStatus: {}, apiKeys: {}, appVersion: 'test',
            runtimeSelection: { option, onChange: setOption, config: {
                ...DEFAULT_CONFIG, managedCodexProviderDevGate: true,
                managedCodexRuntimeInstall: { status: 'installed' as const, usable: true },
                managedCodexAuth: { status: 'valid' as const, authMethod: 'chatgpt' as const },
            } },
        };
        return surface === 'feedback'
            ? <BugReportOverlay {...props} onClose={close} onNavigateToProviders={vi.fn()} />
            : <SettingsHelperInbox {...props} />;
    }
    render(<ImagePreviewProvider><Helper /></ImagePreviewProvider>);
    if (surface === 'settings') await user.click(screen.getByText(i18n.t('settings:helper.ask')));
    const input = screen.getByRole('textbox');
    await user.type(input, 'managed default');
    await user.click(screen.getByTitle('Runtime: MyAgents (Claude Agent SDK)'));
    await user.click(screen.getByRole('button', { name: 'MyAgents (Codex)' }));
    expect(screen.getByTitle('Runtime: MyAgents (Codex)')).toBeInTheDocument();
    expect(input).toHaveValue('managed default');
    await user.click(input);
    await user.keyboard('{Enter}');
    expect(dispatchHelperRequest).toHaveBeenLastCalledWith(expect.objectContaining({
        description: 'managed default', runtime: 'codex', runtimeSource: 'managed-provider',
        providerId: undefined, model: undefined,
    }));
});
