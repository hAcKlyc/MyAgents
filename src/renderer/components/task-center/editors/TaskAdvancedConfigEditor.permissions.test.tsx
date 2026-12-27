import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { TaskAdvancedConfigEditor } from './TaskAdvancedConfigEditor';

const config = { agents: [], mcpEnabledServers: ['myagents-browser'], mcpServers: [{ id: 'playwright-custom', name: 'Custom MCP', type: 'stdio' }] };
const empty: never[] = [];
const deepseek = {
  id: 'deepseek', name: 'DeepSeek', type: 'api', config: { baseUrl: 'http://localhost' },
  models: [{ model: 'model-a', modelName: 'Model A' }], primaryModel: 'model-a',
};
let availableProviders: unknown[] = [];
vi.mock('@/hooks/useConfig', () => ({ useConfig: () => ({ config, projects: empty, providers: availableProviders, apiKeys: {}, providerVerifyStatus: {} }) }));
vi.mock('@/hooks/useAvailableProviders', () => ({ useAvailableProviders: () => availableProviders }));
vi.mock('@/hooks/useBrowserResourceReady', () => ({ useBrowserResourceReady: () => false }));
vi.mock('@/components/Toast', () => ({ useToast: () => ({ error: vi.fn() }) }));
vi.mock('@/api/apiFetch', () => ({ apiFetch: vi.fn().mockImplementation(async () => Response.json({ models: [] })) }));

describe('Task Codex permissions', () => {
  beforeEach(async () => { availableProviders = []; await i18n.changeLanguage('zh-CN'); });

  function renderSource(source: 'managed-provider' | 'system-cli', permissionMode = 'auto-edit') {
    const setPermissionMode = vi.fn();
    render(<TaskAdvancedConfigEditor runtime="codex" runtimeConfig={{ source }} permissionMode={permissionMode}
      setRuntime={vi.fn()} setProviderId={vi.fn()} setModel={vi.fn()} setRuntimeConfig={vi.fn()}
      setPermissionMode={setPermissionMode} setMcpEnabledServers={vi.fn()} />);
    return setPermissionMode;
  }

  it('shows browser availability, preserves custom servers and lets the user correct a saved conflict', async () => {
    const setMcp = vi.fn();
    const editor = (selected: string[]) => <TaskAdvancedConfigEditor runtime="builtin" mcpEnabledServers={selected}
      setRuntime={vi.fn()} setProviderId={vi.fn()} setModel={vi.fn()} setRuntimeConfig={vi.fn()}
      setPermissionMode={vi.fn()} setMcpEnabledServers={setMcp} />;
    const { rerender } = render(editor(['myagents-browser', 'playwright', 'playwright-custom']));
    const trigger = screen.getByRole('button', { name: new RegExp(i18n.t('task:advanced.mcpTools')) });
    expect(screen.getByText(/同时选中了两个浏览器/)).toBeInTheDocument();
    fireEvent.click(trigger);
    const standard = await screen.findByRole('checkbox', { name: /全局未开启/ });
    expect(standard).toBeChecked();
    expect(setMcp).not.toHaveBeenCalled();
    fireEvent.click(standard);
    expect(setMcp).toHaveBeenCalledExactlyOnceWith(['myagents-browser', 'playwright-custom']);
    rerender(editor([]));
    expect(screen.getByRole('checkbox', { name: /全局未开启/ })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: /检查安装/ })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'Custom MCP' })).toBeEnabled();
  });

  function openPermissions() {
    const trigger = screen.getByRole('button', { name: i18n.t('task:advanced.permissionLabel') });
    fireEvent.click(trigger);
    return trigger;
  }

  it.each([
    ['请求批准', 'auto-edit'],
    ['帮我批准', 'full-auto'],
    ['完全访问权限', 'no-restrictions'],
  ])('uses the CLI label %s for the managed task value %s', (label, value) => {
    const setPermissionMode = renderSource('managed-provider', '');
    openPermissions();
    fireEvent.click(screen.getByRole('button', { name: new RegExp('^' + label) }));
    expect(setPermissionMode).toHaveBeenCalledWith(value);
  });

  it('focuses the flat CLI catalogue and returns to its trigger on Escape', async () => {
    renderSource('system-cli');
    const trigger = screen.getByRole('button', { name: '跟随 Agent 当前模型' });
    fireEvent.click(trigger);
    const follow = screen.getByRole('button', { current: true });
    await waitFor(() => expect(follow).toHaveFocus());
    expect(within(follow.parentElement!).queryByRole('button', { expanded: false, name: /Codex/ })).toBeNull();
    fireEvent.keyDown(follow, { key: 'Escape' });
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('reselects the original DSH model and clears its historical model field', async () => {
    availableProviders = [deepseek];
    const setRuntimeConfig = vi.fn();
    const setModel = vi.fn();
    render(<TaskAdvancedConfigEditor runtime="dsh" runtimeConfig={{ model: 'legacy-model' }}
      providerId="deepseek" model="model-a" setRuntime={vi.fn()} setProviderId={vi.fn()} setModel={setModel}
      setRuntimeConfig={setRuntimeConfig} setPermissionMode={vi.fn()} setMcpEnabledServers={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Model A/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Model A', current: true }));
    expect(setModel).toHaveBeenCalledWith('model-a');
    expect(setRuntimeConfig).toHaveBeenCalledWith({});
  });

  it('offers only native presets for the external CLI', () => {
    const setPermissionMode = renderSource('system-cli');
    openPermissions();
    expect(screen.getByRole('button', { name: /^请求批准/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^完全访问权限/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Suggest/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^帮我批准/ }));
    expect(setPermissionMode).toHaveBeenCalledWith('full-auto');
  });

  it.each(['system-cli', 'managed-provider'] as const)('preserves historical read-only tasks for %s', source => {
    renderSource(source, 'suggest');
    const trigger = openPermissions();
    expect(trigger).toHaveTextContent('Suggest');
    expect(trigger).toHaveTextContent('只读');
    expect(trigger).not.toHaveTextContent('最大权限');
    expect(screen.queryByRole('button', { name: /^Suggest/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^请求批准/ })).toBeInTheDocument();
  });
});
