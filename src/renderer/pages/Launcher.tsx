import { agentRuntimePreferenceForRuntime } from '../../shared/integrated-runtimes/identity';
import { CODEX_SUBSCRIPTION_PROVIDER_ID, getManagedCodexProviderReadiness } from '../../shared/config-types';
import { isDshReadyForLaunch, runtimeChoicePatch, runtimeOption, type RuntimeOption } from '@/components/runtimePresentation';
import { resolveDefaultWorkspaceProject } from '@/components/launcher/WorkspaceSelector';
import { codexTierAfterModelChange } from '../../shared/codexSpeed';
import { modelEffortChoices, reasoningEffortAfterModelChange } from '../../shared/reasoningEffort';
import { resolveDefaultMcpSelection } from '../../shared/mcpSelection';
import { resolveAntigravityModelSelection } from '../../shared/antigravityModelCatalog';
/**
 * Launcher - Main entry page for MyAgents
 * Lightweight new-work page. Global navigation and workspace/session history
 * live in the App Shell sidebar; this page owns only launch composition.
 */

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { perfMark } from '@/utils/perfMark';
import { RENDERER_PERF_PHASE } from '../../shared/perfTrace';

import { track } from '@/analytics';
import type { EntryIntent, Surface } from '@/analytics';
import { type ImageAttachment } from '@/components/SimpleChatInput';
import { projectTaskExecutionOverrides } from '@/utils/taskProviderProjection';
import { coerceRuntimeBirthPermissionMode } from '../../shared/runtimeBirthFields';
import { useToast } from '@/components/Toast';
import { BrandSection } from '@/components/launcher';
import RecordingSourceDialog from '@/components/task-center/RecordingSourceDialog';
import { useConfig } from '@/hooks/useConfig';
import { useBrowserResourceReady } from '@/hooks/useBrowserResourceReady';
import {
  type Project,
  type PermissionMode,
  isProjectActiveForUser,
  isProjectVisibleToUser,
} from '@/config/types';
import { CUSTOM_EVENTS } from '../../shared/constants';
import {
  applyBuiltinBrowserExecutionToolToggle,
  browserPresetUnavailableReason,
  isReservedBuiltinBrowserMcpId,
} from '../../shared/browserTools';
import { getAllMcpServersFromConfig } from '@/config/services/mcpService';
import { workspacePathsEqual } from '../../shared/workspacePath';
import {
  isImageUnderstandingSelectionAvailable,
  resolveProvider,
  pairBuiltinSelection,
} from '@/config/configService';
import {
  patchAgentConfig,
  patchAgentProjectConfig,
  getAgentById,
} from '@/config/services/agentConfigService';
import { persistInputOptionChange } from '@/api/persistInputOption';
import { createAndStartCronTask, type ReadCronDraft } from '@/api/cronTaskClient';
import type {
  RuntimePermissionMode,
} from '../../shared/types/runtime';
import {
  CC_MODELS,
  CC_PERMISSION_MODES,
  ANTIGRAVITY_PERMISSION_MODES,
  CODEX_PERMISSION_MODES,
  DSH_PERMISSION_MODES,
  getDefaultRuntimePermissionMode,
  isAgentRuntimeSelectorAvailable,
  projectPermissionModeForRuntime,
  resolveAgentRuntimeSelection,
  resolveEffectiveRuntime,
} from '../../shared/types/runtime';
import {
  agentUsesManagedCodexProvider,
  managedCodexAgentModel,
  managedCodexAgentPermission,
  projectManagedCodexPermissionToRuntime,
  isRuntimeBackedProviderId,
} from '../../shared/providerExecution';
import {
  IMAGE_UNDERSTANDING_TOOL_ID,
  OFFICIAL_TOOLS,
  normalizeOfficialToolIds,
  type OfficialToolId,
} from '../../shared/official-tools';
import { useRuntimeModelCatalog } from '@/hooks/useRuntimeModelCatalog';
import { useRuntimeDetections } from '@/hooks/useRuntimeDetections';
import { useSystemCliUpdates } from '@/hooks/useSystemCliUpdates';
import { resolveBuiltinPermissionMode, resolveLauncherProvider } from '@/utils/optionResolve';
import {
  isProviderModelCompatibleWithRuntime,
  ordinaryProviderDefaults, projectProvidersForRuntime,
} from '@/utils/runtimeProviderProjection';
import type { InitialMessage, LaunchSessionBirthHint } from '@/types/tab';
import { speechModelPackStatus } from '@/api/recording';
import type { RecordingSourceSelection } from '../../shared/types/record';
import { supportsGuide, type GuideRequest } from '@/features/launcher/onboarding/useStartupGuide';

const OnboardingDialog = lazy(() => import('@/features/launcher/onboarding/OnboardingDialog'));

interface LauncherProps {
  guideRequest?: GuideRequest;
  openGuideSettings?: (section: 'providers' | 'general') => Promise<boolean>;
  onLaunchProject: (
    project: Project,
    initialMessage?: InitialMessage,
    analyticsContext?: { surface?: Surface; entryIntent?: EntryIntent },
    sessionBirthHint?: LaunchSessionBirthHint,
  ) => Promise<boolean>;
  isStarting?: boolean;
  startError?: string | null;
  isActive: boolean;
  attachmentSessionId?: string | null;
  selectedWorkspacePath?: string | null;
  onInteraction?: () => void;
  onWorkspaceSelectionChange?: (workspacePath: string | null) => void;
  onStartRecording: (selection: RecordingSourceSelection) => Promise<void>;
  onOpenRecord: (recordId: string) => void;
  /** Opens the app-wide New Agent panel; the launcher never registers folders itself. */
  onOpenNewAgentPanel: () => void;
  recordingBusy?: boolean;
}

