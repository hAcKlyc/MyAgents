import * as historyActions from './search/history';
import { TASK_ALIGNMENT_SKILL_REQUIREMENT } from "../../shared/systemSkills";
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef, startTransition, Suspense } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ImagePreviewProvider } from '@/context/ImagePreviewContext';
import type { Provider } from '@/config/types';
import { i18n } from '@/i18n';
import { CUSTOM_EVENTS } from '../../shared/constants';
import { MANAGED_BROWSER_MCP_ID } from '../../shared/browserTools';
import { OFFICIAL_TOOLS } from '../../shared/official-tools';
import { MANAGED_CODEX_PROVIDER } from '../../shared/config-types';
import {
  ANTIGRAVITY_PERMISSION_MODES,
  CC_PERMISSION_MODES,
  CODEX_PERMISSION_MODES,
  DSH_PERMISSION_MODES,
} from '../../shared/types/runtime';
import SimpleChatInput, { type SimpleChatInputHandle } from './SimpleChatInput';
import type { SimpleChatInputProps } from './chat-input/types';
import { ToastProvider } from './Toast';

const workspaceMocks = vi.hoisted(() => ({
  discovery: vi.fn(),
  service: {
    isAvailable: true,
    importBase64Files: vi.fn(),
    copyPaths: vi.fn(),
    deleteFile: vi.fn(),
    addGitignore: vi.fn(),
    prepareUserImageAttachments: vi.fn(),
    searchFiles: vi.fn(),
    searchFilesPage: vi.fn(),
    listSlashCommands: vi.fn(),
  },
}));

const textOnlyImageFallbackProvider = {
  id: 'xiaomi-mimo',
  name: 'Xiaomi MiMo',
  vendor: 'Xiaomi',
  cloudProvider: '模型官方',
  type: 'api',
  primaryModel: 'mimo-v2.5-pro',
  isBuiltin: true,
  config: {},
  models: [{
    model: 'mimo-v2.5-pro',
    modelName: 'MiMo V2.5 Pro',
    inputModalities: ['text'],
  }],
} as Provider;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

vi.mock('@tauri-apps/api/core', () => ({ invoke: workspaceMocks.discovery }));

vi.mock('@/config/useConfigData', () => ({
  useConfigData: () => ({ config: { chatSendShortcut: 'enter' }, projects: [] }),
}));

vi.mock('@/hooks/useWorkspaceFileService', () => ({
  useWorkspaceFileService: () => workspaceMocks.service,
}));

function renderInput(props: Partial<React.ComponentProps<typeof SimpleChatInput>> = {}) {
  const onSend = vi.fn();
  render(
    <ToastProvider>
      <ImagePreviewProvider>
        <SimpleChatInput
          runtime="codex"
          isLoading={false}
          onSend={onSend}
          {...props}
        />
      </ImagePreviewProvider>
    </ToastProvider>,
  );
  return onSend;
}

