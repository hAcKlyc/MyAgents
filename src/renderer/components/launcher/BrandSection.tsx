import type { SystemCliUpdates } from '@/hooks/useSystemCliUpdates';
import type { RuntimeOption } from '@/components/runtimePresentation';
import type { AppConfig } from '@/config/types';
/**
 * BrandSection - Left panel of the Launcher page
 * Layout: owns the whole Launcher page. A 对话 / 记录 ModeSegment is pinned to
 * the top edge as the page-level switch. Below it, a three-row grid anchors the
 * composition to a fixed line at 42% of the page height: the brand sits on
 * that line and the input hangs from it. Neither moves when the mode switches
 * or the input grows — extra height only ever extends downward.
 *
 * Switching to 「记录」 repurposes the input as a freeform Record entry
 * (persisted to ~/.myagents/thoughts/ via `thoughtCreate`), bypassing the full
 * Chat launch flow. Switching back to 「对话」 restores the default behavior.
 */

import { isImeComposingEvent } from '@/utils/imeKeyboard';
import {
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';

import { MyAgentsLogotype } from '@/components/brand/MyAgentsLogotype';
import DropZoneOverlay from '@/components/DropZoneOverlay';
import SimpleChatInput, {
  type ImageAttachment,
  type SimpleChatInputHandle,
} from '@/components/SimpleChatInput';
import CronTaskSettingsModal, {
  GOAL_SLASH_PRESET,
  type CronInitialConfig,
  type CronSettingsResult,
} from '@/components/cron/CronTaskSettingsModal';
import LauncherInputContextRow from './LauncherInputContextRow';
import type { RuntimeDetections } from '../../../shared/types/runtime';
import ModeSegment, {
  type InputMode,
} from '@/components/task-center/ModeSegment';
import RecentThoughtsRow from '@/components/task-center/RecentThoughtsRow';
import {
  ThoughtInput,
  type ThoughtInputHandle,
} from '@/components/task-center/ThoughtInput';
import { useToast } from '@/components/Toast';
import { track } from '@/analytics';
import { isTauriEnvironment } from '@/utils/browserMock';
import { thoughtList, taskCenterAvailable } from '@/api/taskCenter';
import { useThoughtTagCandidates } from '@/hooks/useThoughtTagCandidates';
import { useFileDropZone } from '@/hooks/useFileDropZone';
import { useTauriFileDrop } from '@/hooks/useTauriFileDrop';
import { hasOverlayLayer } from '@/utils/closeLayer';
import { shouldShowBuiltinSdkSlashCommands } from '@/utils/runtimeUiProjection';
import { locateInList } from '@/features/task-center/navigation';
import {
  type Project,
  type Provider,
  type PermissionMode,
  type ProviderVerifyStatus,
} from '@/config/types';
import type {
  RuntimeType,
  RuntimeModelCatalogFailure,
  RuntimeModelInfo,
  RuntimePermissionMode,
} from '../../../shared/types/runtime';
import type { Thought } from '../../../shared/types/thought';
import type {
  OfficialToolDefinition,
  OfficialToolId,
} from '../../../shared/official-tools';
import { useResolvedTheme } from '@/theme';

interface BrandSectionProps {
  onFilesDropped?: () => void;
  // Workspace
  projects: Project[];
  selectedProject: Project | null;
  defaultWorkspacePath?: string;
  onSelectWorkspace: (project: Project) => void;
  onAddFolder: () => void;
  /** Promote a project to the global default workspace (writes
   *  `config.defaultWorkspacePath`). Threaded through to the chip row's
   *  WorkspaceSelector so its hover-only "设为默认" button has somewhere
   *  to write. */
  onSetDefaultWorkspace?: (project: Project) => void;
  // Input — `cron` carries the launcher-staged cron config forward so the
  // Launcher → InitialMessage handoff can include it (PRD 0.2.7 Cron handoff).
  onSend: (
    text: string,
    images?: ImageAttachment[],
    cron?: import('@/types/tab').InitialMessageCron,
    context?: import('../../../shared/agentMentions').QueryMentionContext,
    readDraft?: import('@/api/cronTaskClient').ReadCronDraft,
  ) => boolean | void | Promise<boolean | void>;
  onStartRecording: () => void | Promise<void>;
  onOpenRecord: (recordId: string) => void;
  recordingBusy?: boolean;
  /** Pending session id used for launcher-staged user attachments. */
  attachmentSessionId?: string | null;
  isStarting?: boolean;
  // Provider/Model (pass-through to SimpleChatInput)
  provider?: Provider | null;
  providers?: Provider[];
  selectedModel?: string;
  onProviderChange?: (id: string, targetModel?: string) => void;
  onModelChange?: (id?: string) => void;
  /** #324 — 推理强度 (pass-through to SimpleChatInput) */
  reasoningEffort?: string;
  onReasoningEffortChange?: (effort: string) => void;
  codexServiceTier?: string;
  onCodexServiceTierChange?: (tier: string) => Promise<void>;
  permissionMode?: string;
  onPermissionModeChange?: (mode: string) => void;
  apiKeys?: Record<string, string>;
  providerVerifyStatus?: Record<string, ProviderVerifyStatus>;
  // MCP
  workspaceMcpEnabled?: string[];
  globalMcpEnabled?: string[];
  managedBrowserReady?: boolean;
  mcpServers?: Array<{ id: string; name: string; description?: string }>;
  onWorkspaceMcpToggle?: (serverId: string, enabled: boolean) => void;
  officialTools?: readonly OfficialToolDefinition[];
  workspaceOfficialToolEnabled?: OfficialToolId[];
  globalOfficialToolEnabled?: OfficialToolId[];
  officialToolNeedsConfig?: Partial<Record<OfficialToolId, boolean>>;
  onWorkspaceOfficialToolToggle?: (
    toolId: OfficialToolId,
    enabled: boolean,
  ) => void;
  // PRD 0.2.17 — Claude Plugins (passthrough to SimpleChatInput).
  globallyVisiblePlugins?: Array<{
    id: string;
    name: string;
    description?: string;
  }>;
  workspaceEnabledPlugins?: string[];
  onWorkspacePluginToggle?: (pluginId: string, enabled: boolean) => void;
  // Navigation
  onGoToSettings?: () => void;
  onChooseRuntime?: () => void;
  guideOpen?: boolean;
  // Runtime (external runtimes adapt model/permission selectors)
  runtime?: RuntimeType;
  usesExternalRuntimeControls?: boolean;
  runtimeModels?: RuntimeModelInfo[];
  runtimeModelsLoading?: boolean;
  runtimeModelsError?: boolean;
  runtimeModelsErrorDetail?: RuntimeModelCatalogFailure | null;
  runtimeModelsDegradedWarning?: RuntimeModelCatalogFailure | null;
  onModelMenuOpenChange?: (open: boolean) => void;
  onRuntimeModelsRetry?: () => void;
  runtimePermissionModes?: RuntimePermissionMode[];
  // PRD 0.2.7 Phase F: runtime selector lives in the row below the input
  // when permitted by the build distribution. Caller provides the
  // detection map + onChange just like in chat-tab.
  runtimeSelectorAvailable?: boolean;
  runtimeDetections?: RuntimeDetections;
  runtimeDetecting?: boolean;
  runtimeDetectionFailed?: boolean;
  onRuntimeDetectAgain?: () => void;
  systemCliUpdates?: SystemCliUpdates;
  onRuntimeChange?: (runtime: RuntimeOption) => void;
  /** All runtimes (builtin + external) so the row's chip shows the full picture.
   *  Distinct from `runtime` which is the *external* runtime when in external mode. */
  activeRuntime?: RuntimeOption;
  managedCodexConfig?: AppConfig;
  /** Only the visible Launcher tab may respond to window-wide Tauri drag events. */
  isActive: boolean;
}

const LAUNCHER_INPUT_DROP_ZONE_ID = 'launcher-input';

export default memo(function BrandSection({
  onFilesDropped,
  projects,
  selectedProject,
  defaultWorkspacePath,
  onSelectWorkspace,
  onAddFolder,
  onSetDefaultWorkspace,
  onSend,
  onStartRecording,
  onOpenRecord,
  recordingBusy = false,
  attachmentSessionId,
  isStarting,
  provider,
  providers,
  selectedModel,
  onProviderChange,
  onModelChange,
  reasoningEffort,
  onReasoningEffortChange,
  codexServiceTier,
  onCodexServiceTierChange,
  permissionMode,
  onPermissionModeChange,
  apiKeys,
  providerVerifyStatus,
  workspaceMcpEnabled,
  globalMcpEnabled,
  managedBrowserReady,
  mcpServers,
  onWorkspaceMcpToggle,
  officialTools,
  workspaceOfficialToolEnabled,
  globalOfficialToolEnabled,
  officialToolNeedsConfig,
  onWorkspaceOfficialToolToggle,
  globallyVisiblePlugins,
  workspaceEnabledPlugins,
  onWorkspacePluginToggle,
  onGoToSettings,
  onChooseRuntime,
  guideOpen,
  runtime,
  usesExternalRuntimeControls,
  runtimeModels,
  runtimeModelsLoading,
  runtimeModelsError,
  runtimeModelsErrorDetail,
  runtimeModelsDegradedWarning,
  onModelMenuOpenChange,
  onRuntimeModelsRetry,
  runtimePermissionModes,
  runtimeSelectorAvailable,
  runtimeDetections,
  runtimeDetecting,
  runtimeDetectionFailed,
  onRuntimeDetectAgain,
  systemCliUpdates,
  onRuntimeChange,
  activeRuntime,
  managedCodexConfig,
  isActive,
}: BrandSectionProps) {
  const { t, i18n } = useTranslation('launcher');
  const resolvedTheme = useResolvedTheme();
  const sloganLocale = i18n.resolvedLanguage?.toLowerCase().startsWith('zh')
    ? 'zh-CN'
    : 'en-US';
  const heroBackground = resolvedTheme.hero.background;
  const heroAssetCssUrl = heroBackground.assetUrl
    ? JSON.stringify(heroBackground.assetUrl)
    : null;
  const heroStyle = heroBackground.assetUrl
    ? {
        backgroundImage: heroBackground.mask
          ? `linear-gradient(${heroBackground.mask}, ${heroBackground.mask}), url(${heroAssetCssUrl})`
          : `url(${heroAssetCssUrl})`,
        backgroundPosition: heroBackground.position,
        backgroundSize: heroBackground.size,
        backgroundRepeat: heroBackground.repeat,
      }
    : undefined;
  const toast = useToast();
  // Project convention: keep `toast` behind a ref so it stays out of
  // useCallback dep arrays and doesn't re-trigger memoization (see
  // specs/tech_docs/react_stability_rules.md). Updated via effect to
  // satisfy the `react-hooks/refs` no-mutate-during-render rule.
  const toastRef = useRef(toast);
  const tRef = useRef(t);
  useEffect(() => {
    toastRef.current = toast;
  }, [toast]);
  useEffect(() => {
    tRef.current = t;
  }, [t]);
  const [mode, setMode] = useState<InputMode>('chat');
  // PRD 0.2.7 D1 + C6: cron settings staged in the launcher. The actual
  // `cmd_create_cron_task` does NOT run here — we only collect the params,
  // then carry them forward to Chat via InitialMessage.cron at send time.
  // Keeps "user closed launcher mid-edit → no orphan cron" the default.
  const [showCronSettings, setShowCronSettings] = useState(false);
  const [stagedCron, setStagedCron] = useState<CronSettingsResult | null>(null);
  // Only an explicit cancel or replacement withdraws a submitted schedule.
  // Losing the view after that action must not erase the withdrawal.
  const pendingSchedule = useRef<AbortController | null>(null);
  const [cronOpenPreset, setCronOpenPreset] =
    useState<CronInitialConfig | null>(null);
  // Bumped after each successful thoughtCreate so the Recent Thoughts strip
  // re-fetches and the just-saved note slides in as the first chip.
  const [thoughtRefreshKey, setThoughtRefreshKey] = useState(0);
  // Gracefully degrade in browser dev mode — ModeSegment is Tauri-only.
  const modeSegmentEnabled = taskCenterAvailable();

  // `runtime` is present for user-managed external CLIs. Managed Codex keeps
  // provider-style input chrome, so its execution Runtime comes from the
  // selected Provider instead. Slash capabilities must follow that execution
  // identity, not the chrome projection.
  const inputExecutionRuntime: RuntimeType =
    runtime ??
    (provider?.execution?.kind === 'runtime-backed'
      ? provider.execution.runtime
      : 'builtin');

  // Thought history — fetched once per mount (and after a just-created
  // thought, via the explicit reload below) to feed the `#` autocomplete
  // candidate list. Deliberately independent from `thoughtRefreshKey`:
  // that key is used for the RecentThoughtsRow, and coupling the two
  // would create a state dance (optimistic prepend → refreshKey bump →
  // fetch races prepend → potential "flash and reappear" if a concurrent
  // external change landed between).
  //
  // Skipped entirely in 对话 mode on mount so user's steady state (most
  // sessions) doesn't pay a full `thoughtList()` round-trip for a `#`
  // picker they never open. The moment the user flips to 记录, this
  // effect re-runs and populates the list before they can open the
  // picker.
  const [thoughts, setThoughts] = useState<Thought[]>([]);
  const reloadThoughts = useCallback(async () => {
    try {
      const list = await thoughtList({});
      setThoughts(list);
    } catch (err) {
      // Keep the previous list as a cache; tag candidates stay usable
      // (minus the very latest thought's tags). Non-critical path —
      // don't toast.
      console.warn('[BrandSection] thoughtList failed for tag candidates', err);
    }
  }, []);
  useEffect(() => {
    if (!modeSegmentEnabled) return;
    if (mode !== 'record') return;
    let cancelled = false;
    void (async () => {
      if (cancelled) return;
      await reloadThoughts();
    })();
    return () => {
      cancelled = true;
    };
  }, [modeSegmentEnabled, mode, reloadThoughts]);

  // Feed the # picker with `projects` (the same data backing the Agent
  // Workspace panel on the right) rather than `config.agents` — the
  // latter skips plain workspaces not yet upgraded to Agents AND leaks
  // internal workspaces like `~/.myagents`, producing a candidate list
  // that didn't match what the user sees on screen.
  const tagCandidates = useThoughtTagCandidates(thoughts, projects);

  // Refs for imperative focus. Both inputs stay mounted (hidden via CSS
  // when the other mode is active) so typed-but-not-yet-sent text
  // survives mode switches — cross-review found the prior conditional
  // render silently dropped drafts. Focus is driven by a mode-effect
  // below (not by the old mount-time one-shot) so the caret follows the
  // visible editor.
  //
  // ModeSegment buttons use `retainFocusOnMouseDown` (see
  // `utils/focusRetention.ts`) so the textarea never loses focus on
  // click in the first place — no rAF, no race with macOS WebKit
  // touchpad-tap synthesis. The effect below handles the programmatic
  // hand-off when a keyboard chord (Tab / Cmd+Shift+T) switches modes.
  const inputRef = useRef<SimpleChatInputHandle>(null);
  const thoughtInputRef = useRef<ThoughtInputHandle>(null);
  const inputDropZoneRef = useRef<HTMLDivElement>(null);
  const chatInputActive = isActive && !guideOpen && mode === 'chat';

  const handleDroppedFiles = useCallback((files: File[]) => {
    onFilesDropped?.();
    void inputRef.current?.processDroppedFiles(files);
  }, [onFilesDropped]);
  const handleDroppedFilePaths = useCallback((paths: string[]) => {
    // Native Tauri drops bypass React pointer and input events.
    onFilesDropped?.();
    void inputRef.current?.processDroppedFilePaths?.(paths);
  }, [onFilesDropped]);
  const {
    isDragActive: isHtmlFileDragActive,
    dragHandlers: htmlFileDragHandlers,
    resetDragState: resetHtmlFileDragState,
  } = useFileDropZone({ onFilesDropped: handleDroppedFiles });
  const {
    isDragging: isNativeFileDragging,
    activeZoneId: nativeDropZoneId,
    registerZone,
    unregisterZone,
  } = useTauriFileDrop({ enabled: chatInputActive });

  useLayoutEffect(() => {
    registerZone(
      LAUNCHER_INPUT_DROP_ZONE_ID,
      inputDropZoneRef.current,
      handleDroppedFilePaths,
    );
    return () => unregisterZone(LAUNCHER_INPUT_DROP_ZONE_ID);
  }, [handleDroppedFilePaths, registerZone, unregisterZone]);

  useEffect(() => {
    if (chatInputActive) return;
    resetHtmlFileDragState();
  }, [chatInputActive, resetHtmlFileDragState]);

  const showInputDropOverlay =
    chatInputActive &&
    (isHtmlFileDragActive ||
      (isNativeFileDragging &&
        nativeDropZoneId === LAUNCHER_INPUT_DROP_ZONE_ID));
  // Single helper for BOTH the segment click path (explicit mode) and
  // the keyboard paths (Tab / Cmd+Shift+T toggle). Without this the
  // two call sites diverged on `setMode(next)` vs `setMode((m) => …)`
  // and future work added to one would silently skip the other.
  //
  // `modeRef` mirrors `mode` so we can read the current value outside
  // a setState updater — track() fires once per real switch, even though
  // React strict-mode invokes the updater function twice.
  const modeRef = useRef<InputMode>(mode);
  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);
  const setModeAndFocus = useCallback((next: InputMode | 'toggle') => {
    const prev = modeRef.current;
    const resolved: InputMode =
      next === 'toggle' ? (prev === 'chat' ? 'record' : 'chat') : next;
    if (resolved !== prev) {
      track('launcher_mode_switch', {
        to: resolved,
        via: next === 'toggle' ? 'shortcut' : 'click',
      });
    }
    if (next === 'toggle') {
      setMode((m) => (m === 'chat' ? 'record' : 'chat'));
    } else {
      setMode(next);
    }
  }, []);

  // Focus handoff — follows the visible input. Fires on mount (initial
  // mode) and every mode change; `retainFocusOnMouseDown` already keeps
  // focus on the correct textarea for mouse-driven ModeSegment clicks,
  // so this effect's job is the keyboard-chord path (Tab / Cmd+Shift+T).
  // Running in an effect keeps it out of the click-handler frame — no
  // touchpad-tap race.
  useEffect(() => {
    if (!isActive || guideOpen) return;
    if (mode === 'record') {
      thoughtInputRef.current?.focus();
    } else {
      inputRef.current?.focus();
    }
  }, [mode, guideOpen, isActive]);

  // Keep free text, but never transfer quotes, uploads or their schedule
  // to another destination. Two workspaces can share a directory.
  const clearWorkspaceDraft = useEffectEvent(() => {
    const result = inputRef.current?.clearWorkspaceBoundDraft();
    pendingSchedule.current = null;
    if (stagedCron) setStagedCron(null);
    if (result?.strippedReferences || result?.clearedImages || stagedCron) {
      toast.info(t('toasts.workspaceAttachmentsCleared'));
    }
  });
  const lastWorkspace = useRef(selectedProject);
  useLayoutEffect(() => {
    const previous = lastWorkspace.current;
    lastWorkspace.current = selectedProject;
    if (previous && (previous.id !== selectedProject?.id || previous.path !== selectedProject?.path)) {
      clearWorkspaceDraft();
    }
  }, [selectedProject]);

  // Dialogue-mode submit is a straight pass-through to the parent's `onSend`.
  // Thought-mode submit is owned entirely by ThoughtInput (below) — it
  // calls `thoughtCreate` itself and fires `handleThoughtCreated`, so
  // this handler never sees thought content anymore.
  const handleSend = useCallback(
    (text: string, images?: ImageAttachment[], _permissionMode?: PermissionMode, context?: import('../../../shared/agentMentions').QueryMentionContext) => {
      if (recordingBusy) return false;
      // Repackage staged cron config into the InitialMessageCron shape so
      // Chat's autoSend can dispatch to startCronTask without poking back
      // into the modal's `CronSettingsResult` schema. Schedule fallback
      // to a fixed-interval shape preserves the modal's plain-interval
      // config (it leaves `schedule` undefined when the user picks the
      // simple cadence dial).
      const cron = stagedCron
        ? {
            taskKind: stagedCron.taskKind,
            schedule:
              stagedCron.schedule ??
              ({ kind: 'every', minutes: stagedCron.intervalMinutes } as const),
            runMode: stagedCron.runMode,
            endConditions: stagedCron.endConditions,
            notifyEnabled: stagedCron.notifyEnabled,
            delivery: stagedCron.delivery,
            notification: stagedCron.notification,
            name: stagedCron.name,
            intervalMinutes: stagedCron.intervalMinutes,
            // Carry executionTarget through to Launcher (which
            // short-circuits on `new_task` to create a background
            // task) and to the chat-side cron state (so re-opening
            // the editor shows the user's actual choice, not the
            // 'current_session' default).
            executionTarget: stagedCron.executionTarget,
          }
        : undefined;
      if (cron?.taskKind !== 'cron' || cron.executionTarget !== 'new_task') return onSend(text, images, cron, context);
      const attempt = new AbortController();
      pendingSchedule.current = attempt;
      const result = onSend(text, images, cron, context, () => {
        if (attempt.signal.aborted) return 'canceled';
        if (!inputRef.current || pendingSchedule.current !== attempt) return 'detached';
        return 'active';
      });
      return Promise.resolve(result).then(accepted => {
        if (pendingSchedule.current === attempt) pendingSchedule.current = null;
        if (accepted === true) setStagedCron(current => current === stagedCron ? null : current);
        return accepted;
      });
    },
    [onSend, recordingBusy, stagedCron],
  );

  // Cron config for the StatusBar — derived from staged (immutable while
  // dialog is closed). Built per the SimpleChatInput contract: { intervalMinutes, schedule? }.
  const cronStatusBarConfig = useMemo(
    () =>
      stagedCron
        ? {
            taskKind: stagedCron.taskKind,
            intervalMinutes: stagedCron.intervalMinutes,
            schedule: stagedCron.schedule,
          }
        : null,
    [stagedCron],
  );

  const handleOpenCronSettings = useCallback(() => {
    setCronOpenPreset(null);
    setShowCronSettings(true);
  }, []);

  const handleCloseCronSettings = useCallback(() => {
    setShowCronSettings(false);
    setCronOpenPreset(null);
  }, []);

  const handleConfirmCronSettings = useCallback(
    (config: CronSettingsResult) => {
      // Scheduled tasks cannot replay a conversation quote.
      if (config.taskKind === 'cron' && inputRef.current?.getQueryContext().sessionQuotes?.length) {
        toastRef.current.warning(tRef.current('toasts.quoteWithSchedule'));
        return;
      }
      pendingSchedule.current?.abort();
      setStagedCron(config);
      setShowCronSettings(false);
      setCronOpenPreset(null);
      track('launcher_cron_stage', {
        interval_minutes: config.intervalMinutes,
        run_mode: config.runMode,
        execution_target: config.executionTarget,
      });
    },
    [],
  );

  const handleCancelCronDraft = useCallback(() => {
    pendingSchedule.current?.abort();
    setStagedCron(null);
  }, []);

  const handleSlashAction = useCallback((name: string) => {
    if (name !== 'goal' && name !== 'loop') return;
    setCronOpenPreset(GOAL_SLASH_PRESET);
    setShowCronSettings(true);
  }, []);

  // Called from ThoughtInput after a successful thoughtCreate. Mirrors the
  // TaskCenter pattern (prepend locally so the tag-candidate count updates
  // immediately) plus the Launcher-specific bits — refresh the Recent
  // Thoughts strip and toast so the user sees visible confirmation on the
  // otherwise mostly-empty launcher canvas.
  //
  // The thoughts list and the refreshKey are intentionally on different
  // rhythms: thoughts is optimistically prepended (authoritative for tag
  // candidates), and refreshKey only drives RecentThoughtsRow's own
  // independent fetch. Previously we bumped both, which meant the tag
  // candidate list would briefly re-fetch and could "undo" a concurrent
  // change made from Task Center.
  const handleThoughtCreated = useCallback((t: Thought) => {
    setThoughts((prev) => [t, ...prev]);
    setThoughtRefreshKey((k) => k + 1);
    toastRef.current.success(tRef.current('toasts.thoughtSaved'));
  }, []);

  const openRecords = useCallback((id?: string) => {
    locateInList('records', id);
  }, []);

  // Scoping ref for the Tab handler below — we only hijack Tab when the
  // focus is inside this Launcher subtree, so Chat tabs / settings /
  // modals keep their native focus navigation.
  const sectionRef = useRef<HTMLElement | null>(null);

  // PRD §4.1.1 hotkeys:
  //   • Cmd/Ctrl+Shift+T toggles mode globally while the Launcher is
  //     mounted — an explicit chord, safe to listen on `window`.
  //   • Plain Tab toggles too, and — crucially — fires even when the
  //     textarea is focused. The tooltip on the ModeSegment buttons
  //     ("按 Tab 切换到「对话」") promises this behaviour; guarding
  //     against editable targets like earlier iterations did made the
  //     tooltip a lie the moment mount-time focus landed the caret in
  //     the textarea. Child components that legitimately need to
  //     consume Tab (SimpleChatInput's slash-menu / file-search
  //     autocomplete) call `event.stopPropagation()` inside their
  //     onKeyDown handlers — React's `stopPropagation` halts the
  //     underlying native bubble, so this window listener truly won't
  //     fire when a child has first claim on the Tab keystroke.
  useEffect(() => {
    if (!modeSegmentEnabled) return;
    const handler = (e: KeyboardEvent) => {
      if (isImeComposingEvent(e)) return;
      if (
        (e.metaKey || e.ctrlKey) &&
        e.shiftKey &&
        (e.key === 'T' || e.key === 't')
      ) {
        e.preventDefault();
        setModeAndFocus('toggle');
        return;
      }
      if (
        e.key !== 'Tab' ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        e.shiftKey ||
        hasOverlayLayer()
      ) {
        return;
      }
      const section = sectionRef.current;
      const target = e.target as Node | null;
      const inScope =
        !target ||
        target === document.body ||
        (section?.contains(target) ?? false);
      if (!inScope) return;
      e.preventDefault();
      setModeAndFocus('toggle');
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [modeSegmentEnabled, setModeAndFocus]);

  // Check if any provider is available (has valid subscription or API key configured)
  // Validation status is informational — having a key is enough to be "available"
  const hasAnyProvider = useMemo(() => {
    return (
      providers?.some((p) => {
        if (p.type === 'subscription') {
          // Issue #203: a valid SDK verify is sufficient proof —
          // accountEmail is enrichment that may be missing for users
          // who only ran `claude auth login`.
          const v = providerVerifyStatus?.[p.id];
          return v?.status === 'valid';
        }
        return !!apiKeys?.[p.id];
      }) ?? false
    );
  }, [providers, apiKeys, providerVerifyStatus]);

  const providerSettingsPrompt = !hasAnyProvider && !usesExternalRuntimeControls && activeRuntime !== 'managed-codex' ? (
    <p className="text-center text-sm text-[var(--ink-muted)]">
      {!onChooseRuntime && t('brand.providerPrompt.prefix')}
      <button
        type="button"
        onClick={onChooseRuntime ?? onGoToSettings}
        className="ml-1 rounded-md px-1 py-0.5 text-[var(--accent-warm)] transition-colors hover:bg-[var(--accent-warm-subtle)] hover:text-[var(--accent-warm-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-warm-muted)]"
      >
        {onChooseRuntime ? t('guide.title') : t('brand.providerPrompt.configure')}
      </button>
    </p>
  ) : null;

  return (
    <section
      ref={sectionRef}
      className="theme-launcher-hero relative grid h-full w-full grid-rows-[minmax(10rem,42%)_auto_minmax(0,1fr)] justify-items-center px-12"
      style={heroStyle}
      data-theme-hero={resolvedTheme.themeId}
    >
      {/* Page-level mode switch: 对话 / 记录 (see DESIGN.md §5.6, PRD §4.1).
          Out of flow so it never takes a grid row. */}
      {modeSegmentEnabled && (
        <div className="absolute inset-x-0 top-6 z-10 flex justify-center">
          <ModeSegment
            value={mode}
            onChange={setModeAndFocus}
            disabled={recordingBusy}
          />
        </div>
      )}

      {/* Row 1 — brand group, bottom-aligned on the anchor line; `pb-8`
          separates "who we are" from the input below. */}
      <div className="flex min-h-0 flex-col items-center justify-end pb-8">
        <h1 className="theme-product-wordmark theme-launcher-hero-title">
          <MyAgentsLogotype
            className="launcher-hero-logotype"
            title={resolvedTheme.hero.productName}
          />
        </h1>
        {/* 品牌标语沿用主题的展示字号，见 DESIGN.md §3.3。 */}
        <p className="theme-launcher-hero-slogan">
          {resolvedTheme.hero.slogans[sloganLocale]}
        </p>
      </div>

      {/* Row 2 — input, top edge on the anchor line. The context row (对话)
          or Recent Records strip (记录) is absolute-positioned below it so it
          hangs in row 3 without affecting the anchor (PRD §4.2). */}
      <div className="w-full max-w-[640px]">
        <div className="relative w-full">
          {/* Both inputs stay mounted so each mode's draft (text +
           * caret + images for SimpleChatInput) survives the
           * switch — conditional render would unmount and drop
           * them. The inactive one is taken out of layout via
           * `hidden` (display:none) so only the active mode
           * contributes to the wrapper height; cards in 对话 vs
           * 记录 size to their own content independently.
           */}
          <div className="grid *:col-start-1 *:row-start-1">
            <div
              ref={inputDropZoneRef}
              className={mode === 'record' ? 'hidden' : 'relative'}
              aria-hidden={mode === 'record'}
              inert={mode === 'record'}
              {...(chatInputActive ? htmlFileDragHandlers : {})}
            >
              <SimpleChatInput
                ref={inputRef}
                mode="launcher"
                active={chatInputActive}
                onSend={handleSend}
                isLoading={!!isStarting || recordingBusy}
                provider={provider}
                providers={providers}
                selectedModel={selectedModel}
                onProviderChange={onProviderChange}
                onModelChange={onModelChange}
                codexServiceTier={codexServiceTier}
                onCodexServiceTierChange={onCodexServiceTierChange}
                reasoningEffort={reasoningEffort}
                onReasoningEffortChange={onReasoningEffortChange}
                permissionMode={permissionMode}
                onPermissionModeChange={onPermissionModeChange}
                /* PRD 0.2.7: workspace_files invokes need a path; selectedProject
                 * is the launcher's "current workspace" from WorkspaceSelector. */
                workspacePath={selectedProject?.path ?? null}
                sessionId={attachmentSessionId}
                historyQuoteMode={
                  isTauriEnvironment() && chatInputActive && selectedProject?.id &&
                  selectedProject.purpose !== 'team-ai' && !isStarting && !recordingBusy &&
                  stagedCron?.taskKind !== 'cron'
                    ? 'personal'
                    : undefined
                }
                /* PRD 0.2.7 cron staging — StatusBar shows iff a config is staged. */
                cronModeEnabled={stagedCron !== null}
                cronConfig={cronStatusBarConfig}
                onCronButtonClick={handleOpenCronSettings}
                onCronSettings={handleOpenCronSettings}
                onCronCancel={handleCancelCronDraft}
                onSlashAction={handleSlashAction}
                showBuiltinSdkSlashCommands={shouldShowBuiltinSdkSlashCommands(
                  inputExecutionRuntime,
                )}
                apiKeys={apiKeys}
                providerVerifyStatus={providerVerifyStatus}
                workspaceMcpEnabled={workspaceMcpEnabled}
                globalMcpEnabled={globalMcpEnabled}
                managedBrowserReady={managedBrowserReady}
                mcpServers={mcpServers}
                onWorkspaceMcpToggle={onWorkspaceMcpToggle}
                officialTools={officialTools}
                workspaceOfficialToolEnabled={workspaceOfficialToolEnabled}
                globalOfficialToolEnabled={globalOfficialToolEnabled}
                officialToolNeedsConfig={officialToolNeedsConfig}
                onWorkspaceOfficialToolToggle={onWorkspaceOfficialToolToggle}
                globallyVisiblePlugins={globallyVisiblePlugins}
                workspaceEnabledPlugins={workspaceEnabledPlugins}
                onWorkspacePluginToggle={onWorkspacePluginToggle}
                runtime={runtime}
                usesExternalRuntimeControls={usesExternalRuntimeControls}
                runtimeModels={runtimeModels}
                runtimeModelsLoading={runtimeModelsLoading}
                runtimeModelsError={runtimeModelsError}
                runtimeModelsErrorDetail={runtimeModelsErrorDetail}
                runtimeModelsDegradedWarning={runtimeModelsDegradedWarning}
                onModelMenuOpenChange={onModelMenuOpenChange}
                onRuntimeModelsRetry={onRuntimeModelsRetry}
                runtimePermissionModes={runtimePermissionModes}
                /* PRD 0.2.7 Phase F: workspace + runtime selectors moved out of
                 * the toolbar to the row below — toolbarPrefix dropped here. */
              />
              <DropZoneOverlay isVisible={showInputDropOverlay} />
            </div>
            {modeSegmentEnabled && (
              <div
                className={mode === 'record' ? '' : 'hidden'}
                aria-hidden={mode !== 'record'}
                inert={mode !== 'record'}
              >
                <ThoughtInput
                  ref={thoughtInputRef}
                  existingTags={tagCandidates}
                  onCreated={handleThoughtCreated}
                  onStartRecording={onStartRecording}
                  recordingBusy={recordingBusy}
                  variant="launcher"
                  minLines={3}
                  maxLines={9}
                />
              </div>
            )}
          </div>
          {mode === 'record' && modeSegmentEnabled && (
            <div className="launcher-below-input-stack absolute left-0 right-0 top-full mt-3 flex flex-col gap-4">
              <RecentThoughtsRow
                refreshKey={thoughtRefreshKey}
                onOpenRecords={openRecords}
                onOpenRecord={onOpenRecord}
              />
            </div>
          )}
          {/* PRD 0.2.7 Phase F: launcher-only chip row that surfaces
           *  the Agent workspace + Runtime in the same screen slot the
           *  thought-mode `RecentThoughtsRow` uses. Mutually exclusive
           *  with that strip — dialogue mode shows this, thought mode
           *  shows recent thoughts. */}
          {mode === 'chat' && (
            <div className="launcher-below-input-stack absolute left-0 right-0 top-full mt-2 flex flex-col gap-4">
              <div className="w-full">
                <LauncherInputContextRow
                  projects={projects}
                  selectedProject={selectedProject}
                  defaultWorkspacePath={defaultWorkspacePath}
                  onSelectWorkspace={onSelectWorkspace}
                  onAddFolder={onAddFolder}
                  onSetDefaultWorkspace={onSetDefaultWorkspace}
                  showRuntime={!!runtimeSelectorAvailable}
                  runtime={activeRuntime}
                  managedCodexConfig={managedCodexConfig}
                  runtimeDetections={runtimeDetections}
                  runtimeDetecting={runtimeDetecting}
                  runtimeDetectionFailed={runtimeDetectionFailed}
                  onRuntimeDetectAgain={onRuntimeDetectAgain}
                  systemCliUpdates={systemCliUpdates}
                  onRuntimeChange={onRuntimeChange}
                />
              </div>
              {providerSettingsPrompt}
            </div>
          )}
        </div>
      </div>

      {/* PRD 0.2.7 D1: launcher cron settings modal — confirming stages
       *  the config locally; the actual cron task is created by Chat
       *  after handoff. We pass `workspacePath` so the modal can
       *  populate workspace-relative defaults the same way it does in
       *  the chat tab. */}
      <CronTaskSettingsModal
        isOpen={showCronSettings}
        onClose={handleCloseCronSettings}
        initialPrompt=""
        initialConfig={cronOpenPreset ?? stagedCron ?? undefined}
        workspacePath={selectedProject?.path ?? ''}
        onConfirm={handleConfirmCronSettings}
      />
    </section>
  );
});
