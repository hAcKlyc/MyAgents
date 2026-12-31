import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Project, Provider } from '@/config/types';
import type { AgentConfig } from '@/../shared/types/agent';
import type { RuntimeModelInfo } from '@/../shared/types/runtime';
import WorkspaceBasicsSection from './WorkspaceBasicsSection';

const mocks = vi.hoisted(() => ({
  patch: vi.fn(),
  patchAgent: vi.fn(),
  refresh: vi.fn(),
  managedCodexRuntimeModels: [] as RuntimeModelInfo[],
  providers: [{
    id: 'test-provider', name: 'Test Provider', vendor: 'Test', cloudProvider: 'Test',
    type: 'api', apiProtocol: 'openai', primaryModel: 'test-model', isBuiltin: false, config: {},
    models: [{ model: 'test-model', modelName: 'Test Model', modelSeries: 'test' }],
  }] satisfies Provider[],
}));

vi.mock('@/hooks/useConfig', () => ({ useConfig: () => ({
  config: { mcpEnabledServers: ['test-tool', 'playwright'], mcpServers: [{ id: 'test-tool', name: 'Test Tool', type: 'stdio', isBuiltin: false }] },
  providers: mocks.providers,
  apiKeys: { 'test-provider': 'test-only-placeholder' },
  providerVerifyStatus: {},
  managedCodexRuntimeModels: mocks.managedCodexRuntimeModels,
  patchProject: vi.fn(),
  refreshConfig: mocks.refresh,
}) }));
vi.mock('@/config/services/agentConfigService', () => ({
  patchAgentConfig: mocks.patchAgent, patchAgentProjectConfig: mocks.patch,
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => ({
  builtin: { installed: true },
  codex: { installed: true },
  antigravity: { installed: true },
}) }));
vi.mock('@/hooks/useBrowserResourceReady', () => ({ useBrowserResourceReady: () => true }));
vi.mock('@/components/Toast', () => ({ useToast: () => ({ success: vi.fn(), info: vi.fn(), warning: vi.fn() }) }));

const project: Project = {
  id: 'test-project', name: 'Test Workspace', path: '/test-workspace',
  providerId: 'test-provider', permissionMode: 'plan',
};
const agent: AgentConfig = {
  id: 'test-agent', name: 'Test Agent', enabled: true, channels: [],
  providerId: 'test-provider', model: 'test-model', permissionMode: 'plan',
  runtimePreference: { family: 'integrated', id: 'claude-agent-sdk' },
};

const managedAgent: AgentConfig = {
  ...agent,
  runtime: 'codex',
  runtimePreference: { family: 'managed-provider', id: 'managed-codex' },
  runtimeConfig: { source: 'managed-provider', permissionMode: 'auto-edit', reasoningEffort: 'high' },
};

