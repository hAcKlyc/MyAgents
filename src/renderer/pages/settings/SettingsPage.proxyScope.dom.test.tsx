import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n";

import { ToastProvider } from "@/components/Toast";
import { DEFAULT_CONFIG, PROXY_DEFAULTS, type AppConfig, type Provider, type Project } from "@/config/types";
import Settings from "./SettingsPage";

const settingsMocks = vi.hoisted(() => ({
  linux: false,
  config: {} as AppConfig,
  spaceAvailable: true,
  updateConfig: vi.fn(),
  atomicModifyConfig: vi.fn(),
  patchProxySettings: vi.fn(),
  refreshConfig: vi.fn(),
  apiPostJson: vi.fn(),
  invoke: vi.fn(),
}));

const visionProvider = {
  id: "vision-provider",
  name: "Vision Provider",
  vendor: "Test",
  cloudProvider: "模型官方",
  type: "api",
  primaryModel: "vision-model",
  isBuiltin: false,
  config: { baseUrl: "https://example.invalid" },
  models: [
    {
      model: "vision-model",
      modelName: "Vision Model",
      modelSeries: "test",
      inputModalities: ["text", "image"],
    },
  ],
} as Provider;
const stableProviders = [visionProvider,
  { ...visionProvider, id: 'codex-sub', name: 'Codex' },
];
const stableProjects: Project[] = [];
const stableApiKeys = { "vision-provider": "configured-key" };
const stableVerifyStatus = {};
const configNoop = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({ invoke: settingsMocks.invoke }));
vi.mock("@/components/MonacoEditor", () => ({ default: () => null }));
vi.mock("@/components/SettingsHelperInbox", () => ({ default: () => null }));
vi.mock("@/components/UnifiedLogsPanel", () => ({
  UnifiedLogsPanel: () => null,
}));
vi.mock("@/components/WorkspaceConfigPanel", () => ({ default: () => null }));
vi.mock("@/components/GlobalPluginsPanel", () => ({ default: () => null }));
vi.mock("@/components/dev/CronTaskDebugPanel", () => ({ default: () => null }));
vi.mock("@/components/ImSettings", () => ({ BotPlatformRegistry: () => null }));
vi.mock("@/utils/debug", async () => {
  const actual = await vi.importActual<typeof import("@/utils/debug")>("@/utils/debug");
  return {
    ...actual,
    getBuildVersions: () => ({ claudeAgentSdk: "test", node: "test", tauri: "test" }),
  };
});

vi.mock("@/hooks/useConfig", () => ({
  useConfig: () => ({
    apiKeys: stableApiKeys,
    saveApiKey: configNoop,
    deleteApiKey: configNoop,
    providerVerifyStatus: stableVerifyStatus,
    saveProviderVerifyStatus: configNoop,
    config: settingsMocks.config,
    updateConfig: settingsMocks.updateConfig,
    patchProxySettings: settingsMocks.patchProxySettings,
    providers: stableProviders,
    projects: stableProjects,
    addProject: configNoop,
    updateProject: configNoop,
    addCustomProvider: configNoop,
    updateCustomProvider: configNoop,
    deleteCustomProvider: configNoop,
    refreshProviders: configNoop,
    savePresetCustomModels: configNoop,
    removePresetCustomModel: configNoop,
    savePrimaryModel: configNoop,
    saveProviderModelAliases: configNoop,
    refreshConfig: settingsMocks.refreshConfig,
    managedCodexRuntimeUpdateInFlight: false,
    requestManagedCodexRuntimeUpdate: configNoop,
  }),
}));

vi.mock("@/config/configService", async () => {
  const actual = await vi.importActual<typeof import("@/config/configService")>(
    "@/config/configService",
  );
  return {
    ...actual,
    atomicModifyConfig: settingsMocks.atomicModifyConfig,
    getAllMcpServers: vi.fn().mockResolvedValue([]),
    getEnabledMcpServerIds: vi.fn().mockResolvedValue([]),
  };
});

vi.mock("@/api/apiFetch", () => ({
  apiFetch: vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }),
  apiGetJson: vi.fn().mockResolvedValue({ success: true, data: {} }),
  apiPostJson: settingsMocks.apiPostJson,
}));

vi.mock("@/hooks/useSpaceBuildCapability", () => ({
  useSpaceBuildCapability: () => ({
    available: settingsMocks.spaceAvailable,
    isLoading: false,
    activeEnvironment: "production",
    environments: ["production"],
  }),
}));

vi.mock("@/hooks/useAutostart", () => ({
  useAutostart: () => ({
    isEnabled: false,
    isLoading: false,
    setAutostart: vi.fn(),
  }),
}));

vi.mock("@/hooks/useHelperAgentModelDefaults", () => ({
  useHelperAgentModelDefaults: () => ({}),
}));

vi.mock("@/theme", async () => {
  const actual = await vi.importActual<typeof import("@/theme")>("@/theme");
  return { ...actual, useResolvedTheme: () => ({ id: "warm-paper" }) };
});

vi.mock("@/api/recording", () => ({
  speechModelPackInstall: vi.fn(),
  speechModelPackRemove: vi.fn(),
  speechModelPackStatus: vi.fn().mockResolvedValue(null),
}));