export default function Launcher({
  guideRequest,
  openGuideSettings,
  onLaunchProject,
  isStarting,
  startError: _startError,
  isActive,
  attachmentSessionId,
  selectedWorkspacePath,
  onInteraction,
  onWorkspaceSelectionChange,
  onStartRecording,
  onOpenRecord,
  onOpenNewAgentPanel,
  recordingBusy = false,
}: LauncherProps) {
  const { t } = useTranslation('launcher');
  const { t: tSettings } = useTranslation('settings');
  const toast = useToast();
  const managedBrowserReady = useBrowserResourceReady();
  const toastRef = useRef(toast);
  const {
    config,
    projects,
    providers,
    isLoading,
    error: _error,
    patchProject,
    touchProject,
    apiKeys,
    providerVerifyStatus,
    refreshProviders,
    managedCodexRuntimeModels,
    managedCodexModelCatalogStatus,
    updateConfig,
  } = useConfig();

  useEffect(() => {
    toastRef.current = toast;
  }, [toast]);

  const visibleProjects = useMemo(
    () =>
      projects.filter(isProjectVisibleToUser).filter(isProjectActiveForUser),
    [projects],
  );

  const [launchingProjectId, setLaunchingProjectId] = useState<string | null>(
    null,
  );
  const [recordingRequestBusy, setRecordingRequestBusy] = useState(false);
  const [recordingSourceDialog, setRecordingSourceDialog] = useState<{
    mode: 'start' | 'settings';
    initialSelection: RecordingSourceSelection;
    modelPackUsable?: boolean;
    error?: string;
  } | null>(null);

  // ===== Launcher-specific state for BrandSection =====

  const selectedWorkspace = useMemo(() => {
    if (selectedWorkspacePath) {
      const selected = visibleProjects.find((project) =>
        workspacePathsEqual(project.path, selectedWorkspacePath),
      );
      if (selected) return selected;
    }
    return resolveDefaultWorkspaceProject(visibleProjects, config.defaultWorkspacePath);
  }, [config.defaultWorkspacePath, selectedWorkspacePath, visibleProjects]);

  useEffect(() => {
    const resolvedPath = selectedWorkspace?.path ?? null;
    const selectionMatches =
      resolvedPath === null
        ? selectedWorkspacePath == null
        : workspacePathsEqual(resolvedPath, selectedWorkspacePath);
    if (!selectionMatches) onWorkspaceSelectionChange?.(resolvedPath);
  }, [
    onWorkspaceSelectionChange,
    selectedWorkspace?.path,
    selectedWorkspacePath,
  ]);

  // P0/P4: mark when the Launcher shell first commits, for the new-tab timeline
  // (new_tab_reveal → tab_shell_painted → tab_data_ready).
  useEffect(() => {
    perfMark(RENDERER_PERF_PHASE.tabShellPainted, { surface: 'launcher' });
  }, []);

  // A6 (instant-nav): warm the lazy Chat chunk while the user is on the
  // Launcher — opening a chat IS the Launcher's purpose, so the Launcher→Chat
  // flip should never hit a cold lazy chunk (paper Suspense flash). Only Chat,
  // NOT the whole route graph — a blind preload of every route caused the
  // WKWebView "preloaded but not used" warning storm removed in c465b2a9.
  // Idle-scheduled so it never competes with first paint.
  useEffect(() => {
    if (!isActive) return;
    // Warm the Chat chunk IMMEDIATELY (useEffect is post-paint, so this never
    // blocks the Launcher's first paint). NOT requestIdleCallback: idle keeps
    // losing the race — the Launcher's initial data fetches (task-center 6-way,
    // config) keep the thread busy, and the user clicks a workspace card within
    // ~0.7s, before the ~800ms cold Chat-chunk finishes. Measured: 1st launch
    // flip→Chat-mount ~900ms cold vs ~25ms warm. Starting the fetch the instant
    // the Launcher mounts gives it the most head start. Logs bracket the load so
    // we can see whether it beats the click. Only Chat (not the route graph).
    let cancelled = false;
    console.log('[Launcher] Chat-chunk preload START');
    void import('@/pages/Chat')
      .then(() => {
        if (!cancelled) console.log('[Launcher] Chat-chunk preload DONE');
      })
      .catch(() => {
        /* non-fatal: the real lazy() retries on open */
      });
    return () => {
      cancelled = true;
    };
  }, [isActive]);

  const [launcherPermissionMode, setLauncherPermissionMode] =
    useState<string>(config.defaultPermissionMode);
  const [launcherProviderId, setLauncherProviderId] = useState<
    string | undefined
  >();
  const [launcherSelectedModel, setLauncherSelectedModel] = useState<
    string | undefined
  >();
  // #324 — 推理强度 setting ('default' | level). Seeded from the agent in the
  // workspace-sync effect below; persisted via persistInputOptionChange.
  const [launcherReasoningEffort, setLauncherReasoningEffort] =
    useState<string>('default');

  // Runtime state — adapts model/permission selectors when workspace uses external runtime
  const runtimeSelectorAvailable = isAgentRuntimeSelectorAvailable();

  const runtimeDetection = useRuntimeDetections();
  const [choosingRuntime, setChoosingRuntime] = useState(false);
  const guideOpen = isActive && (!!guideRequest || choosingRuntime);
  useEffect(() => {
    if (!isActive) setChoosingRuntime(false);
  }, [isActive]);
  const runtimeDetections = runtimeDetection.detections;
  const systemCliUpdates = useSystemCliUpdates(runtimeDetections, runtimeDetection.detecting, runtimeDetection.retry);

  // MCP state
  const launcherMcpServers = useMemo(() => getAllMcpServersFromConfig(config), [config]);
  const launcherGlobalMcpEnabled = useMemo(() => config.mcpEnabledServers ?? [], [config.mcpEnabledServers]);
  const [launcherWorkspaceMcpEnabled, setLauncherWorkspaceMcpEnabled] =
    useState<string[]>([]);
  // PRD 0.2.17 — Launcher's per-session plugin selection. Default seeded
  // from launcherLastUsed once config loads (effect below); transient
  // selection is carried into the new Tab via InitialMessage.
  const [launcherEnabledPlugins, setLauncherEnabledPlugins] = useState<
    string[]
  >([]);
  const [launcherOfficialToolEnabled, setLauncherOfficialToolEnabled] =
    useState<OfficialToolId[]>([]);
  const launcherGlobalOfficialToolEnabled = useMemo(
    () => normalizeOfficialToolIds(config.enabledOfficialToolIds ?? []),
    [config.enabledOfficialToolIds],
  );

  // Resolve AgentConfig for selected workspace (source of truth for AI settings)
  const selectedAgent = useMemo(() => {
    if (!selectedWorkspace?.agentId) return undefined;
    return getAgentById(config, selectedWorkspace.agentId);
  }, [selectedWorkspace?.agentId, config]);

  // Ref for runtimeConfig — avoids stale closure in rapid write-back handlers
  const runtimeConfigRef = useRef(selectedAgent?.runtimeConfig);
  runtimeConfigRef.current = selectedAgent?.runtimeConfig;

  const selectedRuntime = resolveAgentRuntimeSelection(selectedAgent, config.defaultIntegratedRuntime);
  const defaultProjectId = config.defaultWorkspaceProjectId ??
    resolveDefaultWorkspaceProject(visibleProjects, config.defaultWorkspacePath)?.id;
  const canChooseRuntime = supportsGuide && openGuideSettings && selectedWorkspace?.id === defaultProjectId &&
    !!selectedWorkspace?.agentId && selectedWorkspace.purpose !== 'team-ai' && selectedRuntime === 'builtin';
  const isExternalRuntime = selectedRuntime !== 'builtin' && selectedRuntime !== 'dsh';
  const projectDefaults = ordinaryProviderDefaults(selectedWorkspace);
  const workspaceProviderId = selectedAgent?.providerId ?? projectDefaults?.providerId ?? (isRuntimeBackedProviderId(config.defaultProviderId) ? undefined : config.defaultProviderId);
  const providerId = launcherProviderId ?? workspaceProviderId;
  const launcherProviders = useMemo(
    () => projectProvidersForRuntime(providers, selectedRuntime, providerId),
    [providers, selectedRuntime, providerId],
  );
  const launcherProvider = useMemo(
    () => resolveProvider(providerId, launcherProviders, apiKeys, providerVerifyStatus),
    [providerId, launcherProviders, apiKeys, providerVerifyStatus],
  );
  const usesManagedCodexProvider = agentUsesManagedCodexProvider(selectedAgent);
  const managedProvider = usesManagedCodexProvider ? providers.find(p => p.id === CODEX_SUBSCRIPTION_PROVIDER_ID) : undefined;
  const launcherRuntime = resolveEffectiveRuntime(selectedRuntime, undefined, undefined, launcherProvider?.id);
  // The same runtime-scoped value drives the menu and the new Session handoff.
  // Cached/configured permissions from another runtime are not portable.
  const launcherPreference = useMemo(() => agentRuntimePreferenceForRuntime(
    launcherRuntime, usesManagedCodexProvider ? 'managed-provider' : undefined,
  ), [launcherRuntime, usesManagedCodexProvider]);
  const effectiveLauncherPermissionMode = (usesManagedCodexProvider ? projectManagedCodexPermissionToRuntime(launcherPermissionMode) ?? getDefaultRuntimePermissionMode('codex') :
    projectPermissionModeForRuntime(launcherPermissionMode, launcherRuntime)
      ?? getDefaultRuntimePermissionMode(launcherRuntime)
  ) as PermissionMode;
  const runtimeExecutionUnavailable = (usesManagedCodexProvider && !getManagedCodexProviderReadiness(config).selectable) ||
    launcherRuntime === 'dsh' &&
    !isDshReadyForLaunch(runtimeDetections.dsh.readiness);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const runtimeModelCatalog = useRuntimeModelCatalog(
    !usesManagedCodexProvider && (launcherRuntime === 'codex' || launcherRuntime === 'antigravity') ? launcherRuntime : undefined,
    modelMenuOpen, 'system-cli', runtimeDetections[launcherRuntime]?.revision, { allowFallback: true },
  );
  // The config-changed event rereads disk asynchronously. As with effort,
  // hand off the committed choice even if Send precedes that refresh.
  const storedTier = selectedAgent?.runtimeConfig?.codexServiceTier ?? 'default';
  const tierOwner = launcherRuntime === 'codex' && selectedAgent
    ? `${selectedAgent.id}/${launcherPreference.family}` : undefined;
  const [committedSpeed, setCommittedSpeed] = useState<{ owner: string; tier: string }>();
  useEffect(() => { setCommittedSpeed(undefined); }, [tierOwner, storedTier]);
  const launcherTier = !tierOwner ? undefined
    : committedSpeed?.owner === tierOwner ? committedSpeed.tier : storedTier;
  const handleLauncherTierChange = useCallback(async (codexServiceTier: string) => {
    if (!selectedWorkspace?.agentId || !tierOwner) return;
    const result = await persistInputOptionChange({
      workspaceId: selectedWorkspace.id,
      agentId: selectedWorkspace.agentId,
      isExternalRuntime: true,
      runtimePreference: launcherPreference,
      fields: { codexServiceTier },
      patchProject, patchAgentConfig, patchAgentProjectConfig,
    });
    if (result.ok) setCommittedSpeed({ owner: tierOwner, tier: codexServiceTier });
    else toastRef.current.warning(t('chat:shell.toasts.configPartiallySaved'));
  }, [launcherPreference, tierOwner, selectedWorkspace, patchProject, t]);

  const launcherRuntimeModels = usesManagedCodexProvider
    ? managedCodexRuntimeModels
    : launcherRuntime === 'claude-code' ? CC_MODELS : runtimeModelCatalog.models;
  const launcherRuntimePermissionModes: RuntimePermissionMode[] | undefined =
    launcherRuntime === 'antigravity' ? ANTIGRAVITY_PERMISSION_MODES : launcherRuntime === 'dsh'
      ? DSH_PERMISSION_MODES
      : launcherRuntime === 'claude-code'
        ? CC_PERMISSION_MODES
        : launcherRuntime === 'codex'
          ? CODEX_PERMISSION_MODES
          : undefined;

  const launcherProviderModelIncomplete =
    (launcherRuntime === 'dsh' &&
      !isProviderModelCompatibleWithRuntime(
        launcherRuntime,
        launcherProvider,
        launcherSelectedModel ?? launcherProvider?.primaryModel,
      ));
  // Send may precede the Agent refresh after a model change. Use the same
  // supported selection in the composer and in the new Session's first turn.
  const effectiveLauncherEffort = launcherRuntime === 'dsh' && launcherReasoningEffort !== 'off'
    && !modelEffortChoices('dsh', launcherProvider, launcherSelectedModel)?.includes(launcherReasoningEffort)
    ? 'default' : launcherReasoningEffort;
  const imageUnderstandingConfiguredForInput = useMemo(() => {
    return isImageUnderstandingSelectionAvailable(
      providers,
      apiKeys,
      providerVerifyStatus,
      config.officialToolSettings,
    );
  }, [apiKeys, config.officialToolSettings, providerVerifyStatus, providers]);
  const launcherOfficialToolNeedsConfig = useMemo(
    () => ({
      [IMAGE_UNDERSTANDING_TOOL_ID]: !imageUnderstandingConfiguredForInput,
    }),
    [imageUnderstandingConfiguredForInput],
  );

  // PRD 0.2.17 — Launcher plugin toggle (local state only; persisted via
  // launcherLastUsed at send time and carried to the new Tab via
  // InitialMessage.enabledPluginIds). No disk write here — Launcher
  // has no Agent context to write the per-Agent enable list against.
  const handleLauncherPluginToggle = useCallback(
    (pluginId: string, enabled: boolean) => {
      setLauncherEnabledPlugins((prev) =>
        enabled ? [...prev, pluginId] : prev.filter((id) => id !== pluginId),
      );
    },
    [],
  );

  const handleLauncherOfficialToolToggle = useCallback(
    (toolId: OfficialToolId, enabled: boolean) => {
      setLauncherOfficialToolEnabled((prev) => {
        const newEnabled = normalizeOfficialToolIds(
          enabled ? [...prev, toolId] : prev.filter((id) => id !== toolId),
        );
        if (selectedWorkspace) {
          void persistInputOptionChange({
            workspaceId: selectedWorkspace.id,
            agentId: selectedWorkspace.agentId ?? null,
            isExternalRuntime,
            fields: { enabledOfficialToolIds: newEnabled },
            patchProject,
            patchAgentConfig,
            patchAgentProjectConfig,
          });
        }
        return newEnabled;
      });
    },
    [
      selectedWorkspace,
      patchProject,
      isExternalRuntime,
    ],
  );

  // Handle workspace MCP toggle — delegates to the shared dual-write helper
  // (PRD 0.2.7) so launcher and chat-tab persist identical fields.
  const handleWorkspaceMcpToggle = useCallback(
    (serverId: string, enabled: boolean) => {
      const reason = browserPresetUnavailableReason(serverId, launcherGlobalMcpEnabled, managedBrowserReady);
      if (enabled && reason) {
        toastRef.current.warning(tSettings(`toolbox.browserSelection.${reason}`));
        return;
      }
      const newEnabled = applyBuiltinBrowserExecutionToolToggle(
        launcherWorkspaceMcpEnabled, serverId, enabled, managedBrowserReady,
      );
      setLauncherWorkspaceMcpEnabled(newEnabled);
      if (selectedWorkspace) {
        void persistInputOptionChange({
          workspaceId: selectedWorkspace.id,
          agentId: selectedWorkspace.agentId ?? null,
          isExternalRuntime,
          fields: { mcpEnabledServers: newEnabled, mcpServerToggle: { serverId, enabled } },
          patchProject,
          patchAgentConfig,
          patchAgentProjectConfig,
          // Launcher has no Sidecar — sidecar push happens after handoff.
        });
      }
    },
    [
      selectedWorkspace,
      patchProject,
      isExternalRuntime,
      launcherWorkspaceMcpEnabled,
      launcherGlobalMcpEnabled,
      managedBrowserReady,
      tSettings,
    ],
  );

  // Restore launcherLastUsed settings once config finishes loading from disk.
  // useState initializers run before async config load completes (config = DEFAULT_CONFIG
  // at that point), so we must sync saved values via effect after isLoading becomes false.
  const lastUsedAppliedRef = useRef(false);
  useEffect(() => {
    if (isLoading || lastUsedAppliedRef.current) return;
    lastUsedAppliedRef.current = true;
    const lastUsed = config.launcherLastUsed;
    if (!lastUsed) return;
    if (lastUsed.permissionMode)
      setLauncherPermissionMode(lastUsed.permissionMode);
    // #234: launcherLastUsed is a global, workspace-agnostic snapshot of the
    // last provider/model the user picked from the launcher. Restoring it
    // verbatim shadows the selected agent's CURRENT default (the launcherProvider
    // memo prefers launcherProviderId), so after the user changes an Agent's
    // provider in Settings (e.g. MiniMax → DeepSeek) the launcher kept opening
    // sessions on the stale provider → request timeouts. Only restore the cached
    // provider/model when it's still consistent with the agent default; otherwise
    // the agent default wins (and the stale model is dropped with it).
    const resolved = resolveLauncherProvider({
      lastUsedProviderId: lastUsed.providerId,
      lastUsedModel: lastUsed.model,
      agentProviderId: selectedAgent?.providerId,
      agentModel: selectedAgent?.model,
      workspaceProviderId: projectDefaults?.providerId,
      workspaceModel: projectDefaults?.model,
      defaultProviderId: config.defaultProviderId,
    });
    if (resolved.providerId) setLauncherProviderId(resolved.providerId);
    if (resolved.model) setLauncherSelectedModel(resolved.model);
    if (lastUsed.mcpEnabledServers)
      setLauncherWorkspaceMcpEnabled(lastUsed.mcpEnabledServers);
    if (lastUsed.enabledPluginIds)
      setLauncherEnabledPlugins(lastUsed.enabledPluginIds);
    if (lastUsed.enabledOfficialToolIds)
      setLauncherOfficialToolEnabled(
        normalizeOfficialToolIds(lastUsed.enabledOfficialToolIds),
      );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one-time restore; selected agent/workspace read at apply time, intentionally not deps
  }, [isLoading, config.launcherLastUsed]);

  // Extract runtimeConfig primitives for stable useEffect deps (avoid object reference)
  const agentRuntimeModel = usesManagedCodexProvider ? managedCodexAgentModel(selectedAgent) : (
    selectedAgent?.runtimeConfig as { model?: string } | undefined
  )?.model;
  const agentRuntimePermMode = (
    selectedAgent?.runtimeConfig as { permissionMode?: string } | undefined
  )?.permissionMode;
  const agentRuntimeReasoningEffort = (
    selectedAgent?.runtimeConfig as { reasoningEffort?: string } | undefined
  )?.reasoningEffort;

  // Sync launcher settings from selected workspace's per-project config.
  // Declared AFTER launcherLastUsed effect so project settings take priority on initial load.
  // Priority: project setting > global default (launcherLastUsed is global, not per-workspace)
  // Depends on individual fields (not just .id) so it re-runs when Chat's patchProject updates them.
  // NOTE (#234): when a workspace is selected this effect is the primary author
  // of launcherProviderId (always agent → project default), so it already keeps
  // the launcher current after an agent-provider change. The consistency check
  // in the launcherLastUsed restore effect above is load-bearing for the
  // no-workspace / pre-this-effect window — both must agree; don't "simplify"
  // by deleting one.
  useEffect(() => {
    if (isLoading || !selectedWorkspace) return;
    // Seed only from committed workspace settings while a picker change is being saved.
    const workspaceRuntime = resolveEffectiveRuntime(selectedRuntime, selectedAgent?.runtimePreference, selectedAgent?.runtimeConfig?.source, workspaceProviderId);
    // For external runtimes, model and permission come from runtimeConfig.
    // Branch on isExternalRuntime alone — empty runtimeConfig is valid (uses runtime defaults).
    if (isExternalRuntime) {
      setLauncherSelectedModel(agentRuntimeModel ?? undefined);
      setLauncherPermissionMode(
        (usesManagedCodexProvider ? managedCodexAgentPermission(selectedAgent) ?? getDefaultRuntimePermissionMode('codex') : projectPermissionModeForRuntime(agentRuntimePermMode, workspaceRuntime)
          ?? getDefaultRuntimePermissionMode(workspaceRuntime)),
      );
      setLauncherReasoningEffort(agentRuntimeReasoningEffort ?? 'default');
    } else {
      setLauncherPermissionMode(
        workspaceRuntime === 'builtin'
          ? resolveBuiltinPermissionMode({
              projectSynced: false,
              statePermissionMode: 'auto',
              agentPermissionMode: selectedAgent?.permissionMode,
              projectPermissionMode: selectedWorkspace.permissionMode,
              defaultPermissionMode: config.defaultPermissionMode,
            })
          : (projectPermissionModeForRuntime(selectedAgent?.permissionMode, workspaceRuntime)
            ?? projectPermissionModeForRuntime(selectedWorkspace.permissionMode, workspaceRuntime)
            ?? projectPermissionModeForRuntime(config.defaultPermissionMode, workspaceRuntime)
            ?? getDefaultRuntimePermissionMode(workspaceRuntime)),
      );
      setLauncherSelectedModel(
        selectedAgent?.model ?? projectDefaults?.model ?? undefined,
      );
      setLauncherReasoningEffort(selectedAgent?.reasoningEffort ?? 'default');
    }
    setLauncherProviderId(
      selectedAgent?.providerId ?? projectDefaults?.providerId ?? undefined,
    );
    setLauncherWorkspaceMcpEnabled(resolveDefaultMcpSelection(selectedAgent, selectedWorkspace));
    setLauncherOfficialToolEnabled(
      normalizeOfficialToolIds(
        selectedAgent?.enabledOfficialToolIds ??
          selectedWorkspace.enabledOfficialToolIds ??
          [],
      ),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- depend on specific agent/project fields, not object ref
  }, [
    isLoading,
    selectedWorkspace?.id,
    selectedAgent?.permissionMode,
    selectedAgent?.model,
    selectedAgent?.providerId,
    selectedAgent?.mcpEnabledServers,
    selectedAgent?.enabledOfficialToolIds,
    selectedAgent?.reasoningEffort,
    agentRuntimeModel,
    agentRuntimePermMode,
    agentRuntimeReasoningEffort,
    selectedWorkspace?.permissionMode,
    selectedWorkspace?.model,
    selectedWorkspace?.providerId,
    selectedWorkspace?.mcpEnabledServers,
    selectedWorkspace?.enabledOfficialToolIds,
    config.defaultPermissionMode,
    config.defaultIntegratedRuntime,
    isExternalRuntime,
    workspaceProviderId,
    usesManagedCodexProvider,
    selectedRuntime,
  ]);

  // Write-back handlers: persist Launcher setting changes to the selected project

  const handleLauncherPermissionModeChange = useCallback(
    (mode: string) => {
      setLauncherPermissionMode(mode);
      if (selectedWorkspace) {
        void persistInputOptionChange({
          workspaceId: selectedWorkspace.id,
          agentId: selectedWorkspace.agentId ?? null,
          isExternalRuntime,
          runtimePreference: launcherPreference,
          fields: { permissionMode: mode },
          patchProject,
          patchAgentConfig,
          patchAgentProjectConfig,
        });
      }
    },
    [
      selectedWorkspace,
      patchProject,
      isExternalRuntime,
      launcherPreference,
    ],
  );

  const handleLauncherModelChange = useCallback(
    (model: string | undefined) => {
      setLauncherSelectedModel(model);
      const usesNativeEffort = launcherRuntime === 'antigravity' || launcherRuntime === 'codex';
      const modelCapabilities = launcherRuntimeModels.find(item => model ? item.value === model : item.isDefault);
      const resetSpeed = tierOwner && launcherTier && codexTierAfterModelChange(launcherTier, modelCapabilities) !== launcherTier;
      if (resetSpeed) setCommittedSpeed({ owner: tierOwner, tier: 'default' });
      const requireConfirmedSupport = model !== launcherSelectedModel && Boolean(runtimeModelCatalog.degradedWarning);
      const nextEffort = usesNativeEffort
        ? reasoningEffortAfterModelChange(launcherReasoningEffort, modelCapabilities, { requireConfirmedSupport })
        : launcherReasoningEffort;
      setLauncherReasoningEffort(nextEffort);
      if (nextEffort !== launcherReasoningEffort) toastRef.current.info(t('chat:input.reasoningModelReset'));
      if (selectedWorkspace) {
        void persistInputOptionChange({
          workspaceId: selectedWorkspace.id,
          agentId: selectedWorkspace.agentId ?? null,
          isExternalRuntime,
          runtimePreference: launcherPreference,
          runtimeModelCatalog: usesNativeEffort ? launcherRuntimeModels : undefined,
          fields: isExternalRuntime
            ? { runtimeModel: model ?? null, ...(nextEffort !== launcherReasoningEffort ? { reasoningEffort: nextEffort } : {}) }
            : { builtinModel: model ?? null },
          patchProject,
          patchAgentConfig,
          patchAgentProjectConfig,
        }).then(result => {
          if (!resetSpeed) return;
          if (result.ok) toastRef.current.info(t('chat:input.speedModelReset'));
          else toastRef.current.warning(t('chat:input.speedModelResetUnsaved'));
        });
      }
    },
    [
      selectedWorkspace,
      patchProject,
      isExternalRuntime,
      launcherPreference,
      launcherReasoningEffort,
      launcherRuntimeModels,
      tierOwner,
      launcherTier,
      launcherRuntime,
      launcherSelectedModel,
      runtimeModelCatalog.degradedWarning,
      t,
    ],
  );

  // #324 — 推理强度 write-back. Same dual-write shape as model/permission;
  // the first turn also carries the selection while the Agent write is pending.
  const handleLauncherReasoningEffortChange = useCallback(
    (effort: string) => {
      const familyModel = launcherRuntime === 'antigravity'
        ? resolveAntigravityModelSelection(launcherRuntimeModels, launcherSelectedModel).model
        : undefined;
      const normalizedModel = familyModel?.supportedReasoningEfforts?.length && familyModel.value !== launcherSelectedModel
        ? familyModel.value
        : undefined;
      if (normalizedModel) setLauncherSelectedModel(normalizedModel);
      setLauncherReasoningEffort(effort);
      if (selectedWorkspace) {
        void persistInputOptionChange({
          workspaceId: selectedWorkspace.id,
          agentId: selectedWorkspace.agentId ?? null,
          isExternalRuntime,
          runtimePreference: launcherPreference,
          fields: {
            reasoningEffort: effort,
            ...(normalizedModel ? { runtimeModel: normalizedModel } : {}),
          },
          patchProject,
          patchAgentConfig,
          patchAgentProjectConfig,
        });
      }
    },
    [
      selectedWorkspace,
      patchProject,
      isExternalRuntime,
      launcherPreference,
      launcherSelectedModel,
      launcherRuntime, launcherRuntimeModels,
    ],
  );

  // PRD 0.2.7 D6: Runtime change in launcher persists to Agent.runtime so the
  // next Chat session boots in the chosen runtime. No live sidecar to fork —
  // the next handoff creates a fresh sidecar with the persisted runtime.
  const handleLauncherRuntimeChange = useCallback(
    async (option: RuntimeOption) => {
      if (!selectedWorkspace?.agentId) {
        toastRef.current.warning(t('toasts.runtimeNeedsAgent'));
        return;
      }
      try {
        // buildRuntimeChangePatch scrubs cross-runtime non-portable fields
        // (model / permissionMode / additionalArgs). All 4 runtime-change
        // callsites funnel through this helper. See doc in
        // shared/types/runtime.ts.
        await patchAgentConfig(
          selectedWorkspace.agentId,
          runtimeChoicePatch(option),
        );
      } catch (err) {
        console.error('[Launcher] runtime change failed:', err);
        toastRef.current.error(t('toasts.runtimeSwitchFailed'));
      }
    },
    [selectedWorkspace?.agentId, t],
  );

  const handleLauncherProviderChange = useCallback(
    (providerId: string | undefined, targetModel?: string) => {
      if (isRuntimeBackedProviderId(providerId)) return;
      setLauncherProviderId(providerId);
      const newProvider = providerId
        ? providers.find((p) => p.id === providerId)
        : undefined;
      const model = targetModel ?? newProvider?.primaryModel;
      if (model) {
        setLauncherSelectedModel(model);
      }
      if (selectedWorkspace) {
        void persistInputOptionChange({
          workspaceId: selectedWorkspace.id,
          agentId: selectedWorkspace.agentId ?? null,
          isExternalRuntime,
          fields: { providerId, builtinModel: model },
          patchProject,
          patchAgentConfig,
          patchAgentProjectConfig,
        });
      }
    },
    [
      selectedWorkspace,
      patchProject,
      providers,
      isExternalRuntime,
    ],
  );

  // Navigate to Settings > Providers page
  const handleGoToSettings = useCallback(() => {
    window.dispatchEvent(
      new CustomEvent(CUSTOM_EVENTS.OPEN_SETTINGS, {
        detail: { section: 'providers' },
      }),
    );
  }, []);

  const handleOpenSpeechSettings = useCallback(() => {
    setRecordingSourceDialog(null);
    window.dispatchEvent(
      new CustomEvent(CUSTOM_EVENTS.OPEN_SETTINGS, {
        detail: {
          section: 'mcp',
          officialToolId: 'speech-recognition',
        },
      }),
    );
  }, []);

  const handleRequestRecording = useCallback(async () => {
    const initialSelection = config.recordingSourceSelection ?? {
      microphone: true,
      system: true,
    };
    setRecordingRequestBusy(true);
    if (config.recordingSourceSelection) {
      try {
        await onStartRecording(initialSelection);
      } catch (error) {
        setRecordingSourceDialog({
          mode: 'start',
          initialSelection,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        setRecordingRequestBusy(false);
      }
      return;
    }
    let modelPackUsable: boolean | undefined;
    try {
      modelPackUsable = (await speechModelPackStatus()).usable;
    } catch {
      // Resource status is advisory for start; capture remains available.
    }
    setRecordingSourceDialog({
      mode: 'start',
      initialSelection,
      modelPackUsable,
    });
    setRecordingRequestBusy(false);
  }, [config.recordingSourceSelection, onStartRecording]);

  const handleRecordingSourceConfirm = useCallback(
    async (selection: RecordingSourceSelection) => {
      const dialog = recordingSourceDialog;
      if (!dialog) return;
      setRecordingRequestBusy(true);
      try {
        await updateConfig({ recordingSourceSelection: selection });
        if (dialog.mode === 'start') {
          await onStartRecording(selection);
        }
        setRecordingSourceDialog(null);
      } catch (error) {
        setRecordingSourceDialog({
          ...dialog,
          initialSelection: selection,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        setRecordingRequestBusy(false);
      }
    },
    [onStartRecording, recordingSourceDialog, updateConfig],
  );

  // Promote a project to the global default workspace. Same code path as
  // Settings → 通用设置 → 默认工作区 (`updateConfig({ defaultWorkspacePath })`)
  // — keeps the WorkspaceSelector dropdown in sync with the existing config
  // surface so a change made here shows up in Settings on next open and
  // vice versa. Failure is non-fatal — toast a warning but keep the dropdown
  // usable; the user can retry.
  const handleSetDefault = useCallback(
    async (project: Project) => {
      try {
        await updateConfig({ defaultWorkspacePath: project.path, defaultWorkspaceProjectId: project.id });
      } catch (err) {
        console.error('[Launcher] failed to set default workspace:', err);
        toastRef.current.warning(t('toasts.setDefaultFailed'));
      }
    },
    [t, updateConfig],
  );

  // Handle send from BrandSection — `cron` is the launcher-staged cron config
  // (PRD 0.2.7 D1); when present, Chat's autoSend dispatches startCronTask
  // instead of sendMessage.
  const handleBrandSend = useCallback(
    async (
      text: string,
      images?: ImageAttachment[],
      cron?: import('@/types/tab').InitialMessageCron,
      context?: import('../../shared/agentMentions').QueryMentionContext,
      readDraft?: ReadCronDraft,
    ) => {
      if (!selectedWorkspace) {
        toastRef.current.error(t('toasts.selectWorkspaceFirst'));
        return false;
      }
      if (runtimeExecutionUnavailable) {
        toastRef.current.warning(t('toasts.runtimeUnavailable'));
        return false;
      }
      if (launcherProviderModelIncomplete) {
        toastRef.current.warning(t('toasts.selectCompatibleProviderModel'));
        return false;
      }

      // PRD 0.2.3 + cross-review: split provider/model by runtime dimension. For builtin,
      // pairBuiltinSelection enforces model ∈ provider.models — closing the
      // "stale agent.model paired with first-available fallback provider" hole when the
      // primary provider's key was deleted between agent setup and send.
      const builtinSelection = !isExternalRuntime && launcherProvider
        ? pairBuiltinSelection(launcherProvider, launcherSelectedModel)
        : undefined;
      const runtimeModel = isExternalRuntime ? launcherSelectedModel : undefined;
      // PRD 0.2.17 — only carry plugins that are still globally visible
      // (Settings 开关 ON) to avoid silently re-enabling hidden plugins
      // when Launcher's last-used list is older than the current visibility
      // state.
      const launcherVisiblePluginIds = new Set(
        (config.plugins ?? [])
          .filter((p) => config.enabledPlugins?.[p.id] === true)
          .map((p) => p.id),
      );
      const carriedEnabledPlugins = launcherEnabledPlugins.filter((id) =>
        launcherVisiblePluginIds.has(id),
      );
      const carriedOfficialTools = launcherOfficialToolEnabled.filter(
        (id) =>
          launcherGlobalOfficialToolEnabled.includes(id) &&
          (id !== IMAGE_UNDERSTANDING_TOOL_ID ||
            imageUnderstandingConfiguredForInput),
      );

      const initialMessage: InitialMessage = {
        agentMentions: context?.agentMentions,
        sessionQuotes: context?.sessionQuotes,
        ...(launcherTier ? { codexServiceTier: launcherTier } : {}),
        text,
        images,
        permissionMode: effectiveLauncherPermissionMode,
        // Preserve browser intent until conflict resolution, even when just one preset is globally available.
        mcpEnabledServers: !usesManagedCodexProvider && (selectedRuntime === 'codex' || selectedRuntime === 'antigravity')
          ? [...launcherWorkspaceMcpEnabled]
          : launcherWorkspaceMcpEnabled.filter(id => isReservedBuiltinBrowserMcpId(id) || launcherGlobalMcpEnabled.includes(id)),
        ...(carriedEnabledPlugins.length > 0
          ? { enabledPluginIds: carriedEnabledPlugins }
          : {}),
        enabledOfficialToolIds: carriedOfficialTools,
        ...(builtinSelection ? { builtinSelection } : {}),
        ...(usesManagedCodexProvider ? { managedCodex: true } : isExternalRuntime ? { systemCliRuntime: selectedRuntime } : {}),
        ...(usesManagedCodexProvider || selectedRuntime === 'codex' || selectedRuntime === 'antigravity'
          ? { runtimeModel: runtimeModel ?? null }
          : runtimeModel ? { runtimeModel } : {}),
        // #324 — hand-carry: don't bet the async agent-config write wins
        // the race against the new tab's mount/seed.
        ...(launcherRuntime === 'dsh' || usesManagedCodexProvider || selectedRuntime === 'codex' || selectedRuntime === 'antigravity' ||
          effectiveLauncherEffort !== 'default'
          ? { reasoningEffort: effectiveLauncherEffort }
          : {}),
        ...(cron ? { cron } : {}),
      };

      // Persist launcher settings for next app launch
      updateConfig({
        launcherLastUsed: {
          providerId: launcherProvider?.id,
          model: launcherSelectedModel,
          permissionMode: effectiveLauncherPermissionMode,
          mcpEnabledServers: launcherWorkspaceMcpEnabled,
          enabledPluginIds: launcherEnabledPlugins,
          enabledOfficialToolIds: launcherOfficialToolEnabled,
        },
      }).catch((err) =>
        console.warn('[Launcher] Failed to save launcherLastUsed:', err),
      );

      setLaunchingProjectId(selectedWorkspace.id);
      touchProject(selectedWorkspace.id).catch(() => {});

      // Stay on the launcher for standalone schedules. A persisted task owns
      // the prompt even when its scheduler could not start.
      if (cron?.taskKind === 'cron' && cron.executionTarget === 'new_task') {
        try {
          const standaloneSessionId = `cron-standalone-${crypto.randomUUID()}`;
          // Send provider identity only. TaskStore never persists
          // credential env; a new execution Session resolves it live.
          //
          // External runtimes don't carry a providerId (they manage
          // their own provider via their CLI). When the runtime is
          // external, providerId is undefined → sidecar follows the
          // agent's runtime resolution.
          const launcherProviderId =
            !isExternalRuntime && launcherProvider
              ? launcherProvider.id
              : undefined;
          const cronExecution = projectTaskExecutionOverrides({
            providers,
            runtime: launcherRuntime,
            providerId: launcherProviderId,
            model: builtinSelection?.model ?? runtimeModel,
            runtimeConfig: isExternalRuntime
              ? { ...runtimeConfigRef.current, ...(usesManagedCodexProvider ? { source: 'managed-provider' as const } : {}), model: runtimeModel }
              : undefined,
          });
          const cronPermissionMode = coerceRuntimeBirthPermissionMode(
            effectiveLauncherPermissionMode,
            cronExecution.runtime ?? launcherRuntime,
          );
          const created = await createAndStartCronTask({
            workspacePath: selectedWorkspace.path,
            sessionId: standaloneSessionId,
            prompt: text,
            images,
            readDraft,
            onCancelFailure: taskId => toastRef.current.error(t('chat:input.scheduledCancelFailed', { taskId })),
            intervalMinutes: cron.intervalMinutes,
            endConditions: cron.endConditions,
            runMode: 'new_session',
            notifyEnabled: cron.notifyEnabled,
            schedule: cron.schedule,
            notification: cron.notification,
            delivery: cron.delivery,
            name: cron.name,
            permissionMode: cronPermissionMode,
            model: cronExecution.model,
            providerId: cronExecution.providerId,
            runtime: cronExecution.runtime,
            runtimeConfig: cronExecution.runtimeConfig,
            // A standalone Task has no existing Session, so the
            // launcher's MCP selection initializes its first Session.
            mcpEnabledServers: launcherWorkspaceMcpEnabled,
          });
          if (created.error) {
            toastRef.current.error(t('task:dispatch.toast.startFailed', { message: created.error }));
            return true;
          }
          track('launcher_cron_create_standalone', {
            interval_minutes: cron.intervalMinutes,
            schedule_kind: cron.schedule.kind,
          });
          toastRef.current.success(t('toasts.standaloneCronCreated'));
          return true;
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') return false;
          console.error(
            '[Launcher] Failed to create standalone cron task:',
            err,
          );
          toastRef.current.error(
            t('toasts.createCronFailed', {
              message: err instanceof Error ? err.message : String(err),
            }),
          );
          return false;
        } finally {
          setLaunchingProjectId(null);
        }
      }

      return onLaunchProject(selectedWorkspace, initialMessage, {
        surface: 'launcher_input',
        entryIntent: 'send_message',
      });
    },
    [
      usesManagedCodexProvider,
      selectedWorkspace,
      launcherProvider,
      effectiveLauncherPermissionMode,
      launcherSelectedModel,
      effectiveLauncherEffort,
      launcherTier,
      launcherWorkspaceMcpEnabled,
      launcherGlobalMcpEnabled,
      launcherEnabledPlugins,
      launcherOfficialToolEnabled,
      launcherGlobalOfficialToolEnabled,
      imageUnderstandingConfiguredForInput,
      config.plugins,
      config.enabledPlugins,
      isExternalRuntime,
      launcherRuntime,
      selectedRuntime,
      runtimeExecutionUnavailable,
      launcherProviderModelIncomplete,
      providers,
      t,
      touchProject,
      onLaunchProject,
      updateConfig,
    ],
  );

  return (
    <div
      className="flex h-full flex-col overflow-hidden bg-[var(--paper)] text-[var(--ink)]"
      onPointerDownCapture={onInteraction}
      onKeyDownCapture={onInteraction}
      onInputCapture={onInteraction}
      onCompositionStartCapture={onInteraction}
      onPasteCapture={onInteraction}
    >
      {guideOpen && openGuideSettings && (
        <Suspense fallback={null}>
          <OnboardingDialog
            welcome={!!guideRequest}
            detection={runtimeDetection}
            selectedProjectId={selectedWorkspace?.id}
            onVisible={guideRequest?.onVisible}
            onClose={() => { setChoosingRuntime(false); guideRequest?.close(); }}
            openSettings={openGuideSettings}
          />
        </Suspense>
      )}
      {recordingSourceDialog && (
        <RecordingSourceDialog
          mode={recordingSourceDialog.mode}
          initialSelection={recordingSourceDialog.initialSelection}
          modelPackUsable={recordingSourceDialog.modelPackUsable}
          error={recordingSourceDialog.error}
          busy={recordingRequestBusy}
          onConfirm={handleRecordingSourceConfirm}
          onCancel={() => setRecordingSourceDialog(null)}
          onOpenSpeechSettings={handleOpenSpeechSettings}
        />
      )}

      <main className="flex min-h-0 flex-1 overflow-hidden">
        <BrandSection
          onFilesDropped={onInteraction}
          projects={visibleProjects}
          selectedProject={selectedWorkspace}
          defaultWorkspacePath={config.defaultWorkspacePath}
          onSelectWorkspace={(project) =>
            onWorkspaceSelectionChange?.(project.path)
          }
          onAddFolder={onOpenNewAgentPanel}
          onSetDefaultWorkspace={handleSetDefault}
          onSend={handleBrandSend}
          onStartRecording={handleRequestRecording}
          onOpenRecord={onOpenRecord}
          recordingBusy={recordingBusy || recordingRequestBusy}
          attachmentSessionId={attachmentSessionId}
          isStarting={
            launchingProjectId === selectedWorkspace?.id && isStarting
          }
          provider={usesManagedCodexProvider ? managedProvider : launcherProvider}
          providers={usesManagedCodexProvider ? (managedProvider ? [managedProvider] : []) : launcherProviders}
          selectedModel={launcherSelectedModel}
          onProviderChange={handleLauncherProviderChange}
          onModelChange={handleLauncherModelChange}
          codexServiceTier={launcherTier}
          onCodexServiceTierChange={launcherTier && selectedWorkspace?.agentId ? handleLauncherTierChange : undefined}
          reasoningEffort={effectiveLauncherEffort}
          onReasoningEffortChange={handleLauncherReasoningEffortChange}
          permissionMode={effectiveLauncherPermissionMode}
          onPermissionModeChange={handleLauncherPermissionModeChange}
          apiKeys={apiKeys}
          providerVerifyStatus={providerVerifyStatus}
          workspaceMcpEnabled={launcherWorkspaceMcpEnabled}
          globalMcpEnabled={launcherGlobalMcpEnabled}
          managedBrowserReady={managedBrowserReady}
          mcpServers={launcherMcpServers}
          onWorkspaceMcpToggle={handleWorkspaceMcpToggle}
          officialTools={OFFICIAL_TOOLS}
          workspaceOfficialToolEnabled={launcherOfficialToolEnabled}
          globalOfficialToolEnabled={launcherGlobalOfficialToolEnabled}
          officialToolNeedsConfig={launcherOfficialToolNeedsConfig}
          onWorkspaceOfficialToolToggle={handleLauncherOfficialToolToggle}
          // PRD 0.2.17 — same plugin props as Chat. Source from
          // AppConfig (Layer 1 visibility gate); Layer 2 is
          // Launcher's transient selection (handed off to new
          // Tab via InitialMessage.enabledPluginIds).
          globallyVisiblePlugins={(config.plugins ?? [])
            .filter((p) => config.enabledPlugins?.[p.id] === true)
            .map((p) => ({
              id: p.id,
              name: p.name,
              description: p.description,
            }))}
          workspaceEnabledPlugins={launcherEnabledPlugins}
          onWorkspacePluginToggle={handleLauncherPluginToggle}
          onGoToSettings={handleGoToSettings}
          onChooseRuntime={canChooseRuntime ? () => setChoosingRuntime(true) : undefined}
          guideOpen={guideOpen}
          runtime={
            launcherRuntime !== 'builtin' ? launcherRuntime : undefined
          }
          usesExternalRuntimeControls={isExternalRuntime && !usesManagedCodexProvider}
          runtimeModels={
            isExternalRuntime ? launcherRuntimeModels : undefined
          }
          runtimeModelsLoading={usesManagedCodexProvider ? managedCodexModelCatalogStatus === 'loading' : runtimeModelCatalog.loading}
          runtimeModelsError={usesManagedCodexProvider ? managedCodexModelCatalogStatus === 'error' : runtimeModelCatalog.error}
          runtimeModelsErrorDetail={usesManagedCodexProvider ? null : runtimeModelCatalog.errorDetail}
          runtimeModelsDegradedWarning={usesManagedCodexProvider ? null : runtimeModelCatalog.degradedWarning}
          onModelMenuOpenChange={setModelMenuOpen}
          onRuntimeModelsRetry={usesManagedCodexProvider ? refreshProviders : runtimeModelCatalog.retry}
          runtimePermissionModes={
            launcherRuntime !== 'builtin'
              ? launcherRuntimePermissionModes
              : undefined
          }
          /* Runtime selector lives below the input (LauncherInputContextRow). */
          runtimeSelectorAvailable={runtimeSelectorAvailable}
          runtimeDetections={runtimeDetections}
          runtimeDetecting={runtimeDetection.detecting}
          runtimeDetectionFailed={runtimeDetection.detectionFailed}
          onRuntimeDetectAgain={runtimeDetection.retry}
          systemCliUpdates={systemCliUpdates}
          onRuntimeChange={handleLauncherRuntimeChange}
          activeRuntime={runtimeOption(selectedRuntime, usesManagedCodexProvider ? 'managed-provider' : undefined)}
          managedCodexConfig={config}
          isActive={isActive}
        />
      </main>
    </div>
  );
}