describe('Workspace basics menus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.managedCodexRuntimeModels = [];
    // jsdom has no layout. Supply a viewport and distinct row positions while
    // exercising the real shared Popover and Floating UI positioning code.
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1024);
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(768);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const name = this.textContent;
      const top = this.tagName === 'BUTTON'
        ? name === 'Test Provider / Test Model' ? 100 : name === '默认' ? 200 : name === '未启用工具' ? 300 : 0
        : 0;
      return new DOMRect(this.tagName === 'BUTTON' ? 200 : 0, top, 320, this.tagName === 'BUTTON' ? 32 : 140);
    });
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(320);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.tagName === 'BUTTON' ? 32 : 140;
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it('saves max on a custom DSH gateway as the workspace default', async () => {
    const user = userEvent.setup();
    render(<WorkspaceBasicsSection project={project} agent={{
      ...agent, runtimePreference: { family: 'integrated', id: 'dsh' },
    }} />);
    await user.click(await screen.findByRole('button', { name: '默认' }));
    await user.click(await screen.findByRole('button', { name: 'max' }));
    await waitFor(() => expect(mocks.patchAgent).toHaveBeenCalledWith(agent.id, { reasoningEffort: 'max' }));
  });

  it.each([
    { family: 'integrated', id: 'claude-agent-sdk' },
    { family: 'integrated', id: 'dsh' },
    { family: 'managed-provider', id: 'managed-codex' },
  ] as const)('orders model, reasoning effort, permissions and tools for $id', async runtimePreference => {
    render(<WorkspaceBasicsSection project={project} agent={{ ...agent, runtimePreference }} />);
    expect(screen.queryByText('网络代理')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '运行环境说明' })).not.toBeInTheDocument();
    const labels = ['模型', '推理强度', '权限', '工具'];
    const rows = await Promise.all(labels.map(async label =>
      (await screen.findByText(label)).parentElement,
    ));
    for (let i = 1; i < rows.length; i++) {
      expect(rows[i - 1]?.nextElementSibling).toBe(rows[i]);
    }
  });

  it.each(['codex', 'antigravity'] as const)('shows model, effort, permissions and editable MCP for system %s', async runtime => {
    const user = userEvent.setup();
    render(<WorkspaceBasicsSection project={project} agent={{
      ...agent, runtime, runtimePreference: { family: 'external', id: runtime },
    }} />);
    for (const label of ['模型', '推理强度', '权限', '工具']) {
      expect(await screen.findByText(label)).toBeVisible();
    }
    await user.click(screen.getByRole('button', { name: '未启用工具' }));
    await user.click(await screen.findByRole('checkbox', { name: 'Test Tool' }));
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledWith(agent.id,
      { mcpEnabledServers: ['test-tool'] }, project.id, { mcpEnabledServers: ['test-tool'] }));
  });

  it.each([
    ['Test Provider / Test Model', 'Test Model', 136],
    ['默认', 'high', 236],
    ['未启用工具', 'Test Tool', 336],
  ] as const)('opens %s below its own row and keeps the trigger usable', async (triggerName, optionName, top) => {
    const user = userEvent.setup();
    const { container } = render(<WorkspaceBasicsSection project={project} agent={agent} />);
    const trigger = screen.getByRole('button', { name: triggerName });
    await user.click(trigger);
    const option = await screen.findByText(optionName, { exact: true });
    const popup = option.closest('[data-floating-ui-portal]')?.firstElementChild;

    expect(popup).toBeTruthy();
    expect(container).not.toContainElement(option);
    await waitFor(() => expect(popup).toHaveStyle({ transform: `translate(200px, ${top}px)` }));
    expect(trigger).toHaveAttribute('aria-expanded', 'true');

    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(optionName, { exact: true })).not.toBeInTheDocument();

    await user.click(trigger);
    await user.keyboard('{Escape}');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('writes the chosen workspace model through the Agent settings owner', async () => {
    const user = userEvent.setup();
    render(<WorkspaceBasicsSection project={project} agent={agent} />);
    await user.click(screen.getByRole('button', { name: 'Test Provider / Test Model' }));
    expect(mocks.patch).not.toHaveBeenCalled();
    await user.click(await screen.findByRole('button', { name: 'Test Model' }));
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledWith('test-agent',
      { providerId: 'test-provider', model: 'test-model' }, 'test-project', expect.anything()));
  });

  it('saves managed speed independently of model and effort', async () => {
    const user = userEvent.setup();
    mocks.managedCodexRuntimeModels = [{
      value: 'native', displayName: 'Native', isDefault: true,
      serviceTiers: [{ id: 'priority', name: 'Fast', description: '1.5x speed' }],
    }];
    render(<WorkspaceBasicsSection project={project} agent={managedAgent} />);
    await user.click(screen.getByRole('button', { name: '标准' }));
    await user.click(await screen.findByRole('button', { name: /高速.*消耗更多额度/ }));
    await waitFor(() => expect(mocks.patchAgent).toHaveBeenCalledWith(managedAgent.id, {
      runtimeConfigPatch: { preference: managedAgent.runtimePreference, fields: { codexServiceTier: 'priority' } },
    }));
  });

  it('shows only the effort labels and preserves native selection and saving', async () => {
    const user = userEvent.setup();
    mocks.managedCodexRuntimeModels = [{
      value: 'native', displayName: 'Native', isDefault: true,
      supportedReasoningEfforts: [
        { reasoningEffort: 'low', description: 'Short reasoning' },
        { reasoningEffort: 'high', description: 'Long reasoning' },
      ],
    }];
    render(<WorkspaceBasicsSection project={project} agent={managedAgent} />);
    await user.click(screen.getByRole('button', { name: 'high' }));
    expect(await screen.findByRole('button', { name: 'high', pressed: true })).toBeVisible();
    expect(screen.getByRole('button', { name: '默认', pressed: false })).toBeVisible();
    expect(screen.queryByText(/Short reasoning|Long reasoning|需服务商支持/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'low', pressed: false }));
    await waitFor(() => expect(mocks.patchAgent).toHaveBeenCalledWith(managedAgent.id, {
      runtimeConfigPatch: { preference: managedAgent.runtimePreference, fields: { reasoningEffort: 'low' } },
    }));
  });

  it('shows the native Codex default and saves a selected model with compatible effort', async () => {
    const user = userEvent.setup();
    mocks.managedCodexRuntimeModels = [
      { value: 'codex-other', displayName: 'Other Codex', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
      { value: 'codex-default', displayName: 'Native Codex', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
    ];
    const { rerender } = render(<WorkspaceBasicsSection project={project} agent={managedAgent} />);
    await user.click(screen.getByRole('button', { name: '默认模型（Native Codex）' }));
    expect(mocks.patchAgent).not.toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: '默认模型（Native Codex）', pressed: true })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Other Codex' }));
    await waitFor(() => expect(mocks.patchAgent).toHaveBeenCalledWith(managedAgent.id, {
      runtimeConfigPatch: { preference: managedAgent.runtimePreference, fields: { model: 'codex-other' }, modelCatalog: mocks.managedCodexRuntimeModels },
    }));
    rerender(<WorkspaceBasicsSection project={project} agent={{
      ...managedAgent, runtimeConfig: { ...managedAgent.runtimeConfig, model: 'codex-other' },
    }} />);
    await user.click(screen.getByRole('button', { name: 'Other Codex' }));
    await user.click(await screen.findByRole('button', { name: '默认模型（Native Codex）', pressed: false }));
    await waitFor(() => expect(mocks.patchAgent).toHaveBeenLastCalledWith(managedAgent.id, {
      runtimeConfigPatch: { preference: managedAgent.runtimePreference, fields: { model: undefined }, modelCatalog: mocks.managedCodexRuntimeModels },
    }));
  });

  it('keeps a globally disabled browser removable without silently editing either default', async () => {
    const user = userEvent.setup();
    render(<WorkspaceBasicsSection project={project} agent={{
      ...agent, mcpEnabledServers: ['playwright', 'myagents-browser', 'test-tool'],
    }} />);
    await user.click(screen.getByRole('button', { name: '浏览器选择冲突' }));
    expect(await screen.findByText(/同时选中了两个浏览器/)).toBeInTheDocument();
    expect(mocks.patch).not.toHaveBeenCalled();
    const disabled = screen.getByRole('checkbox', { name: /全局未开启/ });
    expect(disabled).toBeChecked();
    await user.click(disabled);
    const patch = { mcpEnabledServers: ['playwright', 'test-tool'] };
    expect(mocks.patch).toHaveBeenCalledExactlyOnceWith(agent.id, patch, project.id, patch);
  });

  it('uses the managed Agent tool selection when the old Project mirror still has tools', async () => {
    const user = userEvent.setup();
    render(<WorkspaceBasicsSection project={{ ...project, mcpEnabledServers: ['test-tool'] }}
      agent={managedAgent} />);
    await user.click(screen.getByRole('button', { name: '未启用工具' }));
    const tool = await screen.findByRole('checkbox', { name: 'Test Tool' });
    expect(tool).not.toBeChecked();
    await user.click(tool);
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledWith(managedAgent.id,
      { mcpEnabledServers: ['test-tool'] }, project.id, { mcpEnabledServers: ['test-tool'] }));
  });

  it.each(['codex', 'antigravity', 'claude-code'] as const)('keeps the local %s notice behind runtime help', async runtime => {
    const user = userEvent.setup();
    render(<WorkspaceBasicsSection project={project} agent={{
      ...agent, runtime, runtimePreference: { family: 'external', id: runtime },
    }} />);
    const help = screen.getByRole('button', { name: '运行环境说明' });
    const notice = /使用本机 (Codex|Antigravity CLI|Claude Code)/;
    expect(screen.queryByText(notice)).not.toBeInTheDocument();
    expect(screen.queryByText('不影响已有对话')).not.toBeInTheDocument();
    await user.click(help);
    expect(await screen.findByText(notice)).toBeVisible();
    await user.click(screen.getByRole('button', { name: '网络代理 跟随 MyAgents 设置' }));
    expect(screen.queryByText(notice)).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: '跟随 MyAgents 设置', pressed: true })).toBeVisible();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('button', { name: '跟随本机终端' })).not.toBeInTheDocument();
    expect(mocks.patchAgent).not.toHaveBeenCalled();
  });

  it('saves a changed proxy policy only for system Codex and closes the menu', async () => {
    const user = userEvent.setup();
    mocks.patchAgent.mockResolvedValueOnce(undefined);
    const codexAgent: AgentConfig = {
      ...agent, runtime: 'codex', runtimePreference: { family: 'external', id: 'codex' },
      runtimeConfig: { source: 'system-cli', envPolicy: { proxy: 'terminal' } },
    };
    const { rerender } = render(<WorkspaceBasicsSection project={project} agent={codexAgent} />);
    const trigger = screen.getByRole('button', { name: '网络代理 跟随本机终端' });
    await user.click(trigger);
    await user.click(await screen.findByRole('button', { name: '跟随本机终端', pressed: true }));
    expect(mocks.patchAgent).not.toHaveBeenCalled();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await user.click(trigger);
    await user.click(await screen.findByRole('button', { name: '跟随 MyAgents 设置', pressed: false }));
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
    expect(mocks.patchAgent).toHaveBeenCalledWith(codexAgent.id, {
      runtimeConfigPatch: { preference: codexAgent.runtimePreference, fields: { envPolicy: { proxy: 'myagents' } } },
    });

    const managedAgent: AgentConfig = {
      ...codexAgent, runtimePreference: { family: 'managed-provider', id: 'managed-codex' },
      runtimeConfig: { ...codexAgent.runtimeConfig, source: 'managed-provider' },
    };
    rerender(<WorkspaceBasicsSection project={project} agent={managedAgent} />);
    expect(screen.queryByText('网络代理')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^网络代理/ })).not.toBeInTheDocument();
  });

  it.each(['managed-provider', 'system-cli'] as const)('uses native Codex permissions for %s', async source => {
    const user = userEvent.setup();
    const codexAgent: AgentConfig = {
      ...agent,
      runtime: 'codex',
      runtimePreference: source === 'managed-provider'
        ? { family: 'managed-provider', id: 'managed-codex' }
        : { family: 'external', id: 'codex' },
      runtimeConfig: { source, permissionMode: 'suggest' },
    };
    render(<WorkspaceBasicsSection project={project} agent={codexAgent} />);
    await user.click(screen.getByRole('button', { name: '权限 Suggest' }));
    expect(screen.queryByRole('button', { name: /^Suggest.*只读/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^请求批准.*工作区内自动执行/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^完全访问权限/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^帮我批准/ }));
    await waitFor(() => expect(mocks.patchAgent).toHaveBeenCalledWith(codexAgent.id, {
      runtimeConfigPatch: { preference: codexAgent.runtimePreference, fields: { permissionMode: 'full-auto' } },
    }));
  });

  it('switches between rows and keeps tools open for multiple selections until an outside click', async () => {
    const user = userEvent.setup();
    render(<WorkspaceBasicsSection project={project} agent={agent} />);
    const model = screen.getByRole('button', { name: 'Test Provider / Test Model' });
    const tools = screen.getByRole('button', { name: '未启用工具' });
    await user.click(model);
    await user.click(tools);
    expect(model).toHaveAttribute('aria-expanded', 'false');
    await user.click(await screen.findByRole('checkbox', { name: 'Test Tool' }));
    expect(tools).toHaveAttribute('aria-expanded', 'true');
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledWith(
      'test-agent', { mcpEnabledServers: ['test-tool'] }, 'test-project', { mcpEnabledServers: ['test-tool'] },
    ));
    fireEvent.mouseDown(document.body);
    expect(tools).toHaveAttribute('aria-expanded', 'false');
  });

  it('shows Antigravity location-ineligibility copy and degraded ACP cache banner with reload in model settings', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(
        { error: 'region blocked', errorCode: 'account_ineligible_location' },
        { status: 500 },
      ))
      .mockResolvedValueOnce(Response.json({
        models: [
          { value: 'gemini-4-neon', displayName: 'Gemini 4 Neon', isDefault: true },
          { value: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' },
        ],
        degraded: true,
        warningCode: 'account_ineligible_location',
      }));
    try {
      const agyAgent: AgentConfig = {
        ...agent,
        runtime: 'antigravity',
        runtimePreference: { family: 'external', id: 'antigravity' },
        runtimeConfig: { source: 'system-cli' },
      };
      render(<WorkspaceBasicsSection project={project} agent={agyAgent} />);
      await user.click(screen.getByRole('button', { name: '默认模型' }));

      expect(await screen.findByText(/当前 Google 账号归属地区暂不支持 Antigravity/)).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: '重新加载' }));

      expect(
        await screen.findByText(/实时刷新受限（账号归属地区不支持），当前展示上次可用的模型列表。/),
      ).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Claude Opus 5.5' })).toBeInTheDocument();
      expect(fetchSpy.mock.calls[1]?.[0]).toContain('refresh=1');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
