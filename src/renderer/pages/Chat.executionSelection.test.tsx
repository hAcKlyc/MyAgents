import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  useContext,
  useLayoutEffect,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { UseConfigResult } from "@/hooks/useConfig";
import type { DirectoryPanelProps } from "@/components/DirectoryPanel";
import type SimpleChatInput from "@/components/SimpleChatInput";
import type MessageList from "@/components/MessageList";
import type { SessionMetadata } from "@/api/sessionClient";
import type { TabContextValue } from "@/context/TabContext";
import { AsyncQuestionContext, type AsyncQuestionActions } from "@/context/AsyncQuestionContext";
import type { InitialMessage } from "@/types/tab";
import type { RuntimeSource, RuntimeType } from "../../shared/types/runtime";

const mocks = vi.hoisted(() => ({
  config: {} as UseConfigResult,
  realPicker: false,
  renderPermission: vi.fn(),
  directoryPanel: vi.fn<(props: DirectoryPanelProps) => null>(() => null),
  input: null as ComponentProps<typeof SimpleChatInput> | null,
  messageList: null as ComponentProps<typeof MessageList> | null,
  quote: null as null | ((text: string) => void),
  elaborate: null as null | ((text: string) => void),
  questions: null as AsyncQuestionActions | null,
  publishMetadata: null as TabContextValue["setSessionMeta"] | null,
  send: vi.fn<TabContextValue["sendMessage"]>(async () => true),
  get: vi.fn(),
  getInstalledManagedModels: vi.fn(),
  post: vi.fn<TabContextValue["apiPost"]>(
    async <T,>() => ({ success: true }) as T,
  ),
  patchSession: vi.fn(),
  materialize: vi.fn(),
  patchAgentConfig: vi.fn(async () => undefined),
  patchAgentProjectConfig: vi.fn(async () => undefined),
  patchProject: vi.fn(async () => undefined),
  toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() },
  noop: vi.fn(),
  setAgentError: vi.fn<TabContextValue["setAgentError"]>(),
  capabilities: {
    enabledSkills: [],
    enabledCommands: [],
    globalSkillFolderNames: [],
    loadSkillsAndCommands: vi.fn(),
  },
  cron: {
    confirm: null as null | ((config: { taskKind: "cron" }) => Promise<void>),
    enableCronMode: vi.fn(),
    disableCronMode: vi.fn(),
    startTask: vi.fn(async () => true),
    state: { isEnabled: false, task: null, config: null, isExecuting: false },
  },
  goal: { state: { goal: null, isExecuting: false }, start: vi.fn(async (): Promise<object | null> => ({})) },
  files: { isAvailable: false },
}));

// Keep Chat, its selection/projection helpers and persistence orchestration real.
// Only peripheral UI and external owners are replaced; assertions inspect Chat's
// actual send callback and the picker props wired to its user-action handlers.
vi.mock("@/hooks/useConfig", () => ({ useConfig: () => mocks.config }));
vi.mock("@/api/sessionMaterialize", () => ({ materializePendingSessionConfig: mocks.materialize }));
vi.mock("@/api/sessionClient", () => ({ updateSession: mocks.patchSession }));
vi.mock("@/api/apiFetch", async (original) => {
  const api = await original<typeof import("@/api/apiFetch")>();
  return {
    ...api,
    apiGetJson: (path: string, options?: Parameters<typeof api.apiGetJson>[1]) =>
      path === "/api/runtime/models?type=codex&source=managed-provider"
        ? mocks.getInstalledManagedModels()
        : api.apiGetJson(path, options),
  };
});
vi.mock("@/config/services/agentConfigService", async (original) => ({
  ...(await original<typeof import("@/config/services/agentConfigService")>()),
  patchAgentConfig: mocks.patchAgentConfig,
  patchAgentProjectConfig: mocks.patchAgentProjectConfig,
}));
vi.mock("@/analytics", () => ({ track: vi.fn() }));
vi.mock("@/components/Toast", () => ({ useToast: () => mocks.toast }));
vi.mock("@/context/FileActionContext", () => ({
  FileActionProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string) => command === "cmd_system_codex_version" ? "codex-cli 0.172.0" : ({
    builtin: { installed: true },
    dsh: { installed: true, readiness: "ready" },
    codex: { installed: true },
    antigravity: { installed: true },
    "claude-code": { installed: true },
  })),
}));
vi.mock("@/hooks/useBrowserResourceReady", () => ({
  useBrowserResourceReady: () => false,
}));
vi.mock("@/hooks/useWorkspaceFileService", () => ({
  useWorkspaceFileService: () => mocks.files,
}));
vi.mock("@/hooks/useWorkspaceChangeSignal", () => ({
  useWorkspaceChangeSignal: () => 0,
}));
vi.mock("@/hooks/useProjectCapabilities", () => ({
  useProjectCapabilities: () => mocks.capabilities,
}));
vi.mock("@/hooks/useCronTask", () => ({ useCronTask: vi.fn(() => mocks.cron) }));
vi.mock("@/hooks/useSessionGoal", () => ({ useSessionGoal: () => mocks.goal }));
vi.mock("@/hooks/useSessionCronRestore", () => ({
  useSessionCronRestore: vi.fn(),
}));
vi.mock("@/hooks/useAgentStatuses", () => ({
  useAgentStatuses: () => ({ statuses: {} }),
}));
vi.mock("@/hooks/useTaskCenterData", () => ({
  usePassiveSessionMetadata: () => null,
}));
vi.mock("@/hooks/useTauriFileDrop", () => ({
  useTauriFileDrop: () => ({
    registerZone: mocks.noop,
    unregisterZone: mocks.noop,
  }),
}));
vi.mock("@/hooks/useChatWorkspaceLayout", () => ({
  useChatWorkspaceLayout: () => ({
    ready: true,
    workspacePanelMode: "overlay",
  }),
}));
vi.mock("@/config/configService", async (original) => ({
  ...(await original<typeof import("@/config/configService")>()),
  getAllMcpServers: vi.fn(async () => []),
  getEnabledMcpServerIds: vi.fn(async () => []),
  loadAppConfig: vi.fn(async () => mocks.config.config),
}));

vi.mock("@/config/useConfigData", () => ({ useConfigData: () => mocks.config }));
vi.mock("@/components/SimpleChatInput", async (importOriginal) => {
  const { default: Composer } = await importOriginal<typeof import("@/components/SimpleChatInput")>();
  return {
    default: (props: ComponentProps<typeof SimpleChatInput>) => {
      mocks.input = props;
      mocks.renderPermission(props.permissionMode);
      if (mocks.realPicker) return <ImagePreviewProvider><Composer {...props} /></ImagePreviewProvider>;
      return (
        <div>
          <output data-testid="model">{props.selectedModel}</output>
          <output data-testid="provider">{props.provider?.id}</output>
          <output data-testid="permission">{props.permissionMode}</output>
          <button onClick={() => void props.onSend("follow-up")}>Send</button>
        </div>
      );
    },
  };
});
vi.mock("@/components/DirectoryPanel", () => ({ default: mocks.directoryPanel }));
vi.mock("@/components/MessageList", () => ({
  default: (props: ComponentProps<typeof MessageList>) => {
    mocks.messageList = props;
    return null;
  },
}));
vi.mock("@/components/SessionHistoryDropdown", () => ({ default: () => null }));
vi.mock("@/components/SessionSurfaceTags", () => ({ default: () => null }));
vi.mock("@/components/SessionMenuButton", () => ({ default: () => null }));
vi.mock("@/components/session-tags/UserTagPills", () => ({
  default: () => null,
}));
vi.mock("@/components/agent-status/AgentStatusPanel", () => ({
  default: () => null,
}));
vi.mock("@/components/ContextUsageIndicator", () => ({ default: () => null }));
vi.mock("@/components/ChatBootOverlay", () => ({
  default: ({
    show,
    error,
  }: {
    show?: boolean;
    error?: string | null;
  }) => (
    <div
      data-testid="chat-boot-overlay"
      data-show={String(Boolean(show))}
      data-error={error ?? ""}
    />
  ),
}));
vi.mock("@/components/chat/QueryNavigator", () => ({ default: () => null }));
vi.mock("@/components/ChatSearchPanel", () => ({ default: () => null }));
vi.mock("@/components/search/history", async importOriginal => ({
  ...await importOriginal<typeof import("@/components/search/history")>(),
  verifyQuotes: vi.fn(async () => undefined),
}));
vi.mock("@/components/SelectionCommentMenu", () => ({
  default: function SelectionMenu({ onElaborate, onQuote }: { onElaborate: (text: string) => void; onQuote: (text: string) => void }) {
    mocks.quote = onQuote;
    mocks.elaborate = onElaborate;
    mocks.questions = useContext(AsyncQuestionContext);
    return <span data-testid="selection-listener" />;
  },
}));
vi.mock("@/components/TerminalReasonBanner", () => ({ default: () => null }));
vi.mock("@/components/RuntimeDiagnosticsBanner", () => ({
  default: () => null,
}));
vi.mock("@/components/UnifiedLogsPanel", () => ({
  UnifiedLogsPanel: () => null,
}));
vi.mock("@/components/WorkspaceConfigPanel", () => ({
  default: ({ projectId, onClose }: { projectId?: string; onClose: () => void }) => (
    <div role="dialog">{projectId}<button onClick={onClose}>Close settings</button></div>
  ),
}));
vi.mock("@/components/cron/CronTaskSettingsModal", () => ({
  default: ({ onConfirm }: { onConfirm: typeof mocks.cron.confirm }) => {
    mocks.cron.confirm = onConfirm;
    return null;
  },
  GOAL_SLASH_PRESET: {},
}));
vi.mock("@/components/scheduled-tasks/CronTaskCard", () => ({
  default: () => null,
}));
vi.mock("@/components/CronTaskDetailPanel", () => ({ default: () => null }));

import Chat from "./Chat";
import { ImagePreviewProvider } from "@/context/ImagePreviewContext";
import { TabActiveContext, TabContext } from "@/context/TabContext";
import { i18n } from "@/i18n";
import {
  DEFAULT_CONFIG,
  MANAGED_CODEX_PROVIDER,
  type Provider,
} from "@/config/types";
import { createRuntimeBackedProviderIdentity } from "../../shared/providerExecution";
import { createPendingSessionId } from "../../shared/constants";

const chosenModel = "gpt-6.1-sol";
const laterModel = "gpt-6.1";
const identity = createRuntimeBackedProviderIdentity({
  providerId: "codex-sub",
  model: chosenModel,
});
const managedProvider: Provider = {
  ...MANAGED_CODEX_PROVIDER,
  primaryModel: chosenModel,
  runtimeReady: true,
  models: [chosenModel, laterModel].map((model) => ({
    model,
    modelName: model,
    modelSeries: "gpt",
  })),
};
const apiProvider: Provider = {
  id: "old-api",
  name: "API",
  vendor: "Test",
  cloudProvider: "Test",
  type: "api",
  isBuiltin: false,
  config: { baseUrl: "https://example.invalid" },
  apiProtocol: "openai",
  primaryModel: "mimo-v2.5",
  models: ["mimo-v2.5", "explicit-api-model"].map((model) => ({
    model,
    modelName: model,
    modelSeries: "test",
  })),
};

function ownedMetadata(model = chosenModel): SessionMetadata {
  return {
    id: "session-selection",
    agentDir: "/workspace",
    title: "Selection",
    createdAt: "2026-11-02T00:00:00Z",
    lastActiveAt: "2026-11-02T00:00:00Z",
    runtime: "codex",
    runtimeSource: "managed-provider",
    configSnapshotAt: "2026-11-02T00:00:00Z",
    providerId: "codex-sub",
    providerExecutionIdentity: { ...identity, model },
    model,
    permissionMode: "auto-edit",
  } as SessionMetadata;
}

function Harness({
  runtime = "codex",
  source = "managed-provider",
  metadata = null,
  sessionId = "session-selection",
  pendingProductSessionId,
  connected = true,
  active = true,
  restoring = false,
  restoreMode = "initial",
  restoreError = null,
  transportPaused = false,
  parkingOwned = false,
  wakeFailed = false,
  agentError = null,
  historyMessages,
  queuedMessages,
  cancelQueuedMessage,
  resetSession,
  retryCurrentSessionRestore,
  ...props
}: Partial<ComponentProps<typeof Chat>> & {
  runtime?: RuntimeType | null;
  source?: RuntimeSource | null;
  metadata?: SessionMetadata | null;
  sessionId?: string;
  pendingProductSessionId?: string;
  connected?: boolean;
  active?: boolean;
  restoring?: boolean;
  restoreMode?: "initial" | "live-recovery";
  restoreError?: string | null;
  transportPaused?: boolean;
  parkingOwned?: boolean;
  wakeFailed?: boolean;
  agentError?: TabContextValue["agentError"];
  historyMessages?: TabContextValue["historyMessages"];
  queuedMessages?: TabContextValue["queuedMessages"];
  cancelQueuedMessage?: TabContextValue["cancelQueuedMessage"];
  resetSession?: TabContextValue["resetSession"];
  retryCurrentSessionRestore?: TabContextValue["retryCurrentSessionRestore"];
}) {
  const defaults = useContext(TabContext);
  const [sessionMeta, setSessionMeta] = useState(metadata);
  useLayoutEffect(() => {
    mocks.publishMetadata = setSessionMeta;
  }, [setSessionMeta]);
  return (
    <TabActiveContext.Provider value={active}>
      <TabContext.Provider
        value={{
          ...defaults,
          tabId: "tab-selection",
          agentDir: "/workspace",
          sessionId,
          systemInitInfo: pendingProductSessionId ? { timestamp: '2026-12-19', pendingProductSessionId } : null,
          adoptMigratedSession: vi.fn().mockResolvedValue(true),
          sessionRuntime: runtime,
          sessionRuntimeSource: source,
          sessionMeta,
          setSessionMeta,
          isConnected: connected,
          isSessionLoading: restoring,
          sessionRestoreMode: restoreMode,
          sessionRestoreError: restoreError,
          transportPaused,
          parkingOwned,
          wakeFailed,
          agentError,
          setAgentError: mocks.setAgentError,
          ...(historyMessages ? { historyMessages, messages: historyMessages } : {}),
          ...(queuedMessages ? { queuedMessages } : {}),
          ...(cancelQueuedMessage ? { cancelQueuedMessage } : {}),
          ...(resetSession ? { resetSession } : {}),
          ...(retryCurrentSessionRestore ? { retryCurrentSessionRestore } : {}),
          sendMessage: mocks.send,
          apiGet: mocks.get,
          apiPost: mocks.post as TabContextValue["apiPost"],
        }}
      >
        <Chat
          windowPresentation={{ surfaceAvailable: true, generation: 0 }}
          sidecarConfigDisposition="pending"
          onPrepareNewSession={async () => ({ newSessionId: 'replacement' })}
          onNewSession={async () => true}
          {...props}
        />
      </TabContext.Provider>
    </TabActiveContext.Provider>
  );
}

function launchMessage(): InitialMessage {
  return {
    text: "feedback",
    providerExecutionIdentity: identity,
    runtimeModel: chosenModel,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.input = null;
  mocks.messageList = null;
  mocks.quote = null;
  mocks.elaborate = null;
  mocks.questions = null;
  mocks.realPicker = false;
  mocks.cron.confirm = null;
  Object.assign(mocks.cron.state, { isEnabled: false, config: null });
  mocks.publishMetadata = null;
  mocks.getInstalledManagedModels.mockResolvedValue({ models: [] });
  mocks.config = {
    config: { ...DEFAULT_CONFIG },
    projects: [
      {
        id: "workspace",
        path: "/workspace",
        name: "Workspace",
        providerId: "old-api",
        model: "mimo-v2.5",
      },
    ],
    providers: [apiProvider, managedProvider],
    apiKeys: { "old-api": "test-only" },
    providerVerifyStatus: {
      "codex-sub": { status: "valid", verifiedAt: "2026-11-02T00:00:00Z" },
    },
    patchProject: mocks.patchProject,
    refreshProviderData: vi.fn(async () => undefined),
    refreshProviders: mocks.noop,
    refreshConfig: mocks.noop,
  } as unknown as UseConfigResult;
  mocks.get.mockImplementation(async (path: string) => {
    if (path === "/api/session/config")
      return {
        success: true,
        runtime: "codex",
        runtimeSource: "managed-provider",
        providerExecutionIdentity: identity,
        providerId: "codex-sub",
        model: chosenModel,
        permissionMode: "suggest",
        reasoningEffort: "default",
      };
    return { success: true, models: [], agents: {} };
  });
  mocks.patchSession.mockImplementation(
    async (_id: string, patch: Partial<SessionMetadata>) => ({
      ...ownedMetadata(),
      ...patch,
      configSnapshotAt: "2026-11-02T00:00:01Z",
    }),
  );
});