describe('SimpleChatInput send paths', () => {
  it.each([
    ['launcher', 'keyboard'], ['launcher', 'button'], ['chat', 'keyboard'], ['chat', 'button'],
  ] as const)('sends a saved managed model while its catalogue is empty in %s via %s', async (mode, method) => {
    const onSend = renderInput({
      mode, runtime: 'codex', usesExternalRuntimeControls: false,
      provider: { ...MANAGED_CODEX_PROVIDER, runtimeReady: true },
      selectedModel: 'saved-codex-model',
    });
    const textbox = screen.getByRole('textbox');
    fireEvent.change(textbox, { target: { value: 'send with the saved model' } });
    expect(screen.getAllByRole('button').at(-1)).not.toBeDisabled();
    if (method === 'keyboard') fireEvent.keyDown(textbox, { key: 'Enter', code: 'Enter' });
    else fireEvent.click(screen.getAllByRole('button').at(-1)!);
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  });

  it('can send with the native default while the managed catalog is empty', async () => {
    const onSend = renderInput({
      runtime: 'codex', usesExternalRuntimeControls: false, providerAvailable: true,
      provider: { ...MANAGED_CODEX_PROVIDER, runtimeReady: true },
    });
    const textbox = screen.getByRole('textbox');
    fireEvent.change(textbox, { target: { value: 'use native defaults' } });
    expect(screen.getByTitle('切换模型')).toHaveTextContent('默认');
    expect(screen.getAllByRole('button').at(-1)).not.toBeDisabled();
    fireEvent.keyDown(textbox, { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  });

  it('shows the managed default and its reasoning options and tools on the launcher', async () => {
    const server = { id: 'test-mcp', name: 'Test MCP', type: 'stdio' as const, isBuiltin: false };
    const provider = { ...MANAGED_CODEX_PROVIDER, runtimeReady: true };
    renderInput({
      mode: 'launcher', runtime: 'codex', usesExternalRuntimeControls: false,
      provider, providers: [provider],
      runtimeModels: [{
        value: 'native-codex', displayName: 'Native Codex', isDefault: true,
        supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
      }],
      onReasoningEffortChange: vi.fn(),
      mcpServers: [server], workspaceMcpEnabled: [server.id], globalMcpEnabled: [server.id],
    });
    const modelTrigger = screen.getByTitle('切换模型');
    expect(modelTrigger).toHaveTextContent('默认模型（Native Codex）');
    fireEvent.click(modelTrigger);
    expect(screen.getByTitle('Native Codex')).not.toHaveAttribute('aria-current');
    const effort = screen.getByRole('button', { name: /推理强度.*默认/ });
    fireEvent.mouseEnter(effort);
    expect(await screen.findByRole('button', { name: 'high' })).toBeVisible();
    fireEvent.click(screen.getByTitle(/使用工具/));
    expect(await screen.findByText(server.name)).toBeVisible();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    workspaceMocks.discovery.mockResolvedValue({ items: [], complete: true, networkStatus: 'connecting', authGeneration: 0, principalId: null, networkId: null });
    workspaceMocks.service.searchFilesPage.mockResolvedValue({ items: [], complete: true, hasMore: false, scanLimitReached: false, nextCursor: null });
    workspaceMocks.service.importBase64Files.mockResolvedValue({
      success: true,
      files: ['myagents_files/pasted.txt'],
    });
    workspaceMocks.service.copyPaths.mockResolvedValue({
      success: true,
      copiedFiles: [{ targetPath: 'myagents_files/report.pdf' }],
    });
    workspaceMocks.service.addGitignore.mockResolvedValue({ success: true });
    workspaceMocks.service.searchFiles.mockResolvedValue([]);
    workspaceMocks.service.listSlashCommands.mockResolvedValue([]);
  });

  it('shows a catalogue error and offers reload without discarding the selected model or draft', async () => {
    await i18n.changeLanguage('zh-CN');
    const provider = { ...MANAGED_CODEX_PROVIDER, runtimeReady: true,
      models: [{ model: 'saved-model', modelName: 'Installed catalog name', modelSeries: 'codex' }] };
    const refresh = vi.fn();
    renderInput({ runtime: 'codex', usesExternalRuntimeControls: false, provider,
      providers: [provider], selectedModel: 'saved-model', runtimeModels: [], runtimeModelsError: true, onRuntimeModelsRetry: refresh });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'my draft' } });
    fireEvent.click(screen.getByTitle('切换模型'));
    expect(screen.getByRole('status')).toHaveTextContent('模型列表加载失败');
    expect(refresh).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox')).toHaveValue('my draft');
    expect(screen.getByTitle('切换模型')).toHaveTextContent('saved-model');
  });

  it('defers mention search and keeps expansion during IME composition', async () => {
    await i18n.changeLanguage('zh-CN');
    workspaceMocks.service.searchFilesPage.mockResolvedValue({items:Array.from({length:8},(_,i)=>({name:`file${i}`,path:`file${i}`,type:'file'})),complete:true,hasMore:false,scanLimitReached:false,nextCursor:null});
    renderInput({workspacePath:'/ws'});
    const textbox=screen.getByRole('textbox');
    fireEvent.change(textbox,{target:{value:'@',selectionStart:1}});
    fireEvent.change(textbox,{target:{value:'@f',selectionStart:2}});
    await screen.findByText((_, node) => node?.textContent === 'file0');
    fireEvent.click(screen.getByRole('option',{name:'展开更多'}));
    expect(screen.getByText((_, node) => node?.textContent === 'file7')).toBeInTheDocument();
    workspaceMocks.service.searchFilesPage.mockClear();
    fireEvent.compositionStart(textbox);
    fireEvent.change(textbox,{target:{value:'@wen',selectionStart:4}});
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,200));});
    expect(workspaceMocks.service.searchFilesPage).not.toHaveBeenCalled();
    expect(screen.getByText((_, node) => node?.textContent === 'file7')).toBeInTheDocument();
    fireEvent.change(textbox,{target:{value:'@文件',selectionStart:3}});
    fireEvent.compositionEnd(textbox);
    await waitFor(()=>expect(workspaceMocks.service.searchFilesPage).toHaveBeenCalledWith(expect.objectContaining({query:'文件'})));
  });

  it('keeps the next draft typed while an admission response is pending', async () => {
    const admission = deferred<boolean>();
    const onSend = vi.fn(() => admission.promise);
    renderInput({ value: 'first query', onSend });
    const input = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('first query', undefined, undefined, undefined, expect.any(Function));
    fireEvent.change(input, { target: { value: 'next query' } });
    await act(async () => admission.resolve(true));
    expect(input.value).toBe('next query');
  });

  it.each(['keyboard', 'button'] as const)('clears the handed-off draft before admission via %s, only once', async trigger => {
    const admission = deferred<boolean>();
    const onSend: SimpleChatInputProps['onSend'] = (_text, _images, _mode, _context, onSubmitted) => {
      onSubmitted?.();
      return admission.promise;
    };
    const text = Array.from({ length: 20 }, (_, index) => `Paragraph ${index}: a query with distinct details for item ${index}.`).join('\n');
    renderInput({ value: text, onSend });
    const input = screen.getByRole('textbox');
    if (trigger === 'keyboard') fireEvent.keyDown(input, { key: 'Enter' });
    else fireEvent.click(screen.getByTitle(/发送/));
    expect(input).toHaveValue('');
    // Even identical text belongs to the next draft after local handoff.
    fireEvent.change(input, { target: { value: text } });
    await act(async () => admission.resolve(true));
    expect(input).toHaveValue(text);
  });

  it('opens the history picker in Launcher and discards stale picks on a workspace switch', () => {
    const pick = vi.spyOn(historyActions, 'pickHistory').mockImplementation(() => {});
    try {
      const ref = createRef<SimpleChatInputHandle>();
      renderInput({ ref, mode: 'launcher', historyQuoteMode: 'personal' });
      fireEvent.click(screen.getByTitle('添加上下文'));
      fireEvent.click(screen.getByRole('button', { name: '引用历史对话' }));
      const picker = pick.mock.calls[0][0];
      expect(picker.shared).toBe(false);
      const quote = { kind: 'session' as const, sessionId: 'source', title: 'Earlier chat' };
      act(() => { expect(picker.accept(quote)).toBe(true); });
      expect(ref.current!.getQueryContext().sessionQuotes).toEqual([quote]);
      act(() => { expect(ref.current!.clearWorkspaceBoundDraft().strippedReferences).toBe(1); });
      expect(ref.current!.getQueryContext().sessionQuotes).toBeUndefined();
      expect(picker.accept(quote)).toBe(false);
    } finally {
      pick.mockRestore();
    }
  });

  it.each(['suspend', 'unmount'] as const)('checks quotes against the last committed destination during %s', async action => {
    const gate = deferred<void>();
    const verify = vi.spyOn(historyActions, 'verifyQuotes').mockReturnValueOnce(gate.promise);
    const suspended = vi.fn(() => { throw new Promise(() => {}); });
    function Block() { return suspended(); }
    try {
      const ref = createRef<SimpleChatInputHandle>();
      const onSend = vi.fn();
      const input = (moving: boolean) => (
        <ToastProvider><ImagePreviewProvider><Suspense fallback={null}>
          <SimpleChatInput ref={ref} mode="chat" sessionId={moving ? 'next' : 'original'} historyQuoteMode="personal"
            runtime="codex" isLoading={false} onSend={onSend} />
          {moving && <Block />}
        </Suspense></ImagePreviewProvider></ToastProvider>
      );
      const view = render(input(false));
      act(() => ref.current!.setValue('draft', { sessionQuotes: [{ kind: 'session', sessionId: 'source', title: 'Earlier chat' }] }));
      fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
      expect(verify).toHaveBeenCalled();
      if (action === 'suspend') {
        act(() => startTransition(() => view.rerender(input(true))));
        expect(suspended).toHaveBeenCalled();
        expect(screen.getByRole('textbox')).toHaveValue('draft');
      } else view.unmount();
      await act(async () => { gate.resolve(); });
      expect(onSend).toHaveBeenCalledTimes(action === 'suspend' ? 1 : 0);
    } finally {
      verify.mockRestore();
    }
  });

  it('preserves the unsent quote if the destination becomes shared during validation', async () => {
    const gate = deferred<void>();
    const verify = vi.spyOn(historyActions, 'verifyQuotes').mockReturnValueOnce(gate.promise);
    try {
      const ref = createRef<SimpleChatInputHandle>();
      const onSend = vi.fn();
      const input = (mode: 'personal' | 'shared') => (
        <ToastProvider><ImagePreviewProvider>
          <SimpleChatInput ref={ref} mode="chat" sessionId="destination" historyQuoteMode={mode}
            runtime="codex" isLoading={false} onSend={onSend} />
        </ImagePreviewProvider></ToastProvider>
      );
      const view = render(input('personal'));
      const quote = { kind: 'session' as const, sessionId: 'source', title: 'Earlier chat' };
      act(() => ref.current!.setValue('draft', { sessionQuotes: [quote] }));
      fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
      expect(verify).toHaveBeenCalled();
      view.rerender(input('shared'));
      await act(async () => { gate.resolve(); });
      expect(onSend).not.toHaveBeenCalled();
      expect(ref.current!.getQueryContext().sessionQuotes).toEqual([quote]);
    } finally {
      verify.mockRestore();
    }
  });

  it.each(['chat', 'launcher'] as const)('keeps %s quotes inert, sends them with images, and restores the draft on invalidation', async (mode) => {
    const verify=vi.spyOn(historyActions,'verifyQuotes').mockRejectedValueOnce(new Error('gone')).mockResolvedValue(undefined);
    try {
      const ref=createRef<SimpleChatInputHandle>();
      const onSend=renderInput({ref,mode,sessionId:'destination',historyQuoteMode:'personal'});
      const first={kind:'session' as const,sessionId:'source',title:'Earlier chat'};
      const second={...first,sessionId:'other',title:'Second chat'};
      const image={id:'img',preview:'data:image/png;base64,aW1hZ2U=',file:new File(['image'],'image.png',{type:'image/png'})};
      act(()=>{
        ref.current!.setValue('draft',{sessionQuotes:[first,second]});
        ref.current!.setImages([image]);
      });
      const input=screen.getByRole('textbox') as HTMLTextAreaElement;
      input.setSelectionRange(2,2);
      const item=screen.getByText(first.title).closest('[role="listitem"]')!;
      fireEvent.doubleClick(item);
      expect(verify).not.toHaveBeenCalled();
      fireEvent.click(item.querySelector('button')!);
      expect(input.selectionStart).toBe(2);
      expect(input).toHaveValue('draft');
      expect(ref.current!.getImages()).toEqual([image]);
      await act(async()=>{fireEvent.keyDown(input,{key:'Enter'});});
      expect(onSend).not.toHaveBeenCalled();
      expect(ref.current!.getQueryContext().sessionQuotes).toEqual([second]);
      expect(ref.current!.getImages()).toEqual([image]);
      await act(async()=>{fireEvent.keyDown(input,{key:'Enter'});});
      expect(onSend.mock.calls[0].slice(0,4)).toEqual(['draft',[image],undefined,expect.objectContaining({sessionQuotes:[second]})]);
      expect(ref.current!.getQueryContext().sessionQuotes).toBeUndefined();
      expect(ref.current!.getImages()).toEqual([]);
      act(()=>ref.current!.setValue('',{sessionQuotes:[second]}));
      await act(async()=>{fireEvent.keyDown(input,{key:'Enter'});});
      expect(onSend.mock.calls[1].slice(0,4)).toEqual(['',undefined,undefined,expect.objectContaining({sessionQuotes:[second]})]);
    } finally { verify.mockRestore(); }
  });

  it('hands off images and typed context together and keeps the next draft on rejection', async () => {
    const admission = deferred<boolean>();
    const ref = createRef<SimpleChatInputHandle>();
    const onSend = vi.fn<SimpleChatInputProps['onSend']>((_text, _images, _mode, _context, onSubmitted) => {
      onSubmitted?.();
      return admission.promise;
    });
    renderInput({ ref, onSend });
    const image = { id: 'submitted-image', preview: 'data:image/png;base64,aW1hZ2U=', file: new File(['image'], 'first.png', { type: 'image/png' }) };
    const primaryContext = { kind: 'task-discussion' as const, input: { candidatesDir: '/data/candidates', workspaceId: 'ws', workspacePath: '/ws', visibleUserMessage: 'query' } };
    act(() => {
      ref.current!.setValue('query', { primaryContext, requiredSystemSkill: TASK_ALIGNMENT_SKILL_REQUIREMENT });
      ref.current!.setImages([image]);
    });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(ref.current!.getCurrentValue()).toBe('');
    expect(ref.current!.getImages()).toEqual([]);
    expect(ref.current!.getQueryContext()).toMatchObject({ primaryContext: undefined, requiredSystemSkill: undefined });
    expect(onSend.mock.calls[0].slice(0, 4)).toEqual(['query', [image], undefined, { agentMentions: [], primaryContext, requiredSystemSkill: TASK_ALIGNMENT_SKILL_REQUIREMENT }]);
    const nextImage = { ...image, id: 'next-image' };
    act(() => {
      ref.current!.setValue('next query', { primaryContext });
      ref.current!.setImages([nextImage]);
    });
    await act(async () => admission.resolve(false));
    expect(ref.current!.getCurrentValue()).toBe('next query');
    expect(ref.current!.getImages()).toEqual([nextImage]);
    expect(ref.current!.getQueryContext().primaryContext).toEqual(primaryContext);
  });

  it('restores typed launcher context and retains it on failed admission', async () => {
    const ref = createRef<SimpleChatInputHandle>();
    const onSend = vi.fn().mockResolvedValue(false);
    const primaryContext = { kind: 'task-discussion' as const, input: { candidatesDir: '/data/discussion/candidates', workspaceId: 'ws', workspacePath: '/ws', visibleUserMessage: 'query' } };
    const requiredSystemSkill = TASK_ALIGNMENT_SKILL_REQUIREMENT;
    renderInput({ ref, onSend });
    act(() => ref.current!.setValue('query', { primaryContext, requiredSystemSkill }));
    const input = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('query', undefined, undefined, { agentMentions: [], primaryContext, requiredSystemSkill }, expect.any(Function)));
    expect(input.value).toBe('query');
    expect(ref.current!.getQueryContext()).toEqual({ agentMentions: [], primaryContext, requiredSystemSkill });
  });

  it.each(['conversation', 'project', 'sent', 'unchanged'])('only undoes an upload in its original draft (%s)', async scope => {
    const ref = createRef<SimpleChatInputHandle>();
    renderInput({ ref, workspacePath: '/workspace' });
    workspaceMocks.service.deleteFile.mockClear();
    await act(async () => { await ref.current!.processDroppedFilePaths!(['/tmp/report.pdf']); });
    const input = screen.getByRole('textbox');
    expect(ref.current!.getCurrentValue()).toContain('report.pdf');
    act(() => {
      if (scope === 'project') ref.current!.clearWorkspaceBoundDraft();
      if (scope === 'conversation') ref.current!.clearQueryContext();
      if (scope === 'sent') fireEvent.keyDown(input, { key: 'Enter' });
    });
    await act(async () => { fireEvent.keyDown(input, { key: 'z', metaKey: true }); });
    expect(workspaceMocks.service.deleteFile).toHaveBeenCalledTimes(scope === 'unchanged' ? 1 : 0);
  });

  it.each(['conversation', 'project'] as const)('drops restored and still importing images on %s change at the same path', async scope => {
    const ref = createRef<SimpleChatInputHandle>();
    const onSend = renderInput({ ref, mode: scope === 'project' ? 'launcher' : 'chat',
      workspacePath: '/workspace', sessionId: 'prepared-session' });
    const image = { id: 'old', name: 'old.png', mimeType: 'image/png', sizeBytes: 5,
      relativePath: 'pending-tab/old.png' };
    act(() => {
      ref.current!.setValue('keep text');
      ref.current!.setImages([{ ...image, source: 'attachment_ref', file: new File([], image.name), preview: 'preview' }]);
    });
    expect(ref.current!.getImages()).toHaveLength(1);
    const pending = deferred<{ attachments: typeof image[]; errors: [] }>();
    workspaceMocks.service.prepareUserImageAttachments.mockReturnValueOnce(pending.promise);
    const importPaths = ref.current?.processDroppedFilePaths;
    if (!importPaths) throw new Error('SimpleChatInput ref was not mounted');
    const importing = importPaths(['/tmp/late.png']);
    expect(ref.current!.hasPendingImports()).toBe(true);
    expect(workspaceMocks.service.prepareUserImageAttachments).toHaveBeenCalledWith({
      sessionId: 'prepared-session', paths: ['/tmp/late.png'],
    });
    act(() => {
      if (scope === 'project') ref.current!.clearWorkspaceBoundDraft();
      else ref.current!.clearQueryContext();
    });
    expect(ref.current!.hasPendingImports()).toBe(false);
    await act(async () => {
      pending.resolve({ attachments: [{ ...image, id: 'late', relativePath: 'prepared-session/late.png' }], errors: [] });
      await importing;
    });
    expect(ref.current!.hasPendingImports()).toBe(false);
    expect(ref.current!.getImages()).toEqual([]);
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('keep text', undefined, undefined, undefined, expect.any(Function)));
  });

  it('drops restored discussion annotations on conversation change while keeping visible draft text', async () => {
    const ref = createRef<SimpleChatInputHandle>();
    const onSend = vi.fn().mockResolvedValue(false);
    renderInput({ ref, onSend });
    act(() => ref.current!.setValue('query', { primaryContext: { kind: 'task-discussion', input: { candidatesDir: '/old/candidates', workspaceId: 'old', workspacePath: '/old', visibleUserMessage: 'query' } }, requiredSystemSkill: TASK_ALIGNMENT_SKILL_REQUIREMENT }));
    act(() => ref.current!.clearQueryContext());
    expect(ref.current!.getCurrentValue()).toBe('query');
    expect(ref.current!.getQueryContext()).toMatchObject({ primaryContext: undefined, requiredSystemSkill: undefined });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('query', undefined, undefined, undefined, expect.any(Function)));
  });

  it('replaces the exact @ fragment, preserves the tail/caret and keeps typed mentions on rejected send', async () => {
    await i18n.changeLanguage('zh-CN');
    const agent = { selector: 'local', name: 'Review Agent', isLocal: true, deviceId: null, deviceName: null, platform: null, description: 'Reviewer', source: null };
    workspaceMocks.discovery.mockResolvedValue({ items: [agent], complete: true, networkStatus: 'connecting', authGeneration: 0, principalId: null, networkId: null });
    const onSend = vi.fn().mockResolvedValue(false);
    renderInput({ value: 'before  after', onSend });
    const input = screen.getByRole('textbox') as HTMLTextAreaElement;
    input.focus(); input.setSelectionRange(7, 7);
    fireEvent.change(input, { target: { value: 'before @ after', selectionStart: 8 } });
    fireEvent.click(await screen.findByText('Review Agent'));
    await waitFor(() => expect(input.value).toBe('before @Agent-id:local  after'));
    await waitFor(() => expect(input.selectionStart).toBe(23));
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    expect(onSend).toHaveBeenLastCalledWith('before @Agent-id:local  after', undefined, undefined, { agentMentions: [{ agent, authGeneration: 0, principalId: null, networkId: null }] }, expect.any(Function));
    expect(input.value).toBe('before @Agent-id:local  after');
    fireEvent.change(input, { target: { value: 'no mention' } });
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend).toHaveBeenLastCalledWith('no mention', undefined, undefined, undefined, expect.any(Function));
  });

  it('keeps an Agent chosen immediately after prose in the submitted query', async () => {
    const agent = { selector: 'local', name: 'Review Agent', isLocal: true, deviceId: null, deviceName: null, platform: null, description: 'Reviewer', source: null };
    workspaceMocks.discovery.mockResolvedValue({ items: [agent], complete: true, networkStatus: 'connecting', authGeneration: 0, principalId: null, networkId: null });
    const onSend = vi.fn().mockResolvedValue(false);
    renderInput({ value: '请帮忙', onSend });
    const input = screen.getByRole('textbox') as HTMLTextAreaElement;
    input.focus();
    fireEvent.change(input, { target: { value: '请@帮忙', selectionStart: 2 } });
    fireEvent.click(await screen.findByText('Review Agent'));
    const prefix = '请 @Agent-id:local ';
    await waitFor(() => expect(input.selectionStart).toBe(prefix.length));
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith(prefix + '帮忙', undefined, undefined,
      { agentMentions: [{ agent, authGeneration: 0, principalId: null, networkId: null }] }, expect.any(Function)));
  });

  it('lets a custom DSH Chat Completions model select max in the composer', async () => {
    await i18n.changeLanguage('zh-CN');
    const onReasoningEffortChange = vi.fn();
    const provider: Provider = {
      id: 'custom-gateway', name: 'Gateway', vendor: 'Custom', cloudProvider: 'Test', type: 'api',
      isBuiltin: false, apiProtocol: 'openai', primaryModel: 'test-model',
      config: { baseUrl: 'https://gateway.example.test/v1' },
      models: [{ model: 'test-model', modelName: 'Test', modelSeries: 'custom' }],
    };
    renderInput({ mode: 'chat', runtime: 'dsh', provider, providers: [provider], onReasoningEffortChange });
    fireEvent.click(screen.getByTitle('切换模型'));
    fireEvent.mouseEnter(screen.getByRole('button', { name: /推理强度/ }));
    fireEvent.click(screen.getByRole('button', { name: /^max/ }));
    expect(onReasoningEffortChange).toHaveBeenCalledWith('max');
  });

  it('keeps Runtime selection out of the Chat composer', async () => {
    await i18n.changeLanguage('zh-CN');
    renderInput({ runtime: 'dsh', mode: 'chat' });

    expect(screen.queryByTitle(/^Runtime:/)).not.toBeInTheDocument();
    expect(screen.getByTitle('切换执行模式')).toBeInTheDocument();
  });

  it.each([
    ['chat', 'codex'], ['launcher', 'builtin'], ['chat', 'builtin'], ['launcher', 'codex'],
  ] as const)('offers independent Codex speed for %s using %s controls', async (mode, runtime) => {
    await i18n.changeLanguage('zh-CN');
    const onReasoningEffortChange = vi.fn();
    const onCodexServiceTierChange = vi.fn().mockResolvedValue(undefined);
    const provider = { id: 'codex-sub', name: 'Codex', primaryModel: 'sol', models: [{ model: 'sol', modelName: 'Sol' }] } as Provider;
    const runtimeModels = [{
      value: 'sol', displayName: 'Sol', supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
      serviceTiers: [
        { id: 'priority', name: 'Fast', description: '1.5x speed' },
        { id: 'ultrafast', name: 'Ultrafast', description: '2× speed' },
        { id: 'future', name: 'Future', description: '' },
      ],
    }];
    renderInput({ mode, runtime, ...(runtime === 'builtin' ? { provider, providers: [provider] } : {}),
      runtimeModels, selectedModel: 'sol', reasoningEffort: 'high', onReasoningEffortChange, onCodexServiceTierChange });
    fireEvent.click(screen.getByTitle('切换模型'));
    const row = screen.getByRole('button', { name: /速度.*标准/ });
    fireEvent.mouseEnter(screen.getByRole('button', { name: /推理强度/ }));
    fireEvent.mouseEnter(row);
    expect(screen.getByRole('button', { name: '标准', pressed: true })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /极速.*2 倍/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Future.*消耗更多额度/ })).toBeInTheDocument();
    const fast = screen.getByRole('button', { name: /高速.*1.5 倍/ });
    fireEvent.keyDown(fast, { key: 'ArrowLeft' });
    expect(row).toHaveFocus();
    fireEvent.keyDown(row, { key: 'ArrowRight' });
    await waitFor(() => expect(screen.getByRole('button', { name: '标准' })).toHaveFocus());
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(screen.getByRole('button', { name: /高速.*1.5 倍/ })).toHaveFocus();
    fireEvent.click(document.activeElement!);
    await waitFor(() => expect(onCodexServiceTierChange).toHaveBeenCalledWith('priority'));
    expect(onReasoningEffortChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('group', { name: '速度' })).not.toBeInTheDocument();
  });

  it('keeps a saved speed reversible without a catalog', async () => {
    await i18n.changeLanguage('zh-CN');
    const onCodexServiceTierChange = vi.fn().mockResolvedValue(undefined);
    renderInput({ mode: 'chat', runtime: 'codex', runtimeModels: [], codexServiceTier: 'priority', onCodexServiceTierChange });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat:input.modelDefault') }));
    fireEvent.click(screen.getByRole('button', { name: /速度.*暂不可用/ }));
    fireEvent.click(screen.getByRole('button', { name: '标准' }));
    await waitFor(() => expect(onCodexServiceTierChange).toHaveBeenCalledWith('default'));
  });

  it('shows native managed model efforts and default, including future values', async () => {
    await i18n.changeLanguage('zh-CN');
    const onReasoningEffortChange = vi.fn();
    const provider = { id: 'codex-sub', name: 'Codex', primaryModel: 'sol', models: [{ model: 'sol', modelName: 'Sol', defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'future-tier', description: 'Native future tier' }] }] } as Provider;
    renderInput({ runtime: 'builtin', provider, providers: [provider], selectedModel: 'sol', onReasoningEffortChange });
    fireEvent.click(screen.getByTitle('切换模型'));
    fireEvent.mouseEnter(screen.getByText('推理强度').parentElement!);
    expect(screen.getAllByText('默认 (low)').length).toBeGreaterThan(0);
    expect(screen.queryByText('minimal')).not.toBeInTheDocument();
    expect(screen.queryByText('max')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('future-tier'));
    expect(onReasoningEffortChange).toHaveBeenCalledWith('future-tier');
  });

  it.each(['launcher', 'chat'] as const)('keeps the %s reasoning flyout open on hover followed by click and selects through its portal', async (mode) => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const onReasoningEffortChange = vi.fn();
    const provider = { id: 'codex-sub', name: 'Codex', primaryModel: 'sol', models: [{ model: 'sol', modelName: 'Sol', supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'Deep thinking' }] }] } as Provider;
    renderInput({ mode, runtime: 'builtin', provider, providers: [provider], selectedModel: 'sol', onReasoningEffortChange });
    await user.click(screen.getByTitle('切换模型'));
    const row = screen.getByRole('button', { name: /推理强度.*默认/ });
    fireEvent.mouseEnter(row);
    await user.click(row);
    const option = screen.getByRole('button', { name: /high.*Deep thinking/ });
    expect(row).toHaveAttribute('aria-expanded', 'true');
    const modelPopup = document.querySelector('[data-model-list]')!.closest('[style*="z-index"]')!;
    expect(modelPopup.contains(option)).toBe(false);
    await user.click(option);
    expect(onReasoningEffortChange).toHaveBeenCalledOnce();
    expect(onReasoningEffortChange).toHaveBeenCalledWith('high');
    expect(screen.queryByRole('button', { name: /推理强度.*默认/ })).not.toBeInTheDocument();
  });

  it('keeps the reasoning flyout while crossing the gap and retires it on Escape or outside click', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const provider = { id: 'codex-sub', name: 'Codex', primaryModel: 'sol', models: [{ model: 'sol', modelName: 'Sol', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] } as Provider;
    renderInput({ runtime: 'builtin', provider, providers: [provider], selectedModel: 'sol', onReasoningEffortChange: vi.fn() });
    await user.click(screen.getByTitle('切换模型'));
    const row = screen.getByRole('button', { name: /推理强度.*默认/ });
    fireEvent.mouseEnter(row);
    const choices = screen.getByRole('group', { name: '推理强度' });
    fireEvent.mouseLeave(row.parentElement!);
    fireEvent.mouseEnter(choices);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });
    expect(within(choices).getByText('high')).toBeVisible();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: '推理强度' })).not.toBeInTheDocument();
    const nextRow = screen.getByRole('button', { name: /推理强度.*默认/ });
    expect(nextRow).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.getByTitle('切换模型')).toHaveFocus();
    expect(nextRow).not.toBeInTheDocument();
    await user.click(screen.getByTitle('切换模型'));
    screen.getByRole('button', { name: /推理强度.*默认/ }).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('group', { name: '推理强度' })).toBeVisible();
    await user.click(document.body);
    expect(screen.queryByRole('group', { name: '推理强度' })).not.toBeInTheDocument();
    await user.click(screen.getByTitle('切换模型'));
    expect(screen.queryByRole('group', { name: '推理强度' })).not.toBeInTheDocument();
  });

  it('retains the long flyout while the pointer enters its outer scroll container', async () => {
    await i18n.changeLanguage('zh-CN');
    const provider = { id: 'codex-sub', name: 'Codex', primaryModel: 'sol', models: [{ model: 'sol', modelName: 'Sol', supportedReasoningEfforts: Array.from({ length: 30 }, (_, index) => ({ reasoningEffort: `tier-${index}` })) }] } as Provider;
    renderInput({ runtime: 'builtin', provider, providers: [provider], selectedModel: 'sol', onReasoningEffortChange: vi.fn() });
    fireEvent.click(screen.getByTitle('切换模型'));
    const row = screen.getByRole('button', { name: /推理强度.*默认/ });
    fireEvent.mouseEnter(row);
    const choices = screen.getByRole('group', { name: '推理强度' });
    fireEvent.mouseLeave(row.parentElement!);
    // The popup border/scrollbar belongs to the outer scroller, outside the group.
    fireEvent.mouseEnter(choices.parentElement!);
    fireEvent.mouseEnter(choices);
    fireEvent.mouseLeave(choices, { relatedTarget: choices.parentElement! });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });
    expect(screen.getByRole('group', { name: '推理强度' })).toBeInTheDocument();
    expect(within(choices).getByText('tier-29')).toBeInTheDocument();
  });

  it('does not borrow Global capabilities when a Session catalog is unknown', async () => {
    await i18n.changeLanguage('zh-CN');
    const onReasoningEffortChange = vi.fn();
    const provider = { id: 'codex-sub', name: 'Codex', primaryModel: 'sol', models: [{ model: 'sol', modelName: 'Sol', defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'new-only-tier' }] }] } as Provider;
    renderInput({ runtime: 'builtin', provider, providers: [provider], selectedModel: 'sol', reasoningEffort: 'high', runtimeModels: [], onReasoningEffortChange });
    fireEvent.click(screen.getByTitle('切换模型'));
    fireEvent.mouseEnter(screen.getByText('推理强度').parentElement!);
    expect(screen.queryByText('new-only-tier')).not.toBeInTheDocument();
    expect(screen.queryByText('默认 (low)')).not.toBeInTheDocument();
    expect(screen.getByText('high')).toBeInTheDocument();
    expect(onReasoningEffortChange).not.toHaveBeenCalled();
  });

  it('keeps keyboard and button send disabled while Session restore owns admission', async () => {
    const onSend = renderInput({ sendBlocked: true, providerAvailable: true });
    const textbox = screen.getByRole('textbox');

    fireEvent.change(textbox, { target: { value: 'do not send yet' } });
    fireEvent.keyDown(textbox, { key: 'Enter', code: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();

    const sendButton = screen.getAllByRole('button').at(-1);
    expect(sendButton).toBeDefined();
    expect(sendButton).toBeDisabled();
    fireEvent.click(sendButton!);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('allows stopping prompt compaction', () => {
    const onStop = vi.fn();
    renderInput({ runtime: 'antigravity', isLoading: true, onStop, systemStatus: 'compacting:interruptible' });
    fireEvent.click(screen.getByTitle(i18n.t('chat:input.stop')));
    expect(onStop).toHaveBeenCalledOnce();
  });

  it('keeps control-plane compaction locked', () => {
    renderInput({ isLoading: true, systemStatus: 'compacting' });
    expect(screen.getByTitle(i18n.t('chat:input.systemBusy'))).toBeDisabled();
  });

  it('disables Stop while Session restore owns admission', () => {
    const onStop = vi.fn();
    renderInput({ isLoading: true, sendBlocked: true, onStop });

    const stopButton = screen.getByTitle(i18n.t('chat:input.stop'));
    expect(stopButton).toBeDisabled();
    fireEvent.click(stopButton);
    expect(onStop).not.toHaveBeenCalled();
  });

  it('uses stable line icons for the three builtin permission modes', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    renderInput({
      runtime: 'builtin',
      permissionMode: 'fullAgency',
      onPermissionModeChange: vi.fn(),
    });

    const modeButton = screen.getByTitle('切换执行模式');
    expect(modeButton.querySelector('.app-icon-lock-open')).toBeInTheDocument();

    await user.click(modeButton);

    expect(document.querySelector('.app-icon-shield-check')).toBeInTheDocument();
    expect(document.querySelector('.app-icon-eye')).toBeInTheDocument();
    expect(document.querySelectorAll('.app-icon-lock-open')).toHaveLength(2);
    expect(screen.queryByText(/⚡|📋|🚀/u)).not.toBeInTheDocument();
  });

  it.each([
    {
      name: 'Claude Code',
      runtime: 'claude-code' as const,
      modes: CC_PERMISSION_MODES,
      expectedIcons: ['shield-question', 'lock-open', 'ban'],
    },
    {
      name: 'Codex',
      runtime: 'codex' as const,
      modes: CODEX_PERMISSION_MODES,
      expectedIcons: ['shield-question', 'shield-check', 'lock-open'],
    },
  ])('maps $name permission boundaries to the shared line icon vocabulary', async ({ runtime, modes, expectedIcons }) => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    renderInput({ runtime, runtimePermissionModes: modes, permissionMode: modes.find(m => !m.hidden)!.value });

    await user.click(screen.getByTitle('切换执行模式'));

    for (const iconName of expectedIcons) {
      expect(document.querySelector(`.app-icon-${iconName}`)).toBeInTheDocument();
    }
    if (runtime === 'claude-code') {
      expect(screen.queryByText('Manual')).not.toBeInTheDocument();
      expect(screen.queryByText('行动')).not.toBeInTheDocument();
      expect(screen.queryByText('规划')).not.toBeInTheDocument();
      expect(screen.getByText('Bypass Permissions')).toBeInTheDocument();
      expect(screen.getByText("Don't Ask")).toBeInTheDocument();
    }
  });

  it('cycles Claude Code choices without returning to hidden modes', () => {
    const onPermissionModeChange = vi.fn();
    renderInput({ runtime: 'claude-code', runtimePermissionModes: CC_PERMISSION_MODES, permissionMode: 'dontAsk', onPermissionModeChange });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Tab', shiftKey: true });
    expect(onPermissionModeChange).toHaveBeenCalledWith('acceptEdits');
  });

  it.each([
    { runtime: 'builtin' as const, modes: undefined, initial: 'auto', key: 'fullAgency' },
    { runtime: 'dsh' as const, modes: DSH_PERMISSION_MODES, initial: 'approval-required', key: 'full-autonomous' },
  ])('keeps the $runtime permission key when both menus display 完全自主', async ({ runtime, modes, initial, key }) => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const onPermissionModeChange = vi.fn();
    renderInput({ runtime, runtimePermissionModes: modes, permissionMode: initial, onPermissionModeChange });
    await user.click(screen.getByTitle('切换执行模式'));
    await user.click(screen.getByText('完全自主'));
    expect(onPermissionModeChange).toHaveBeenCalledWith(key);
  });

  it.each(['builtin', 'codex'] as const)('uses the same native Codex approval presets in the %s composer', async runtime => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const onPermissionModeChange = vi.fn();
    renderInput({ runtime, runtimePermissionModes: CODEX_PERMISSION_MODES, permissionMode: 'suggest', onPermissionModeChange });
    const trigger = screen.getByTitle('切换执行模式');
    expect(trigger).toHaveTextContent('Suggest');
    await user.click(trigger);
    expect(screen.queryByRole('button', { name: /^Suggest.*只读/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^请求批准.*工作区内自动执行/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^完全访问权限/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^帮我批准/ }));
    expect(onPermissionModeChange).toHaveBeenCalledWith('full-auto');
  });

  it('shows only the three Antigravity choices and sends their own permission values', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const onPermissionModeChange = vi.fn();
    renderInput({ runtime: 'antigravity', runtimePermissionModes: ANTIGRAVITY_PERMISSION_MODES,
      permissionMode: 'plan', onPermissionModeChange });
    expect(screen.getByTitle('切换执行模式')).toHaveTextContent('规划');
    for (const choice of ANTIGRAVITY_PERMISSION_MODES.filter(mode => !mode.hidden)) {
      await user.click(screen.getByTitle('切换执行模式'));
      expect(screen.queryByText('Default')).not.toBeInTheDocument();
      expect(screen.getAllByText('规划')).toHaveLength(1);
      expect(screen.getByText(choice.description)).toBeInTheDocument();
      await user.click(screen.getByText(choice.label));
      expect(onPermissionModeChange).toHaveBeenLastCalledWith(choice.value);
    }
  });

  it('offers native Codex three choices and keeps the legacy read-only caption truthful', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const onPermissionModeChange = vi.fn();
    renderInput({ runtime: 'codex', runtimePermissionModes: CODEX_PERMISSION_MODES, permissionMode: 'suggest', onPermissionModeChange });
    expect(screen.getByTitle('切换执行模式')).toHaveTextContent('Suggest');
    await user.click(screen.getByTitle('切换执行模式'));
    expect(screen.getByText('请求批准')).toBeInTheDocument();
    expect(screen.getByText('完全访问权限')).toBeInTheDocument();
    expect(screen.getAllByText('Suggest')).toHaveLength(1);
    await user.click(screen.getByText('帮我批准'));
    expect(onPermissionModeChange).toHaveBeenCalledWith('full-auto');
  });

  it.each(['chat', 'launcher'] as const)('keeps the scheduled-task action inside the animated plus menu in %s mode', async (mode) => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const onCronButtonClick = vi.fn();
    renderInput({ mode, onCronButtonClick });

    expect(screen.queryByRole('button', { name: '定时任务' })).not.toBeInTheDocument();

    await user.click(screen.getByTitle('添加上下文'));

    const cronButton = screen.getByRole('button', { name: '定时任务' });
    expect(cronButton.querySelector('.app-icon-timer')).toBeInTheDocument();
    expect(cronButton.closest('.composer-toolbar-menu-enter')).toBeInTheDocument();

    await user.click(cronButton);

    expect(onCronButtonClick).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: '定时任务' })).not.toBeInTheDocument();
  });

  it('uses the same upward entry motion for all three left-side toolbar menus', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    renderInput({
      runtime: 'builtin',
      permissionMode: 'auto',
      onPermissionModeChange: vi.fn(),
    });

    for (const title of ['添加上下文', '切换执行模式', '使用工具']) {
      await user.click(screen.getByTitle(title));
      expect(document.querySelectorAll('.composer-toolbar-menu-enter')).toHaveLength(1);
    }
  });

  it('matches the mention and slash picker elevations to the composer', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    renderInput();

    const textarea = screen.getByPlaceholderText('输入消息，使用 @ 引用文件，/ 使用技能...');
    await user.type(textarea, '@');

    const emptySearchHint = await screen.findByRole('listbox', { name: '提及选项' });
    const mentionPicker = emptySearchHint.closest('[style*="box-shadow"]');
    expect(mentionPicker).toHaveStyle({ boxShadow: 'var(--shadow-md)' });

    const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });
    try {
      await user.clear(textarea);
      await user.type(textarea, '/');

      const slashCommand = await screen.findByText('/compact');
      const slashPicker = slashCommand.closest('[style*="box-shadow"]');
      expect(slashPicker).toHaveStyle({ boxShadow: 'var(--shadow-md)' });
    } finally {
      if (scrollIntoViewDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoViewDescriptor);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
      }
    }
  });

  it('keeps product and workspace actions while hiding SDK system commands', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });

    try {
      renderInput({
        showBuiltinSdkSlashCommands: false,
        onSlashAction: vi.fn(),
        workspaceSlashCommands: [
          {
            name: 'ship-it',
            description: 'Workspace command',
            source: 'custom',
          },
          {
            name: 'apple-notes',
            description: 'Project Skill',
            source: 'skill',
            scope: 'project',
          },
        ],
      });

      const textarea = screen.getByPlaceholderText('输入消息，使用 @ 引用文件，/ 使用技能...');
      await user.type(textarea, '/');

      expect(await screen.findByText('/goal')).toBeInTheDocument();
      expect(screen.getByText('/ship-it')).toBeInTheDocument();
      expect(screen.getByText('/apple-notes')).toBeInTheDocument();
      expect(screen.getByText('skill')).toBeInTheDocument();
      expect(screen.queryByText('plugin')).not.toBeInTheDocument();
      expect(screen.queryByText('/compact')).not.toBeInTheDocument();
      expect(screen.queryByText('/context')).not.toBeInTheDocument();
    } finally {
      if (scrollIntoViewDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoViewDescriptor);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
      }
    }
  });

  it('filters runtime-blind Launcher scan results for non-builtin execution', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    workspaceMocks.service.listSlashCommands.mockResolvedValue({
      success: true,
      commands: [
        { name: 'compact', description: 'SDK compact', source: 'builtin' },
        { name: 'context', description: 'SDK context', source: 'builtin' },
        { name: 'ship-it', description: 'Workspace command', source: 'custom' },
        { name: 'apple-notes', description: 'Project Skill', source: 'skill', scope: 'project' },
      ],
      globalSkillFolderNames: [],
    });
    const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });

    try {
      renderInput({
        mode: 'launcher',
        workspacePath: '/tmp/workspace',
        showBuiltinSdkSlashCommands: false,
        onSlashAction: vi.fn(),
        sdkSlashCommands: [{
          name: 'plugin:review',
          description: 'Builtin SDK plugin command',
          source: 'sdk',
        }],
      });

      const textarea = screen.getByRole('textbox');
      await user.type(textarea, '/');

      expect(await screen.findByText('/goal')).toBeInTheDocument();
      expect(screen.getByText('/ship-it')).toBeInTheDocument();
      expect(screen.getByText('/apple-notes')).toBeInTheDocument();
      expect(screen.queryByText('/compact')).not.toBeInTheDocument();
      expect(screen.queryByText('/context')).not.toBeInTheDocument();
      expect(screen.queryByText('/plugin:review')).not.toBeInTheDocument();
    } finally {
      if (scrollIntoViewDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoViewDescriptor);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
      }
    }
  });

  it('shows a Command display name but inserts its stable invocation name', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });

    try {
      renderInput({
        workspaceSlashCommands: [{
          name: '中文 总结',
          invocationName: '中文-总结',
          description: '总结当前工作',
          source: 'custom',
        }],
        showBuiltinSdkSlashCommands: false,
      });

      const textarea = screen.getByRole('textbox');
      await user.type(textarea, '/');
      await user.click(await screen.findByText('/中文 总结'));

      expect(textarea).toHaveValue('/中文-总结 ');
    } finally {
      if (scrollIntoViewDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoViewDescriptor);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
      }
    }
  });

  it('does not let an older Launcher scan overwrite a newer invalidation result', async () => {
    vi.useFakeTimers();
    const older = deferred<unknown>();
    const newer = deferred<unknown>();
    workspaceMocks.service.listSlashCommands
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });

    try {
      renderInput({
        mode: 'launcher',
        workspacePath: '/tmp/workspace',
        showBuiltinSdkSlashCommands: false,
      });
      act(() => {
        window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
        vi.advanceTimersByTime(100);
      });

      newer.resolve({
        success: true,
        commands: [{
          name: '新 展示名',
          invocationName: '新-指令',
          description: '',
          source: 'custom',
        }],
        globalSkillFolderNames: [],
      });
      await act(async () => { await newer.promise; });

      older.resolve({
        success: true,
        commands: [{ name: '旧展示名', invocationName: '旧-指令', description: '', source: 'custom' }],
        globalSkillFolderNames: [],
      });
      await act(async () => { await older.promise; });

      fireEvent.change(screen.getByRole('textbox'), { target: { value: '/' } });
      expect(screen.getByText('/新 展示名')).toBeInTheDocument();
      expect(screen.queryByText('/旧展示名')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
      if (scrollIntoViewDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoViewDescriptor);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
      }
    }
  });

  it('dispatches the Managed Codex compact command as a client action', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const onSlashAction = vi.fn();
    const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });

    try {
      const onSend = renderInput({
        showBuiltinSdkSlashCommands: false,
        onSlashAction,
        clientActionSlashCommands: [{
          name: 'compact',
          description: 'Compact',
          source: 'client',
        }],
      });
      const textarea = screen.getByPlaceholderText('输入消息，使用 @ 引用文件，/ 使用技能...');
      await user.type(textarea, '/');
      await user.click(await screen.findByText('/compact'));

      expect(onSlashAction).toHaveBeenCalledWith('compact');
      expect(onSend).not.toHaveBeenCalled();
      expect(textarea).toHaveValue('');
    } finally {
      if (scrollIntoViewDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoViewDescriptor);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
      }
    }
  });

  it('sends text from the Chat input surface', async () => {
    const user = userEvent.setup();
    const onSend = renderInput();

    const textarea = screen.getByPlaceholderText('输入消息，使用 @ 引用文件，/ 使用技能...');
    await user.type(textarea, 'chat hello');
    await user.click(screen.getByTitle(/发送/));

    expect(onSend).toHaveBeenCalledWith('chat hello', undefined, undefined, undefined, expect.any(Function));
  });

  it('does not count product browsers as native Claude Code tools before launch', async () => {
    await i18n.changeLanguage('en-US');
    renderInput({
      mode: 'launcher', runtime: 'claude-code', managedBrowserReady: true,
      mcpServers: [{ id: 'myagents-browser', name: 'Managed Browser' }, { id: 'playwright', name: 'Playwright' }],
      globalMcpEnabled: ['playwright', 'myagents-browser'], workspaceMcpEnabled: ['playwright'],
    });
    const tools = screen.getByTitle('Use tools');
    expect(tools).not.toHaveTextContent(/\d/);
    fireEvent.click(tools);
    expect(await screen.findByText(/Enable official CLI tools/)).toBeVisible();
    expect(screen.queryByText(/Native CLI MCP|Managed Browser|Playwright/)).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('keeps Claude Code native MCP names read-only even when they match product IDs', async () => {
    await i18n.changeLanguage('en-US');
    const user = userEvent.setup();
    renderInput({
      mode: 'chat', runtime: 'claude-code',
      runtimeMcpTools: [
        'mcp__playwright__delayed_echo',
        'mcp__playwright__second_tool',
        'mcp__myagents-browser__delayed_echo',
        'mcp__tavily-search__search',
      ],
      mcpServers: [
        { id: 'playwright', name: 'Playwright', description: 'Browser automation' },
        { id: 'myagents-browser', name: 'Managed Browser' },
        { id: 'tavily-search', name: 'Product Search' },
      ],
      globalMcpEnabled: ['playwright', 'myagents-browser', 'tavily-search'],
      workspaceMcpEnabled: ['myagents-browser'],
      browserControlsSlot: <button>Take over page</button>,
    });

    const toolsButton = screen.getByTitle('Use tools');
    await user.click(toolsButton);

    expect(screen.getByText('Native CLI MCP')).toBeVisible();
    expect(screen.getByText('playwright')).toBeVisible();
    expect(screen.getByText('myagents-browser')).toBeVisible();
    expect(screen.getByText('tavily-search')).toBeVisible();
    expect(toolsButton).toHaveTextContent('3');
    expect(screen.getByText(/Switch to a runtime that supports browser selection/)).toBeVisible();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByText(/Playwright|Browser automation|Managed Browser|Product Search|delayed_echo|Take over page/)).toBeNull();
  });

  it('keeps a native Codex MCP service read-only alongside the skipped MyAgents selection', async () => {
    await i18n.changeLanguage('en-US');
    const user = userEvent.setup();
    renderInput({
      runtime: 'codex',
      runtimeMcpTools: ['mcp__native_search__lookup'],
      mcpServers: [{ id: 'native.search', name: 'MyAgents Search' }],
      globalMcpEnabled: ['native.search'],
      workspaceMcpEnabled: ['native.search'],
      mcpEffectiveSnapshot: {
        sessionId: 'session-a', runtime: 'codex', runtimeSource: 'system-cli',
        runtimeGeneration: 1, configGeneration: 1, configFingerprint: 'fixture',
        catalogGeneration: 1, revision: 1, observedAt: 1, dispatch: { state: 'settled' },
        servers: [{
          id: 'native.search', nativeName: 'native_search', desired: true, state: 'failed',
          errorCode: 'MCP_NATIVE_NAME_CONFLICT', toolCount: 0, attemptGeneration: 1, updatedAt: 1,
        }],
        tools: ['mcp__native_search__lookup'],
      },
    });
    await user.click(screen.getByTitle('Use tools'));
    expect(screen.getByText('Native CLI MCP')).toBeVisible();
    expect(screen.getByText('native_search')).toBeVisible();
    expect(screen.getByText('MyAgents Search')).toBeVisible();
    expect(screen.getByText('Skipped because the CLI already has a server with this name')).toBeVisible();
  });

  it.each([
    { runtime: 'antigravity', mode: 'chat', readOnly: true },
    { runtime: 'antigravity', mode: 'launcher', readOnly: false },
    { runtime: 'codex', mode: 'chat', readOnly: false },
  ] as const)('uses the Tools label with $runtime $mode selection', async ({ runtime, mode, readOnly }) => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const onWorkspaceMcpToggle = vi.fn();
    renderInput({
      mode, runtime, usesExternalRuntimeControls: true,
      mcpServers: [{ id: 'receipt', name: 'Receipt' }],
      globalMcpEnabled: ['receipt'], workspaceMcpEnabled: ['receipt'], onWorkspaceMcpToggle,
    });
    const toolsButton = screen.getByTitle('使用工具');
    expect(toolsButton).toHaveTextContent('工具');
    await user.click(toolsButton);

    const tool = screen.getByRole('switch', { name: 'Receipt', checked: true });
    if (readOnly) {
      expect(tool).toBeDisabled();
      expect(screen.getByText('此会话的 MCP 服务已固定。可在新会话开始前调整。')).toBeVisible();
      await user.click(tool);
      expect(onWorkspaceMcpToggle).not.toHaveBeenCalled();
    } else {
      expect(tool).toBeEnabled();
      await user.click(tool);
      expect(onWorkspaceMcpToggle).toHaveBeenCalledWith('receipt', false);
    }
  });

  it('counts Managed Runtime MCP rows and only shows error status details', async () => {
    await i18n.changeLanguage('en-US');
    const user = userEvent.setup();
    renderInput({
      runtime: 'codex',
      runtimeMcpTools: ['mcp__stale__old_tool'],
      mcpServers: [
        { id: 'playwright', name: 'Playwright' },
        { id: 'search', name: 'Search' },
      ],
      mcpEffectiveSnapshot: {
        sessionId: 'session-a',
        runtime: 'codex',
        runtimeSource: 'managed-provider',
        runtimeGeneration: 2,
        configGeneration: 4,
        configFingerprint: 'revision-4',
        catalogGeneration: 3,
        revision: 8,
        observedAt: 1,
        dispatch: { state: 'released', releaseReason: 'timeout' },
        servers: [
          { id: 'playwright', desired: true, state: 'failed', toolCount: 0, errorCode: 'startup_failed', attemptGeneration: 2, updatedAt: 1 },
          { id: 'search', desired: true, state: 'ready', toolCount: 3, attemptGeneration: 2, updatedAt: 1 },
        ],
        tools: ['mcp__search__one', 'mcp__search__two', 'mcp__search__three'],
      },
    });

    const toolsButton = screen.getByTitle('Use tools');
    expect(toolsButton).toHaveTextContent('2');
    await user.click(toolsButton);
    expect(screen.getByText('Playwright')).toBeInTheDocument();
    expect(screen.getByText('Unavailable')).toBeInTheDocument();
    expect(screen.queryByText('3 tools ready')).not.toBeInTheDocument();
    expect(screen.queryByText('stale')).not.toBeInTheDocument();
  });

  it('counts editable MCP rows and hides healthy child-tool cardinality', async () => {
    await i18n.changeLanguage('en-US');
    const user = userEvent.setup();
    renderInput({
      runtime: 'builtin',
      runtimeMcpTools: ['mcp__playwright__browser_click'],
      mcpServers: [
        { id: 'playwright', name: 'Playwright', description: 'Browser automation' },
        { id: 'configured-only', name: 'Configured only' },
      ],
      globalMcpEnabled: ['playwright', 'configured-only'],
      workspaceMcpEnabled: ['playwright', 'playwright', 'configured-only'],
      mcpEffectiveSnapshot: {
        sessionId: 'session-a',
        runtime: 'codex',
        runtimeSource: 'managed-provider',
        runtimeGeneration: 2,
        configGeneration: 4,
        configFingerprint: 'revision-4',
        catalogGeneration: 3,
        revision: 8,
        observedAt: 1,
        dispatch: { state: 'released', releaseReason: 'ready' },
        servers: [
          { id: 'playwright', desired: true, state: 'ready', toolCount: 39, attemptGeneration: 2, updatedAt: 1 },
          { id: 'configured-only', desired: true, state: 'failed', toolCount: 0, errorCode: 'startup_failed', attemptGeneration: 2, updatedAt: 1 },
        ],
        tools: Array.from({ length: 39 }, (_, index) => `mcp__playwright__tool_${index}`),
      },
    });

    const toolsButton = screen.getByTitle('Use tools');
    expect(toolsButton).toHaveTextContent('2');
    await user.click(toolsButton);

    const playwrightRow = screen.getByText('Playwright').parentElement?.parentElement;
    expect(playwrightRow).not.toBeNull();
    expect(playwrightRow?.querySelector('button')).not.toBeNull();
    expect(screen.getByText('Configured only')).toBeInTheDocument();
    expect(screen.queryByText('39 tools ready')).not.toBeInTheDocument();
    expect(screen.getByText('Unavailable')).toBeInTheDocument();
  });

  it.each(['launcher', 'chat'] as const)('shows a removable browser conflict and ignores late readiness on %s', async mode => {
    await i18n.changeLanguage('en-US');
    const onWorkspaceMcpToggle = vi.fn();
    renderInput({
      mode, runtime: 'builtin', onWorkspaceMcpToggle,
      mcpServers: [
        { id: 'myagents-browser', name: 'Managed' },
        { id: 'playwright', name: 'Playwright' },
        { id: 'playwright-custom', name: 'Custom' },
      ],
      globalMcpEnabled: ['playwright', 'playwright-custom'],
      workspaceMcpEnabled: ['myagents-browser', 'playwright', 'playwright-custom'],
      mcpEffectiveSnapshot: {
        sessionId: 'session-a', runtime: 'builtin', runtimeGeneration: 1, configGeneration: 1,
        configFingerprint: 'old', catalogGeneration: 1, revision: 1, observedAt: 1,
        dispatch: { state: 'released', releaseReason: 'ready' },
        servers: [{ id: 'playwright', desired: true, state: 'ready', toolCount: 39, attemptGeneration: 1, updatedAt: 1 }],
        tools: ['mcp__playwright__browser_click'],
      },
    });
    const tools = screen.getByTitle('Use tools');
    expect(tools).toHaveTextContent('1');
    const notice = screen.getByText(/Both browsers/);
    fireEvent.click(within(notice).getByRole('button'));
    expect(await screen.findByText('Browser selection conflict')).toBeInTheDocument();
    expect(screen.queryByText(/Tool connected/)).toBeNull();
    expect(screen.getByText(/Off globally/)).toBeInTheDocument();
    expect(onWorkspaceMcpToggle).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('switch', { name: 'Managed', checked: true }));
    expect(onWorkspaceMcpToggle).toHaveBeenCalledExactlyOnceWith('myagents-browser', false);
  });

  it('waits for native disconnection before showing the next browser controls or readiness', async () => {
    await i18n.changeLanguage('en-US');
    renderInput({
      runtime: 'builtin', managedBrowserReady: true,
      browserControlsSlot: <button>Take over page</button>,
      mcpServers: [{ id: 'myagents-browser', name: 'Managed' }, { id: 'playwright', name: 'Playwright' }],
      globalMcpEnabled: ['myagents-browser'], workspaceMcpEnabled: ['myagents-browser'],
      mcpEffectiveSnapshot: {
        sessionId: 'session-a', runtime: 'builtin', runtimeGeneration: 1, configGeneration: 2,
        configFingerprint: 'new', catalogGeneration: 2, revision: 2, observedAt: 2,
        dispatch: { state: 'released', releaseReason: 'ready' },
        servers: [
          { id: 'playwright', desired: false, state: 'stopped', errorCode: 'MCP_DISABLE_PENDING', toolCount: 0, attemptGeneration: 1, updatedAt: 2 },
          { id: 'myagents-browser', desired: true, state: 'ready', toolCount: 39, attemptGeneration: 1, updatedAt: 1 },
        ],
        tools: [],
      },
    });
    expect(screen.getByText(/Disconnecting browser/)).toBeInTheDocument();
    expect(screen.queryByText('Take over page')).toBeNull();
    fireEvent.click(screen.getByTitle('Use tools'));
    expect(await screen.findByRole('switch', { name: 'Managed' })).toBeChecked();
    expect(screen.queryByText(/Tool connected/)).toBeNull();
  });

  it('does not expose generic MCP settings for the fixed managed Browser', async () => {
    await i18n.changeLanguage('en-US');
    const user = userEvent.setup();
    renderInput({
      runtime: 'builtin',
      mcpServers: [
        { id: MANAGED_BROWSER_MCP_ID, name: 'Managed Browser' },
        { id: 'playwright', name: 'Playwright' },
      ],
      globalMcpEnabled: [MANAGED_BROWSER_MCP_ID, 'playwright'],
      workspaceMcpEnabled: [MANAGED_BROWSER_MCP_ID],
    });

    await user.click(screen.getByTitle('Use tools'));

    const managedBrowserRow = screen.getByText('Managed Browser').parentElement?.parentElement;
    const playwrightRow = screen.getByText('Playwright').parentElement?.parentElement;
    expect(managedBrowserRow?.querySelector('button[title="Settings"]')).toBeNull();
    expect(playwrightRow?.querySelector('button[title="Settings"]')).not.toBeNull();
  });

  it('shows Goal and scheduled Task state independently', async () => {
    await i18n.changeLanguage('en-US');
    renderInput({
      cronTask: {
        status: 'running',
        intervalMinutes: 30,
        schedule: { kind: 'every', minutes: 30 },
        executionCount: 2,
        runMode: 'single_session',
      },
      sessionGoal: {
        id: 'goal-1',
        workspacePath: '/tmp/workspace',
        sessionId: 'session-1',
        objective: 'Ship the architecture closure',
        status: 'active',
        endConditions: { aiCanExit: true },
        notifyEnabled: true,
        permissionMode: '',
        turnCount: 1,
        createdAt: '2026-07-10T10:00:00.000Z',
        updatedAt: '2026-07-10T10:00:00.000Z',
        totalDurationMs: 0,
        totalTokens: 0,
        revision: 1,
        controlRevision: 1,
        isExecuting: false,
      },
      onCronStop: vi.fn(),
      onGoalCancel: vi.fn(),
    });

    expect(screen.getByText('Round 1 · Ship the architecture closure')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel goal' })).toBeInTheDocument();
    expect(screen.getByText('Scheduled task running')).toBeInTheDocument();
  });

  it('keeps a Goal draft independent from an active scheduled task', async () => {
    await i18n.changeLanguage('en-US');
    renderInput({
      cronTask: {
        status: 'running',
        intervalMinutes: 30,
        schedule: { kind: 'every', minutes: 30 },
        executionCount: 2,
        runMode: 'single_session',
      },
      goalDraftActive: true,
      onCronStop: vi.fn(),
      onGoalDraftCancel: vi.fn(),
    });

    expect(screen.getByText('Goal Mode')).toBeInTheDocument();
    expect(screen.getByText('Enter your goal in the input box, then send it to keep working until completion')).toBeInTheDocument();
    expect(screen.queryByText(/Run every 0 minutes/)).not.toBeInTheDocument();
    expect(screen.getByText('Scheduled task running')).toBeInTheDocument();
  });

  it('projects a Launcher-staged Goal through Goal chrome instead of Cron schedule text', async () => {
    await i18n.changeLanguage('en-US');
    renderInput({
      mode: 'launcher',
      cronModeEnabled: true,
      cronConfig: {
        taskKind: 'goal',
        intervalMinutes: 0,
        schedule: { kind: 'loop' },
      },
      onCronSettings: vi.fn(),
      onCronCancel: vi.fn(),
    });

    expect(screen.getByText('Goal Mode')).toBeInTheDocument();
    expect(screen.getByText('Enter your goal in the input box, then send it to keep working until completion')).toBeInTheDocument();
    expect(screen.queryByText('Legacy loop')).not.toBeInTheDocument();
  });

  it('gives a Goal draft sole ownership of the composer draft bar', async () => {
    await i18n.changeLanguage('en-US');
    renderInput({
      goalDraftActive: true,
      cronModeEnabled: true,
      cronConfig: {
        taskKind: 'cron',
        intervalMinutes: 30,
        schedule: { kind: 'every', minutes: 30 },
      },
    });

    expect(screen.getByText('Goal Mode')).toBeInTheDocument();
    expect(screen.queryByText('Run every 30 minutes')).not.toBeInTheDocument();
  });

  it('honors parent provider availability for subscription sessions with local account evidence', async () => {
    const user = userEvent.setup();
    const subscriptionProvider = {
      id: 'anthropic-sub',
      name: 'Anthropic',
      vendor: 'Anthropic',
      cloudProvider: '模型官方',
      type: 'subscription',
      primaryModel: 'claude-sonnet-4-6',
      isBuiltin: true,
      config: {},
      models: [{ model: 'claude-sonnet-4-6', modelName: 'Claude Sonnet 4.6' }],
    } as Provider;
    const onSend = renderInput({
      runtime: 'builtin',
      provider: subscriptionProvider,
      providers: [subscriptionProvider],
      providerAvailable: true,
      availableProviderIds: ['anthropic-sub'],
      selectedModel: 'claude-sonnet-4-6',
      providerVerifyStatus: {
        'anthropic-sub': {
          status: 'invalid',
          accountEmail: 'user@example.com',
          verifiedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    });

    const textarea = screen.getByPlaceholderText('输入消息，使用 @ 引用文件，/ 使用技能...');
    await user.type(textarea, 'subscription hello');
    await user.click(screen.getByTitle(/发送/));

    expect(onSend).toHaveBeenCalledWith('subscription hello', undefined, undefined, undefined, expect.any(Function));
  });

  it('uses subscription provider names verbatim in the model menu', async () => {
    const user = userEvent.setup();
    const subscriptionProvider = {
      id: 'anthropic-sub',
      name: 'Anthropic (订阅)',
      vendor: 'Anthropic',
      cloudProvider: '模型官方',
      type: 'subscription',
      primaryModel: 'claude-sonnet-4-6',
      isBuiltin: true,
      config: {},
      models: [{ model: 'claude-sonnet-4-6', modelName: 'Claude Sonnet 4.6' }],
    } as Provider;

    renderInput({
      runtime: 'builtin',
      provider: subscriptionProvider,
      providers: [subscriptionProvider],
      providerAvailable: true,
      availableProviderIds: ['anthropic-sub'],
      selectedModel: 'claude-sonnet-4-6',
    });

    await user.click(screen.getByTitle('切换模型'));

    expect(await screen.findByText('Anthropic (订阅)')).toBeInTheDocument();
    expect(screen.queryByText('Anthropic (订阅) (订阅)')).not.toBeInTheDocument();
  });

  it('emits provider-scoped builtin model selections from the model menu', async () => {
    const user = userEvent.setup();
    const onBuiltinModelSelect = vi.fn();
    const onModelChange = vi.fn();
    const providers = [
      {
        id: 'provider-a',
        name: 'Provider A',
        vendor: 'A',
        cloudProvider: '模型官方',
        type: 'api',
        primaryModel: 'deepseek-v4-pro',
        isBuiltin: false,
        config: { baseUrl: 'https://a.example.com' },
        models: [{ model: 'deepseek-v4-pro', modelName: 'A Pro' }],
      },
      {
        id: 'provider-b',
        name: 'Provider B',
        vendor: 'B',
        cloudProvider: '模型官方',
        type: 'api',
        primaryModel: 'deepseek-v4-pro',
        isBuiltin: false,
        config: { baseUrl: 'https://b.example.com' },
        models: [{ model: 'deepseek-v4-pro', modelName: 'B Pro' }],
      },
    ] as Provider[];

    renderInput({
      runtime: 'builtin',
      provider: providers[0],
      providers,
      selectedModel: 'deepseek-v4-pro',
      apiKeys: { 'provider-a': 'key-a', 'provider-b': 'key-b' },
      onBuiltinModelSelect,
      onModelChange,
    });

    await user.click(screen.getByTitle('切换模型'));
    await user.click(await screen.findByRole('button', { name: 'Provider B' }));
    await user.click(await screen.findByText('B Pro'));

    expect(onBuiltinModelSelect).toHaveBeenCalledWith({
      providerId: 'provider-b',
      model: 'deepseek-v4-pro',
    });
    expect(onModelChange).not.toHaveBeenCalled();
  });

  it('centers the selected model inside the menu scroll container when opened', async () => {
    const user = userEvent.setup();
    const provider = {
      id: 'provider-a',
      name: 'Provider A',
      vendor: 'A',
      cloudProvider: '模型官方',
      type: 'api',
      primaryModel: 'model-0',
      isBuiltin: false,
      config: { baseUrl: 'https://a.example.com' },
      models: Array.from({ length: 12 }, (_, index) => ({
        model: `model-${index}`,
        modelName: `Model ${index}`,
      })),
    } as Provider;
    const clientHeight = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-model-list') ? 100 : 0;
    });
    const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-model-list') ? 500 : 0;
    });
    const offsetHeight = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-selected-model-row') ? 20 : 0;
    });
    const offsetTop = vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-selected-model-row') ? 300 : 0;
    });

    try {
      renderInput({
        runtime: 'builtin',
        provider,
        providers: [provider],
        selectedModel: 'model-9',
        apiKeys: { 'provider-a': 'key-a' },
      });

      await user.click(screen.getByTitle('切换模型'));

      await screen.findByText('Provider A');
      const list = document.querySelector('[data-model-list]');
      expect(list).not.toBeNull();
      expect(list).toHaveProperty('scrollTop', 260);
    } finally {
      clientHeight.mockRestore();
      scrollHeight.mockRestore();
      offsetHeight.mockRestore();
      offsetTop.mockRestore();
    }
  });

  it('opens Model Providers from the builtin AgentSDK model menu', async () => {
    const user = userEvent.setup();
    const provider = {
      id: 'codex-sub',
      name: 'Codex (订阅)',
      vendor: 'OpenAI',
      cloudProvider: '模型官方',
      type: 'subscription',
      primaryModel: 'gpt-5.6-sol',
      isBuiltin: true,
      config: {},
      models: [{ model: 'gpt-5.6-sol', modelName: 'GPT-5.6-Sol' }],
    } as Provider;
    const openSettings = vi.fn();
    window.addEventListener(CUSTOM_EVENTS.OPEN_SETTINGS, openSettings);

    try {
      renderInput({
        runtime: 'builtin',
        provider,
        providers: [provider],
        providerAvailable: true,
        availableProviderIds: ['codex-sub'],
        selectedModel: 'gpt-5.6-sol',
      });

      await user.click(screen.getByTitle('切换模型'));
      await user.click(screen.getByRole('button', { name: '管理自定义模型服务' }));

      expect(openSettings).toHaveBeenCalledTimes(1);
      expect((openSettings.mock.calls[0]?.[0] as CustomEvent).detail).toEqual({ section: 'providers' });
      expect(screen.queryByRole('button', { name: '管理自定义模型服务' })).not.toBeInTheDocument();
    } finally {
      window.removeEventListener(CUSTOM_EVENTS.OPEN_SETTINGS, openSettings);
    }
  });

  it.each(['antigravity', 'codex'] as const)('opens the %s catalog without fetching and shows progress only while there are no models', async runtime => {
    await i18n.changeLanguage('zh-CN');
    const refresh = vi.fn();
    const input = (models: { value: string; displayName: string }[], loading = false) => (
      <ToastProvider><ImagePreviewProvider>
        <SimpleChatInput runtime={runtime} isLoading={false} onSend={vi.fn()} runtimeModels={models} runtimeModelsLoading={loading} onRuntimeModelsRetry={refresh} />
      </ImagePreviewProvider></ToastProvider>
    );
    const view = render(input([], true));
    fireEvent.click(screen.getByTitle('切换模型'));
    expect(screen.getByRole('status')).toHaveTextContent('正在加载模型列表');
    view.rerender(input([{ value: 'cli-native', displayName: 'Native model' }]));
    expect(screen.queryByText('正在加载模型列表…')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Native model' })).toBeVisible());
    fireEvent.click(screen.getByTitle('切换模型'));
    fireEvent.click(screen.getByTitle('切换模型'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Native model' })).toBeVisible());
    expect(refresh).not.toHaveBeenCalled();
    view.rerender(input([{ value: 'cli-native', displayName: 'Native model' }], true));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Native model' })).toBeEnabled();
    view.rerender(input([{ value: 'new-model', displayName: 'Updated model' }]));
    expect(screen.getByRole('button', { name: 'Updated model' })).toBeVisible();
    view.rerender(input([]));
    expect(screen.getByText('暂未发现可用模型。')).toBeVisible();
  });

  it('uses the actual Antigravity command instead of a colliding project command', async () => {
    await i18n.changeLanguage('zh-CN');
    const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    try {
      renderInput({ runtime: 'antigravity', workspacePath: '/workspace',
        workspaceSlashCommands: [
          { name: 'inspect', description: 'Project description', source: 'custom' },
          { name: 'project-only', description: 'Not an Antigravity command', source: 'custom' },
        ],
        sdkSlashCommands: [{ name: 'inspect', description: 'Native description', argumentHint: '<path>', source: 'sdk' }],
      });
      const textbox = screen.getByRole('textbox');
      fireEvent.change(textbox, { target: { value: '/', selectionStart: 1 } });
      expect(await screen.findByText('Native description · <path>')).toBeVisible();
      expect(screen.queryByText('Project description')).not.toBeInTheDocument();
      expect(screen.queryByText('/project-only')).not.toBeInTheDocument();
      fireEvent.click(screen.getByText('/inspect'));
      expect(textbox).toHaveValue('/inspect ');
    } finally {
      if (originalScroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScroll);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    }
  });

  it('waits for a native drop before submitting the schedule', async () => {
    const ref = createRef<SimpleChatInputHandle>();
    const send = renderInput({
      ref, workspacePath: '/project', sessionId: 'session', cronModeEnabled: true,
      runtime: 'builtin', provider: textOnlyImageFallbackProvider, providerAvailable: true, selectedModel: 'mimo-v2.5-pro',
      cronConfig: { taskKind: 'cron', intervalMinutes: 10, schedule: { kind: 'every', minutes: 10 } },
    });
    const image = { id: 'image', name: 'clip.png', mimeType: 'image/png', sizeBytes: 256, relativePath: 'session/image.png' };
    const pending = deferred<{ attachments: typeof image[]; errors: [] }>();
    workspaceMocks.service.prepareUserImageAttachments.mockReturnValueOnce(pending.promise);
    act(() => ref.current!.setValue('inspect the chart'));
    const importing = ref.current!.processDroppedFilePaths!(['/tmp/clip.png']);
    const textbox = screen.getByRole('textbox');
    fireEvent.keyDown(textbox, { key: 'Enter' });
    expect(send).not.toHaveBeenCalled();
    await act(async () => {
      pending.resolve({ attachments: [image], errors: [] });
      await importing;
    });
    fireEvent.keyDown(textbox, { key: 'Enter' });
    expect(send).toHaveBeenCalledWith('inspect the chart', [expect.objectContaining(image)], undefined, undefined, expect.any(Function));
  });

  it('reports an unreadable scheduled paste and keeps the text and other image', async () => {
    renderInput({
      workspacePath: '/project', sessionId: 'session', cronModeEnabled: true,
      cronConfig: { taskKind: 'cron', intervalMinutes: 10, schedule: { kind: 'every', minutes: 10 } },
    });
    const textbox = screen.getByRole('textbox');
    fireEvent.change(textbox, { target: { value: 'compare' } });
    const read = vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementationOnce(function (this: FileReader) {
      this.dispatchEvent(new ProgressEvent('error'));
    });
    try {
      fireEvent.paste(textbox, { clipboardData: {
        items: ['missing.png', 'ok.png'].map(name => ({ kind: 'file', getAsFile: () => new File(['png'], name, { type: 'image/png' }) })),
      } });
      expect(await screen.findByRole('button', { name: 'ok.png' })).toBeVisible();
      expect(screen.getByText(/定时任务图片/)).toBeVisible();
      expect(textbox).toHaveValue('compare');
    } finally {
      read.mockRestore();
    }
  });

  it('never falls back to the ordinary upload folder for an unprepared scheduled image', async () => {
    const ref = createRef<SimpleChatInputHandle>();
    renderInput({
      ref, workspacePath: '/project', sessionId: 'session', cronModeEnabled: true,
      cronConfig: { taskKind: 'cron', intervalMinutes: 10, schedule: { kind: 'every', minutes: 10 } },
    });
    workspaceMocks.service.prepareUserImageAttachments.mockResolvedValueOnce({
      attachments: [], errors: [{ path: '/tmp/clip.png', code: 'too_large' }],
    });
    await act(async () => { await ref.current!.processDroppedFilePaths!(['/tmp/clip.png']); });
    expect(workspaceMocks.service.copyPaths).not.toHaveBeenCalled();
    expect(screen.getByText(/定时任务图片/)).toBeVisible();
  });

  it('shows the destination for scheduled images and keeps them when the task is rejected', async () => {
    await i18n.changeLanguage('zh-CN');
    const send = vi.fn().mockResolvedValue(false);
    renderInput({
      workspacePath: '/project', onSend: send, cronModeEnabled: true,
      runtime: 'builtin', provider: textOnlyImageFallbackProvider, providerAvailable: true, selectedModel: 'mimo-v2.5-pro',
      cronConfig: { taskKind: 'cron', intervalMinutes: 10, schedule: { kind: 'every', minutes: 10 } },
    });
    const textbox = screen.getByRole('textbox');
    fireEvent.paste(textbox, { clipboardData: {
      items: [{ kind: 'file', getAsFile: () => new File(['png'], 'clip.png', { type: 'image/png' }) }],
    } });
    await screen.findByRole('button', { name: 'clip.png' });
    expect(screen.getByText(/\/project.*myagents_files\/tasks\//)).toBeVisible();
    await act(async () => { fireEvent.keyDown(textbox, { key: 'Enter' }); });
    expect(send).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: 'clip.png' })).toBeVisible();
  });

  it('keeps the Antigravity image and text draft when the session rejects image input', async () => {
    await i18n.changeLanguage('zh-CN');
    const onSend = renderInput({ runtime: 'antigravity', runtimeSupportsImageInput: false });
    const textbox = screen.getByRole('textbox');
    fireEvent.paste(textbox, { clipboardData: {
      items: [{ kind: 'file', getAsFile: () => new File(['png'], 'clip.png', { type: 'image/png' }) }],
    } });
    await screen.findByRole('button', { name: 'clip.png' });
    fireEvent.change(textbox, { target: { value: 'Inspect this image' } });
    fireEvent.keyDown(textbox, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    expect(textbox).toHaveValue('Inspect this image');
    expect(screen.getByRole('button', { name: 'clip.png' })).toBeVisible();
    expect(screen.getByText(/当前运行环境不接收图片/)).toBeInTheDocument();
  });

  it('preserves the Antigravity draft and selected model while retrying discovery', async () => {
    await i18n.changeLanguage('zh-CN');
    const retry = vi.fn();
    renderInput({ runtime: 'antigravity', selectedModel: 'saved-model', runtimeModels: [], runtimeModelsError: true, onRuntimeModelsRetry: retry });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'my draft' } });
    fireEvent.click(screen.getByTitle('切换模型'));
    expect(screen.getByRole('status')).toHaveTextContent('模型列表加载失败');
    fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
    expect(retry).toHaveBeenCalledOnce();
    expect(screen.getByTitle('切换模型')).toHaveTextContent('saved-model');
    expect(screen.getByRole('textbox')).toHaveValue('my draft');
  });

  it('shows actionable location-ineligibility copy when Antigravity model discovery fails with account_ineligible_location', async () => {
    await i18n.changeLanguage('zh-CN');
    renderInput({
      runtime: 'antigravity',
      selectedModel: 'gemini-4-neon',
      runtimeModels: [],
      runtimeModelsError: true,
      runtimeModelsErrorDetail: { code: 'account_ineligible_location' },
      onRuntimeModelsRetry: vi.fn(),
    });
    fireEvent.click(screen.getByTitle('切换模型'));
    expect(screen.getByRole('status')).toHaveTextContent('当前 Google 账号归属地区暂不支持 Antigravity');
  });

  it('shows degraded ACP cache notice while keeping cached Antigravity models selectable', async () => {
    await i18n.changeLanguage('zh-CN');
    const onModelChange = vi.fn();
    const retry = vi.fn();
    renderInput({
      runtime: 'antigravity',
      selectedModel: 'gemini-4-neon',
      runtimeModels: [
        { value: 'gemini-4-neon', displayName: 'Gemini 4 Neon', isDefault: true },
        { value: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' },
      ],
      runtimeModelsError: false,
      runtimeModelsDegradedWarning: { code: 'account_ineligible_location' },
      onModelChange,
      onRuntimeModelsRetry: retry,
    });
    fireEvent.click(screen.getByTitle('切换模型'));
    expect(screen.getByRole('status')).toHaveTextContent('实时刷新受限（账号归属地区不支持），当前展示上次可用的模型列表。');
    fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
    expect(retry).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Claude Opus 5.5' }));
    expect(onModelChange).toHaveBeenCalledWith('claude-opus-5-5');
  });

  it('cycles Antigravity permissions only from the focused composer and warns on full access', async () => {
    await i18n.changeLanguage('zh-CN');
    const onPermissionModeChange = vi.fn();
    renderInput({ runtime: 'antigravity', runtimePermissionModes: ANTIGRAVITY_PERMISSION_MODES,
      permissionMode: 'auto', onPermissionModeChange });
    fireEvent.keyDown(screen.getByTitle('切换执行模式'), { key: 'Tab', shiftKey: true });
    expect(onPermissionModeChange).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Tab', shiftKey: true });
    expect(onPermissionModeChange).toHaveBeenCalledWith('dangerously-skip-permissions');
    expect(screen.getByText(/完全访问权限允许 Antigravity/)).toBeInTheDocument();
  });

  it('lets the Managed Codex Launcher return to the native default', async () => {
    await i18n.changeLanguage('zh-CN');
    const onModelChange = vi.fn();
    const provider = { id: 'codex-sub', name: 'MyAgents (Codex)', models: [] } as unknown as Provider;
    renderInput({
      mode: 'launcher', runtime: 'codex', usesExternalRuntimeControls: false,
      provider, providers: [provider], availableProviderIds: [provider.id],
      runtimeModels: [{ value: 'gpt-5.6-sol', displayName: 'GPT-5.6-Sol', isDefault: true }],
      selectedModel: 'gpt-5.6-sol', onModelChange,
    });

    fireEvent.click(screen.getByTitle('切换模型'));
    fireEvent.click(screen.getByRole('button', { name: /^默认$/ }));
    expect(onModelChange).toHaveBeenCalledExactlyOnceWith();
  });

  it('does not show the custom model service row for user-managed CLI runtimes', async () => {
    const user = userEvent.setup();
    renderInput({
      runtime: 'codex',
      runtimeModels: [{ value: 'gpt-5.6-sol', displayName: 'GPT-5.6-Sol', isDefault: true }],
    });

    await user.click(screen.getByTitle('切换模型'));

    expect(screen.queryByRole('button', { name: '管理自定义模型服务' })).not.toBeInTheDocument();
  });

  it('sends text from the Launcher input surface', async () => {
    const user = userEvent.setup();
    const onSend = renderInput({ mode: 'launcher' });

    const textarea = screen.getByPlaceholderText('今天，想干点啥？');
    await user.type(textarea, 'launcher hello');
    await user.click(screen.getByTitle(/发送/));

    expect(onSend).toHaveBeenCalledWith('launcher hello', undefined, undefined, undefined, expect.any(Function));
  });

  it('renders launcher input chrome in English when the UI language is English', async () => {
    await i18n.changeLanguage('en-US');
    const user = userEvent.setup();
    renderInput({ mode: 'launcher', providerAvailable: true });

    expect(screen.getByPlaceholderText('What do you want to do today?')).toBeInTheDocument();
    expect(screen.getByTitle('Add context')).toBeInTheDocument();
    expect(screen.getByTitle('Switch execution mode')).toBeInTheDocument();
    expect(screen.getByTitle('Switch model')).toBeInTheDocument();
    expect(screen.getByTitle('Send (Enter)')).toBeInTheDocument();

    await user.click(screen.getByTitle('Add context'));
    expect(screen.getByText('Reference file')).toBeInTheDocument();
    expect(screen.getByText('Use skill')).toBeInTheDocument();
    expect(screen.getByText('Upload file')).toBeInTheDocument();

    await user.click(screen.getByTitle('Switch execution mode'));
    expect(screen.getByText('Session mode')).toBeInTheDocument();
    expect(screen.getAllByText('Ask for approval').length).toBeGreaterThan(0);
    expect(screen.getByText('Work in the workspace; ask before using tools')).toBeInTheDocument();
  });

  it('accepts pasted image attachments without routing through workspace file IO for external runtimes', async () => {
    renderInput({ mode: 'launcher' });
    const textarea = screen.getByPlaceholderText('今天，想干点啥？');
    const image = new File(['png'], 'clip.png', { type: 'image/png' });

    fireEvent.paste(textarea, {
      clipboardData: {
        items: [
          {
            kind: 'file',
            getAsFile: () => image,
          },
        ],
      },
    });

    await waitFor(() => expect(screen.getByAltText('attachment')).toBeInTheDocument());
    expect(workspaceMocks.service.importBase64Files).not.toHaveBeenCalled();
    expect(workspaceMocks.service.copyPaths).not.toHaveBeenCalled();
    expect(workspaceMocks.service.prepareUserImageAttachments).not.toHaveBeenCalled();
  });

  it('opens the image preview with a single click on a pasted attachment', async () => {
    const user = userEvent.setup();
    renderInput({ mode: 'launcher' });
    const textarea = screen.getByPlaceholderText('今天，想干点啥？');
    const image = new File(['png'], 'clip.png', { type: 'image/png' });

    fireEvent.paste(textarea, {
      clipboardData: {
        items: [
          {
            kind: 'file',
            getAsFile: () => image,
          },
        ],
      },
    });

    const thumbnail = await screen.findByRole('button', { name: 'clip.png' });
    await user.click(thumbnail);

    expect(screen.getByAltText('clip.png')).toBeInTheDocument();
  });

  it('accepts up to eight pasted image attachments', async () => {
    renderInput({ mode: 'launcher' });
    const textarea = screen.getByPlaceholderText('今天，想干点啥？');
    const images = Array.from(
      { length: 9 },
      (_, index) => new File(['png'], `clip-${index + 1}.png`, { type: 'image/png' }),
    );

    fireEvent.paste(textarea, {
      clipboardData: {
        items: images.map((image) => ({
          kind: 'file',
          getAsFile: () => image,
        })),
      },
    });

    await waitFor(() => expect(screen.getAllByAltText('attachment')).toHaveLength(8));
    expect(screen.queryByRole('button', { name: 'clip-9.png' })).not.toBeInTheDocument();
  });

  it('pastes non-image attachments as workspace file references', async () => {
    renderInput({ mode: 'launcher', workspacePath: '/workspace' });
    const textarea = screen.getByPlaceholderText('今天，想干点啥？');
    const file = new File(['hello'], 'pasted.txt', { type: 'text/plain' });

    fireEvent.paste(textarea, {
      clipboardData: {
        items: [
          {
            kind: 'file',
            getAsFile: () => file,
          },
        ],
      },
    });

    await waitFor(() => expect(textarea).toHaveValue('@myagents_files/pasted.txt '));
    expect(workspaceMocks.service.importBase64Files).toHaveBeenCalledWith({
      files: [{ name: 'pasted.txt', content: expect.any(String) }],
      targetDir: 'myagents_files',
    });
  });

  it('warns when a text-only model converts an image without ready image understanding', async () => {
    await i18n.changeLanguage('zh-CN');
    renderInput({
      runtime: 'builtin',
      provider: textOnlyImageFallbackProvider,
      selectedModel: 'mimo-v2.5-pro',
      workspacePath: '/workspace',
      officialTools: OFFICIAL_TOOLS,
      officialToolNeedsConfig: { 'image-understanding': true },
    });
    const textarea = screen.getByRole('textbox');

    fireEvent.paste(textarea, {
      clipboardData: {
        items: [{ kind: 'file', getAsFile: () => new File(['png'], 'clip.png', { type: 'image/png' }) }],
      },
    });

    await waitFor(() => expect(textarea).toHaveValue('@myagents_files/pasted.txt '));
    expect(screen.getByText(/图片理解未就绪/)).toHaveTextContent(
      '当前模型不支持图片，图片已作为工作区文件添加；图片理解未就绪，Agent 可能无法读取。请启用并配置图片理解，或切换支持图片的模型。',
    );
  });

  it('stays silent when a text-only model converts an image with ready image understanding', async () => {
    await i18n.changeLanguage('zh-CN');
    renderInput({
      runtime: 'builtin',
      provider: textOnlyImageFallbackProvider,
      selectedModel: 'mimo-v2.5-pro',
      workspacePath: '/workspace',
      officialTools: OFFICIAL_TOOLS,
      globalOfficialToolEnabled: ['image-understanding'],
      workspaceOfficialToolEnabled: ['image-understanding'],
      officialToolNeedsConfig: { 'image-understanding': false },
    });
    const textarea = screen.getByRole('textbox');

    fireEvent.paste(textarea, {
      clipboardData: {
        items: [{ kind: 'file', getAsFile: () => new File(['png'], 'clip.png', { type: 'image/png' }) }],
      },
    });

    await waitFor(() => expect(textarea).toHaveValue('@myagents_files/pasted.txt '));
    expect(screen.queryByText(/当前模型不支持图片/)).not.toBeInTheDocument();
  });

  it('uses the same not-ready warning for a native image path fallback', async () => {
    await i18n.changeLanguage('zh-CN');
    const ref = createRef<SimpleChatInputHandle>();
    workspaceMocks.service.copyPaths.mockResolvedValueOnce({
      success: true,
      copiedFiles: [{ targetPath: 'myagents_files/screenshot.png' }],
    });
    renderInput({
      ref,
      runtime: 'builtin',
      provider: textOnlyImageFallbackProvider,
      selectedModel: 'mimo-v2.5-pro',
      workspacePath: '/workspace',
      officialTools: OFFICIAL_TOOLS,
      officialToolNeedsConfig: { 'image-understanding': true },
    });

    await act(async () => {
      const processDroppedFilePaths = ref.current?.processDroppedFilePaths;
      if (!processDroppedFilePaths) throw new Error('SimpleChatInput ref was not mounted');
      await processDroppedFilePaths(['/tmp/screenshot.png']);
    });

    expect(screen.getByRole('textbox')).toHaveValue('@myagents_files/screenshot.png ');
    expect(screen.getByText(/图片理解未就绪/)).toBeInTheDocument();
  });

  it('warns on send after an attached image is switched to a text-only model', async () => {
    await i18n.changeLanguage('zh-CN');
    const onSend = vi.fn();
    const provider = {
      ...textOnlyImageFallbackProvider,
      primaryModel: 'mimo-v2.5',
      models: [
        { model: 'mimo-v2.5', modelName: 'MiMo V2.5', inputModalities: ['text', 'image'] },
        ...textOnlyImageFallbackProvider.models,
      ],
    } as Provider;
    const tree = (selectedModel: string) => (
      <ToastProvider>
        <ImagePreviewProvider>
          <SimpleChatInput
            runtime="builtin"
            isLoading={false}
            onSend={onSend}
            provider={provider}
            providerAvailable
            selectedModel={selectedModel}
            officialTools={OFFICIAL_TOOLS}
            officialToolNeedsConfig={{ 'image-understanding': true }}
          />
        </ImagePreviewProvider>
      </ToastProvider>
    );
    const view = render(tree('mimo-v2.5'));

    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: {
        items: [{ kind: 'file', getAsFile: () => new File(['png'], 'clip.png', { type: 'image/png' }) }],
      },
    });
    await screen.findByRole('button', { name: 'clip.png' });

    view.rerender(tree('mimo-v2.5-pro'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '看一下这张图' } });
    fireEvent.click(screen.getByTitle(/发送/));

    expect(onSend).toHaveBeenCalledOnce();
    expect(screen.getByText(/图片理解未就绪/)).toBeInTheDocument();
  });

  it('preserves text typed while a pasted file import is still pending', async () => {
    const user = userEvent.setup();
    const ref = createRef<SimpleChatInputHandle>();
    let resolveImport!: (value: { success: boolean; files: string[] }) => void;
    workspaceMocks.service.importBase64Files.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveImport = resolve;
      }),
    );

    renderInput({ ref, mode: 'launcher', workspacePath: '/workspace' });
    const textarea = screen.getByPlaceholderText('今天，想干点啥？');
    const file = new File(['hello'], 'pasted.txt', { type: 'text/plain' });

    fireEvent.paste(textarea, {
      clipboardData: {
        items: [
          {
            kind: 'file',
            getAsFile: () => file,
          },
        ],
      },
    });

    await waitFor(() => expect(workspaceMocks.service.importBase64Files).toHaveBeenCalled());
    expect(ref.current!.hasPendingImports()).toBe(true);
    await user.type(textarea, 'keep me');

    await act(async () => {
      resolveImport({ success: true, files: ['myagents_files/pasted.txt'] });
    });

    await waitFor(() => {
      expect((textarea as HTMLTextAreaElement).value).toContain('keep me');
      expect((textarea as HTMLTextAreaElement).value).toContain('@myagents_files/pasted.txt');
    });
    expect(ref.current!.hasPendingImports()).toBe(false);
  });

  it('copies dropped filesystem paths as workspace file references through the imperative handle', async () => {
    const ref = createRef<SimpleChatInputHandle>();
    renderInput({ mode: 'launcher', ref, workspacePath: '/workspace' });
    const textarea = screen.getByPlaceholderText('今天，想干点啥？');

    await act(async () => {
      const handle = ref.current;
      if (!handle?.processDroppedFilePaths) throw new Error('SimpleChatInput ref was not mounted');
      await handle.processDroppedFilePaths(['/tmp/report.pdf']);
    });

    await waitFor(() => expect(textarea).toHaveValue('@myagents_files/report.pdf '));
    expect(workspaceMocks.service.copyPaths).toHaveBeenCalledWith({
      sourcePaths: ['/tmp/report.pdf'],
      targetDir: 'myagents_files',
      autoRename: true,
    });
  });

  it('preserves text typed while a dropped path copy is still pending', async () => {
    const user = userEvent.setup();
    const ref = createRef<SimpleChatInputHandle>();
    let resolveCopy!: (value: { success: boolean; copiedFiles: Array<{ targetPath: string }> }) => void;
    workspaceMocks.service.copyPaths.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCopy = resolve;
      }),
    );

    renderInput({ mode: 'launcher', ref, workspacePath: '/workspace' });
    const textarea = screen.getByPlaceholderText('今天，想干点啥？');

    const handle = ref.current;
    if (!handle?.processDroppedFilePaths) throw new Error('SimpleChatInput ref was not mounted');
    const copyPromise = handle.processDroppedFilePaths(['/tmp/report.pdf']);
    await waitFor(() => expect(workspaceMocks.service.copyPaths).toHaveBeenCalled());
    expect(handle.hasPendingImports()).toBe(true);
    await user.type(textarea, 'keep me');

    await act(async () => {
      resolveCopy({ success: true, copiedFiles: [{ targetPath: 'myagents_files/report.pdf' }] });
      await copyPromise;
    });
    expect(handle.hasPendingImports()).toBe(false);

    await waitFor(() => {
      expect((textarea as HTMLTextAreaElement).value).toContain('keep me');
      expect((textarea as HTMLTextAreaElement).value).toContain('@myagents_files/report.pdf');
    });
  });

  it('does not write a completed file import into a different workspace draft', async () => {
    const user = userEvent.setup();
    const ref = createRef<SimpleChatInputHandle>();
    let resolveCopy!: (value: { success: boolean; copiedFiles: Array<{ targetPath: string }> }) => void;
    workspaceMocks.service.copyPaths.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCopy = resolve;
      }),
    );
    const renderComposer = (workspacePath: string) => (
      <ToastProvider>
        <ImagePreviewProvider>
          <SimpleChatInput
            ref={ref}
            runtime="codex"
            mode="launcher"
            isLoading={false}
            onSend={vi.fn()}
            workspacePath={workspacePath}
          />
        </ImagePreviewProvider>
      </ToastProvider>
    );
    const view = render(renderComposer('/workspace-a'));
    const textarea = screen.getByPlaceholderText('今天，想干点啥？');

    const handle = ref.current;
    if (!handle?.processDroppedFilePaths) throw new Error('SimpleChatInput ref was not mounted');
    const copyPromise = handle.processDroppedFilePaths(['/tmp/report.pdf']);
    await waitFor(() => expect(workspaceMocks.service.copyPaths).toHaveBeenCalled());

    view.rerender(renderComposer('/workspace-b'));
    await user.type(textarea, 'workspace B draft');
    await act(async () => {
      resolveCopy({ success: true, copiedFiles: [{ targetPath: 'myagents_files/report.pdf' }] });
      await copyPromise;
    });

    expect(textarea).toHaveValue('workspace B draft');
  });

  it('shows Antigravity reasoning choices only for an identified model and maps legacy IDs onto family rows', async () => {
    const user = userEvent.setup();
    const onReasoningEffortChange = vi.fn();
    const onModelChange = vi.fn();
    const normalizedModels = [
      {
        value: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon',
        defaultReasoningEffort: 'high',
        supportedReasoningEfforts: [
          { reasoningEffort: 'low', description: 'Low' },
          { reasoningEffort: 'medium', description: 'Medium' },
          { reasoningEffort: 'high', description: 'High' },
          { reasoningEffort: 'xhigh', description: 'Extra' },
        ],
      },
      {
        value: 'gpt-oss-120b-medium',
        displayName: 'GPT-OSS 120B (Medium)',
      },
    ];

    // A cold catalog does not say which model the native worker will choose.
    const { unmount } = render(
      <ToastProvider>
        <ImagePreviewProvider>
          <SimpleChatInput
            mode="launcher"
            runtime="antigravity"
            usesExternalRuntimeControls={true}
            runtimeModels={normalizedModels}
            reasoningEffort="default"
            onReasoningEffortChange={onReasoningEffortChange}
            onModelChange={onModelChange}
            isLoading={false}
            onSend={vi.fn()}
          />
        </ImagePreviewProvider>
      </ToastProvider>,
    );

    const modelBtn = screen.getByRole('button', { name: i18n.t('chat:input.modelDefault') });
    await user.click(modelBtn);
    expect(screen.queryByRole('button', { name: /推理强度/ })).toBeNull();
    unmount();

    // 2. Legacy persisted flat ID `gemini-4-neon-medium` maps onto family display name, selection highlight, and offline effort hint.
    const { unmount: unmountLegacyOffline } = render(
      <ToastProvider>
        <ImagePreviewProvider>
          <SimpleChatInput
            mode="chat"
            runtime="antigravity"
            usesExternalRuntimeControls={true}
            runtimeModels={normalizedModels}
            selectedModel="gemini-4-neon-medium"
            reasoningEffort="default"
            onReasoningEffortChange={onReasoningEffortChange}
            onModelChange={onModelChange}
            isLoading={false}
            onSend={vi.fn()}
          />
        </ImagePreviewProvider>
      </ToastProvider>,
    );

    const familyBtn = screen.getByRole('button', { name: 'Gemini 4 Neon' });
    expect(screen.queryByText('gemini-4-neon-medium')).toBeNull();
    await user.click(familyBtn);
    const selectedRow = document.querySelector('[data-selected-model-row]');
    expect(selectedRow?.textContent).toBe('Gemini 4 Neon');
    expect(screen.getByRole('button', { name: /推理强度/ })).toBeTruthy();
    expect(screen.getByText('默认 (medium)')).toBeTruthy();
    unmountLegacyOffline();

    // 3. Once ACP reports live currentReasoningEffort (e.g. after resetting to default), live runtime state wins over legacy suffix.
    const liveModels = [
      {
        ...normalizedModels[0]!,
        isCurrent: true,
        currentReasoningEffort: 'high',
      },
      normalizedModels[1]!,
    ];
    render(
      <ToastProvider>
        <ImagePreviewProvider>
          <SimpleChatInput
            mode="chat"
            runtime="antigravity"
            usesExternalRuntimeControls={true}
            runtimeModels={liveModels}
            selectedModel="gemini-4-neon-medium"
            reasoningEffort="default"
            onReasoningEffortChange={onReasoningEffortChange}
            onModelChange={onModelChange}
            isLoading={false}
            onSend={vi.fn()}
          />
        </ImagePreviewProvider>
      </ToastProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Gemini 4 Neon' }));
    expect(screen.getByText('默认 (high)')).toBeTruthy();
  });
});
