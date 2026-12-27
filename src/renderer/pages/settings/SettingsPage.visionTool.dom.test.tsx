import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n";
import { REACT_LOG_EVENT } from "@/utils/frontendLogger";

import { ToastProvider } from "@/components/Toast";
import { DEFAULT_CONFIG, MANAGED_CODEX_PROVIDER, PRESET_PROVIDERS, type AppConfig, type Provider } from "@/config/types";
import { apiGetJson } from "@/api/apiFetch";
import { dismissTopmost } from "@/utils/closeLayer";
import Settings from "./SettingsPage";

const settingsMocks = vi.hoisted(() => ({
  config: {} as AppConfig,
  atomicModifyConfig: vi.fn(),
  refreshConfig: vi.fn(),
  apiPostJson: vi.fn(),
  invoke: vi.fn(),
  saveVerification: vi.fn(),
  track: vi.fn(),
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
const stableProjects: never[] = [];
const stableApiKeys = { "vision-provider": "configured-key" };
const stableVerifyStatus = {};
const configNoop = vi.fn();

vi.mock("@/analytics", async original => ({
  ...await original<typeof import("@/analytics")>(), track: settingsMocks.track,
}));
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

vi.mock("@/hooks/useConfig", () => ({
  useConfig: () => ({
    apiKeys: stableApiKeys,
    saveApiKey: configNoop,
    deleteApiKey: configNoop,
    providerVerifyStatus: stableVerifyStatus,
    saveProviderVerifyStatus: settingsMocks.saveVerification,
    config: settingsMocks.config,
    updateConfig: configNoop,
    patchProxySettings: configNoop,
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
    toggleMcpServerEnabled: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("@/api/apiFetch", () => ({
  apiFetch: vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }),
  apiGetJson: vi.fn().mockResolvedValue({ success: true, data: {} }),
  apiPostJson: settingsMocks.apiPostJson,
}));

vi.mock("@/hooks/useSpaceBuildCapability", () => ({
  useSpaceBuildCapability: () => ({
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

function renderSettings() {
  return render(
    <ToastProvider>
      <Settings mode="capabilities" initialSection="mcp" isActive />
    </ToastProvider>,
  );
}

function getImageToolSwitch(): HTMLElement {
  const imageToolCard = document.getElementById(
    "official-tool-image-understanding",
  );
  const imageToolSwitch =
    imageToolCard?.querySelector<HTMLElement>('[role="switch"]');
  if (!imageToolSwitch) throw new Error("Image Understanding switch missing");
  return imageToolSwitch;
}

describe("Settings image-understanding enable flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settingsMocks.config = {
      ...DEFAULT_CONFIG,
      enabledOfficialToolIds: [],
      officialToolSettings: {},
    };
    settingsMocks.refreshConfig.mockResolvedValue(undefined);
    settingsMocks.apiPostJson.mockImplementation(async (path: string) => {
      if (path === "/api/admin/vision/models") {
        return {
          success: true,
          data: {
            models: [
              {
                providerId: "vision-provider",
                providerName: "Vision Provider",
                model: "vision-model",
                modelName: "Vision Model",
                capabilityConfidence: "declared",
              },
            ],
          },
        };
      }
      return { success: true, data: {} };
    });
  });

  it("distinguishes a global Playwright shutdown from native disconnection", async () => {
    const mcp = await import("@/config/configService");
    vi.mocked(mcp.getAllMcpServers).mockResolvedValueOnce([
      { id: "playwright", name: "Playwright", type: "stdio", isBuiltin: true },
    ]);
    vi.mocked(mcp.getEnabledMcpServerIds).mockResolvedValueOnce(["playwright"]);
    renderSettings();
    const card = (await screen.findByRole("heading", { name: "Playwright" })).parentElement!.parentElement!;
    fireEvent.click(card.querySelector('[role="switch"]')!);
    expect(await screen.findByText(i18n.t("settings:toolbox.toasts.playwrightOff"))).toBeInTheDocument();
    expect(mcp.toggleMcpServerEnabled).toHaveBeenCalledWith("playwright", false, false);
    expect(screen.queryByText(i18n.t("settings:toolbox.toasts.mcpDisabled"))).toBeNull();
  });

  it("ignores retired Team AI and CLI switches in About and Tools", async () => {
    Object.assign(settingsMocks.config, { cliToolRegistryEnabled: true, teamAiPanelEnabled: false });
    const about = render(
      <ToastProvider><Settings mode="settings" initialSection="about" isActive /></ToastProvider>,
    );
    expect(await screen.findByText(i18n.t("settings:about.developerLabel"))).toBeVisible();
    expect(screen.queryByText("实验室")).toBeNull();
    expect(screen.queryByRole("switch", { name: "Team AI 面板" })).toBeNull();
    expect(screen.queryByText(/CLI 工具注册表|about\.cliRegistryTitle/)).toBeNull();
    about.unmount();

    renderSettings();
    expect(getImageToolSwitch()).toBeVisible();
    expect(screen.queryByText(/^(CLI 工具|toolbox\.cliTools\.title)$/)).toBeNull();
    expect(settingsMocks.apiPostJson.mock.calls.some(([path]) => path === "/api/admin/tool/list")).toBe(false);
  });

  it("places Codex and tool dialogs above the shell only while their tab is active", async () => {
    const user = userEvent.setup();
    stableProviders.push(MANAGED_CODEX_PROVIDER);
    settingsMocks.config.managedCodexProviderDevGate = true;
    settingsMocks.config.managedCodexRuntimeInstall = { status: "installed", installedVersion: "0.167.0", usable: true };
    try {
      const settings = (active: boolean) => <ToastProvider><Settings mode="settings" initialSection="providers" isActive={active} /></ToastProvider>;
      const view = render(settings(true));
      await user.click(await screen.findByTitle("Codex 订阅设置"));
      const backdrop = () => screen.getByRole("heading", { name: "Codex 订阅设置" }).closest("[data-overlay-backdrop]");
      expect(backdrop()?.parentElement).toBe(document.body);
      expect(backdrop()).toHaveClass("z-[100]");
      view.rerender(settings(false));
      expect(document.querySelector("[data-overlay-backdrop]")).not.toBeVisible();
      expect(document.querySelector('.fixed.inset-0[class*="backdrop-blur"]')).toBeNull();
      act(() => expect(dismissTopmost()).toBe(false));
      view.rerender(settings(true));
      expect(backdrop()).toBeVisible();
      view.unmount();
    } finally {
      stableProviders.pop();
    }
    renderSettings();
    await user.click(getImageToolSwitch());
    const tools = screen.getByRole("heading", { name: "图片理解设置" }).closest("[data-overlay-backdrop]");
    expect(tools?.parentElement).toBe(document.body);
    expect(tools).toHaveClass("z-[100]");
  });

  it("confirms shared logout for expired Claude, stops checks and detects a fresh CLI login", async () => {
    const user = userEvent.setup();
    stableProviders.push(PRESET_PROVIDERS.find(p => p.id === 'anthropic-sub')!);
    let signedIn = true;
    vi.mocked(apiGetJson).mockImplementation(async path => path === '/api/subscription/status'
      ? { available: signedIn, info: {} }
      : { success: true, data: {} });
    settingsMocks.apiPostJson.mockImplementation(async path => {
      if (path === '/api/subscription/verify') return { success: false, error: 'expired OAuth' };
      if (path === '/api/subscription/logout') {
        signedIn = false;
        return { success: true, cacheCleared: true };
      }
      return { success: true, data: { models: [] } };
    });
    const open = () => render(<ToastProvider><Settings mode="settings" initialSection="providers" isActive /></ToastProvider>);
    const label = (key: string) => i18n.t('settings:providers.subscription.' + key);
    try {
      const view = open();
      expect(await screen.findByText('expired OAuth')).toBeVisible();
      await user.click(screen.getByTitle(label('logoutTitle')));
      const dialog = screen.getByRole('alertdialog');
      expect(dialog).toHaveTextContent('Claude Code');
      expect(dialog).toHaveTextContent('CLI');
      expect(dialog).toHaveTextContent('MCP');
      await user.keyboard('{Enter}');
      await user.click(screen.getByRole('button', { name: i18n.t('common:actions.cancel') }));
      expect(signedIn).toBe(true);
      await user.click(screen.getByTitle(label('logoutTitle')));
      await user.click(screen.getByRole('button', { name: label('confirmLogout') }));
      expect(await screen.findByText(label('notLoggedIn'))).toBeVisible();
      expect(screen.queryByText('expired OAuth')).toBeNull();
      expect(settingsMocks.refreshConfig).toHaveBeenCalled();
      view.unmount();
      vi.mocked(apiGetJson).mockClear();
      const reopened = open();
      await waitFor(() => expect(apiGetJson).toHaveBeenCalledWith('/api/subscription/status'));
      expect(screen.queryByTitle(label('logoutTitle'))).toBeNull();
      expect(screen.getByRole('button', { name: i18n.t('settings:providers.login') })).toBeEnabled();
      expect(settingsMocks.apiPostJson.mock.calls.filter(([path]) => path === '/api/subscription/verify')).toHaveLength(1);
      reopened.unmount();
      signedIn = true;
      open();
      expect(await screen.findByTitle(label('logoutTitle'))).toBeEnabled();
    } finally {
      stableProviders.pop();
      vi.mocked(apiGetJson).mockResolvedValue({ success: true, data: {} });
    }
  });

  it("waits for verification, retains the account on failure, and distinguishes a cache write failure", async () => {
    const user = userEvent.setup();
    stableProviders.push(PRESET_PROVIDERS.find(p => p.id === 'anthropic-sub')!);
    let finish!: (value: unknown) => void;
    let failed = true;
    vi.mocked(apiGetJson).mockResolvedValue({ available: true, info: {} });
    settingsMocks.apiPostJson.mockImplementation(async path => {
      if (path === '/api/subscription/verify') return new Promise(resolve => { finish = resolve; });
      if (path === '/api/subscription/logout') {
        if (failed) throw new Error('unavailable');
        return { success: true, cacheCleared: false };
      }
      return { success: true, data: { models: [] } };
    });
    const label = (key: string) => i18n.t('settings:providers.subscription.' + key);
    try {
      render(<ToastProvider><Settings mode="settings" initialSection="providers" isActive /></ToastProvider>);
      const button = await screen.findByTitle(label('logoutTitle'));
      expect(button).toBeDisabled();
      await act(async () => finish({ success: true }));
      expect(button).toBeEnabled();
      await user.click(button);
      await user.click(screen.getByRole('button', { name: label('confirmLogout') }));
      expect(await screen.findByText(label('logoutFailed'))).toBeVisible();
      expect(button).toBeEnabled();
      failed = false;
      await user.click(button);
      await user.click(screen.getByRole('button', { name: label('confirmLogout') }));
      expect(await screen.findByText(label('logoutCacheFailed'))).toBeVisible();
      expect(screen.queryByTitle(label('logoutTitle'))).toBeNull();
    } finally {
      stableProviders.pop();
      vi.mocked(apiGetJson).mockResolvedValue({ success: true, data: {} });
    }
  });

  it("reports a successful verification once when the local cache write fails", async () => {
    settingsMocks.invoke.mockImplementation(async command => command === 'cmd_probe_provider_network' ? { ok: true } : undefined);
    settingsMocks.saveVerification.mockRejectedValueOnce(new Error('disk full'));
    render(<ToastProvider><Settings mode="settings" initialSection="providers" isActive /></ToastProvider>);
    await userEvent.setup().click(await screen.findByTitle(i18n.t('settings:providers.reverify')));
    expect(await screen.findByText(i18n.t('settings:general.saveFailedRetry'))).toBeVisible();
    expect(settingsMocks.saveVerification).toHaveBeenCalledExactlyOnceWith('vision-provider', 'valid');
    expect(settingsMocks.track.mock.calls.filter(([name]) => name === 'provider_verify_result'))
      .toEqual([['provider_verify_result', expect.objectContaining({ ok: true })]]);
  });

  it("keeps a real provider model panel stable when Settings receives request logs (#582)", async () => {
    await i18n.changeLanguage('en-US');
    let resolveModels!: (value: unknown) => void;
    settingsMocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_fetch_provider_models') {
        return new Promise(resolve => { resolveModels = resolve; });
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<ToastProvider><Settings mode="settings" initialSection="providers" isActive /></ToastProvider>);
    await user.click(screen.getByTitle('Manage'));
    await user.click(screen.getByRole('button', { name: 'Manage models' }));
    const calls = () => settingsMocks.invoke.mock.calls.filter(([command]) => command === 'cmd_fetch_provider_models');
    expect(calls()).toHaveLength(1);
    for (let index = 0; index < 5; index++) {
      act(() => window.dispatchEvent(new CustomEvent(REACT_LOG_EVENT, { detail: {
        source: 'rust', level: 'info', message: '[model-discovery] Fetching models', timestamp: '2026-09-11 12:00:00',
      } })));
    }
    expect(calls()).toHaveLength(1);
    await act(async () => resolveModels({ data: [{ id: 'settings-discovered-model' }] }));
    expect(screen.getByText('settings-discovered-model')).toBeInTheDocument();
    expect(calls()).toHaveLength(1);
  });

  it("keeps identical vision models distinct and cancels a capability-unconfirmed draft", async () => {
    const user = userEvent.setup();
    settingsMocks.apiPostJson.mockResolvedValue({ success: true, data: { models: [
      { providerId: 'a', providerName: 'First Vision', model: 'shared', modelName: 'Shared', capabilityConfidence: 'declared' },
      { providerId: 'b', providerName: 'Second Vision', model: 'shared', modelName: 'Shared', capabilityConfidence: 'unknown' },
    ] } });
    renderSettings();
    await user.click(getImageToolSwitch());
    await user.click(await screen.findByRole('button', { name: 'First Vision / Shared' }));
    await user.click(screen.getByRole('button', { name: 'Second Vision' }));
    await user.click(screen.getByRole('button', { name: /Shared.*待确认/ }));
    expect(screen.getByRole('button', { name: /Second Vision.*Shared.*待确认/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '取消' }));
    expect(settingsMocks.atomicModifyConfig).not.toHaveBeenCalled();
    await user.click(getImageToolSwitch());
    expect(await screen.findByRole('button', { name: 'First Vision / Shared' })).toBeInTheDocument();
  });

  it("keeps the switch off on cancel, then locks dismissal until confirmed save enables it", async () => {
    const user = userEvent.setup();
    let releaseMutation!: () => void;
    settingsMocks.atomicModifyConfig.mockImplementationOnce(
      async (modifier: (current: AppConfig) => AppConfig) => {
        await new Promise<void>((resolve) => {
          releaseMutation = () => {
            settingsMocks.config = modifier(settingsMocks.config);
            resolve();
          };
        });
      },
    );
    const view = renderSettings();
    const imageToolSwitch = getImageToolSwitch();

    await user.click(imageToolSwitch);
    expect(
      screen.getByRole("heading", { name: "图片理解设置" }),
    ).toBeInTheDocument();
    expect(imageToolSwitch).not.toBeChecked();
    expect(settingsMocks.atomicModifyConfig).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(
      screen.queryByRole("heading", { name: "图片理解设置" }),
    ).not.toBeInTheDocument();
    expect(imageToolSwitch).not.toBeChecked();
    expect(settingsMocks.atomicModifyConfig).not.toHaveBeenCalled();

    await user.click(imageToolSwitch);
    const closeButton = document.querySelector(".app-icon-close")?.closest("button");
    expect(closeButton).not.toBeNull();
    await user.click(closeButton!);
    expect(
      screen.queryByRole("heading", { name: "图片理解设置" }),
    ).not.toBeInTheDocument();

    await user.click(imageToolSwitch);
    const backdrop = screen
      .getByRole("heading", { name: "图片理解设置" })
      .closest(".fixed.inset-0");
    expect(backdrop).not.toBeNull();
    fireEvent.mouseDown(backdrop!);
    expect(
      screen.queryByRole("heading", { name: "图片理解设置" }),
    ).not.toBeInTheDocument();

    await user.click(imageToolSwitch);
    act(() => expect(dismissTopmost()).toBe(true));
    expect(
      screen.queryByRole("heading", { name: "图片理解设置" }),
    ).not.toBeInTheDocument();

    await user.click(imageToolSwitch);
    const saveButton = await screen.findByRole("button", { name: "保存" });
    await waitFor(() => expect(saveButton).toBeEnabled());
    await user.click(saveButton);

    expect(settingsMocks.atomicModifyConfig).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "取消" })).toBeDisabled();
    fireEvent.mouseDown(
      screen
        .getByRole("heading", { name: "图片理解设置" })
        .closest(".fixed.inset-0")!,
    );
    act(() => expect(dismissTopmost()).toBe(true));
    expect(
      screen.getByRole("heading", { name: "图片理解设置" }),
    ).toBeInTheDocument();

    await act(async () => releaseMutation());
    await waitFor(() => {
      expect(
        screen.queryByRole("heading", { name: "图片理解设置" }),
      ).not.toBeInTheDocument();
    });
    view.rerender(
      <ToastProvider>
        <Settings mode="capabilities" initialSection="mcp" isActive />
      </ToastProvider>,
    );

    expect(
      document
        .getElementById("official-tool-image-understanding")!
        .querySelector('[role="switch"]'),
    ).toBeChecked();
    expect(
      settingsMocks.config.officialToolSettings?.imageUnderstanding,
    ).toEqual({
      providerId: "vision-provider",
      model: "vision-model",
    });
  });

  it("keeps the pending modal open on save failure and then allows cancellation", async () => {
    const user = userEvent.setup();
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    settingsMocks.atomicModifyConfig.mockRejectedValueOnce(
      new Error("config write failed"),
    );
    renderSettings();

    await user.click(getImageToolSwitch());
    const saveButton = await screen.findByRole("button", { name: "保存" });
    await waitFor(() => expect(saveButton).toBeEnabled());
    await user.click(saveButton);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "取消" })).toBeEnabled();
    });
    expect(
      screen.getByRole("heading", { name: "图片理解设置" }),
    ).toBeInTheDocument();
    expect(settingsMocks.config.enabledOfficialToolIds).toEqual([]);

    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(
      screen.queryByRole("heading", { name: "图片理解设置" }),
    ).not.toBeInTheDocument();
    expect(errorLog).toHaveBeenCalledWith(
      "[Settings] Failed to save vision tool settings:",
      expect.any(Error),
    );
    errorLog.mockRestore();
  });
});