describe("Chat header", () => {
  it("opens the Team AI workspace with Worker creation available before the first preset", () => {
    const project = mocks.config.projects[0];
    project.purpose = "team-ai";
    project.agentId = "team";
    mocks.config.config.agents = [{
      id: "team", name: "Team", enabled: false, channels: [], permissionMode: "auto",
      teamPrimary: true, primarySessionId: "session-selection",
    }];
    render(<Harness metadata={{ ...ownedMetadata(), projectId: project.id }} />);
    fireEvent.click(screen.getByRole("button", { name: i18n.t("chat:shell.header.expandWorkspace") }));

    expect(mocks.directoryPanel.mock.lastCall?.[0].workerWorkspace).toEqual({
      projectId: project.id, agentId: "team", workers: undefined,
    });
  });

  it("opens settings for the session's workspace from the icon and name button", () => {
    mocks.config.projects[0].displayName = "Mino";
    const metadata = { ...ownedMetadata(), projectId: "workspace" };
    render(<Harness metadata={metadata} />);

    const workspace = screen.getByRole("button", { name: "Mino" });
    fireEvent.mouseEnter(workspace);
    expect(screen.getByRole("tooltip")).toHaveTextContent(i18n.t("chat:workspaceFiles.directory.openAgentSettings"));
    fireEvent.click(workspace.querySelector("img")!);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(screen.getByRole("dialog")).toHaveTextContent("workspace");
    fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Mino"));
    expect(screen.getByRole("dialog")).toHaveTextContent("workspace");
  });

  it("does not offer settings for a detached session even if the path matches", () => {
    render(<Harness metadata={{ ...ownedMetadata(), projectId: null }} />);
    const folder = screen.getByText("workspace");
    fireEvent.mouseEnter(folder);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.click(folder);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("uses the shared rename hint and keeps inline title editing", () => {
    const rename = vi.fn();
    render(<Harness sessionTitle="Selection" onRenameSession={rename} />);

    const title = screen.getByRole("button", { name: "Selection" });
    expect(title).not.toHaveAttribute("title");
    fireEvent.mouseEnter(title);
    expect(screen.getByRole("tooltip")).toHaveTextContent(i18n.t("chat:shell.sessionTitle.renameTitle"));
    fireEvent.click(title);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    const input = screen.getByDisplayValue("Selection");
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: "Discard" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(rename).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Selection" }));
    const reopened = screen.getByDisplayValue("Selection");
    fireEvent.change(reopened, { target: { value: "Revised" } });
    fireEvent.keyDown(reopened, { key: "Enter" });
    expect(rename).toHaveBeenCalledWith("Revised");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

describe("Chat execution selection (#685)", () => {
  function renderHistoricalBuiltin() {
    const provider = {
      ...apiProvider,
      models: apiProvider.models.map(model => model.model === "explicit-api-model" ? {
        ...model, supportedReasoningEfforts: [{ reasoningEffort: "high" }],
      } : model),
    };
    mocks.config.providers = [provider];
    mocks.config.projects[0].agentId = "agent";
    mocks.config.config.agents = [{
      id: "agent", name: "Agent", enabled: true, channels: [], runtime: "builtin",
      providerId: provider.id, model: "explicit-api-model", reasoningEffort: "xhigh", permissionMode: "auto",
    }];
    const metadata = {
      ...ownedMetadata("mimo-v2.5"), runtime: "builtin" as const, runtimeSource: undefined,
      providerId: provider.id, providerExecutionIdentity: undefined, reasoningEffort: "max", permissionMode: "fullAgency",
    };
    mocks.patchSession.mockImplementation(async (_id: string, patch: Partial<SessionMetadata>) => ({ ...metadata, ...patch }));
    render(<Harness runtime="builtin" source={null} metadata={metadata} sidecarConfigDisposition="push" />);
    return metadata;
  }

  it("qualifies an effort edit with the historical Session's execution context", async () => {
    const metadata = renderHistoricalBuiltin();
    await waitFor(() => expect(mocks.input?.selectedModel).toBe(metadata.model));

    await act(async () => { await mocks.input?.onReasoningEffortChange?.("high"); });

    expect(mocks.patchSession).toHaveBeenCalledWith(metadata.id, { reasoningEffort: "high" }, { type: "tab", id: "tab-selection" });
    expect(mocks.patchAgentConfig).toHaveBeenCalledWith("agent", {
      reasoningEffort: "high", reasoningEffortSource: { runtime: "builtin", providerId: "old-api", model: "mimo-v2.5" },
    });
  });

  it("saves the effort resolved for a new model without copying the history's permission", async () => {
    const metadata = renderHistoricalBuiltin();
    await waitFor(() => expect(mocks.input?.selectedModel).toBe(metadata.model));

    await act(async () => { await mocks.input?.onBuiltinModelSelect?.({ providerId: "old-api", model: "explicit-api-model" }); });

    expect(mocks.patchSession).toHaveBeenCalledWith(metadata.id, {
      model: "explicit-api-model",
      providerId: "old-api",
      providerRoute: { kind: "provider", providerId: "old-api", model: "explicit-api-model" },
      providerEnvJson: null,
      providerExecutionIdentity: null,
      reasoningEffort: "default",
    }, { type: "tab", id: "tab-selection" });
    expect(mocks.patchAgentProjectConfig).toHaveBeenCalledWith("agent", {
      providerId: "old-api", model: "explicit-api-model",
    }, "workspace", { providerId: "old-api", model: "explicit-api-model" });
  });

  it("shows the localized failure when DSH rejects native compaction", async () => {
    render(<Harness runtime="dsh" source="integrated" />);
    mocks.post.mockRejectedValueOnce(new Error("Session unavailable"));

    act(() => { mocks.input?.onSlashAction?.("compact"); });

    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith(
      `${i18n.t("app:tabProvider.compactFailed")}: Session unavailable`,
    ));
    expect(mocks.post).toHaveBeenCalledWith("/api/session/compact");
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("updates the primary badge in the current Chat when the workspace changes its primary", () => {
    mocks.config.projects[0].agentId = "personal";
    const personal = { id: "personal", name: "Agent", enabled: true, channels: [],
      permissionMode: "auto" as const, primarySessionId: "session-selection" };
    mocks.config.config.agents = [personal];
    const view = render(<Harness metadata={ownedMetadata()} />);
    const badge = screen.getByText(/^(Primary chat|主对话)$/);
    const workspace = screen.getByText("workspace", { exact: true });
    expect(workspace.compareDocumentPosition(badge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    mocks.config.config.agents = [{ ...personal, primarySessionId: "next" }];
    view.rerender(<Harness metadata={ownedMetadata()} />);
    expect(screen.queryByText(/^(Primary chat|主对话)$/)).not.toBeInTheDocument();
  });

  it.each(["max", "ultra", "persistent"])("keeps a managed Codex catalog effort through send (%s)", async (level) => {
    mocks.realPicker = true;
    const model = "gpt-6.3-astra";
    const snapshot = ownedMetadata(model);
    const get = mocks.get.getMockImplementation()!;
    mocks.get.mockImplementation((path: string) => path.startsWith("/api/runtime/models")
      ? Promise.resolve({ models: [{
          value: model, displayName: model, isDefault: true, defaultReasoningEffort: "medium",
          supportedReasoningEfforts: ["medium", "max", "ultra", "persistent"].map(reasoningEffort => ({ reasoningEffort })),
        }] })
      : get(path));
    mocks.patchSession.mockImplementation(async (_id, patch) => ({ ...snapshot, ...patch }));
    render(<Harness metadata={snapshot} sidecarConfigDisposition="push" />);
    await waitFor(() => expect(mocks.input?.runtimeModels?.[0]?.value).toBe(model));
    fireEvent.click(await screen.findByTitle("切换模型"));
    fireEvent.click(await screen.findByText("推理强度"));
    const choice = await screen.findByText(level);
    await act(async () => { fireEvent.click(choice); });
    expect(mocks.patchSession.mock.calls.map(([, patch]) => patch.reasoningEffort)).toEqual([level]);
    expect(mocks.post.mock.calls.filter(([path]) => path === "/api/reasoning-effort/set"))
      .toEqual([["/api/reasoning-effort/set", { effort: level }]]);
    expect(mocks.input?.reasoningEffort).toBe(level);
    await act(async () => { await mocks.input?.onSend("follow-up"); });
    expect(mocks.send.mock.calls[0]?.[6]).toBe(level);
  });

  it('can reset speed before the first accepted turn on a prewarmed real UUID, without inheriting into history', async () => {
    mocks.config.projects[0].agentId = "agent";
    mocks.config.config.agents = [{
      id: "agent", name: "Agent", enabled: true, channels: [], runtime: "codex", permissionMode: "auto",
      runtimePreference: { family: "external", id: "codex" }, runtimeConfig: { source: "system-cli", codexServiceTier: "priority" },
    }];
    const sessionId = "session-selection";
    const view = render(<Harness sessionId={sessionId} pendingProductSessionId="other" source="system-cli" sidecarConfigDisposition="push" />);
    expect(mocks.input?.codexServiceTier).toBeUndefined();
    expect(mocks.input?.onCodexServiceTierChange).toBeUndefined();
    view.rerender(<Harness sessionId={sessionId} pendingProductSessionId={sessionId} source="system-cli" sidecarConfigDisposition="push" />);
    expect(mocks.input?.codexServiceTier).toBe("priority");
    const metadata = { ...ownedMetadata(), runtimeSource: "system-cli", providerId: undefined,
      providerExecutionIdentity: undefined, codexServiceTier: "default" };
    mocks.patchSession.mockResolvedValueOnce(null);
    mocks.materialize.mockResolvedValueOnce({ sessionId, metadata });
    await act(async () => { await mocks.input?.onCodexServiceTierChange?.("default"); });
    expect(mocks.materialize).toHaveBeenCalledWith(expect.objectContaining({
      pendingSessionId: sessionId, snapshotPatch: { codexServiceTier: "default" },
    }));
    expect(mocks.input?.codexServiceTier).toBe("default");
    expect(mocks.patchAgentConfig).not.toHaveBeenCalled();
  });

  it('patches the real owner during the first turn even before the birth read returns', async () => {
    const sessionId = "session-selection";
    const metadata = { ...ownedMetadata(), runtimeSource: "system-cli", providerId: undefined,
      providerExecutionIdentity: undefined, codexServiceTier: "default" };
    mocks.patchSession.mockImplementation(async (_id, patch) => ({ ...metadata, ...patch }));
    render(<Harness sessionId={sessionId} pendingProductSessionId={sessionId} source="system-cli" sidecarConfigDisposition="push" />);
    expect(mocks.input?.codexServiceTier).toBeUndefined();
    await act(async () => { await mocks.input?.onCodexServiceTierChange?.("priority"); });
    expect(mocks.patchSession).toHaveBeenCalledWith(sessionId, { codexServiceTier: "priority" }, { type: "tab", id: "tab-selection" });
    expect(mocks.materialize).not.toHaveBeenCalled();
    expect(mocks.input?.codexServiceTier).toBe("priority");
    expect(mocks.patchAgentConfig).not.toHaveBeenCalled();
  });

  it.each(["managed-provider", "system-cli"] as const)("writes %s speed only to this Tab's Session", async runtimeSource => {
    mocks.realPicker = true;
    const snapshot = { ...ownedMetadata(), runtimeSource, ...(runtimeSource === "system-cli"
      ? { providerId: undefined, providerExecutionIdentity: undefined } : {}) };
    const get = mocks.get.getMockImplementation()!;
    mocks.get.mockImplementation((path: string) => path.startsWith("/api/runtime/models")
      ? Promise.resolve({ models: [{
        value: chosenModel, displayName: chosenModel, isDefault: true,
        serviceTiers: [{ id: "priority", name: "Fast", description: "1.5x speed" }],
      }] }) : get(path));
    mocks.patchSession.mockImplementation(async (_id, patch) => ({ ...snapshot, ...patch }));
    render(<Harness metadata={snapshot} sidecarConfigDisposition="adopt" />);
    await waitFor(() => expect(mocks.input?.runtimeModels?.[0]?.value).toBe(chosenModel));
    fireEvent.click(await screen.findByTitle("切换模型"));
    fireEvent.click(await screen.findByText("速度"));
    await act(async () => { fireEvent.click(await screen.findByText("高速")); });
    expect(mocks.patchSession.mock.calls.map(([id, patch]) => [id, patch])).toEqual([
      [snapshot.id, { codexServiceTier: "priority" }],
    ]);
    expect(mocks.input?.codexServiceTier).toBe("priority");
    expect(mocks.patchAgentConfig).not.toHaveBeenCalled();
    expect(mocks.patchAgentProjectConfig).not.toHaveBeenCalled();
    expect(mocks.patchProject).not.toHaveBeenCalled();
  });

  it("keeps the managed Codex model picker inside the frozen runtime", async () => {
    mocks.realPicker = true;
    const get = mocks.get.getMockImplementation()!;
    mocks.get.mockImplementation((path: string) => path === "/api/runtime/models?type=codex&source=managed-provider"
      ? Promise.resolve({ models: [
        { value: chosenModel, displayName: chosenModel },
        { value: "session-only", displayName: "Session Native" },
      ] })
      : get(path));
    render(<Harness metadata={ownedMetadata()} sidecarConfigDisposition="adopt" />);
    const trigger = await screen.findByTitle('切换模型');
    fireEvent.click(trigger);
    expect(await screen.findByRole('button', { current: true })).toHaveTextContent(chosenModel);
    expect(screen.getByTitle('Session Native')).toBeVisible();
    expect(screen.queryByTitle(laterModel)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'API' })).not.toBeInTheDocument();
    expect(screen.queryByTitle('explicit-api-model')).not.toBeInTheDocument();
    expect(mocks.patchSession).not.toHaveBeenCalled();
    expect(mocks.patchProject).not.toHaveBeenCalled();
  });

  it.each(["adopt", "push"] as const)("pins a model in the same default Managed Codex primary chat (%s)", async disposition => {
    mocks.realPicker = true;
    const target = "session-native";
    const snapshot = { ...ownedMetadata(), model: undefined, providerExecutionIdentity: undefined, reasoningEffort: "high" };
    const launch = vi.fn(async () => "fresh-session");
    mocks.config.projects[0].agentId = "managed";
    mocks.config.config.agents = [{
      id: "managed", name: "Agent", enabled: true, channels: [], primarySessionId: snapshot.id,
      runtime: "codex", runtimePreference: { family: "managed-provider", id: "managed-codex" },
      runtimeConfig: { source: "managed-provider", model: chosenModel }, permissionMode: "auto",
    }];
    mocks.config.providers = [apiProvider, { ...managedProvider, primaryModel: "", models: [] }];
    const get = mocks.get.getMockImplementation()!;
    mocks.get.mockImplementation((path: string) => path.startsWith("/api/runtime/models")
      ? Promise.resolve({ models: [{ value: target, displayName: "Session Native", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }] })
      : path === "/api/session/config"
        ? Promise.resolve({ ...snapshot, success: true, model: null })
        : get(path));
    render(<Harness metadata={snapshot} sidecarConfigDisposition={disposition} onLaunchRuntimeBackedProviderSession={launch} />);
    await waitFor(() => expect(mocks.input?.runtimeModels?.[0]?.value).toBe(target));
    const trigger = await screen.findByTitle("切换模型");
    expect(trigger).toHaveTextContent(i18n.t("chat:input.modelDefault"));
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByTitle("Session Native"));

    expect(screen.queryByText(i18n.t("chat:shell.providerSwitch.codexTarget.title"))).not.toBeInTheDocument();
    await waitFor(() => expect(mocks.patchSession).toHaveBeenCalledWith(snapshot.id, expect.objectContaining({
      providerExecutionIdentity: { ...identity, model: target }, model: target, reasoningEffort: "high",
    }), { type: "tab", id: "tab-selection" }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith("/api/runtime/config", {
      runtime: "codex", runtimeConfig: { model: target, reasoningEffort: "high" },
    }));
    expect(trigger).toHaveTextContent("Session Native");
    expect(mocks.patchAgentConfig).toHaveBeenCalledWith("managed", expect.objectContaining({
      runtimeConfigPatch: expect.objectContaining({ fields: { model: target } }),
    }));
    expect(launch).not.toHaveBeenCalled();
    expect(mocks.getInstalledManagedModels).not.toHaveBeenCalled();
  });

  it.each([
    ["builtin", undefined, "mimo-v2.5", "explicit-api-model"],
    ["dsh", "integrated", "mimo-v2.5", "explicit-api-model"],
    ["claude-code", "system-cli", "sonnet", "opus"],
    ["codex", "system-cli", "gpt-5.4", "gpt-5.5"],
    ["antigravity", "system-cli", "gemini-a", "gemini-b"],
  ] as const)("keeps both model changes in the same %s primary chat when adoption finishes late",
    async (runtime, runtimeSource, first, second) => {
      const cli = runtimeSource === "system-cli";
      const metadata: SessionMetadata = {
        ...ownedMetadata(), runtime, runtimeSource, model: undefined, providerExecutionIdentity: undefined,
        providerId: cli ? undefined : apiProvider.id, permissionMode: runtime === "builtin" ? "auto" : undefined,
      };
      mocks.config.projects[0].agentId = "primary";
      mocks.config.config.agents = [{
        id: "primary", name: "Agent", enabled: true, channels: [], primarySessionId: metadata.id,
        runtime, providerId: apiProvider.id, permissionMode: "auto",
      }];
      const get = mocks.get.getMockImplementation()!;
      let finish!: (value: unknown) => void;
      const pending = new Promise(resolve => { finish = resolve; });
      mocks.get.mockImplementation((path: string) => path === "/api/session/config" ? pending
        : path.startsWith("/api/runtime/models") ? Promise.resolve({
          models: [first, second].map(value => ({ value, displayName: value })),
        }) : get(path));
      mocks.patchSession.mockImplementation(async (_id: string, patch: Partial<SessionMetadata>) => ({ ...metadata, ...patch }));
      const adopted = vi.fn();
      render(<Harness runtime={runtime} source={runtimeSource ?? null} metadata={metadata}
        historyMessages={[{ id: "previous", role: "user", content: "question", timestamp: new Date(0) }]}
        sidecarConfigDisposition="adopt" onSidecarConfigAdopted={adopted} />);
      expect(mocks.input?.selectedModel).toBeUndefined();
      if (cli) await waitFor(() => expect(mocks.input?.runtimeModels?.some(item => item.value === second)).toBe(true));
      for (const model of [first, second]) {
        await act(async () => {
          if (cli) await mocks.input?.onModelChange?.(model);
          else await mocks.input?.onBuiltinModelSelect?.({ providerId: apiProvider.id, model });
        });
        expect(mocks.patchSession).toHaveBeenLastCalledWith(metadata.id, expect.objectContaining({ model }),
          { type: "tab", id: "tab-selection" });
        expect(mocks.input?.selectedModel).toBe(model);
        expect(screen.queryByText(i18n.t("chat:shell.providerSwitch.newSessionTitle"))).not.toBeInTheDocument();
      }
      await act(async () => {
        finish({ ...metadata, success: true, model: first });
        await pending;
      });
      expect(adopted).toHaveBeenCalledOnce();
      expect(mocks.input?.selectedModel).toBe(second);
      fireEvent.click(screen.getByText("Send"));
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      expect(mocks.send.mock.calls[0]?.[3]).toBe(second);
    },
  );

  it.each([
    ["builtin", apiProvider.id, "retired"],
    ["dsh", apiProvider.id, "retired"],
    ["dsh", undefined, undefined],
  ] as const)("allows reselecting a model on a legacy %s snapshot (%s, %s)", async (runtime, providerId, model) => {
    const metadata: SessionMetadata = {
      ...ownedMetadata(), runtime, runtimeSource: runtime === "dsh" ? "integrated" : undefined,
      providerId, model, providerExecutionIdentity: undefined,
    };
    mocks.patchSession.mockImplementation(async (_id: string, patch: Partial<SessionMetadata>) => ({ ...metadata, ...patch }));
    render(<Harness runtime={runtime} source={metadata.runtimeSource ?? null} metadata={metadata}
      historyMessages={[{ id: "previous", role: "user", content: "question", timestamp: new Date(0) }]}
      sidecarConfigDisposition="push" />);
    await act(async () => {
      await mocks.input?.onBuiltinModelSelect?.({ providerId: apiProvider.id, model: "explicit-api-model" });
    });
    expect(screen.queryByText(i18n.t("chat:shell.providerSwitch.newSessionTitle"))).not.toBeInTheDocument();
    expect(mocks.patchSession).toHaveBeenCalledWith(metadata.id, expect.objectContaining({
      providerId: apiProvider.id, model: "explicit-api-model",
    }), { type: "tab", id: "tab-selection" });
  });

  it.each([true, false])("blocks silent fallback from a retired subscription and isolates Anthropic history (stamped=%s)", async stamped => {
    const direct = { ...apiProvider, id: "anthropic-api", config: { baseUrl: "https://api.anthropic.com" } };
    mocks.config.providers = [direct, apiProvider];
    const metadata: SessionMetadata = {
      ...ownedMetadata("explicit-api-model"), runtime: "builtin", runtimeSource: undefined,
      configSnapshotAt: stamped ? "2026-11-02T00:00:00Z" : undefined,
      providerId: "antigravity-sub", providerExecutionIdentity: undefined,
    };
    render(<Harness runtime="builtin" source={null} metadata={metadata}
      historyMessages={[{ id: "previous", role: "user", content: "question", timestamp: new Date(0) }]}
      sidecarConfigDisposition="push" />);
    await act(async () => { await mocks.input?.onSend("follow-up"); });
    expect(mocks.send).not.toHaveBeenCalled();
    await act(async () => {
      await mocks.input?.onBuiltinModelSelect?.({ providerId: direct.id, model: "explicit-api-model" });
    });
    expect(screen.getByText(i18n.t("chat:shell.providerSwitch.newSessionTitle"))).toBeInTheDocument();
    expect(mocks.patchSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: i18n.t("chat:shell.common.cancel") }));
    await act(async () => {
      await mocks.input?.onBuiltinModelSelect?.({ providerId: apiProvider.id, model: "explicit-api-model" });
    });
    expect(screen.queryByText(i18n.t("chat:shell.providerSwitch.newSessionTitle"))).not.toBeInTheDocument();
    expect(mocks.patchSession).toHaveBeenCalledWith(metadata.id, expect.objectContaining({
      providerId: apiProvider.id, model: "explicit-api-model",
    }), { type: "tab", id: "tab-selection" });
  });

  it("still asks before leaving a known SDK history family after a model is retired", async () => {
    const direct = { ...apiProvider, id: "anthropic-api", config: { baseUrl: "https://api.anthropic.com" } };
    mocks.config.providers = [direct, apiProvider];
    const metadata: SessionMetadata = {
      ...ownedMetadata("retired"), runtime: "builtin", runtimeSource: undefined,
      providerId: direct.id, providerExecutionIdentity: undefined,
    };
    render(<Harness runtime="builtin" source={null} metadata={metadata}
      historyMessages={[{ id: "previous", role: "user", content: "question", timestamp: new Date(0) }]}
      sidecarConfigDisposition="push" />);
    await act(async () => {
      await mocks.input?.onBuiltinModelSelect?.({ providerId: apiProvider.id, model: "explicit-api-model" });
    });
    expect(screen.getByText(i18n.t("chat:shell.providerSwitch.newSessionTitle"))).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: i18n.t("chat:shell.common.cancel") }));
    expect(screen.queryByText(i18n.t("chat:shell.providerSwitch.newSessionTitle"))).not.toBeInTheDocument();
    expect(mocks.input?.selectedModel).toBe("retired");
    expect(mocks.patchSession).not.toHaveBeenCalled();
    expect(mocks.patchProject).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("waits for the prepared helper Session to finish restoring before consuming its explicit send", async () => {
    const launch = { text: "## 用户反馈\n\nhelper native default", managedCodex: true };
    const consumed = vi.fn();
    const snapshot = { ...ownedMetadata(), model: undefined, providerExecutionIdentity: undefined };
    const view = render(<Harness restoring metadata={snapshot} initialMessage={launch} onInitialMessageConsumed={consumed} />);
    await act(async () => {});
    expect(mocks.send).not.toHaveBeenCalled();
    expect(consumed).not.toHaveBeenCalled();
    view.rerender(<Harness metadata={snapshot} initialMessage={launch} onInitialMessageConsumed={consumed} />);
    await waitFor(() => expect(consumed).toHaveBeenCalledOnce());
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(mocks.send.mock.calls[0][0]).toBe(launch.text);
    expect(mocks.send.mock.calls[0][3]).toBeUndefined();
  });

  it("sends a replacement query once after the matching Session restores and reconnects", async () => {
    const query: InitialMessage = {
      targetSessionId: "session-selection",
      text: '请先运行 `myagents session get "source-session" --limit 20` 读取上一会话的记录，再接手我尚未完成的工作。',
    };
    const snapshot = { ...ownedMetadata(), reasoningEffort: "high" as const };
    const claim = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const launch = { text: "previous launcher message" };
    const view = render(<Harness sessionId="source-session" initialMessage={launch} onInitialMessageConsumed={vi.fn()} />);
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    mocks.send.mockClear();

    const target = (connected: boolean, restoring = false) => <Harness active={false}
      connected={connected} restoring={restoring} initialMessage={query} onInitialMessageConsumed={claim} />;
    view.rerender(target(true, true));
    act(() => mocks.publishMetadata?.({ ...snapshot, id: "source-session" }));
    view.rerender(target(true));
    expect(claim).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();

    view.rerender(target(false));
    act(() => mocks.publishMetadata?.(snapshot));
    expect(claim).not.toHaveBeenCalled();
    view.rerender(target(true));
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(claim).toHaveBeenCalledWith(query);
    expect(mocks.send.mock.calls[0]?.slice(0, 8)).toEqual([
      query.text, undefined, "auto-edit", chosenModel, undefined, undefined, "high", undefined,
    ]);

    view.rerender(target(false));
    view.rerender(target(true));
    expect(mocks.send).toHaveBeenCalledOnce();
  });

  it("disarms the previous Tab's menu and creates a plain query from the exact replacement source", async () => {
    const language = i18n.language;
    await i18n.changeLanguage("zh-CN");
    try {
      const open = vi.fn().mockResolvedValue(true);
      const prepare = vi.fn().mockResolvedValue({ newSessionId: "target-session" });
      const resetSession: TabContextValue["resetSession"] = async ({ prepare, open }) =>
        open("source-session", await prepare("source-session"));
      const tab = (active: boolean) => <Harness active={active} sessionId="source-session"
        resetSession={resetSession} onPrepareNewSession={prepare} onNewSession={open} />;
      const view = render(tab(true));
      const showMenu = () => fireEvent.click(screen.getByRole("button", { name: "选择运行环境创建新对话" }));
      const handoff = () => screen.getByRole("radio", { name: "接续当前会话" });
      showMenu();
      fireEvent.click(handoff());
      view.rerender(tab(false));
      expect(screen.queryByRole("radio", { name: "接续当前会话" })).not.toBeInTheDocument();
      view.rerender(tab(true));
      showMenu();
      expect(screen.getByRole("radio", { name: "空白对话" })).toBeChecked();
      fireEvent.click(handoff());
      fireEvent.click(screen.getByTitle("MyAgents (Claude Agent SDK)"));
      await waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith("source-session", {
        newSessionId: "target-session",
        initialMessage: {
          targetSessionId: "target-session",
          text: '请先运行 `myagents session get "source-session" --limit 20` 读取上一会话的记录，再接手我尚未完成的工作。',
        },
      }));
      expect(prepare).toHaveBeenCalledWith("source-session", expect.anything(), false,
        { runtime: "builtin", runtimeSource: undefined, providerId: "old-api", model: "mimo-v2.5" });
    } finally {
      await act(async () => { await i18n.changeLanguage(language); });
    }
  });

  it("takes the handoff provider from the restored DSH Session when the previous picker is stale", async () => {
    const model = "dsh-model";
    const targetProvider = {
      ...apiProvider, id: "dsh-provider", models: [{ ...apiProvider.models[0], model }],
    };
    mocks.config.providers.push(targetProvider);
    mocks.config.apiKeys[targetProvider.id] = "test-only";
    const snapshot: SessionMetadata = {
      ...ownedMetadata(), runtime: "dsh", runtimeSource: "integrated",
      configSnapshotAt: undefined, providerExecutionIdentity: undefined,
      providerId: targetProvider.id, model, permissionMode: "approval-required",
    };
    const view = render(<Harness runtime="builtin" source={null} sessionId="source-session" />);
    expect(mocks.input?.provider?.id).toBe(apiProvider.id);
    const query = { targetSessionId: snapshot.id, text: "read the source session" };
    const claim = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    view.rerender(<Harness runtime="dsh" source="integrated" initialMessage={query} onInitialMessageConsumed={claim} />);
    act(() => mocks.publishMetadata?.(snapshot));
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[3]).toBe(model);
    expect(mocks.send.mock.calls[0]?.[7]).toEqual({ kind: "provider", providerId: targetProvider.id, model });
  });

  it.each([
    ["plan", "suggest"],
    ["auto", "auto-edit"],
  ] as const)("honors historical Agent permission %s on the first render and first send", async (stored, native) => {
    mocks.config.projects[0].agentId = "historical";
    mocks.config.config.agents = [{
      id: "historical", name: "Agent", enabled: true, channels: [],
      runtime: "codex", runtimeConfig: { source: "managed-provider" }, permissionMode: stored,
    }];
    render(<Harness initialMessage={{ text: "first send", managedCodex: true }} sidecarConfigDisposition="push" />);
    expect(mocks.renderPermission.mock.calls[0]?.[0]).toBe(native);
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[2]).toBe(native);
  });

  it("sends an unpinned managed launch and changes permissions before a native model is known", async () => {
    const snapshot = { ...ownedMetadata(), model: undefined, providerExecutionIdentity: undefined };
    mocks.config.providers = [apiProvider, { ...managedProvider, primaryModel: "", models: [] }];
    render(<Harness metadata={snapshot} initialMessage={{ text: "native default", managedCodex: true, permissionMode: "plan" }} />);
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[3]).toBeUndefined();
    expect(mocks.send.mock.calls[0]?.[2]).toBe("suggest");
    await act(async () => { await mocks.input?.onPermissionModeChange?.("full-auto"); });
    expect(mocks.patchSession).toHaveBeenCalledWith(snapshot.id,
      expect.objectContaining({ permissionMode: "full-auto" }), expect.anything());
  });

  it.each(["high", "ultra", "persistent"])("keeps saved managed effort %s on a new chat before catalog load", async (effort) => {
    mocks.config.projects[0].agentId = "managed-agent";
    mocks.config.config.agents = [{
      id: "managed-agent", name: "Agent", enabled: true, channels: [],
      runtime: "codex", runtimePreference: { family: "managed-provider", id: "managed-codex" },
      model: "ordinary-model", reasoningEffort: "low", permissionMode: "plan",
      runtimeConfig: { source: "managed-provider", model: "saved-codex-model", permissionMode: "auto-edit", reasoningEffort: effort },
    }];
    render(<Harness sidecarConfigDisposition="push" sessionId={createPendingSessionId("tab-selection")} />);
    await waitFor(() => expect(mocks.input?.selectedModel).toBe("saved-codex-model"));
    expect(mocks.input?.reasoningEffort).toBe(effort);
    expect(mocks.input?.permissionMode).toBe("auto-edit");
    expect(mocks.patchProject).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Send"));
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[3]).toBe("saved-codex-model");
    expect(mocks.send.mock.calls[0]?.[6]).toBe(effort);
  });

  it.each(["mimo-v2.5", "gpt-6.1"])(
    "sends the launch identity before metadata arrives, ignoring workspace model %s",
    async (staleModel) => {
      mocks.config.projects[0].model = staleModel;
      const consumed = vi.fn();
      const view = render(
        <Harness
          initialMessage={launchMessage()}
          onInitialMessageConsumed={consumed}
        />,
      );
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      expect(mocks.send.mock.calls[0]?.[3]).toBe(chosenModel);
      expect(mocks.send.mock.calls[0]?.[4]).toBeUndefined();
      expect(mocks.send.mock.calls[0]?.[7]).toBeUndefined();
      expect(screen.getByTestId("model")).toHaveTextContent(chosenModel);
      expect(screen.getByTestId("provider")).toHaveTextContent("codex-sub");
      expect(consumed).toHaveBeenCalledOnce();
      // App retires the handoff; ordinary sends keep the projected selection.
      view.rerender(<Harness />);
      fireEvent.click(screen.getByText("Send"));
      await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2));
      expect(mocks.send.mock.calls[1]?.[3]).toBe(chosenModel);
    },
  );

  it.each([
    "unchanged",
    "equivalent snapshot",
    "unrelated tags",
    "new model metadata",
  ] as const)("adopts independent fields after %s", async (publication) => {
    const get = mocks.get.getMockImplementation()!;
    const response = {
      ...(await get("/api/session/config")),
      mcpServerIds: ["adopted-mcp"],
      enabledOfficialToolIds: ["image-understanding"],
      reasoningEffort: "high",
    };
    let finishAdoption!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      finishAdoption = resolve;
    });
    mocks.get.mockImplementation((path: string) =>
      path === "/api/session/config" ? pending : get(path),
    );
    const metadata = ownedMetadata();
    const adopted = vi.fn();
    render(
      <Harness
        metadata={metadata}
        sidecarConfigDisposition="adopt"
        onSidecarConfigAdopted={adopted}
      />,
    );
    if (publication !== "unchanged") {
      const updated =
        publication === "new model metadata"
          ? {
              ...ownedMetadata(laterModel),
              configSnapshotAt: "2026-11-02T00:00:01Z",
            }
          : {
              ...metadata,
              providerExecutionIdentity: { ...identity },
              ...(publication === "unrelated tags"
                ? { userTags: ["triaged"] }
                : {}),
            };
      act(() => mocks.publishMetadata?.(updated));
    }
    await act(async () => {
      finishAdoption(response);
      await pending;
    });
    expect(adopted).toHaveBeenCalledOnce();
    expect(mocks.input?.permissionMode).toBe("suggest");
    expect(mocks.input?.workspaceMcpEnabled).toEqual(["adopted-mcp"]);
    expect(mocks.input?.workspaceOfficialToolEnabled).toEqual([
      "image-understanding",
    ]);
    expect(mocks.input?.reasoningEffort).toBe("high");
    fireEvent.click(screen.getByText("Send"));
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[3]).toBe(
      publication === "new model metadata" ? laterModel : chosenModel,
    );
    expect(mocks.send.mock.calls[0]?.[2]).toBe("suggest");
  });

  it.each(["suggest", "auto-edit", "full-auto", "no-restrictions"])(
    "keeps the native %s permission across Managed adoption, picker and send",
    async runtimePermission => {
      const get = mocks.get.getMockImplementation()!;
      mocks.get.mockImplementation(async (path: string) => {
        const response = await get(path);
        return path === "/api/session/config"
          ? { ...response, permissionMode: runtimePermission }
          : response;
      });
      const adopted = vi.fn();
      render(
        <Harness
          sidecarConfigDisposition="adopt"
          onSidecarConfigAdopted={adopted}
        />,
      );
      await waitFor(() => expect(adopted).toHaveBeenCalledOnce());
      expect(screen.getByTestId("model")).toHaveTextContent(chosenModel);
      expect(screen.getByTestId("provider")).toHaveTextContent("codex-sub");
      expect(screen.getByTestId("permission")).toHaveTextContent(
        runtimePermission,
      );
      fireEvent.click(screen.getByText("Send"));
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      expect(mocks.send.mock.calls[0]?.[2]).toBe(runtimePermission);
      expect(mocks.send.mock.calls[0]?.[3]).toBe(chosenModel);
    },
  );

  it("defers model discovery until the Session binding is ready", async () => {
    const view = render(<Harness runtime="antigravity" source="system-cli" sidecarConfigDisposition="pending" />);
    expect(mocks.get.mock.calls.some(([path]) => path.startsWith("/api/runtime/models"))).toBe(false);
    view.rerender(<Harness runtime="antigravity" source="system-cli" sidecarConfigDisposition="push" />);
    await waitFor(() => expect(mocks.get.mock.calls.some(([path]) => path.startsWith("/api/runtime/models"))).toBe(true));
  });

  it("keeps the managed catalog when a warm Chat tab is hidden and shown", async () => {
    const metadata = ownedMetadata();
    const tab = (active: boolean) => <Harness active={active} metadata={metadata} sidecarConfigDisposition="push" />;
    const requests = () => mocks.get.mock.calls.filter(([path]) => path.startsWith("/api/runtime/models"));
    const view = render(tab(true));
    await waitFor(() => expect(requests()).toHaveLength(1));
    view.rerender(tab(false));
    view.rerender(tab(true));
    expect(requests()).toHaveLength(1);
  });

  it("keeps the helper's first send independent while its managed catalog waits for one prewarm", async () => {
    const launch = { text: "feedback", managedCodex: true };
    mocks.config.projects[0].agentId = "helper";
    mocks.config.config.agents = [{
      id: "helper", name: "Helper", enabled: true, channels: [], permissionMode: "auto",
      runtimePreference: { family: "managed-provider", id: "managed-codex" },
    }];
    const metadata = { ...ownedMetadata(), model: undefined, providerExecutionIdentity: undefined };
    const get = mocks.get.getMockImplementation()!;
    mocks.get.mockImplementation(path => path === "/api/session/config"
      ? Promise.resolve({ success: true, runtime: "codex", runtimeSource: "managed-provider", model: null })
      : get(path));
    const post = mocks.post.getMockImplementation()!;
    let finish!: () => void;
    const warm = new Promise<void>(resolve => { finish = resolve; });
    mocks.post.mockImplementation(async <T,>(...args: Parameters<typeof post>) => {
      if (args[0] === "/api/runtime/prewarm") {
        await warm;
        return { prewarmed: true } as T;
      }
      return await post(...args) as T;
    });
    const adopted = vi.fn();
    const tab = (disposition: "adopt" | "push", connected: boolean, runtime: RuntimeType | null, restoring: boolean) =>
      <Harness metadata={metadata} initialMessage={launch} sidecarConfigDisposition={disposition}
        connected={connected} runtime={runtime} restoring={restoring} onSidecarConfigAdopted={adopted} />;
    const catalogs = () => mocks.get.mock.calls.filter(([path]) => path.startsWith("/api/runtime/models"));
    const prewarms = () => mocks.post.mock.calls.filter(([path]) => path === "/api/runtime/prewarm");
    try {
      const view = render(tab("adopt", false, null, true));
      await waitFor(() => expect(adopted).toHaveBeenCalledOnce());
      view.rerender(tab("push", true, null, true));
      await waitFor(() => expect(prewarms()).toHaveLength(1));
      expect(catalogs()).toHaveLength(0);
      view.rerender(tab("push", true, "codex", false));
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      view.rerender(<Harness metadata={metadata} sidecarConfigDisposition="push" />);
      expect(prewarms()).toHaveLength(1);
      expect(catalogs()).toHaveLength(0);
      await act(async () => { finish(); });
      expect(catalogs()).toHaveLength(1);
    } finally {
      finish();
      mocks.post.mockImplementation(post);
    }
  });

  it("reads an adopted snapshot-only managed Session's empty catalog without owning a prewarm", async () => {
    const metadata = { ...ownedMetadata(), model: undefined, providerExecutionIdentity: undefined };
    mocks.config.providers = [apiProvider, { ...managedProvider, primaryModel: "", models: [] }];
    const get = mocks.get.getMockImplementation()!;
    mocks.get.mockImplementation(path => path === "/api/session/config"
      ? Promise.resolve({ success: true, runtime: "codex", runtimeSource: "managed-provider", model: null })
      : get(path));
    const adopted = vi.fn();
    const tab = (disposition: "adopt" | "push") =>
      <Harness metadata={metadata} source={null} sidecarConfigDisposition={disposition} onSidecarConfigAdopted={adopted} />;
    const catalogs = () => mocks.get.mock.calls.filter(([path]) => path.startsWith("/api/runtime/models"));
    const view = render(tab("adopt"));
    await waitFor(() => expect(adopted).toHaveBeenCalledOnce());
    expect(catalogs()).toHaveLength(1);
    expect(mocks.post.mock.calls.some(([path]) => path === "/api/runtime/prewarm")).toBe(false);
    view.rerender(tab("push"));
    await act(async () => {});
    expect(catalogs()).toHaveLength(1);
    expect(mocks.post.mock.calls.some(([path]) => path === "/api/runtime/prewarm")).toBe(false);
  });

  it("keeps managed discovery behind prewarm when Chat is hidden before it settles", async () => {
    const post = mocks.post.getMockImplementation()!;
    let finish!: () => void;
    const warm = new Promise<void>(resolve => { finish = resolve; });
    mocks.post.mockImplementation(async <T,>(...args: Parameters<typeof post>) => {
      if (args[0] === "/api/runtime/prewarm") {
        await warm;
        return { prewarmed: true } as T;
      }
      return await post(...args) as T;
    });
    const metadata = ownedMetadata();
    const tab = (active: boolean) => <Harness active={active} metadata={metadata} sidecarConfigDisposition="push" />;
    const requests = () => mocks.get.mock.calls.filter(([path]) => path.startsWith("/api/runtime/models"));
    try {
      const view = render(tab(true));
      await waitFor(() => expect(mocks.post.mock.calls.some(([path]) => path === "/api/runtime/prewarm")).toBe(true));
      expect(requests()).toHaveLength(0);
      view.rerender(tab(false));
      expect(requests()).toHaveLength(0);
      await act(async () => { finish(); });
      expect(requests()).toHaveLength(0);
      view.rerender(tab(true));
      await waitFor(() => expect(requests()).toHaveLength(1));
    } finally {
      finish();
      mocks.post.mockImplementation(post);
    }
  });

  it.each(["system-cli", "managed-provider"] as const)("recovers once from Codex prewarm taking over the %s catalog", async source => {
    const get = mocks.get.getMockImplementation()!;
    const models = [{ value: "live", displayName: "Live" }];
    const catalog = vi.fn()
      .mockRejectedValueOnce({ status: 409, errorCode: "catalog_invalidated" })
      .mockResolvedValue({ models });
    mocks.get.mockImplementation(path => path.startsWith("/api/runtime/models?type=codex")
      ? catalog(path) : get(path));
    render(<Harness source={source} sidecarConfigDisposition="push" />);
    await waitFor(() => expect(mocks.input?.runtimeModels).toEqual(models));
    expect(catalog).toHaveBeenCalledTimes(2);
    expect(catalog.mock.calls[1]).toEqual(catalog.mock.calls[0]);
    expect(catalog.mock.calls[1][0]).toContain(`source=${source}`);
    expect(mocks.input?.runtimeModelsError).toBe(false);
  });

  it.each([
    ["catalog_invalidated", 2], ["auth_required", 1], ["session_changed", 1], ["cli_failed", 1],
  ] as const)("surfaces %s without an unbounded retry", async (errorCode, attempts) => {
    const get = mocks.get.getMockImplementation()!;
    const catalog = vi.fn().mockRejectedValue({ errorCode });
    mocks.get.mockImplementation(path => path.startsWith("/api/runtime/models?type=codex")
      ? catalog() : get(path));
    render(<Harness source="system-cli" sidecarConfigDisposition="push" />);
    await waitFor(() => expect(mocks.input?.runtimeModelsError).toBe(true));
    expect(catalog).toHaveBeenCalledTimes(attempts);
    expect(mocks.input?.runtimeModelsErrorDetail?.code).toBe(errorCode);
    expect(mocks.input?.runtimeModelsLoading).toBe(false);
  });

  it("drops Codex rows and late invalidations across Session changes", async () => {
    const get = mocks.get.getMockImplementation()!;
    const first = [{ value: "first", displayName: "First" }];
    const last = [{ value: "last", displayName: "Last" }];
    let invalidate!: (error: unknown) => void;
    const pending = new Promise((_resolve, reject) => { invalidate = reject; });
    const catalog = vi.fn().mockResolvedValueOnce({ models: first })
      .mockReturnValueOnce(pending).mockResolvedValue({ models: last });
    mocks.get.mockImplementation(path => path.startsWith("/api/runtime/models?type=codex")
      ? catalog() : get(path));
    const tab = (sessionId: string) => <Harness sessionId={sessionId} source="system-cli" sidecarConfigDisposition="push" />;
    const view = render(tab("first"));
    await waitFor(() => expect(mocks.input?.runtimeModels).toEqual(first));
    view.rerender(tab("pending"));
    await waitFor(() => expect(catalog).toHaveBeenCalledTimes(2));
    expect(mocks.input?.runtimeModels).toEqual([]);
    view.rerender(tab("last"));
    await waitFor(() => expect(mocks.input?.runtimeModels).toEqual(last));
    await act(async () => { invalidate({ errorCode: "catalog_invalidated" }); });
    expect(catalog).toHaveBeenCalledTimes(3);
    expect(mocks.input?.runtimeModels).toEqual(last);
    expect(mocks.input?.runtimeModelsError).toBe(false);
  });

  it("shows catalog loading again on reconnect while keeping available CLI models", async () => {
    const get = mocks.get.getMockImplementation()!;
    const models = [{ value: "cli-model", displayName: "CLI model" }];
    let finishRefresh!: (value: unknown) => void;
    const refresh = new Promise(resolve => { finishRefresh = resolve; });
    const catalog = vi.fn().mockResolvedValueOnce({ models }).mockReturnValue(refresh);
    mocks.get.mockImplementation(path => path.startsWith("/api/runtime/models?type=antigravity")
      ? catalog() : get(path));
    const harness = (connected: boolean) => <Harness runtime="antigravity" source="system-cli" connected={connected} sidecarConfigDisposition="push" />;
    const view = render(harness(true));
    await waitFor(() => expect(mocks.input?.runtimeModels).toEqual(models));
    view.rerender(harness(false));
    view.rerender(harness(true));
    await waitFor(() => expect(mocks.input?.runtimeModelsLoading).toBe(true));
    expect(mocks.input?.runtimeModels).toEqual(models);
    await act(async () => { finishRefresh({ models: [] }); });
    await waitFor(() => expect(mocks.input?.runtimeModelsLoading).toBe(false));
    expect(mocks.input?.runtimeModels).toEqual([]);
  });

  it("keeps the Antigravity cache warning on disconnect and drops the rows after a failed reconnect", async () => {
    const get = mocks.get.getMockImplementation()!;
    const catalog = vi.fn().mockResolvedValueOnce({
      models: [{ value: "cached", displayName: "Cached" }],
      degraded: true,
      warningCode: "account_ineligible_location",
    }).mockRejectedValue(new Error("Disconnected"));
    mocks.get.mockImplementation(path => path.startsWith("/api/runtime/models?type=antigravity&")
      ? catalog() : get(path));

    const harness = (connected: boolean) =>
      <Harness runtime="antigravity" source="system-cli" connected={connected} sidecarConfigDisposition="push" />;
    const view = render(harness(true));
    await waitFor(() => expect(mocks.input?.runtimeModelsDegradedWarning?.code).toBe("account_ineligible_location"));
    expect(mocks.input?.runtimeModels).toHaveLength(1);

    view.rerender(harness(false));
    expect(mocks.input?.runtimeModels).toHaveLength(1);
    expect(mocks.input?.runtimeModelsDegradedWarning?.code).toBe("account_ineligible_location");

    view.rerender(harness(true));
    await waitFor(() => expect(mocks.input?.runtimeModelsError).toBe(true));
    expect(mocks.input?.runtimeModels).toEqual([]);
    expect(mocks.input?.runtimeModelsDegradedWarning).toBeNull();
  });

  it("persists a legacy Antigravity model and explicit default as a family, then refreshes native effort", async () => {
    const metadata = {
      ...ownedMetadata(),
      runtime: "antigravity",
      runtimeSource: "system-cli",
      model: "model-a-medium",
      reasoningEffort: "medium",
      providerExecutionIdentity: undefined,
    } as SessionMetadata;
    mocks.patchSession.mockImplementation(
      async (_id: string, patch: Partial<SessionMetadata>) => ({ ...metadata, ...patch }),
    );
    const get = mocks.get.getMockImplementation()!;
    let currentReasoningEffort = "medium";
    mocks.get.mockImplementation((path: string) => path.startsWith("/api/runtime/models?type=antigravity&")
      ? Promise.resolve({
          models: [{
            value: "model-a",
            displayName: "Model A",
            isCurrent: true,
            currentReasoningEffort,
            defaultReasoningEffort: "high",
            supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
          }],
        })
      : get(path));
    const post = mocks.post.getMockImplementation()!;
    mocks.post.mockImplementation(async <T,>(path: string, ...args: unknown[]) => {
      if (path === "/api/reasoning-effort/set") currentReasoningEffort = "high";
      return post(path, args[0]) as Promise<T>;
    });
    try {
      render(<Harness runtime="antigravity" source="system-cli" metadata={metadata} sidecarConfigDisposition="push" />);
      await waitFor(() => expect(mocks.input?.runtimeModels?.[0]?.currentReasoningEffort).toBe("medium"));

      await act(async () => {
        await mocks.input?.onReasoningEffortChange?.("default");
      });

      expect(mocks.patchSession).toHaveBeenCalledWith(metadata.id, expect.objectContaining({
        model: "model-a",
        reasoningEffort: "default",
      }), { type: "tab", id: "tab-selection" });
      expect(mocks.post).toHaveBeenCalledWith("/api/reasoning-effort/set", { effort: "default" });
      await waitFor(() => expect(mocks.input?.runtimeModels?.[0]?.currentReasoningEffort).toBe("high"));
    } finally {
      mocks.post.mockImplementation(post);
    }
  });

  it.each([undefined, "gemini-3.8-flash-low"])(
    "uses the Antigravity CLI model %s when the workspace retains a Codex subscription",
    async (model) => {
      Object.assign(mocks.config.projects[0], { providerId: "codex-sub", model: chosenModel });
      const view = render(<Harness runtime="antigravity" source={null} initialMessage={{
        text: "launch", systemCliRuntime: "antigravity", runtimeModel: model,
      }} />);
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      expect(mocks.send.mock.calls[0]?.[3]).toBe(model);
      expect(mocks.send.mock.calls[0]?.[7]).toBeUndefined();
      view.rerender(<Harness runtime="antigravity" source="system-cli" />);
      fireEvent.click(screen.getByText("Send"));
      await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2));
      expect(mocks.send.mock.calls[1]?.[3]).toBe(model);
      expect(mocks.send.mock.calls[1]?.[7]).toBeUndefined();
    },
  );

  it.each(['codex', 'antigravity'] as const)("uses the owned %s birth snapshot for the first send and retry", async (runtime) => {
    const profile = mocks.config.projects[0];
    profile.agentId = "launcher-agent";
    const agent = {
      id: profile.agentId, name: "Launcher Agent", enabled: true, channels: [], runtime, permissionMode: "auto" as const,
      mcpEnabledServers: ['agent-default'],
      runtimeConfig: { model: 'agent-model', reasoningEffort: 'medium', permissionMode: 'accept-edits' },
    };
    mocks.config.config = { ...mocks.config.config, agents: [agent] };
    const metadata = {
      ...ownedMetadata("saved-model"), runtime, runtimeSource: 'system-cli',
      providerId: undefined, providerExecutionIdentity: undefined,
      permissionMode: runtime === 'codex' ? 'suggest' : 'auto',
      reasoningEffort: 'high', mcpEnabledServers: [],
    } as SessionMetadata;
    const launch: InitialMessage = {
      text: 'launch', systemCliRuntime: runtime, runtimeModel: 'stale-model',
      mcpEnabledServers: ['stale-tool'], reasoningEffort: 'low',
    };
    mocks.send.mockResolvedValueOnce(false);
    const tab = (message?: InitialMessage) => <Harness runtime={runtime} source="system-cli"
      metadata={metadata} initialMessage={message} sidecarConfigDisposition="push" />;
    const view = render(tab(launch));
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[2]).toBe(metadata.permissionMode);
    expect(mocks.send.mock.calls[0]?.[3]).toBe("saved-model");
    expect(mocks.send.mock.calls[0]?.[6]).toBe("high");

    mocks.config.config = { ...mocks.config.config, agents: [{
      ...agent, mcpEnabledServers: ['changed-default'],
      runtimeConfig: { model: 'changed-model', reasoningEffort: 'low',
        permissionMode: runtime === 'codex' ? 'no-restrictions' : 'accept-edits' },
    }] };
    view.rerender(tab());
    await waitFor(() => expect(mocks.input?.workspaceMcpEnabled).toEqual([]));
    fireEvent.click(screen.getByText("Send"));
    await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2));
    expect(mocks.send.mock.calls[1]?.[2]).toBe(metadata.permissionMode);
    expect(mocks.send.mock.calls[1]?.[3]).toBe("saved-model");
    expect(mocks.send.mock.calls[1]?.[6]).toBe("high");
    expect(mocks.post).not.toHaveBeenCalledWith('/api/mcp/set', expect.objectContaining({ selectedIds: ['stale-tool'] }));
  });

  it.each([{ saved: ['saved'] }, { saved: [] }])('keeps legacy Antigravity MCP $saved when Agent defaults refresh', async ({ saved }) => {
    const profile = mocks.config.projects[0];
    profile.mcpEnabledServers = ['agent-default'];
    const metadata = {
      ...ownedMetadata(), runtime: 'antigravity', runtimeSource: 'system-cli',
      providerExecutionIdentity: undefined, configSnapshotAt: undefined, mcpEnabledServers: saved,
    } as SessionMetadata;
    const tab = () => <Harness runtime="antigravity" source="system-cli" metadata={metadata} sidecarConfigDisposition="push" />;
    const view = render(tab());
    await waitFor(() => expect(mocks.input?.workspaceMcpEnabled).toEqual(saved));
    mocks.config.projects = [{ ...profile, mcpEnabledServers: ['changed-default'] }];
    view.rerender(tab());
    expect(mocks.input?.workspaceMcpEnabled).toEqual(saved);
  });

  it.each([true, false])("never pushes a default browser while restoring a conflicting snapshot (delayed: %s)", async delayed => {
    const selectedIds = ["playwright", "myagents-browser"];
    mocks.config.config.mcpEnabledServers = ["playwright"];
    mocks.config.projects[0].mcpEnabledServers = ["playwright"];
    const metadata = { ...ownedMetadata(), mcpEnabledServers: selectedIds };
    render(<Harness active={false} metadata={delayed ? null : metadata} sidecarConfigDisposition="push" />);
    if (delayed) await act(async () => mocks.publishMetadata?.(metadata));
    await waitFor(() => expect(mocks.input?.workspaceMcpEnabled).toEqual(selectedIds));
    const payloads = mocks.post.mock.calls.filter(([path]) => path === "/api/mcp/set").map(([, body]) => body);
    expect(payloads).toEqual([{ selectedIds, servers: [] }]);
  });

  it("keeps a historical browser pair local to the Session when enabling Files", async () => {
    const files = { id: "files", name: "Files", type: "stdio" as const, isBuiltin: false };
    const { getAllMcpServers, getEnabledMcpServerIds } = await import("@/config/configService");
    vi.mocked(getAllMcpServers).mockResolvedValueOnce([files, { ...files, id: "playwright" }]);
    vi.mocked(getEnabledMcpServerIds).mockResolvedValueOnce(["files", "playwright"]);
    mocks.config.projects[0].agentId = "agent";
    mocks.config.projects[0].mcpEnabledServers = ["playwright"];
    mocks.config.config.mcpEnabledServers = ["playwright", "files"];
    const metadata = {
      ...ownedMetadata(), runtime: "builtin" as const, runtimeSource: undefined,
      providerId: apiProvider.id, providerExecutionIdentity: undefined, mcpEnabledServers: ["playwright", "myagents-browser"],
    };
    mocks.patchSession.mockImplementation(async (_id, patch) => ({ ...metadata, ...patch }));
    render(<Harness runtime="builtin" source={null} metadata={metadata} sidecarConfigDisposition="push" />);
    await waitFor(() => expect(mocks.input?.workspaceMcpEnabled).toEqual(metadata.mcpEnabledServers));
    await act(async () => { await mocks.input?.onWorkspaceMcpToggle?.("files", true); });
    const selectedIds = [...metadata.mcpEnabledServers, "files"];
    expect(mocks.patchSession).toHaveBeenCalledWith(metadata.id, { mcpEnabledServers: selectedIds }, { type: "tab", id: "tab-selection" });
    expect(mocks.patchAgentProjectConfig).toHaveBeenCalledWith("agent", {}, "workspace", {
      mcpServerToggle: { serverId: "files", enabled: true },
    });
    expect(mocks.post).toHaveBeenCalledWith("/api/mcp/set", { selectedIds, servers: [files] });
  });

  it.each(["myagents-browser", "playwright"])("pauses both browsers before launch when only %s is globally enabled", async id => {
    const selectedIds = ["playwright", "files", "myagents-browser"];
    mocks.config.config.mcpEnabledServers = [id, "files"];
    mocks.config.config.mcpServers = [{ id: "files", name: "Files", type: "stdio", isBuiltin: false }];
    render(<Harness active={false} initialMessage={{ ...launchMessage(), mcpEnabledServers: selectedIds }} />);
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.input?.workspaceMcpEnabled).toEqual(selectedIds);
    expect(mocks.post).toHaveBeenCalledWith("/api/mcp/set", {
      selectedIds, servers: [expect.objectContaining({ id: "files" })],
    });
  });

  it("retains paused browser choices when adopting a Sidecar's filtered list", async () => {
    const metadata = { ...ownedMetadata(), mcpEnabledServers: ["myagents-browser", "playwright"] };
    const get = mocks.get.getMockImplementation()!;
    mocks.get.mockImplementation(async (path: string) => path === "/api/session/config"
      ? { ...await get(path), mcpServerIds: ["adopted-mcp"] } : get(path));
    mocks.realPicker = true;
    render(<Harness metadata={metadata} sidecarConfigDisposition="adopt" />);
    await waitFor(() => expect(mocks.input?.workspaceMcpEnabled).toEqual(["adopted-mcp", ...metadata.mcpEnabledServers]));
    expect(screen.getByText(i18n.t("settings:toolbox.browserSelection.conflict"))).toBeInTheDocument();
  });

  it("uses execution identity over stale duplicate launch fields without requiring catalog membership", async () => {
    const futureModel = "gpt-future-model";
    render(
      <Harness
        initialMessage={{
          ...launchMessage(),
          providerExecutionIdentity: { ...identity, model: futureModel },
          runtimeModel: laterModel,
          builtinSelection: { providerId: "old-api", model: "mimo-v2.5" },
        }}
      />,
    );
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[3]).toBe(futureModel);
    expect(mocks.send.mock.calls[0]?.[7]).toBeUndefined();
    expect(screen.getByTestId("model")).toHaveTextContent(futureModel);
  });

  it.each(["replace", "unmount", "background"] as const)(
    "checks the launch owner after waiting for launcher configuration (%s)", async action => {
      const { loadAppConfig } = await import("@/config/configService");
      let resume!: () => void;
      vi.mocked(loadAppConfig).mockImplementationOnce(() => new Promise(resolve => {
        resume = () => resolve(mocks.config.config);
      }));
      const initialMessage: InitialMessage = {
        ...launchMessage(),
        mcpEnabledServers: ["launcher-only"],
        sessionQuotes: [{ kind: "session", sessionId: "history", title: "Earlier chat" }],
        images: [{ id: "image", source: "attachment_ref", relativePath: "pending-tab/image.png",
          file: new File([], "image.png", { type: "image/png" }), preview: "" }],
      };
      const view = render(<Harness initialMessage={initialMessage} />);
      await waitFor(() => expect(resume).toBeDefined());
      if (action === "unmount") view.unmount();
      else if (action === "replace") view.rerender(<Harness sessionId="next-session" />);
      else view.rerender(<Harness initialMessage={initialMessage} active={false} />);
      await act(async () => resume());
      const pushed = mocks.post.mock.calls.some(([path, body]) =>
        path === "/api/mcp/set" && (body as { selectedIds?: string[] }).selectedIds?.includes("launcher-only"));
      expect(mocks.send).toHaveBeenCalledTimes(action === "background" ? 1 : 0);
      expect(pushed).toBe(action === "background");
    },
  );

  it("passes a quote-only launcher draft to the first desktop message", async () => {
    const sessionQuotes = [{ kind: "session" as const, sessionId: "history", title: "Earlier chat" }];
    render(
      <Harness source="managed-provider" initialMessage={{ ...launchMessage(), text: "", sessionQuotes }} />,
    );
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[0]).toBe("");
    expect(mocks.send.mock.calls[0]?.[15]).toEqual(sessionQuotes);
  });

  it.each([true, false])("retains the launch task only if creation committed (committed=%s)", async committed => {
    const { useCronTask } = await import("@/hooks/useCronTask");
    const real = await vi.importActual<typeof import("@/hooks/useCronTask")>("@/hooks/useCronTask");
    const client = await import("@/api/cronTaskClient");
    const create = vi.spyOn(client, "createAndStartCronTask");
    const cron = { taskKind: "cron" as const, schedule: { kind: "every" as const, minutes: 10 }, intervalMinutes: 10,
      runMode: "new_session" as const, endConditions: { aiCanExit: true }, notifyEnabled: false };
    const images = [{ id: "photo", file: new File([], "one.png"), preview: "data:image/png;base64,AAAA" }];
    const initialMessage = { ...launchMessage(), cron, images };
    const task = { ...cron, id: "committed", sessionId: "session-selection", workspacePath: "/workspace",
      prompt: initialMessage.text, status: "stopped" as const, executionCount: 0, createdAt: "2026-12-19T00:00:00Z" };
    if (committed) create.mockResolvedValue({ task, error: "scheduler failure" });
    else create.mockRejectedValue(new Error("not created"));
    try {
      const consumed = vi.fn();
      await vi.mocked(useCronTask).withImplementation(real.useCronTask, async () => {
        const view = render(<Harness initialMessage={initialMessage} onInitialMessageConsumed={consumed} />);
        await waitFor(() => expect(consumed).toHaveBeenCalledOnce());
        expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ images }));
        if (committed) expect(mocks.input?.cronTask).toMatchObject({ status: "stopped" });
        else expect(mocks.input?.cronTask).toBeNull();
        await act(async () => { await mocks.input?.onSend("follow-up"); });
        expect(create).toHaveBeenCalledTimes(committed ? 1 : 2);
        expect(mocks.send).toHaveBeenCalledTimes(committed ? 1 : 0);
        view.unmount();
      });
    } finally {
      create.mockRestore();
    }
  });

  it.each([null, "running", "stopped"] as const)("keeps an uncommitted schedule with its prompt (replacement task=%s)", async replacement => {
    mocks.realPicker = true;
    const { useCronTask } = await import("@/hooks/useCronTask");
    const real = await vi.importActual<typeof import("@/hooks/useCronTask")>("@/hooks/useCronTask");
    const client = await import("@/api/cronTaskClient");
    let reject!: (error: Error) => void;
    const create = vi.spyOn(client, "createAndStartCronTask").mockImplementationOnce(
      () => new Promise((_, fail) => { reject = fail; }),
    );
    const cron = { taskKind: "cron" as const, schedule: { kind: "every" as const, minutes: 10 }, intervalMinutes: 10,
      runMode: "single_session" as const, endConditions: { aiCanExit: true }, notifyEnabled: false };
    const initialMessage = { ...launchMessage(), cron };
    try {
      await vi.mocked(useCronTask).withImplementation(real.useCronTask, async () => {
        const view = render(<Harness initialMessage={initialMessage} />);
        await waitFor(() => expect(reject).toBeDefined());
        const composer = view.container.querySelector("textarea")!;
        fireEvent.change(composer, { target: { value: "Later draft" } });
        await act(async () => reject(new Error("not created")));
        expect(composer).toHaveValue("Later draft");
        expect(mocks.input?.cronModeEnabled).toBe(false);
        if (replacement) {
          const task = { ...cron, id: "second", sessionId: "session-selection", workspacePath: "/workspace",
            prompt: "Later draft", status: replacement, executionCount: 0, createdAt: "2026-12-19T00:00:00Z" };
          create.mockResolvedValueOnce({ task, error: null });
          await act(async () => { await mocks.cron.confirm!({ ...cron }); });
          await act(async () => { await mocks.input?.onSend("Later draft"); });
          expect(mocks.input?.cronTask).toMatchObject({ id: task.id });
        }
        fireEvent.change(composer, { target: { value: "" } });
        const restore = screen.getByRole("button", { name: i18n.t("chat:discussionRecovery.restore") });
        fireEvent.click(restore);
        if (replacement === "running") {
          expect(mocks.input?.cronTask).toMatchObject({ id: "second" });
          expect(composer).toHaveValue("");
          expect(restore).toBeVisible();
          expect(create).toHaveBeenCalledTimes(2);
          return;
        }
        expect(composer).toHaveValue(initialMessage.text);
        expect(mocks.input?.cronModeEnabled).toBe(true);
        expect(mocks.input?.cronConfig).toMatchObject({ taskKind: "cron", intervalMinutes: 10 });
        expect(create).toHaveBeenCalledTimes(replacement ? 2 : 1);
      });
    } finally {
      create.mockRestore();
    }
  });

  it.each(["goal", "cron"] as const)("starts a launcher %s without relying on the next render", async taskKind => {
    const cron = { taskKind, schedule: { kind: "every" as const, minutes: 10 }, intervalMinutes: 10,
      runMode: "single_session" as const, endConditions: { aiCanExit: true }, notifyEnabled: false };
    const initialMessage = { ...launchMessage(), cron };
    render(<Harness initialMessage={initialMessage} />);
    await waitFor(() => expect(mocks.cron.enableCronMode).toHaveBeenCalledOnce());
    if (taskKind === "goal") {
      expect(mocks.goal.start).toHaveBeenCalledWith(expect.objectContaining({ taskKind }), initialMessage.text);
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    } else {
      expect(mocks.cron.startTask).toHaveBeenCalledWith(initialMessage.text, undefined);
      expect(mocks.send).not.toHaveBeenCalled();
    }
  });

  it.each(["goal", "cron"] as const)("keeps a staged %s for the composer when elaborating on a selection", async taskKind => {
    Object.assign(mocks.cron.state, { isEnabled: true, config: { taskKind } });
    render(<Harness metadata={ownedMetadata()} />);
    await act(async () => { mocks.elaborate!("selected passage"); });
    expect(mocks.send.mock.calls[0]?.[0]).toContain("> selected passage");
    expect(mocks.cron.startTask).not.toHaveBeenCalled();
    expect(mocks.goal.start).not.toHaveBeenCalled();
    await act(async () => { await mocks.input!.onSend("my draft"); });
    if (taskKind === "goal") {
      expect(mocks.goal.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ taskKind }), "my draft");
    } else {
      expect(mocks.cron.startTask).toHaveBeenCalledExactlyOnceWith("my draft", undefined);
    }
  });

  it("does not consume a pending question when retrying an ordinary failed row", async () => {
    const reply = { questionId: "draft", questionIndex: 0 };
    render(<Harness metadata={ownedMetadata()} historyMessages={[{
      id: "failed", role: "user", timestamp: new Date(), deliveryStatus: "failed", content: "earlier",
    }]} />);
    act(() => mocks.questions!.onCompose(reply, "Choose"));
    await act(async () => { mocks.messageList?.onRetry?.("failed"); });
    expect(mocks.send.mock.calls[0]?.[0]).toBe("earlier");
    expect(mocks.send.mock.calls[0]?.[9]).toBeUndefined();
    await act(async () => { await mocks.input!.onSend("choice"); });
    expect(mocks.send.mock.calls[1]?.[9]).toEqual(reply);
  });

  it("keeps the pending question separate from selection and card actions", async () => {
    const reply = { questionId: "draft", questionIndex: 0 };
    const other = { questionId: "other", questionIndex: 0 };
    render(<Harness metadata={ownedMetadata()} />);
    act(() => mocks.questions!.onCompose(reply, "Choose"));
    await act(async () => { mocks.elaborate!("passage"); });
    expect(mocks.send.mock.calls[0]?.[0]).toMatch(/^> passage/);
    expect(mocks.send.mock.calls[0]?.[9]).toBeUndefined();
    await act(async () => { await mocks.questions!.onReply(other, "card"); });
    expect(mocks.send.mock.calls[1]?.[9]).toEqual(other);
    await act(async () => { await mocks.input!.onSend("choice"); });
    expect(mocks.send.mock.calls[2]?.[0]).toBe("Choose\n\nchoice");
    expect(mocks.send.mock.calls[2]?.[9]).toEqual(reply);
  });

  it.each(["goal", "cron"] as const)("preserves a canceled %s draft and resends only the failed row", async taskKind => {
    Object.assign(mocks.cron.state, { isEnabled: true, config: { taskKind } });
    render(<Harness metadata={ownedMetadata()} historyMessages={[{
      id: "failed", role: "user", timestamp: new Date(), deliveryStatus: "failed", content: "earlier",
      desktopQuery: { visibleText: "earlier", sessionQuotes: [{ kind: "session", sessionId: "source", title: "Original" }] },
    }]} />);
    await act(async () => { mocks.messageList?.onRetry?.("failed"); });
    expect(mocks.send.mock.calls[0]?.[12]).toBe("failed");
    expect(mocks.send.mock.calls[0]?.[15]?.[0].sessionId).toBe("source");
    expect(mocks.goal.start).not.toHaveBeenCalled();
    expect(mocks.cron.startTask).not.toHaveBeenCalled();
    if (taskKind === "goal") mocks.goal.start.mockResolvedValueOnce(null);
    else mocks.cron.startTask.mockResolvedValueOnce(false);
    await act(async () => {
      expect(await mocks.input?.onSend("later")).toBe(false);
    });
    expect(mocks.send).toHaveBeenCalledOnce();
  });

  it.each(["", "same text", "updated reply"])("distinguishes new references from an unconfirmed draft (%s)", async text => {
    const source = { sessionId: "earlier", title: "Earlier chat" };
    const original = text === "updated reply"
      ? { ...source, kind: "message" as const, role: "assistant" as const, messageId: "answer",
          fingerprint: "a".repeat(64), excerpt: "Stream" }
      : { ...source, kind: "session" as const };
    const replacement = original.kind === "message"
      ? { ...original, fingerprint: "b".repeat(64), excerpt: "Stream finished" }
      : { ...original, sessionId: "later" };
    render(<Harness metadata={ownedMetadata()} historyMessages={[{
      id: "lost", role: "user", timestamp: new Date(), deliveryStatus: "failed", deliveryUnconfirmed: true,
      content: text, desktopQuery: { visibleText: text, sessionQuotes: [original] },
    }]} />);
    await act(async () => { await mocks.input?.onSend(text, undefined, undefined, { sessionQuotes: [replacement] }); });
    expect(mocks.send.mock.calls[0]?.[15]).toEqual([replacement]);
    expect(mocks.send.mock.calls[0]?.[12]).toBeUndefined();
    await act(async () => { await mocks.input?.onSend(text, undefined, undefined, { sessionQuotes: [original] }); });
    expect(mocks.send).toHaveBeenCalledOnce();
  });

  it("blocks a schedule when the composer holds a restored quote", async () => {
    mocks.realPicker = true;
    mocks.send.mockResolvedValueOnce(false);
    const initialMessage = {
      ...launchMessage(),
      sessionQuotes: [{ kind: "session" as const, sessionId: "history", title: "Earlier chat" }],
    };
    render(<Harness source="managed-provider" initialMessage={initialMessage} />);
    expect(await screen.findByText("Earlier chat")).toBeVisible();
    await act(async () => { await mocks.cron.confirm!({ taskKind: "cron" }); });
    expect(mocks.cron.enableCronMode).not.toHaveBeenCalled();
    expect(mocks.toast.warning).toHaveBeenCalled();
    expect(screen.getByText("Earlier chat")).toBeVisible();
  });

  it("warns for the currently shared primary and hides quoting for a staged schedule or former primary", async () => {
    vi.stubGlobal("__TAURI__", {});
    try {
      mocks.config.projects[0].agentId = "personal";
      const personal = { id: "personal", name: "Agent", enabled: true, channels: [],
        permissionMode: "auto" as const, primarySessionId: "session-selection",
        primarySessionImBindings: [{ channelId: "test", sessionKey: "dm" }] };
      mocks.config.config.agents = [personal];
      const view = render(<Harness metadata={ownedMetadata()} />);
      expect(mocks.input?.historyQuoteMode).toBe("shared");
      Object.assign(mocks.cron.state, { isEnabled: true, config: { taskKind: "cron" } });
      view.rerender(<Harness metadata={ownedMetadata()} />);
      expect(mocks.input?.historyQuoteMode).toBeUndefined();
      await act(async () => {
        const sessionQuotes = [{ kind: "session" as const, sessionId: "earlier", title: "Earlier chat" }];
        expect(await mocks.input?.onSend("schedule", undefined, undefined, { sessionQuotes })).toBe(false);
      });
      expect(mocks.toast.warning).toHaveBeenCalled();
      expect(mocks.send).not.toHaveBeenCalled();
      Object.assign(mocks.cron.state, { isEnabled: false, config: null });
      mocks.config.config.agents = [{ ...personal, primarySessionId: "other" }];
      act(() => { mocks.publishMetadata!({ ...ownedMetadata(), historyScope: "primary" }); });
      expect(mocks.input?.historyQuoteMode).toBeUndefined();
      const delegated = { ...ownedMetadata(), origin: { kind: "session-inbox", surface: "session_send" } as const };
      act(() => { mocks.publishMetadata!(delegated); });
      expect(mocks.input?.historyQuoteMode).toBeUndefined();
      act(() => { mocks.publishMetadata!({ ...delegated, historyScope: "personal" }); });
      expect(mocks.input?.historyQuoteMode).toBe("personal");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("restores the launcher quote and text in the composer when the first message is rejected", async () => {
    mocks.realPicker = true;
    mocks.send.mockResolvedValueOnce(false);
    const initialMessage = {
      ...launchMessage(),
      sessionQuotes: [{ kind: "session" as const, sessionId: "history", title: "Earlier chat" }],
    };
    render(<Harness source="managed-provider" initialMessage={initialMessage} />);
    expect(await screen.findByText("Earlier chat")).toBeVisible();
    expect(screen.getByDisplayValue(initialMessage.text)).toBeVisible();
    expect(mocks.send).toHaveBeenCalledOnce();
  });

  it("mounts one selection listener for the active Chat and removes it on deactivation", () => {
    const tabs = (active: string) => <>{["a", "b", "c"].map(id => (
      <div key={id} data-testid={id}><Harness sessionId={id} active={active === id} /></div>
    ))}</>;
    const view = render(tabs("a"));
    expect(screen.getByTestId("a")).toContainElement(screen.getByTestId("selection-listener"));
    view.rerender(tabs("b"));
    expect(screen.getByTestId("b")).toContainElement(screen.getByTestId("selection-listener"));
    view.rerender(tabs("none"));
    expect(screen.queryByTestId("selection-listener")).toBeNull();
  });

  it("keeps history quotes and remote mentions when appending selected text to a draft", async () => {
    mocks.realPicker = true;
    mocks.send.mockResolvedValueOnce(false);
    const initialMessage = {
      ...launchMessage(),
      text: "feedback @Agent-id:remote",
      sessionQuotes: [{ kind: "session" as const, sessionId: "history", title: "Earlier chat" }],
      agentMentions: [{
        agent: { selector: "remote", name: "Reviewer", isLocal: false, deviceId: "host",
          deviceName: "host", platform: null, description: "Reviewer", source: null },
        authGeneration: 1, principalId: "user", networkId: "net",
      }],
    };
    vi.stubGlobal("__TAURI__", {});
    try {
      render(<Harness metadata={ownedMetadata()} initialMessage={initialMessage} />);
      const input = await screen.findByDisplayValue(initialMessage.text);
      act(() => mocks.quote!("selected"));
      expect(screen.getByText("Earlier chat")).toBeVisible();
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2));
      const sent = mocks.send.mock.calls[1];
      expect(sent[0]).toContain(initialMessage.text + "\n> selected");
      expect(sent[10]).toEqual(initialMessage.agentMentions);
      expect(sent[15]).toEqual(initialMessage.sessionQuotes);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("recovers the original launcher draft without overwriting later edits", async () => {
    mocks.realPicker = true;
    const { loadAppConfig } = await import("@/config/configService");
    let reject!: (error: Error) => void;
    vi.mocked(loadAppConfig).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    const initialMessage = { ...launchMessage(), mcpEnabledServers: ["slow"],
      sessionQuotes: [{ kind: "session" as const, sessionId: "history", title: "Original quote" }],
      images: [{ id: "launch-image", file: new File([], "launch.png", { type: "image/png" }), preview: "launch.png" }],
    };
    function Owner() {
      const [launch, setLaunch] = useState<InitialMessage | undefined>(initialMessage);
      return <Harness initialMessage={launch} onInitialMessageConsumed={() => setLaunch(undefined)} />;
    }
    const view = render(<Owner />);
    await waitFor(() => expect(reject).toBeDefined());
    const composer = view.container.querySelector("textarea")!;
    expect(composer.readOnly).toBe(false);
    fireEvent.change(composer, { target: { value: "Later draft" } });
    await act(async () => reject(new Error("config unavailable")));
    const restore = screen.getByRole("button", { name: i18n.t("chat:discussionRecovery.restore") });
    fireEvent.click(restore);
    expect(composer).toHaveValue("Later draft");
    expect(screen.queryByText("Original quote")).toBeNull();
    fireEvent.change(composer, { target: { value: "" } });
    fireEvent.click(restore);
    expect(restore).not.toBeInTheDocument();
    expect(screen.getByText("Original quote")).toBeVisible();
    expect(view.container.querySelector('img[src="launch.png"]')).toBeTruthy();
    expect(composer).toHaveValue(initialMessage.text);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it.each(["cron", "goal"] as const)("starts a %s instead of retrying an unconfirmed message with the same prompt", async taskKind => {
    Object.assign(mocks.cron.state, { isEnabled: true, config: { taskKind } });
    render(<Harness metadata={ownedMetadata()} historyMessages={[{
      id: "lost", role: "user", timestamp: new Date(), deliveryStatus: "failed", deliveryUnconfirmed: true, content: "same",
    }]} />);
    await act(async () => { await mocks.input?.onSend("same"); });
    if (taskKind === "goal") {
      expect(mocks.goal.start).toHaveBeenCalledWith(expect.objectContaining({ taskKind }), "same");
      expect(mocks.send).toHaveBeenCalledOnce();
      expect(mocks.send.mock.calls[0]?.[12]).toBeUndefined();
    } else {
      expect(mocks.cron.startTask).toHaveBeenCalledExactlyOnceWith("same", undefined);
      expect(mocks.send).not.toHaveBeenCalled();
    }
  });

  it("leaves a new draft alone when an already submitted launch fails late", async () => {
    mocks.realPicker = true;
    let fail!: () => void;
    mocks.send.mockImplementationOnce((...args) => {
      args[14]?.();
      return new Promise<boolean>(resolve => { fail = () => resolve(false); });
    });
    const initialMessage = {
      ...launchMessage(),
      sessionQuotes: [{ kind: "session" as const, sessionId: "history", title: "Earlier chat" }],
    };
    const consumed = vi.fn();
    const view = render(<Harness source="managed-provider" initialMessage={initialMessage} onInitialMessageConsumed={consumed} />);
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    const composer = view.container.querySelector("textarea")!;
    fireEvent.change(composer, { target: { value: "Next draft" } });
    await act(async () => fail());
    expect(composer).toHaveValue("Next draft");
    expect(screen.queryByText("Earlier chat")).toBeNull();
    expect(consumed).toHaveBeenCalledOnce();
  });

  it("waits for the launch runtime source, then sends once without waiting for metadata", async () => {
    const initialMessage = launchMessage();
    const view = render(
      <Harness source="system-cli" initialMessage={initialMessage} />,
    );
    await act(async () => {});
    expect(mocks.send).not.toHaveBeenCalled();
    view.rerender(
      <Harness source="managed-provider" initialMessage={initialMessage} />,
    );
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[3]).toBe(chosenModel);
    view.rerender(
      <Harness source="managed-provider" initialMessage={initialMessage} />,
    );
    expect(mocks.send).toHaveBeenCalledOnce();
  });

  it.each(["identity-only", "source-only"] as const)(
    "recognizes a Managed adoption from %s metadata",
    async (shape) => {
      const get = mocks.get.getMockImplementation()!;
      mocks.get.mockImplementation(async (path: string) => {
        const response = await get(path);
        if (path !== "/api/session/config") return response;
        return shape === "identity-only"
          ? {
              ...response,
              runtimeSource: undefined,
              providerId: "old-api",
              model: "mimo-v2.5",
            }
          : { ...response, providerExecutionIdentity: undefined };
      });
      const adopted = vi.fn();
      render(
        <Harness
          sidecarConfigDisposition="adopt"
          onSidecarConfigAdopted={adopted}
        />,
      );
      await waitFor(() => expect(adopted).toHaveBeenCalledOnce());
      expect(screen.getByTestId("model")).toHaveTextContent(chosenModel);
      expect(screen.getByTestId("provider")).toHaveTextContent("codex-sub");
      fireEvent.click(screen.getByText("Send"));
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      expect(mocks.send.mock.calls[0]?.[3]).toBe(chosenModel);
    },
  );

  it.each(["builtin", "dsh"] as const)(
    "keeps the existing %s model fallback when the launch has no explicit selection",
    async (runtime) => {
      render(
        <Harness
          runtime={runtime}
          source={runtime === "dsh" ? "integrated" : null}
          initialMessage={{ text: "feedback" }}
        />,
      );
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      expect(mocks.send.mock.calls[0]?.[3]).toBe("mimo-v2.5");
      expect(mocks.send.mock.calls[0]?.[7]).toMatchObject({
        providerId: "old-api",
        model: "mimo-v2.5",
      });
    },
  );

  it.each(["builtin", "dsh", "codex"] as const)(
    "preserves %s launch selection and send routing",
    async (runtime) => {
      const external = runtime === "codex";
      const source = external
        ? "system-cli"
        : runtime === "dsh"
          ? "integrated"
          : null;
      render(
        <Harness
          runtime={runtime}
          source={source}
          initialMessage={{
            text: "launch",
            // A CLI launch keeps its runtime model even if an old producer
            // carries a dormant product selection alongside it.
            ...(external ? { runtimeModel: chosenModel } : {}),
            builtinSelection: {
              providerId: "old-api",
              model: "explicit-api-model",
            },
          }}
        />,
      );
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      expect(mocks.send.mock.calls[0]?.[3]).toBe(
        external ? chosenModel : "explicit-api-model",
      );
      expect(mocks.send.mock.calls[0]?.[7]).toEqual(
        external
          ? undefined
          : {
              kind: "provider",
              providerId: "old-api",
              model: "explicit-api-model",
            },
      );
      expect(screen.getByTestId("model")).toHaveTextContent(
        external ? chosenModel : "explicit-api-model",
      );
    },
  );

  it.each(["builtin", "dsh", "codex"] as const)(
    "preserves %s adoption and ordinary sending",
    async (runtime) => {
      const external = runtime === "codex";
      const source = external
        ? "system-cli"
        : runtime === "dsh"
          ? "integrated"
          : null;
      const model = external ? chosenModel : "mimo-v2.5";
      const selectedModel = external ? "before-adopt" : model;
      const permission = external
        ? "full-auto"
        : runtime === "dsh"
          ? "workspace-autonomous"
          : "plan";
      const get = mocks.get.getMockImplementation()!;
      mocks.get.mockImplementation(async (path: string) =>
        path === "/api/session/config"
          ? {
              success: true,
              runtime,
              runtimeSource: source,
              model,
              permissionMode: permission,
              providerId: "old-api",
            }
          : get(path),
      );
      const adopted = vi.fn();
      const metadata: SessionMetadata = {
        ...ownedMetadata("before-adopt"),
        runtime,
        runtimeSource: source ?? undefined,
        providerExecutionIdentity: undefined,
        providerId: "old-api",
        permissionMode: permission,
        providerRoute: external
          ? undefined
          : { kind: "provider", providerId: "old-api", model: "before-adopt" },
      };
      render(
        <Harness
          runtime={runtime}
          source={source}
          metadata={metadata}
          sidecarConfigDisposition="adopt"
          onSidecarConfigAdopted={adopted}
        />,
      );
      await waitFor(() => expect(adopted).toHaveBeenCalledOnce());
      expect(screen.getByTestId("model")).toHaveTextContent(selectedModel);
      expect(screen.getByTestId("permission")).toHaveTextContent(permission);
      fireEvent.click(screen.getByText("Send"));
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      expect(mocks.send.mock.calls[0]?.[3]).toBe(selectedModel);
      expect(mocks.send.mock.calls[0]?.[2]).toBe(permission);
    },
  );

  it('ignores an earlier adoption after the same Session starts adopting again', async () => {
    const reads: Array<(snapshot: unknown) => void> = [];
    const get = mocks.get.getMockImplementation()!;
    mocks.get.mockImplementation((path: string) => path === '/api/session/config'
      ? new Promise(resolve => reads.push(resolve)) : get(path));
    const adopted = vi.fn();
    const view = (state: 'adopt' | 'pending') => <Harness metadata={ownedMetadata()}
      sidecarConfigDisposition={state} onSidecarConfigAdopted={adopted} />;
    const tab = render(view('adopt'));
    tab.rerender(view('pending'));
    tab.rerender(view('adopt'));
    expect(reads).toHaveLength(2);
    await act(async () => reads[0]({ ...ownedMetadata(laterModel), success: true }));
    expect(adopted).not.toHaveBeenCalled();
    await act(async () => reads[1]({ ...ownedMetadata(chosenModel), success: true }));
    expect(adopted).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByText('Send'));
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[3]).toBe(chosenModel);
  });

  it('keeps the native default intent when adopting a running system Codex session', async () => {
    const get = mocks.get.getMockImplementation()!;
    mocks.get.mockImplementation(async (path: string) => path === '/api/session/config'
      ? { success: true, runtime: 'codex', runtimeSource: 'system-cli', model: chosenModel, permissionMode: 'suggest' }
      : get(path));
    const adopted = vi.fn();
    render(<Harness source="system-cli" metadata={{
      ...ownedMetadata(), runtimeSource: 'system-cli', providerId: undefined,
      providerExecutionIdentity: undefined, model: undefined,
    }} sidecarConfigDisposition="adopt" onSidecarConfigAdopted={adopted} />);
    await waitFor(() => expect(adopted).toHaveBeenCalledOnce());
    expect(mocks.input?.selectedModel).toBeUndefined();
    fireEvent.click(screen.getByText('Send'));
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[3]).toBeUndefined();
  });

  it("lets an explicit model switch update the owned snapshot and subsequent send", async () => {
    render(
      <Harness metadata={ownedMetadata()} sidecarConfigDisposition="push" />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("model")).toHaveTextContent(chosenModel),
    );
    await act(async () => {
      await mocks.input?.onBuiltinModelSelect?.({
        providerId: "codex-sub",
        model: laterModel,
      });
    });
    expect(mocks.patchSession).toHaveBeenCalledWith(
      "session-selection",
      expect.objectContaining({
        providerExecutionIdentity: { ...identity, model: laterModel },
        model: laterModel,
      }),
      { type: "tab", id: "tab-selection" },
    );
    expect(screen.getByTestId("model")).toHaveTextContent(laterModel);
    fireEvent.click(screen.getByText("Send"));
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[3]).toBe(laterModel);
  });

  it.each([
    ["existing snapshot", true, false],
    ["same-millisecond publication", true, true],
    ["newly materialized snapshot", false, false],
  ] as const)(
    "keeps a committed model switch when an older Managed adoption finishes later (%s)",
    async (_scenario, hasInitialSnapshot, sameTimestamp) => {
      const get = mocks.get.getMockImplementation()!;
      const oldConfig = {
        ...(await get("/api/session/config")),
        permissionMode: "auto-edit",
      };
      let finishAdoption!: (value: unknown) => void;
      const pending = new Promise((resolve) => {
        finishAdoption = resolve;
      });
      mocks.get.mockImplementation((path: string) =>
        path === "/api/session/config" ? pending : get(path),
      );
      mocks.config.projects[0].agentId = "workspace-agent";
      mocks.config.config.agents = [{
        id: "workspace-agent", name: "Agent", enabled: true, channels: [], permissionMode: "auto",
        runtime: "codex", runtimePreference: { family: "managed-provider", id: "managed-codex" },
        runtimeConfig: { source: "managed-provider", model: chosenModel },
      }];
      if (sameTimestamp) {
        mocks.patchSession.mockImplementation(
          async (_id: string, patch: Partial<SessionMetadata>) => ({
            ...ownedMetadata(),
            ...patch,
          }),
        );
      }
      const adopted = vi.fn();
      render(
        <Harness
          metadata={hasInitialSnapshot ? ownedMetadata() : null}
          sidecarConfigDisposition="adopt"
          onSidecarConfigAdopted={adopted}
        />,
      );
      await waitFor(() =>
        expect(screen.getByTestId("model")).toHaveTextContent(chosenModel),
      );
      await act(async () => {
        await mocks.input?.onBuiltinModelSelect?.({
          providerId: "codex-sub",
          model: laterModel,
        });
      });
      expect(mocks.patchSession).toHaveBeenCalledOnce();
      await act(async () => {
        finishAdoption(oldConfig);
        await pending;
      });
      expect(adopted).toHaveBeenCalledOnce();
      fireEvent.click(screen.getByText("Send"));
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      expect(mocks.send.mock.calls[0]?.[3]).toBe(laterModel);
      expect(mocks.send.mock.calls[0]?.[2]).toBe("auto-edit");
    },
  );

  it("preserves committed permission and effort changes without skipping tool adoption", async () => {
    const get = mocks.get.getMockImplementation()!;
    const response = {
      ...(await get("/api/session/config")),
      mcpServerIds: ["adopted-mcp"],
      enabledOfficialToolIds: ["image-understanding"],
    };
    let finishAdoption!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      finishAdoption = resolve;
    });
    mocks.get.mockImplementation((path: string) =>
      path === "/api/session/config" ? pending : get(path),
    );
    let metadata = ownedMetadata();
    // Snapshot publication can share a timestamp; the values carry the change.
    mocks.patchSession.mockImplementation(
      async (_id: string, patch: Partial<SessionMetadata>) => {
        metadata = { ...metadata, ...patch };
        return metadata;
      },
    );
    const adopted = vi.fn();
    render(
      <Harness
        metadata={metadata}
        sidecarConfigDisposition="adopt"
        onSidecarConfigAdopted={adopted}
      />,
    );
    await act(async () => {
      await mocks.input?.onPermissionModeChange?.("no-restrictions");
    });
    await act(async () => {
      await mocks.input?.onReasoningEffortChange?.("high");
    });
    expect(mocks.patchSession).toHaveBeenCalledTimes(2);
    await act(async () => {
      finishAdoption(response);
      await pending;
    });
    expect(adopted).toHaveBeenCalledOnce();
    expect(mocks.input?.permissionMode).toBe("no-restrictions");
    expect(mocks.input?.reasoningEffort).toBe("high");
    expect(mocks.input?.workspaceMcpEnabled).toEqual(["adopted-mcp"]);
    expect(mocks.input?.workspaceOfficialToolEnabled).toEqual([
      "image-understanding",
    ]);
    fireEvent.click(screen.getByText("Send"));
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[2]).toBe("no-restrictions");
    expect(mocks.send.mock.calls[0]?.[6]).toBe("high");
  });

  it.each([true, false])(
    "keeps launch and follow-up payloads consistent when connected before adoption: %s",
    async (connected) => {
      const initialMessage = launchMessage();
      const adopted = vi.fn();
      const consumed = vi.fn();
      const view = render(
        <Harness
          connected={connected}
          initialMessage={initialMessage}
          onInitialMessageConsumed={consumed}
          sidecarConfigDisposition="adopt"
          onSidecarConfigAdopted={adopted}
        />,
      );
      await waitFor(() => expect(adopted).toHaveBeenCalledOnce());
      if (!connected) {
        expect(mocks.send).not.toHaveBeenCalled();
        view.rerender(
          <Harness
            initialMessage={initialMessage}
            onInitialMessageConsumed={consumed}
            sidecarConfigDisposition="push"
          />,
        );
      }
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      expect(mocks.send.mock.calls[0]?.[3]).toBe(chosenModel);
      expect(consumed).toHaveBeenCalledOnce();
      view.rerender(<Harness sidecarConfigDisposition="push" />);
      fireEvent.click(screen.getByText("Send"));
      await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2));
      expect(mocks.send.mock.calls[1]?.[3]).toBe(chosenModel);
    },
  );

  it("keeps ChatBootOverlay hidden during live-recovery wake while still blocking sends and surfacing non-parking failure inline", async () => {
    const retryRestore = vi.fn(async () => ({
      restored: true,
      targetMessagePresent: null,
    }));
    const view = render(
      <Harness
        connected
        restoring
        restoreMode="initial"
        retryCurrentSessionRestore={retryRestore}
      />,
    );
    expect(screen.getByTestId("chat-boot-overlay")).toHaveAttribute("data-show", "true");

    // Initial load settles → boot overlay dismisses.
    view.rerender(
      <Harness
        connected
        restoring={false}
        restoreMode="initial"
        retryCurrentSessionRestore={retryRestore}
      />,
    );
    expect(screen.getByTestId("chat-boot-overlay")).toHaveAttribute("data-show", "false");

    // Hibernated tab wake phase 1 (transport paused while sidecar respawns):
    // boot overlay stays hidden and sends stay blocked.
    view.rerender(
      <Harness
        connected={false}
        restoring={false}
        restoreMode="live-recovery"
        transportPaused
        parkingOwned
        retryCurrentSessionRestore={retryRestore}
      />,
    );
    expect(screen.getByTestId("chat-boot-overlay")).toHaveAttribute("data-show", "false");
    expect(mocks.input?.sendBlocked).toBe(true);
    fireEvent.click(screen.getByText("Send"));
    expect(mocks.send).not.toHaveBeenCalled();

    // Hibernated tab wake phase 2 (live-recovery REST reconcile in flight):
    // boot overlay MUST stay hidden (no blank/300ms fade flash) while sends stay blocked.
    view.rerender(
      <Harness
        connected
        restoring
        restoreMode="live-recovery"
        transportPaused={false}
        parkingOwned
        retryCurrentSessionRestore={retryRestore}
      />,
    );
    expect(screen.getByTestId("chat-boot-overlay")).toHaveAttribute("data-show", "false");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(mocks.input?.sendBlocked).toBe(true);

    // Wake REST failure owned by parking yields to tabModule's wake-failure banner.
    view.rerender(
      <Harness
        connected={false}
        restoring
        restoreMode="live-recovery"
        restoreError="snapshot failed"
        transportPaused
        parkingOwned
        retryCurrentSessionRestore={retryRestore}
      />,
    );
    expect(screen.getByTestId("chat-boot-overlay")).toHaveAttribute("data-show", "false");
    expect(screen.queryByRole("alert")).toBeNull();

    // Non-hibernation live-recovery failure surfaces one non-blocking inline alert with retry.
    view.rerender(
      <Harness
        connected
        restoring
        restoreMode="live-recovery"
        restoreError="snapshot failed"
        transportPaused={false}
        parkingOwned={false}
        retryCurrentSessionRestore={retryRestore}
      />,
    );
    expect(screen.getByTestId("chat-boot-overlay")).toHaveAttribute("data-show", "false");
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("snapshot failed");
    const retryButton = alert.querySelector("button");
    expect(retryButton).not.toBeNull();
    fireEvent.click(retryButton!);
    expect(retryRestore).toHaveBeenCalledOnce();
  });

  it("checks live tab capacity before persisting a branch and allows a later retry", async () => {
    const checkForkTabCapacity = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const onForkSession = vi.fn(async () => true);
    render(
      <Harness
        checkForkTabCapacity={checkForkTabCapacity}
        onForkSession={onForkSession}
        historyMessages={[
          { id: "user-turn", role: "user", content: "question", timestamp: new Date(0) },
          { id: "assistant-turn", role: "assistant", content: "reply", timestamp: new Date(1) },
        ]}
      />,
    );
    const confirm = () => {
      act(() => { mocks.messageList?.onFork?.("assistant-turn"); });
      fireEvent.click(screen.getByRole("button", { name: i18n.t("chat:shell.dialogs.fork.confirm") }));
    };
    confirm();
    expect(mocks.post.mock.calls.filter(([url]) => url === "/sessions/fork")).toHaveLength(0);
    expect(checkForkTabCapacity).toHaveBeenCalledOnce();
    expect(onForkSession).not.toHaveBeenCalled();

    mocks.post.mockResolvedValueOnce({ success: true, newSessionId: "branch", agentDir: "/test" });
    confirm();
    await waitFor(() => expect(onForkSession).toHaveBeenCalledWith("branch", "/test", "Fork"));
    expect(mocks.post.mock.calls.filter(([url]) => url === "/sessions/fork")).toHaveLength(1);
  });

  it("keeps recovery reachable and preserves the turn error while history writes are blocked", () => {
    const historyMessages: TabContextValue["historyMessages"] = [
      { id: "user-turn", role: "user", content: "question", timestamp: new Date(0) },
      { id: "assistant-turn", role: "assistant", content: "partial reply", timestamp: new Date(1) },
    ];
    const retryRestore = vi.fn(async () => ({ restored: true, targetMessagePresent: null }));
    const chat = (restoring = false) => (
      <Harness
        historyMessages={historyMessages}
        agentError="original turn failure"
        restoring={restoring}
        restoreMode="live-recovery"
        restoreError={restoring ? "snapshot failed" : null}
        retryCurrentSessionRestore={retryRestore}
      />
    );
    const { rerender } = render(chat());
    const resend = screen.getByRole("button", { name: i18n.t("chat:shell.agentError.resend") });
    const forkConfirm = i18n.t("chat:shell.dialogs.fork.confirm");
    expect(resend).toBeEnabled();
    expect(mocks.messageList?.onRewind).toBeTypeOf("function");
    expect(mocks.messageList?.onRetry).toBeTypeOf("function");
    expect(mocks.messageList?.onFork).toBeTypeOf("function");
    act(() => { mocks.messageList?.onFork?.("assistant-turn"); });
    expect(screen.getByRole("button", { name: forkConfirm })).toBeVisible();

    rerender(chat(true));
    expect(resend).toBeDisabled();
    fireEvent.click(resend);
    expect(screen.getByText("original turn failure")).toBeVisible();
    expect(mocks.setAgentError).not.toHaveBeenCalled();
    expect(mocks.messageList?.onRewind).toBeUndefined();
    expect(mocks.messageList?.onRetry).toBeUndefined();
    expect(mocks.messageList?.onFork).toBeUndefined();
    expect(mocks.messageList?.exitPlanResponseBlocked).toBe(true);
    expect(screen.queryByRole("button", { name: forkConfirm })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: i18n.t("chat:shell.boot.retry") }));
    expect(retryRestore).toHaveBeenCalledOnce();

    rerender(chat());
    expect(resend).toBeEnabled();
    expect(mocks.messageList?.onFork).toBeTypeOf("function");
    expect(mocks.messageList?.exitPlanResponseBlocked).toBe(false);
  });

  it.each([
    {
      name: "historical primary query",
      content: '<system-reminder>\n<SIBLING_SESSIONS version="1">Private session context</SIBLING_SESSIONS>\n</system-reminder>\nTranscript question',
      expectedDraft: "Transcript question",
    },
    {
      name: "annotated query with literal markup",
      content: "<system-reminder><AGENT_MENTIONS>Private context</AGENT_MENTIONS></system-reminder>\nNormalized content",
      desktopQuery: { visibleText: "<system-reminder>Typed example</system-reminder>" },
      expectedDraft: "<system-reminder>Typed example</system-reminder>",
    },
    {
      name: "visible session request",
      content: '<system-reminder><myagents-session-event type="send.request"><payload>Visible request</payload><event-summary>Private context</event-summary></myagents-session-event></system-reminder>',
      expectedDraft: "Visible request",
    },
  ])("restores only visible user text after rewind for $name", async ({ content, desktopQuery, expectedDraft }) => {
    mocks.realPicker = true;
    const historyMessages: TabContextValue["historyMessages"] = [
      {
        id: "user-turn",
        role: "user",
        content,
        timestamp: new Date(0),
        desktopQuery,
      },
      { id: "assistant-turn", role: "assistant", content: "Previous reply", timestamp: new Date(1) },
    ];
    const view = render(<Harness metadata={ownedMetadata()} historyMessages={historyMessages} />);

    act(() => { mocks.messageList?.onRewind?.("user-turn"); });
    fireEvent.click(screen.getByRole("button", { name: i18n.t("chat:shell.dialogs.codexRewind.confirm") }));

    await waitFor(() => expect(view.container.querySelector("textarea")).toHaveValue(expectedDraft));
    expect(mocks.post).toHaveBeenCalledWith("/chat/rewind", { userMessageId: "user-turn" });
  });

  it("keeps failed inputs individually retryable after choosing an earlier rewind boundary", async () => {
    const { NATIVE_RESUME_BOUNDARY_MESSAGE } = await import("../../shared/nativeResumeBoundary");
    const historyMessages: TabContextValue["historyMessages"] = [
      { id: "original", role: "user", content: "original", timestamp: new Date(0) },
      { id: "reply", role: "assistant", content: "reply", timestamp: new Date(1) },
      { id: "unsent", role: "user", content: "prepared", desktopQuery: { visibleText: "Question" },
        timestamp: new Date(2), deliveryStatus: "failed" },
      { id: "other", role: "user", content: "Another", timestamp: new Date(3), deliveryStatus: "failed" },
    ];
    const view = render(<Harness metadata={ownedMetadata()} historyMessages={historyMessages} agentError={NATIVE_RESUME_BOUNDARY_MESSAGE} />);
    expect(screen.queryByRole("button", { name: i18n.t("chat:shell.agentError.resend") })).toBeNull();
    act(() => { mocks.messageList?.onRewind?.("original"); });
    fireEvent.click(screen.getByRole("button", { name: i18n.t("chat:shell.dialogs.codexRewind.confirm") }));
    await waitFor(() => expect(mocks.setAgentError).toHaveBeenCalledWith(null));
    view.rerender(<Harness metadata={ownedMetadata()} historyMessages={historyMessages.slice(2)} />);
    act(() => { mocks.messageList?.onRetry?.("unsent"); });
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[0]).toBe("Question");
    expect(mocks.send.mock.calls[0]?.[12]).toBe("unsent");
  });

  it("resends the original input of an undelivered prepared query", async () => {
    const historyMessages: TabContextValue["historyMessages"] = [{
      id: "failed-turn",
      role: "user",
      content: "<system-reminder><AGENT_MENTIONS>Private context</AGENT_MENTIONS></system-reminder>\nQuestion",
      timestamp: new Date(0),
      desktopQuery: { visibleText: "Question" },
      deliveryStatus: "failed",
    }];
    render(<Harness metadata={ownedMetadata()} historyMessages={historyMessages} agentError="Turn not delivered" />);

    fireEvent.click(screen.getByRole("button", { name: i18n.t("chat:shell.agentError.resend") }));

    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[0]).toBe("Question");
    expect(mocks.send.mock.calls[0]?.[12]).toBe("failed-turn");
  });

  function pastePendingImage(composer: HTMLTextAreaElement) {
    let finish!: () => void;
    const read = vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementationOnce(function (this: FileReader) {
      finish = () => {
        Object.defineProperty(this, "result", { value: "data:image/png;base64,YWJj" });
        this.dispatchEvent(new ProgressEvent("load"));
      };
    });
    try {
      fireEvent.paste(composer, { clipboardData: { items: [
        { kind: "file", getAsFile: () => new File(["data"], "pending.png", { type: "image/png" }) },
      ] } });
    } finally {
      read.mockRestore();
    }
    return finish;
  }

  it.each(["untouched", "edited", "image", "importing", "rejected", "committed"] as const)(
    "checks the live composer before rolling back a native rewind (%s)", async scenario => {
      mocks.realPicker = true;
      const historyMessages: TabContextValue["historyMessages"] = [
        { id: "turn", role: "user", content: "old message", timestamp: new Date(0) },
        { id: "reply", role: "assistant", content: "reply", timestamp: new Date(1) },
      ];
      const retryCurrentSessionRestore = vi.fn(async () => ({ restored: true, targetMessagePresent: false }));
      const view = render(<Harness metadata={ownedMetadata()} historyMessages={historyMessages}
        retryCurrentSessionRestore={retryCurrentSessionRestore} />);
      const composer = view.container.querySelector("textarea")!;
      fireEvent.change(composer, { target: { value: "before rewind" } });
      let finish!: () => void;
      mocks.post.mockImplementationOnce(<T,>() => new Promise<T>((resolve, reject) => {
        finish = () => {
          if (scenario === "committed") reject(new Error("disconnected"));
          else if (scenario === "rejected") resolve({ success: false } as T);
          else reject({ status: 409, errorCode: "anchor_unavailable" });
        };
      }));
      act(() => { mocks.messageList!.onRewind!("turn"); });
      fireEvent.click(screen.getByRole("button", { name: i18n.t("chat:shell.dialogs.codexRewind.confirm") }));
      expect(composer).toHaveValue("old message");
      if (scenario === "edited" || scenario === "rejected") {
        fireEvent.change(composer, { target: { value: "later" } });
      }
      if (scenario === "image") {
        fireEvent.paste(composer, { clipboardData: { items: [
          { kind: "file", getAsFile: () => new File(["data"], "new.png", { type: "image/png" }) },
        ] } });
        await screen.findByRole("button", { name: "new.png" });
      }
      const finishPaste = scenario === "importing" ? pastePendingImage(composer) : null;
      await act(async () => finish());
      if (finishPaste) {
        act(finishPaste);
        expect(screen.getByRole("button", { name: "pending.png" })).toBeVisible();
      }
      if (scenario === "image") expect(screen.getByRole("button", { name: "new.png" })).toBeVisible();
      if (scenario === "committed") expect(retryCurrentSessionRestore).toHaveBeenCalledWith("turn");
      expect(composer).toHaveValue(scenario === "untouched" ? "before rewind"
        : scenario === "edited" || scenario === "rejected" ? "later" : "old message");
    },
  );

  it.each(["reading", "committing"])("defers cancellation while a pasted image is %s", async stage => {
    mocks.realPicker = true;
    const pending = Promise.withResolvers<string>();
    const queuedMessages = [{ queueId: "first", timestamp: 0, text: "first draft" }];
    const view = render(<Harness metadata={ownedMetadata()} queuedMessages={queuedMessages}
      cancelQueuedMessage={() => pending.promise} />);
    const composer = view.container.querySelector("textarea")!;
    fireEvent.click(screen.getByRole("button", { name: i18n.t("chat:shell.queue.cancelQueued") }));
    const finishPaste = pastePendingImage(composer);
    await act(async () => {
      if (stage === "committing") finishPaste();
      pending.resolve("first draft");
    });
    if (stage === "reading") act(finishPaste);
    expect(screen.getByRole("button", { name: "pending.png" })).toBeVisible();
    expect(composer).toHaveValue("");
    fireEvent.click(screen.getByTitle(i18n.t("chat:input.deleteImage")));
    fireEvent.click(screen.getByRole("button", { name: i18n.t("chat:discussionRecovery.restore") }));
    expect(composer).toHaveValue("first draft");
  });

  it("keeps the later text and image until the canceled draft is explicitly restored", async () => {
    mocks.realPicker = true;
    let resolve!: (text: string) => void;
    const cancelQueuedMessage = vi.fn(() => new Promise<string>(done => { resolve = done; }));
    const queuedMessages: TabContextValue["queuedMessages"] = [
      { queueId: "first", timestamp: 0, text: "first draft",
        sessionQuotes: [{ kind: "session", sessionId: "earlier", title: "Earlier chat" }] },
      { queueId: "second", timestamp: 1, text: "second draft" },
    ];
    const view = render(<Harness metadata={ownedMetadata()} queuedMessages={queuedMessages} cancelQueuedMessage={cancelQueuedMessage} />);
    const composer = view.container.querySelector("textarea")!;
    const [first, second] = screen.getAllByRole("button", { name: i18n.t("chat:shell.queue.cancelQueued") });
    fireEvent.click(first);
    fireEvent.click(second);
    fireEvent.change(composer, { target: { value: "later draft" } });
    fireEvent.paste(composer, { clipboardData: { items: [
      { kind: "file", getAsFile: () => new File(["data"], "later.png", { type: "image/png" }) },
    ] } });
    await screen.findByRole("button", { name: "later.png" });
    await act(async () => resolve("first draft"));
    fireEvent.click(second);
    expect(cancelQueuedMessage).toHaveBeenCalledExactlyOnceWith("first");
    const restore = screen.getByRole("button", { name: i18n.t("chat:discussionRecovery.restore") });
    fireEvent.click(restore);
    expect(composer).toHaveValue("later draft");
    expect(screen.queryByText("Earlier chat")).toBeNull();
    fireEvent.change(composer, { target: { value: "" } });
    fireEvent.click(restore);
    expect(screen.getByRole("button", { name: "later.png" })).toBeVisible();
    fireEvent.click(screen.getByTitle(i18n.t("chat:input.deleteImage")));
    fireEvent.click(restore);
    expect(composer).toHaveValue("first draft");
    expect(screen.getByText("Earlier chat")).toBeVisible();
    expect(restore).not.toBeInTheDocument();
  });

  it("defers cancellation for an empty question reply and discards the restore on session change", async () => {
    mocks.realPicker = true;
    const queuedMessages = [{ queueId: "first", timestamp: 0, text: "first draft" }];
    const view = render(<Harness metadata={ownedMetadata()} queuedMessages={queuedMessages}
      cancelQueuedMessage={async () => "first draft"} />);
    act(() => mocks.questions!.onCompose({ questionId: "q", questionIndex: 0 }, "Choose"));
    fireEvent.click(screen.getByRole("button", { name: i18n.t("chat:shell.queue.cancelQueued") }));
    const restore = await screen.findByRole("button", { name: i18n.t("chat:discussionRecovery.restore") });
    expect(screen.getByTitle("Choose")).toBeVisible();
    expect(view.container.querySelector("textarea")).toHaveValue("");
    view.rerender(<Harness sessionId="next" />);
    expect(restore).not.toBeInTheDocument();
    expect(view.container.querySelector("textarea")).toHaveValue("");
  });

  it("restores an attachment when cancellation succeeds with empty text", async () => {
    mocks.realPicker = true;
    const cancelQueuedMessage = vi.fn(async () => "");
    const queuedMessages: TabContextValue["queuedMessages"] = [{
      queueId: "image-turn",
      timestamp: 0,
      text: "",
      images: [{ id: "image", name: "photo.png", preview: "data:image/png;base64,AA==" }],
    }];
    const view = render(<Harness
      metadata={ownedMetadata()}
      queuedMessages={queuedMessages}
      cancelQueuedMessage={cancelQueuedMessage}
    />);

    fireEvent.click(screen.getByRole("button", { name: i18n.t("chat:shell.queue.cancelQueued") }));

    expect(await screen.findByRole("button", { name: "photo.png" })).toBeVisible();
    expect(view.container.querySelector("textarea")).toHaveValue("");
    expect(cancelQueuedMessage).toHaveBeenCalledWith("image-turn");
  });

  it("dismisses startup overlay and hides dead retry when a deferred-then-parked tab wake fails", () => {
    const retryRestore = vi.fn(async () => ({
      restored: false,
      targetMessagePresent: null,
    }));
    const view = render(
      <Harness
        connected={false}
        restoring={false}
        restoreMode="live-recovery"
        transportPaused
        parkingOwned
        wakeFailed={false}
        retryCurrentSessionRestore={retryRestore}
      />,
    );
    // Deferred first mount while waking: boot overlay stays up with no error.
    expect(screen.getByTestId("chat-boot-overlay")).toHaveAttribute("data-show", "true");
    expect(screen.getByTestId("chat-boot-overlay")).toHaveAttribute("data-error", "");

    // Wake REST fails -> parking marks wakeFailed: true -> boot overlay dismisses
    // so tabModule's wake-failure banner is immediately unobstructed.
    view.rerender(
      <Harness
        connected={false}
        restoring
        restoreMode="live-recovery"
        restoreError="snapshot failed"
        transportPaused
        parkingOwned
        wakeFailed
        retryCurrentSessionRestore={retryRestore}
      />,
    );
    expect(screen.getByTestId("chat-boot-overlay")).toHaveAttribute("data-show", "false");
    expect(screen.getByTestId("chat-boot-overlay")).toHaveAttribute("data-error", "");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