vi.mock('@/utils/desktopPlatform', () => ({
  isLinuxDesktop: () => settingsMocks.linux,
  getPlatformHiddenProviderIds: () => settingsMocks.linux ? ['codex-sub', 'antigravity-sub'] : ['antigravity-sub'],
}));
vi.mock('@/utils/tauriListen', () => ({ listenWithCleanup: vi.fn() }));

describe('proxy scope remains user configuration', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    settingsMocks.config = { ...DEFAULT_CONFIG, agents: [],
      proxySettings: { ...PROXY_DEFAULTS, enabled: true, scope: {
        mode: 'custom', generalRequests: true,
        providerIds: ['codex-sub', 'vision-provider', 'antigravity-sub', 'temporarily-unloaded'],
      } },
    };
    settingsMocks.apiPostJson.mockResolvedValue({ success: true, data: { models: [] } });
    settingsMocks.invoke.mockImplementation(async (command) => {
      if (command === 'cmd_detect_runtimes') return {
        builtin: { installed: true }, dsh: { installed: true },
        antigravity: { installed: false },
        'claude-code': { installed: false }, codex: { installed: false },
      };
      return undefined;
    });
    await i18n.changeLanguage('en-US');
  });

  it.each(['settings', 'capabilities'] as const)(
    '%s preserves saved scopes without contacting retired services',
    async (mode) => {
      const view = render(<ToastProvider><Settings mode={mode} initialSection={mode === 'settings' ? 'about' : 'mcp'} isActive={false} /></ToastProvider>);
      expect(settingsMocks.patchProxySettings).not.toHaveBeenCalled();
      await act(async () => { await Promise.resolve(); });
      expect(settingsMocks.invoke.mock.calls.some(([command]) => String(command).includes('cliproxy'))).toBe(false);
      view.rerender(<ToastProvider><Settings mode={mode} initialSection={mode === 'settings' ? 'about' : 'mcp'} isActive /></ToastProvider>);
      expect(settingsMocks.patchProxySettings).not.toHaveBeenCalled();
    },
  );

  it('does not rewrite a legacy provider-only scope as all while its provider is hidden', async () => {
    settingsMocks.config.proxySettings!.scope = { mode: 'custom', providerIds: ['antigravity-sub'] };
    render(<ToastProvider><Settings mode="settings" initialSection="about" isActive /></ToastProvider>);
    await act(async () => { await Promise.resolve(); });
    expect(settingsMocks.patchProxySettings).not.toHaveBeenCalled();
  });

  it('keeps protocol order and updates only the selected protocol after Escape', async () => {
    settingsMocks.config.proxySettings!.protocol = 'https';
    render(<ToastProvider><Settings mode="settings" initialSection="proxy" isActive /></ToastProvider>);
    const trigger = screen.getByRole('button', { name: 'HTTPS' });
    fireEvent.click(trigger);
    const options = screen.getAllByRole('button', { name: /^(HTTP|HTTPS|SOCKS5)$/ })
      .filter(button => button !== trigger);
    expect(options.map(button => button.textContent)).toEqual(['HTTP', 'HTTPS', 'SOCKS5']);
    expect(options[1].querySelector('[data-selected-indicator]')).not.toBeNull();

    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(trigger).toHaveFocus();
    expect(screen.queryByRole('button', { name: 'SOCKS5' })).toBeNull();
    expect(settingsMocks.patchProxySettings).not.toHaveBeenCalled();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'SOCKS5' }));
    await waitFor(() => expect(settingsMocks.patchProxySettings).toHaveBeenCalledWith({ protocol: 'socks5' }));
    expect(trigger).toHaveFocus();
  });

  it('uses the configured catalog for the dialog and saves a custom selection without dropping unseen IDs', async () => {
    settingsMocks.invoke.mockImplementation(() => new Promise(() => {}));
    settingsMocks.config.proxySettings!.scope = { mode: 'custom', generalRequests: false,
      providerIds: ['antigravity-sub', 'codex-sub', 'temporarily-unloaded'] };
    render(<ToastProvider><Settings mode="settings" initialSection="proxy" isActive /></ToastProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
    expect(screen.queryByRole('checkbox', { name: /antigravity-sub/ })).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: /Vision Provider/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /General network requests/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(settingsMocks.patchProxySettings).toHaveBeenCalledWith({ scope: {
      mode: 'custom', generalRequests: true,
      providerIds: ['antigravity-sub', 'codex-sub', 'temporarily-unloaded', 'vision-provider'], runtimeIds: [],
    } }, ['vision-provider', 'codex-sub']));
  });
  it('keeps an unchanged All scope and honors explicit provider deselection', async () => {
    settingsMocks.config.proxySettings!.scope = { mode: 'all' };
    render(<ToastProvider><Settings mode="settings" initialSection="proxy" isActive /></ToastProvider>);
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(settingsMocks.patchProxySettings).toHaveBeenCalledWith({ scope: { mode: 'all' } },
      ['vision-provider', 'codex-sub']);
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /codex-sub/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(settingsMocks.patchProxySettings).toHaveBeenCalledWith({ scope: {
      mode: 'custom', generalRequests: true, providerIds: ['vision-provider'], runtimeIds: ['claude-code', 'codex', 'antigravity'],
    } }, ['vision-provider', 'codex-sub']);
  });

});
