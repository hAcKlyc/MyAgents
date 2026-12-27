import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n";

import { ToastProvider } from "@/components/Toast";
import { DEFAULT_CONFIG, PROXY_DEFAULTS, MANAGED_CODEX_PROVIDER, type AppConfig, type Provider, type Project } from "@/config/types";
import Settings from "./SettingsPage";

const settingsMocks = vi.hoisted(() => ({
  linux: true,
  config: {} as AppConfig,
  spaceAvailable: true,
  updateConfig: vi.fn(),
  atomicModifyConfig: vi.fn(),
  patchProxySettings: vi.fn(),
  refreshConfig: vi.fn(),
  apiPostJson: vi.fn(),
  apiGetJson: vi.fn(),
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
const stableProviders = [visionProvider];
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
  apiGetJson: settingsMocks.apiGetJson,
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
  getPlatformHiddenProviderIds: () => settingsMocks.linux ? ['codex-sub', 'antigravity-sub'] : [],
}));
vi.mock('@/utils/tauriListen', () => ({ listenWithCleanup: vi.fn(async () => {}) }));

describe('Ubuntu settings availability', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    settingsMocks.spaceAvailable = true;
    stableProjects.length = 0;
    settingsMocks.config = { ...DEFAULT_CONFIG, agents: [], showDevTools: true,
      floatingBallDevGate: true, managedCodexProviderDevGate: true,
      proxySettings: { ...PROXY_DEFAULTS, enabled: true, scope: { mode: 'custom', generalRequests: false,
        providerIds: ['codex-sub', 'vision-provider', 'antigravity-sub'] } } };
    settingsMocks.invoke.mockImplementation(async (command) => command === 'cmd_detect_runtimes' ? {
      builtin: { installed: true }, dsh: { installed: true },
      antigravity: { installed: false },
      'claude-code': { installed: false }, codex: { installed: false },
    } : undefined);
    settingsMocks.apiGetJson.mockResolvedValue({ success: true, data: {} });
    settingsMocks.apiPostJson.mockResolvedValue({ success: true, data: { models: [] } });
    await i18n.changeLanguage('en-US');
  });

  it.each([
    {
      current: 'Simplified Chinese',
      choices: ['System', 'Simplified Chinese', 'English'],
      next: 'English',
      patch: { uiLanguage: 'en-US' },
    },
    {
      current: 'System default browser',
      choices: ['Built-in browser', 'System default browser'],
      next: 'Built-in browser',
      patch: { openChatLinksInSystemBrowser: false },
    },
  ])('preserves the General selector for $current across dismissal and selection', async ({ current, choices, next, patch }) => {
    const user = userEvent.setup();
    settingsMocks.config.uiLanguage = 'zh-CN';
    settingsMocks.config.openChatLinksInSystemBrowser = true;
    const { container } = render(<ToastProvider><Settings mode="settings" initialSection="general" isActive /></ToastProvider>);
    const trigger = await screen.findByRole('button', { name: current });
    await user.click(trigger);
    // The options are portaled, separate from the trigger and appearance mode buttons.
    const options = screen.getAllByRole('button').filter(button => !container.contains(button));
    expect(options.map(item => item.textContent)).toEqual(choices);
    expect(options.filter(item => item.querySelector('[data-selected-indicator]')).map(item => item.textContent))
      .toEqual([current]);
    await user.keyboard('{Escape}');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
    expect(settingsMocks.updateConfig).not.toHaveBeenCalled();

    await user.click(trigger);
    await user.click(screen.getByRole('button', { name: next }));
    expect(settingsMocks.updateConfig).toHaveBeenCalledExactlyOnceWith(patch);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
  });

  it('orders reading and startup controls, hiding the browser override when it has no effect', async () => {
    settingsMocks.config.openChatLinksInSystemBrowser = false;
    const view = () => <ToastProvider><Settings mode="settings" initialSection="general" isActive /></ToastProvider>;
    const { rerender } = render(view());
    const labels = Array.from(document.querySelectorAll('.settings-label'), node => node.textContent);
    expect(labels.slice(3, 9)).toEqual([
      'Reading size', 'Open web links in', 'Launch at login', 'Default workspace',
      'Minimize to tray', 'Always prevent sleep',
    ]);
    expect(screen.getByText('Ctrl-click to open in the system browser.')).toBeInTheDocument();
    settingsMocks.config = { ...settingsMocks.config, openChatLinksInSystemBrowser: true };
    rerender(view());
    expect(screen.queryByText('Ctrl-click to open in the system browser.')).not.toBeInTheDocument();
  });

  it('keeps the tray explanation and saves ordinary switches without success toasts', async () => {
    const user = userEvent.setup();
    settingsMocks.config.minimizeToTray = true;
    settingsMocks.config.forceWakeLock = false;
    render(<ToastProvider><Settings mode="settings" initialSection="general" isActive /></ToastProvider>);
    const tray = screen.getByRole('button', { name: 'Minimize to tray' });
    expect(tray).toHaveAccessibleDescription('Keep running in the background when the window closes.');
    await user.click(tray);
    await user.click(screen.getByRole('button', { name: 'Always prevent sleep' }));
    expect(settingsMocks.updateConfig.mock.calls).toEqual([[{ minimizeToTray: false }], [{ forceWakeLock: true }]]);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('reveals only the latest successful log export and clears stale paths on retry', async () => {
    const user = userEvent.setup();
    const path = '/tmp/MyAgents-logs-2026-01-02-2.zip';
    render(<ToastProvider><Settings mode="settings" initialSection="general" isActive /></ToastProvider>);
    const button = await screen.findByRole('button', { name: 'Export logs' });
    settingsMocks.apiGetJson.mockResolvedValueOnce({ success: true, path });
    vi.stubGlobal('__TAURI__', {});
    try {
      await user.click(button);
      expect(settingsMocks.apiGetJson).toHaveBeenCalledWith('/api/logs/export');
      await user.click(await screen.findByRole('button', { name: 'Show in Folder' }));
      expect(settingsMocks.invoke).toHaveBeenCalledWith('cmd_open_path_external', { fullPath: path, workspace: null });
      settingsMocks.apiGetJson.mockRejectedValueOnce(new Error('archive failed'));
      await user.click(button);
      expect(await screen.findByText('Export failed. Please try again.')).toBeInTheDocument();
      expect(screen.queryByText('Show in Folder')).not.toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uses the Agent workspace selector and the same defaultWorkspacePath as Launcher', async () => {
    const user = userEvent.setup();
    const project = (id: string, displayName: string, extra: Partial<Project> = {}): Project => ({
      id, name: id, displayName, path: `/agents/${id}`, lastOpened: '2026-10-02T00:00:00Z',
      providerId: null, permissionMode: null, ...extra,
    });
    stableProjects.push(project('beta', 'Agent Beta'), project('alpha', 'Agent Alpha'),
      project('gamma', 'Agent Gamma', { lastOpened: '2026-10-03T00:00:00Z' }),
      project('hidden', 'Hidden Agent', { hidden: true }),
      project('archived', 'Archived Agent', { archivedAt: '2026-10-01T00:00:00Z' }));
    settingsMocks.config.defaultWorkspacePath = '/agents/alpha';
    render(<ToastProvider><Settings mode="settings" initialSection="general" isActive /></ToastProvider>);
    const trigger = await screen.findByRole('button', { name: 'Agent Alpha' });
    await user.click(trigger);
    expect(screen.getByText('Agent Workspaces')).toBeInTheDocument();
    expect(screen.queryByText('Hidden Agent')).not.toBeInTheDocument();
    expect(screen.queryByText('Archived Agent')).not.toBeInTheDocument();
    const options = screen.getAllByRole('button', { name: /^Agent (Alpha|Beta|Gamma)/ }).filter(item => item !== trigger);
    expect(options).toHaveLength(3);
    expect(options[0]).toHaveAccessibleName(/Agent Alpha/);
    expect(within(options[0]).getByText('Default')).toBeInTheDocument();
    expect(options[1]).toHaveAccessibleName(/Agent Gamma/);
    expect(options[2]).toHaveAccessibleName(/Agent Beta/);
    expect(options.map(item => item.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false']);
    await user.keyboard('{Escape}');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(settingsMocks.updateConfig).not.toHaveBeenCalled();
    await user.click(trigger);
    await user.click(screen.getByRole('button', { name: /Agent Beta/ }));
    expect(settingsMocks.updateConfig).toHaveBeenCalledExactlyOnceWith({
      defaultWorkspacePath: '/agents/beta', defaultWorkspaceProjectId: 'beta',
    });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('redirects a saved desktop-pet route and removes unsupported/update controls without changing config', async () => {
    settingsMocks.linux = true;
    const onCheckForUpdate = vi.fn();
    const onOpenReleaseNotes = vi.fn();
    render(<ToastProvider><Settings mode="settings" initialSection="desktop-pet" isActive
      onOpenReleaseNotes={onOpenReleaseNotes} onCheckForUpdate={onCheckForUpdate} /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(String(i18n.t('about.manualLinuxUpdate', { ns: 'settings' })))).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: String(i18n.t('about.checkUpdates', { ns: 'settings' })) })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: String(i18n.t('sidebar.nav.floatingBall', { ns: 'settings' })) })).not.toBeInTheDocument();
    expect(screen.queryByText(String(i18n.t('about.desktopPetTitle', { ns: 'settings' })))).not.toBeInTheDocument();
    expect(screen.queryByText(String(i18n.t('about.developer.codexProviderTitle', { ns: 'settings' })))).not.toBeInTheDocument();
    const notes = screen.getByRole('button', { name: String(i18n.t('about.releaseNotes', { ns: 'settings' })) });
    fireEvent.click(notes);
    expect(onOpenReleaseNotes).toHaveBeenCalledWith(notes);
    expect(onCheckForUpdate).not.toHaveBeenCalled();
    expect(settingsMocks.config.floatingBallDevGate).toBe(true);
    expect(settingsMocks.config.managedCodexProviderDevGate).toBe(true);
    expect(settingsMocks.patchProxySettings).not.toHaveBeenCalled();
    expect(settingsMocks.invoke.mock.calls.filter(([command]) => String(command).startsWith('cmd_managed_codex'))).toHaveLength(0);
  });

  it('keeps the normal update and desktop-pet controls on supported platforms', async () => {
    settingsMocks.linux = false;
    render(<ToastProvider><Settings mode="settings" initialSection="about" isActive /></ToastProvider>);
    await waitFor(() => expect(screen.getByRole('button', { name: String(i18n.t('about.checkUpdates', { ns: 'settings' })) })).toBeInTheDocument());
    expect(screen.getByRole('button', { name: String(i18n.t('sidebar.nav.floatingBall', { ns: 'settings' })) })).toBeInTheDocument();
    expect(screen.queryByText(String(i18n.t('about.manualLinuxUpdate', { ns: 'settings' })))).not.toBeInTheDocument();
  });

  it.each([true, false])('opens the managed provider deep link when enabled is %s', async enabled => {
    settingsMocks.linux = false;
    stableProviders.push({ ...MANAGED_CODEX_PROVIDER, enabled });
    const scrolled = vi.fn();
    const previousScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrolled });
    vi.stubGlobal('matchMedia', (query: string) => ({ media: query, matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const reached = vi.fn();
    try {
      render(<ToastProvider><Settings mode="settings" initialSection="providers" targetProviderId="codex-sub"
        navigationNonce={1} isActive onSectionChange={reached} /></ToastProvider>);
      await waitFor(() => expect(reached).toHaveBeenCalled());
      if (enabled) {
        expect(scrolled.mock.instances.some(target => (target as unknown as HTMLElement).dataset.providerId === 'codex-sub')).toBe(true);
      } else {
        expect(document.querySelector('[data-provider-order-row="codex-sub"]')).toHaveTextContent(MANAGED_CODEX_PROVIDER.name);
      }
    } finally {
      stableProviders.pop();
      vi.unstubAllGlobals();
      if (previousScroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', previousScroll);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    }
  });

  it('redirects a Developer deep link to About until the gesture unlocks it', async () => {
    settingsMocks.linux = false;
    render(<ToastProvider><Settings mode="settings" initialSection="developer" isActive /></ToastProvider>);

    await waitFor(() => expect(screen.getByRole('heading', { name: 'MyAgents' })).toBeInTheDocument());
    expect(within(screen.getByRole('navigation')).queryByRole('button', { name: String(i18n.t('sidebar.nav.developer', { ns: 'settings' })) })).not.toBeInTheDocument();
    expect(screen.queryByText(String(i18n.t('general.defaultRuntimeTitle', { ns: 'settings' })))).not.toBeInTheDocument();
  });

  it('shows the new workspace runtime only with Developer mode enabled', async () => {
    settingsMocks.linux = false;
    settingsMocks.config.newAgentIntegratedRuntime = 'dsh';
    const { rerender } = render(<ToastProvider><Settings mode="settings" initialSection="about" isActive /></ToastProvider>);

    const navigation = screen.getByRole('navigation');
    const developerLabel = String(i18n.t('sidebar.nav.developer', { ns: 'settings' }));
    const runtimeLabel = String(i18n.t('general.defaultRuntimeTitle', { ns: 'settings' }));
    expect(within(navigation).queryByRole('button', { name: developerLabel })).not.toBeInTheDocument();
    expect(screen.queryByText(runtimeLabel)).not.toBeInTheDocument();

    const wordmark = screen.getByRole('heading', { name: 'MyAgents' });
    for (let i = 0; i < 5; i += 1) fireEvent.click(wordmark);

    const developerTab = within(navigation).getByRole('button', { name: developerLabel });
    expect(screen.queryByText(runtimeLabel)).not.toBeInTheDocument();
    fireEvent.click(developerTab);

    expect(screen.getByText(runtimeLabel)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'MyAgents (DeepSeek Harness)' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('about.developer.devModeTitle', { ns: 'settings' })) }));
    expect(settingsMocks.updateConfig).toHaveBeenCalledExactlyOnceWith({ showDevTools: false });
    settingsMocks.config = { ...settingsMocks.config, showDevTools: false };
    rerender(<ToastProvider><Settings mode="settings" initialSection="about" isActive /></ToastProvider>);
    expect(screen.queryByText(runtimeLabel)).not.toBeInTheDocument();
    expect(settingsMocks.config.newAgentIntegratedRuntime).toBe('dsh');
    fireEvent.click(within(navigation).getByRole('button', { name: String(i18n.t('sidebar.nav.general', { ns: 'settings' })) }));
    expect(screen.queryByText(runtimeLabel)).not.toBeInTheDocument();
    expect(screen.getByText(String(i18n.t('general.agentFeaturesTitle', { ns: 'settings' })))).toBeInTheDocument();
    fireEvent.click(developerTab);
    expect(screen.getByText(String(i18n.t('about.developer.devModeTitle', { ns: 'settings' })))).toBeInTheDocument();
    expect(screen.getByText(String(i18n.t('about.developer.cronTaskTitle', { ns: 'settings' })))).toBeInTheDocument();
    const spaceLabel = String(i18n.t('about.teamSpaceTitle', { ns: 'settings' }));
    const spaceToggle = screen.getByRole('button', { name: spaceLabel });
    expect(spaceToggle).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(spaceToggle);
    expect(settingsMocks.updateConfig).toHaveBeenCalledWith({ teamSpaceDevGate: false });
    fireEvent.click(within(navigation).getByRole('button', { name: String(i18n.t('sidebar.nav.about', { ns: 'settings' })) }));
    expect(screen.queryByText(spaceLabel)).not.toBeInTheDocument();

  });
  it.each([false, true])('keeps the Developer Space switch functional (build available: %s)', async (available) => {
    const { unlockDeveloperSection } = await import('@/utils/developerMode');
    unlockDeveloperSection();
    settingsMocks.spaceAvailable = available;
    settingsMocks.config.teamSpaceDevGate = false;
    render(<ToastProvider><Settings mode="settings" initialSection="developer" isActive /></ToastProvider>);
    const toggle = await screen.findByRole('button', { name: 'Team Space' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    if (available) {
      expect(toggle).toBeEnabled();
      fireEvent.click(toggle);
      expect(settingsMocks.updateConfig).toHaveBeenCalledWith({ teamSpaceDevGate: true });
    } else {
      expect(toggle).toBeDisabled();
      fireEvent.click(toggle);
      expect(settingsMocks.updateConfig).not.toHaveBeenCalled();
    }
  });

  it.each(['zh-CN', 'en-US'])('shows the localized market entry in Capabilities for %s', async (locale) => {
    await i18n.changeLanguage(locale);
    const open = vi.fn();
    render(<ToastProvider><Settings mode="capabilities" initialSection="plugins" onOpenToolMarket={open} isActive /></ToastProvider>);
    const label = String(i18n.t('capabilities.toolMarketOpen', { ns: 'settings' }));
    const button = screen.getByRole('button', { name: label });
    expect(button).toHaveTextContent(String(i18n.t('capabilities.marketTitle', { ns: 'settings' })));
    expect(button.querySelector('img')).toHaveAttribute('src', expect.stringContaining('tool-market-stall.webp'));
    fireEvent.click(button);
    expect(open).toHaveBeenCalledOnce();
  });

  it.each(['build', 'developer'])('hides the market banner when unavailable via %s', (gate) => {
    settingsMocks.spaceAvailable = gate !== 'build';
    settingsMocks.config.teamSpaceDevGate = gate !== 'developer';
    render(<ToastProvider><Settings mode="capabilities" initialSection="plugins" onOpenToolMarket={vi.fn()} isActive /></ToastProvider>);
    expect(document.querySelector('[data-tool-market-entry]')).not.toBeInTheDocument();
  });

  it('keeps the targeted capabilities section when the host consumes navigation', async () => {
    const consumed = vi.fn();
    function NavigationHost() {
      const [pending, setPending] = useState(true);
      return <ToastProvider><Settings mode="capabilities" initialSection={pending ? 'plugins' : undefined}
        navigationNonce={pending ? 1 : undefined} isActive
        onSectionChange={pending ? () => { consumed(); setPending(false); } : undefined} /></ToastProvider>;
    }
    render(<NavigationHost />);
    await waitFor(() => expect(consumed).toHaveBeenCalledOnce());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(screen.getByRole('tab', { name: String(i18n.t('capabilities.plugins', { ns: 'settings' })) }))
      .toHaveAttribute('aria-selected', 'true');
  });

  it.each([undefined, false, true])('writes the AgentNet developer gate through config (stored: %s)', async (enabled) => {
    const { unlockDeveloperSection } = await import('@/utils/developerMode');
    unlockDeveloperSection();
    settingsMocks.config.agentNetworkSelfhostDevGate = enabled;
    render(<ToastProvider><Settings mode="settings" initialSection="developer" isActive /></ToastProvider>);
    const toggle = await screen.findByRole('button', { name: 'AgentNet multiple networks (experimental)' });
    expect(toggle).toHaveAttribute('aria-pressed', String(enabled === true));
    fireEvent.click(toggle);
    expect(settingsMocks.updateConfig).toHaveBeenCalledWith({ agentNetworkSelfhostDevGate: enabled !== true });
  });

});
