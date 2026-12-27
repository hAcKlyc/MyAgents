import { CodexSpeedOptions, useCodexSpeed } from '../CodexSpeedOptions';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { agentRuntimePreferenceForRuntime } from '@/../shared/integrated-runtimes/identity';
import type { AgentConfigMutation } from '../../../shared/agentConfigMutation';
// Defaults for new sessions only.
// AI config (model/provider/permission/mcp) reads from AgentConfig (source of truth).

import { useState, useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import './WorkspaceDefaults.css';
import { CheckIcon, ChevronDownIcon, InfoIcon } from '@/components/icons';
import { useConfig } from '@/hooks/useConfig';
import { useAvailableProviders } from '@/hooks/useAvailableProviders';
import { getAllMcpServersFromConfig } from '@/config/services/mcpService';
import { patchAgentConfig, patchAgentProjectConfig } from '@/config/services/agentConfigService';
import { isProviderAvailable } from '@/config/services/providerService';
import {
  applyBuiltinBrowserExecutionToolToggle,
  browserPresetUnavailableReason,
  hasBrowserSelectionConflict,
  isReservedBuiltinBrowserMcpId,
} from '@/../shared/browserTools';
import { resolveDefaultMcpSelection } from '@/../shared/mcpSelection';
import { PERMISSION_MODES, type Project } from '@/config/types';
import type { AgentConfig } from '../../../shared/types/agent';
import { reasoningEffortAfterModelChange, reasoningEffortChoices } from '@/../shared/reasoningEffort';
import { resolveAntigravityModelSelection } from '@/../shared/antigravityModelCatalog';
import { runtimeOption, runtimeChoicePatch, RUNTIME_PRESENTATION, type RuntimeOption } from '../runtimePresentation';
import { permissionText, workspaceFieldLabelClass, WorkspacePermissionField, WorkspaceProviderModelField, WorkspaceRuntimeField } from './WorkspaceExecutionFields';
import { Popover } from '../ui/Popover';
import type { RuntimeConfig } from '../../../shared/types/runtime';
import { ANTIGRAVITY_FULL_ACCESS, getDefaultRuntimePermissionMode, getRuntimePermissionModes, isAgentRuntimeSelectorAvailable, projectPermissionModeForRuntime, resolveAgentRuntimeSelection, resolveEffectiveRuntime } from '../../../shared/types/runtime';
import { agentUsesManagedCodexProvider, managedCodexAgentModel, managedCodexAgentPermission } from '../../../shared/providerExecution';
import { useRuntimeModelCatalog } from '@/hooks/useRuntimeModelCatalog';
import { formatRuntimeModelCatalogNotice } from '@/utils/runtimeModelCatalog';
import { useRuntimeDetections } from '@/hooks/useRuntimeDetections';
import { useToast } from '@/components/Toast';
import { useBrowserResourceReady } from '@/hooks/useBrowserResourceReady';
import {
  isProviderModelCompatibleWithRuntime,
  ordinaryProviderDefaults, projectProvidersForRuntime,
} from '@/utils/runtimeProviderProjection';

const choiceOptionClass = 'flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm font-medium text-[var(--ink)] hover:bg-[var(--hover-bg)] aria-pressed:bg-[var(--accent-warm-muted)] aria-pressed:text-[var(--accent-warm)]';

interface WorkspaceBasicsSectionProps {
  project: Project | undefined;
  agent: AgentConfig | undefined;
}

export default function WorkspaceBasicsSection({ project, agent }: WorkspaceBasicsSectionProps) {
  const { t } = useTranslation('settings');
  const { t: tChat } = useTranslation('chat');
  const { config, providers, apiKeys, providerVerifyStatus, managedCodexRuntimeModels, managedCodexModelCatalogStatus, refreshProviders, patchProject, refreshConfig } = useConfig();
  // Only credentialed providers — the picker must not expose a provider
  // the user can't actually use, and must match the Chat model switcher's
  // "available" set (see useAvailableProviders for rationale).
  const credentialedProviders = useAvailableProviders();
  const toast = useToast();
  const managedBrowserReady = useBrowserResourceReady();
  const [openPopup, setOpenPopup] = useState<'model' | 'effort' | 'speed' | 'mcp' | 'runtimeHelp' | 'proxy' | null>(null);
  useCloseLayer(() => { if (!openPopup) return false; setOpenPopup(null); return true; }, openPopup ? 260 : -1);
  const mcpServers = useMemo(() => getAllMcpServersFromConfig(config), [config]);
  const globalEnabledMcp = config.mcpEnabledServers ?? [];
  const modelButtonRef = useRef<HTMLButtonElement>(null);
  const speedOptionsRef = useRef<HTMLButtonElement>(null);
  const speedButtonRef = useRef<HTMLButtonElement>(null);
  const effortButtonRef = useRef<HTMLButtonElement>(null);
  const toolsButtonRef = useRef<HTMLButtonElement>(null);
  const runtimeHelpRef = useRef<HTMLButtonElement>(null);

  const runtimeDetection = useRuntimeDetections();
  // The legacy root value only applies before the startup migration pins the Agent preference.
  const agentRuntimeConfig = agent?.runtimeConfig as RuntimeConfig | undefined;
  const selectedRuntime = resolveAgentRuntimeSelection(agent, config.defaultIntegratedRuntime);
  const usesManagedCodexProvider = agentUsesManagedCodexProvider(agent);
  const projectDefaults = ordinaryProviderDefaults(project);
  const effectiveProviderId = agent?.providerId ?? projectDefaults?.providerId;
  const currentRuntime = resolveEffectiveRuntime(selectedRuntime, undefined, undefined, effectiveProviderId);
  const runtimeSelectorAvailable = isAgentRuntimeSelectorAvailable();
  const usesProductConfiguration = selectedRuntime === 'builtin' || selectedRuntime === 'dsh';
  const preference = agentRuntimePreferenceForRuntime(
    currentRuntime, usesManagedCodexProvider ? 'managed-provider' : undefined,
  );
  const usesSystemCli = !usesProductConfiguration && !usesManagedCodexProvider;
  const isAntigravity = currentRuntime === 'antigravity';
  const systemModelRuntime = usesSystemCli && (currentRuntime === 'codex' || isAntigravity) ? currentRuntime : undefined;
  const usesNativeModelSettings = usesManagedCodexProvider || systemModelRuntime !== undefined;
  const systemCatalog = useRuntimeModelCatalog(systemModelRuntime,
    systemModelRuntime === 'codex' || openPopup === 'model' || openPopup === 'effort', 'system-cli',
    systemModelRuntime ? runtimeDetection.detections[systemModelRuntime].revision : undefined, { allowFallback: true });
  const nativeCatalog = usesManagedCodexProvider ? {
    models: managedCodexRuntimeModels,
    loading: managedCodexModelCatalogStatus === 'loading',
    error: managedCodexModelCatalogStatus === 'error',
    errorDetail: null,
    degradedWarning: null,
    retry: refreshProviders,
  } : systemCatalog;
  const nativeCatalogNotice = (nativeCatalog.error || nativeCatalog.degradedWarning) ? (
    <div className="flex shrink-0 items-start justify-between gap-2 px-2 py-2 text-xs text-[var(--ink-muted)]">
      <span role="status">
        {formatRuntimeModelCatalogNotice({
          failure: nativeCatalog.error ? nativeCatalog.errorDetail : nativeCatalog.degradedWarning,
          degraded: !nativeCatalog.error,
          t: tChat,
        })}
      </span>
      <button type="button" className="shrink-0 text-[var(--accent)] hover:underline" onClick={nativeCatalog.retry}>
        {tChat('input.refreshModelCatalog')}
      </button>
    </div>
  ) : nativeCatalog.loading ? (
    <p role="status" className="px-2 py-2 text-xs text-[var(--ink-muted)]">{tChat('input.modelCatalogLoading')}</p>
  ) : null;
  const nativeModels = nativeCatalog.models;
  const nativeDefaultModel = nativeModels.find(model => model.isDefault);
  const nativeModel = usesManagedCodexProvider ? managedCodexAgentModel(agent) : agentRuntimeConfig?.model;
  const antigravityModel = isAntigravity ? resolveAntigravityModelSelection(nativeModels, nativeModel) : undefined;
  const nativeEffort = agentRuntimeConfig?.reasoningEffort ?? antigravityModel?.legacyEffort;
  const effortModel = nativeModel
    ? antigravityModel?.model ?? nativeModels.find(model => model.value === nativeModel)
    : nativeDefaultModel;
  const speed = useCodexSpeed(effortModel, agentRuntimeConfig?.codexServiceTier);
  const defaultModelLabel = nativeDefaultModel
    ? tChat('input.runtimeDefaultModelWithName', { name: nativeDefaultModel.displayName })
    : t('agentSettings.basics.defaultModel');
  const availableProviders = projectProvidersForRuntime(credentialedProviders, selectedRuntime, effectiveProviderId);

  const handleRuntimeChange = useCallback(async (option: RuntimeOption) => {
    if (!agent) return;
    try {
      // buildRuntimeChangePatch scrubs cross-runtime non-portable fields
      // (model / permissionMode / additionalArgs) — see its doc in
      // shared/types/runtime.ts. Keep all 4 runtime-change callsites
      // funneling through this single helper.
      await patchAgentConfig(agent.id, runtimeChoicePatch(option));
      refreshConfig();
      const label = RUNTIME_PRESENTATION[option].name;
      toast.success(t('agentSettings.basics.runtimeChanged', { label }));
    } catch (err) {
      console.error('[runtime] Failed to save runtime:', err);
    }
  }, [agent, refreshConfig, t, toast]);

  const effectiveMcpServers = resolveDefaultMcpSelection(agent, project);
  const visibleMcpServers = mcpServers.filter(s => globalEnabledMcp.includes(s.id)
    || (isReservedBuiltinBrowserMcpId(s.id) && effectiveMcpServers.includes(s.id)));
  const browserConflict = hasBrowserSelectionConflict(effectiveMcpServers);

  // Save AI config (model, provider, permission, mcp).
  // AgentConfig is the single source of truth when available; fallback to Project for non-agent workspaces.
  const saveAgentConfig = useCallback(async (updates: AgentConfigMutation) => {
    const projectSync: Partial<Omit<Project, 'id'>> = {};
    if (updates.providerId !== undefined) projectSync.providerId = updates.providerId;
    if (updates.model !== undefined) projectSync.model = updates.model;
    if (updates.permissionMode !== undefined) {
      projectSync.permissionMode = updates.permissionMode as Project['permissionMode'];
    }
    if (updates.mcpEnabledServers !== undefined) projectSync.mcpEnabledServers = updates.mcpEnabledServers;
    if (agent && project && Object.keys(projectSync).length > 0) {
      await patchAgentProjectConfig(agent.id, updates, project.id, projectSync);
    } else {
      if (agent) await patchAgentConfig(agent.id, updates);
      if (project && Object.keys(projectSync).length > 0) await patchProject(project.id, projectSync);
    }
    await refreshConfig();
  }, [agent, project, patchProject, refreshConfig]);

  const handleModelSelect = (providerId: string, model: string) => {
    const provider = availableProviders.find(p => p.id === providerId);
    if (!provider) return;
    void saveAgentConfig({ providerId, model }).catch(() => toast.warning(tChat('shell.toasts.configPartiallySaved')));
  };

  const handlePermissionSelect = (mode: string) => {
    if (mode === ANTIGRAVITY_FULL_ACCESS) toast.warning(tChat('input.antigravityAutonomyWarning'), 5000);
    const patch = (currentRuntime === 'codex' || isAntigravity)
      ? { runtimeConfigPatch: { preference, fields: { permissionMode: mode } } }
      : { permissionMode: mode as AgentConfig['permissionMode'] };
    void saveAgentConfig(patch).catch(() => toast.warning(tChat('shell.toasts.configPartiallySaved')));
    setOpenPopup(null);
  };

  const handleNativeModelSelect = (model?: string) => {
    const cachedSelection = Boolean(nativeCatalog.degradedWarning) && model !== nativeModel;
    const reasoningEffort = cachedSelection
      ? reasoningEffortAfterModelChange(nativeEffort, nativeModels.find(item => item.value === model), { requireConfirmedSupport: true })
      : undefined;
    void saveAgentConfig({ runtimeConfigPatch: {
      preference,
      fields: { model, ...(reasoningEffort !== undefined ? { reasoningEffort } : {}) },
      modelCatalog: nativeModels,
    } }).catch(() => toast.warning(tChat('shell.toasts.configPartiallySaved')));
    setOpenPopup(null);
  };

  // #324 — Product-configured runtimes persist effort on AgentConfig.
  const handleEffortSelect = (effort: string) => {
    const family = antigravityModel?.model?.value;
    void saveAgentConfig(usesNativeModelSettings
      ? { runtimeConfigPatch: { preference, fields: { reasoningEffort: effort, ...(family && family !== nativeModel ? { model: family } : {}) } } }
      : { reasoningEffort: effort }).catch(() => toast.warning(tChat('shell.toasts.configPartiallySaved')));
    setOpenPopup(null);
  };

  const handleMcpToggle = (serverId: string) => {
    const enabled = !effectiveMcpServers.includes(serverId);
    if (enabled && browserPresetUnavailableReason(serverId, globalEnabledMcp, managedBrowserReady)) return;
    const newEnabled = applyBuiltinBrowserExecutionToolToggle(
      effectiveMcpServers,
      serverId,
      enabled,
      managedBrowserReady,
    );
    void saveAgentConfig({ mcpEnabledServers: newEnabled }).catch(() => toast.warning(tChat('shell.toasts.configPartiallySaved')));
  };

  // Derived display values — read from AgentConfig (source of truth), fallback to Project.
  //
  // The summary label shows the PERSISTED provider, not an availability-
  // resolved fallback: if a saved providerId no longer has credentials
  // (e.g. user removed the API key), we still display that name so the
  // closed button matches what's on disk. The picker popup below surfaces
  // only available providers — so the user can see "oh, this is stale"
  // and pick something valid — and we annotate the summary with a small
  // "⚠ 暂不可用" hint when the saved provider fails `isProviderAvailable`.
  // This is cheaper than an automatic rewrite and keeps persistence as
  // the single source of truth for what was actually saved.
  const effectiveModel = usesManagedCodexProvider ? nativeModel : agent?.model ?? projectDefaults?.model;
  const selectedProvider = providers.find(p => p.id === (usesManagedCodexProvider ? 'codex-sub' : effectiveProviderId));
  const isSelectedProviderAvailable = selectedProvider
    ? isProviderAvailable(selectedProvider, apiKeys, providerVerifyStatus)
      && isProviderModelCompatibleWithRuntime(
        currentRuntime,
        selectedProvider,
        effectiveModel ?? selectedProvider.primaryModel,
      )
    : true;
  const modelName = effectiveModel
    ? (selectedProvider?.models?.find(m => m.model === effectiveModel)?.modelName || effectiveModel)
    : (selectedProvider?.primaryModel || t('agentSettings.basics.notSet'));
  const providerName = selectedProvider?.name || t('agentSettings.basics.defaultProvider');

  const effectivePermissionMode = usesManagedCodexProvider
    ? managedCodexAgentPermission(agent) ?? getDefaultRuntimePermissionMode('codex')
    : currentRuntime === 'codex' || isAntigravity
      ? projectPermissionModeForRuntime(agentRuntimeConfig?.permissionMode, currentRuntime)
        ?? getDefaultRuntimePermissionMode(currentRuntime)
      : agent?.permissionMode ?? project?.permissionMode;
  const permissionTextKey = isAntigravity ? 'antigravityPermissionModes' : 'permissionModes';
  const permissionModeChoices = currentRuntime === 'dsh' || currentRuntime === 'codex' || isAntigravity
    ? getRuntimePermissionModes(currentRuntime).map(mode => ({
        ...mode,
        label: tChat(`input.${permissionTextKey}.${mode.value}.label`, { defaultValue: mode.label }),
        description: tChat(`input.${permissionTextKey}.${mode.value}.description`, { defaultValue: mode.description }),
      }))
    : PERMISSION_MODES.map(mode => permissionText(mode.value, t));
  const permissionMode = permissionModeChoices.find(mode => mode.value === effectivePermissionMode)
    ?? (currentRuntime === 'codex' && effectivePermissionMode === 'suggest'
      ? { value: 'suggest', label: tChat('input.permissionModes.suggest.label'), icon: '🔍' }
      : permissionModeChoices[0]!);

  // #324 — agent-level 推理强度 default (builtin; no project fallback — the
  // agent is the only storage for this field).
  const effectiveReasoningEffort = (usesNativeModelSettings ? nativeEffort : agent?.reasoningEffort) ?? 'default';
  const defaultEffortLabel = usesNativeModelSettings && systemModelRuntime !== 'codex' && effortModel?.defaultReasoningEffort
    ? `${t('agentSettings.basics.defaultValue')} (${effortModel.defaultReasoningEffort})`
    : t('agentSettings.basics.defaultValue');
  const effectiveReasoningEffortChoices = usesNativeModelSettings
    ? effortModel?.supportedReasoningEfforts?.map(option => option.reasoningEffort) ?? []
    : reasoningEffortChoices(
      currentRuntime,
      selectedProvider?.apiProtocol,
      selectedProvider?.id,
      effectiveModel ?? undefined,
      selectedProvider?.config.baseUrl,
    );
  const visibleReasoningEffortChoices = currentRuntime === 'dsh'
    ? (effectiveReasoningEffortChoices ?? [])
    : effectiveReasoningEffortChoices;

  const enabledMcpNames = visibleMcpServers
    .filter(s => effectiveMcpServers.includes(s.id))
    .map(s => s.name);
  const mcpSummary = browserConflict ? t('toolbox.browserSelection.paused') : enabledMcpNames.length === 0
    ? t('agentSettings.basics.noToolsSummary')
    : enabledMcpNames.length <= 2
      ? enabledMcpNames.join(' / ')
      : `${enabledMcpNames.slice(0, 2).join(' / ')} +${enabledMcpNames.length - 2}`;

  if (!project) {
    return <p className="text-sm text-[var(--ink-subtle)]">{t('agentSettings.general.missingWorkspace')}</p>;
  }

  return (
    <section>
      <h3 className="mb-3 text-base font-semibold text-[var(--ink)]">{t('agentSettings.basics.newChats')}</h3>
      <div className="workspace-defaults overflow-hidden rounded-xl border border-[var(--line)] text-sm">
        {runtimeSelectorAvailable && (
          <WorkspaceRuntimeField compact value={runtimeOption(selectedRuntime, usesManagedCodexProvider ? 'managed-provider' : undefined)}
            detection={runtimeDetection} onChange={handleRuntimeChange}
            help={usesSystemCli && (
              <>
                <button type="button" ref={runtimeHelpRef} aria-expanded={openPopup === 'runtimeHelp'}
                  aria-label={t('agentSettings.basics.runtimeHelp')}
                  className="relative shrink-0 rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]"
                  onClick={() => setOpenPopup(openPopup === 'runtimeHelp' ? null : 'runtimeHelp')}>
                  <InfoIcon className="size-4" />
                </button>
                <Popover open={openPopup === 'runtimeHelp'} anchorRef={runtimeHelpRef} onClose={() => setOpenPopup(null)}
                  placement="bottom-start" className="max-w-[min(20rem,85vw)] px-3 py-2 text-sm leading-relaxed text-[var(--ink-secondary)]">
                  {t(systemModelRuntime ? 'agentSettings.basics.cliSessionSettingsNotice' : 'agentSettings.basics.externalRuntimeNotice', {
                    runtime: currentRuntime === 'antigravity' ? 'Antigravity CLI' : currentRuntime === 'claude-code' ? 'Claude Code' : 'Codex',
                  })}
                </Popover>
              </>
            )} />
        )}

        {/* Product provider/model configuration is shared by Builtin and DSH. */}
        {usesProductConfiguration && (
          <WorkspaceProviderModelField compact open={openPopup === 'model'} onOpenChange={open => setOpenPopup(open ? 'model' : null)}
            providers={availableProviders} providerId={effectiveProviderId ?? undefined} modelId={effectiveModel ?? undefined}
            summary={`${providerName} / ${modelName}`} providerUnavailable={!isSelectedProviderAvailable}
            onSelect={handleModelSelect} />
        )}

        {usesNativeModelSettings && agent && (
          <div className="workspace-choice workspace-model">
            <label className={workspaceFieldLabelClass}>{t('agentSettings.basics.model')}</label>
            <button
              type="button"
              ref={modelButtonRef}
              aria-expanded={openPopup === 'model'}
              className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
              onClick={() => setOpenPopup(openPopup === 'model' ? null : 'model')}
            >
              <span className="truncate">
                {antigravityModel?.model?.displayName ?? nativeModels.find(model => model.value === nativeModel)?.displayName
                  ?? nativeModel ?? defaultModelLabel}
              </span>
              <ChevronDownIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-subtle)]" />
            </button>
            <Popover open={openPopup === 'model'} onClose={() => setOpenPopup(null)} anchorRef={modelButtonRef} placement="bottom-start" className="flex w-[320px] max-w-[calc(100vw-16px)] flex-col rounded-xl p-1">
              {nativeCatalogNotice}
              <div className="min-h-0 space-y-0.5 overflow-y-auto">
                <button type="button" aria-pressed={!nativeModel} onClick={() => handleNativeModelSelect()} className="block w-full rounded-md px-2 py-1.5 text-left text-sm hover:bg-[var(--hover-bg)] aria-pressed:bg-[var(--accent)]/10">
                  {defaultModelLabel}
                </button>
                {nativeModels.map(model => (
                  <button key={model.value} type="button" aria-pressed={model.value === (antigravityModel?.model?.value ?? nativeModel)} onClick={() => handleNativeModelSelect(model.value)} className="block w-full rounded-md px-2 py-1.5 text-left text-sm hover:bg-[var(--hover-bg)] aria-pressed:bg-[var(--accent)]/10">
                    {model.displayName}
                  </button>
                ))}
              </div>
            </Popover>
          </div>
        )}

        {(usesProductConfiguration || usesNativeModelSettings) && visibleReasoningEffortChoices !== null && (
          <div className="workspace-choice workspace-effort">
            <label className={workspaceFieldLabelClass}>{t('agentSettings.basics.reasoningEffort')}</label>
            <button
              ref={effortButtonRef}
              aria-expanded={openPopup === 'effort'}
              className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
              onClick={() => setOpenPopup(openPopup === 'effort' ? null : 'effort')}
            >
              <span>{effectiveReasoningEffort === 'default' ? defaultEffortLabel : effectiveReasoningEffort}</span>
              <ChevronDownIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-subtle)]" />
            </button>

            <Popover
              open={openPopup === 'effort'}
              onClose={() => setOpenPopup(null)}
              anchorRef={effortButtonRef}
              placement="bottom-start"
              className="max-h-[min(20rem,70dvh)] w-48 overflow-y-auto overscroll-contain rounded-xl p-1.5"
            >
              {usesNativeModelSettings && nativeCatalogNotice}
              {['default', ...(visibleReasoningEffortChoices ?? [])].map(level => (
                <button
                  key={level}
                  type="button"
                  aria-pressed={effectiveReasoningEffort === level}
                  className={choiceOptionClass}
                  onClick={() => handleEffortSelect(level)}
                >
                  {level === 'default' ? defaultEffortLabel : level}
                  {effectiveReasoningEffort === level && <CheckIcon aria-hidden="true" className="size-4 shrink-0" />}
                </button>
              ))}
            </Popover>
          </div>
        )}

        {currentRuntime === 'codex' && agent && speed.visible && (
          <div className="workspace-choice workspace-speed">
            <label className={workspaceFieldLabelClass}>{tChat('input.speed')}</label>
            <button
              type="button"
              ref={speedButtonRef}
              aria-expanded={openPopup === 'speed'}
              className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
              onClick={event => {
                setOpenPopup(openPopup === 'speed' ? null : 'speed');
                if (event.detail === 0) requestAnimationFrame(() => speedOptionsRef.current?.focus());
              }}
            >
              <span className="truncate">{speed.name}</span>
              <ChevronDownIcon className="size-3.5 shrink-0 text-[var(--ink-subtle)]" />
            </button>
            <Popover
              open={openPopup === 'speed'}
              onClose={() => setOpenPopup(null)}
              anchorRef={speedButtonRef}
              placement="bottom-start"
              className="max-h-[min(20rem,70dvh)] w-56 overflow-y-auto overscroll-contain"
            >
              <CodexSpeedOptions speed={speed} focusRef={speedOptionsRef} onSelect={id => {
                speedButtonRef.current?.focus({ preventScroll: true });
                setOpenPopup(null);
                if (id === speed.selected) return;
                void saveAgentConfig({ runtimeConfigPatch: { preference, fields: { codexServiceTier: id } } })
                  .catch(() => toast.warning(tChat('shell.toasts.configPartiallySaved')));
              }} />
            </Popover>
          </div>
        )}

        {(usesProductConfiguration || currentRuntime === 'codex' || isAntigravity) && (
          <WorkspacePermissionField compact value={permissionMode} onChange={handlePermissionSelect}
            items={permissionModeChoices.filter(mode => !('hidden' in mode && mode.hidden))} />
        )}

        {(usesProductConfiguration || usesNativeModelSettings) && (
          <div className="workspace-choice workspace-tools">
            <label className={workspaceFieldLabelClass}>
              {t('agentSettings.basics.tools')}
            </label>
            <button
              ref={toolsButtonRef}
              aria-expanded={openPopup === 'mcp'}
              className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
              onClick={() => setOpenPopup(openPopup === 'mcp' ? null : 'mcp')}
            >
              <span className={browserConflict ? 'truncate text-[var(--warning)]' : 'truncate'} title={mcpSummary}>{mcpSummary}</span>
              <ChevronDownIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-subtle)]" />
            </button>

            <Popover
              open={openPopup === 'mcp'}
              onClose={() => setOpenPopup(null)}
              anchorRef={toolsButtonRef}
              placement="bottom-start"
              className="max-h-[300px] w-[320px] overflow-y-auto overscroll-contain rounded-xl p-2"
            >
              {browserConflict && <p role="status" className="px-2 py-1 text-xs text-[var(--warning)]">{t('toolbox.browserSelection.conflict')}</p>}
              {visibleMcpServers.length === 0 ? (
                <p className="px-3 py-2 text-xs text-[var(--ink-subtle)]">
                  {t('agentSettings.basics.noGlobalTools')}
                </p>
              ) : (
                visibleMcpServers.map(server => {
                  const checked = effectiveMcpServers.includes(server.id);
                  const reason = browserPresetUnavailableReason(server.id, globalEnabledMcp, managedBrowserReady);
                  return (
                    <label
                      key={server.id}
                      className="flex cursor-pointer items-center gap-3 rounded-lg p-2 transition-colors hover:bg-[var(--hover-bg)]"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!checked && !!reason}
                        onChange={() => handleMcpToggle(server.id)}
                        className="h-4 w-4 rounded border-[var(--line)]"
                      />
                      <div className="min-w-0 flex-1">
                        <p className="text-sm text-[var(--ink)]">{server.name}</p>
                        {reason ? (
                          <p className="text-xs text-[var(--warning)]">{t(`toolbox.browserSelection.${reason}`)}</p>
                        ) : server.description && (
                          <p className="truncate text-xs text-[var(--ink-muted)]">{server.description}</p>
                        )}
                      </div>
                    </label>
                  );
                })
              )}
            </Popover>
          </div>
        )}

        {!usesProductConfiguration && !usesNativeModelSettings && effectiveMcpServers.some(isReservedBuiltinBrowserMcpId) && (
          <p role="status" className="px-3 py-2 text-xs text-[var(--warning)]">{t('toolbox.browserSelection.unsupported')}</p>
        )}

        {runtimeSelectorAvailable && usesSystemCli && agent && (
          <WorkspaceProxy agent={agent} preference={preference} open={openPopup === 'proxy'}
            onOpenChange={open => setOpenPopup(open ? 'proxy' : null)} />
        )}
      </div>
    </section>
  );
}

function WorkspaceProxy({ agent, preference, open, onOpenChange }: {
  agent: AgentConfig;
  preference: ReturnType<typeof agentRuntimePreferenceForRuntime>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const { t } = useTranslation('settings');
  const { t: tChat } = useTranslation('chat');
  const toast = useToast();
  // Read current policy; default to 'myagents' for backwards compat.
  // runtimeConfig is on AgentConfig as a free-form record — keep the
  // narrow `as` cast so we don't expand its public schema unnecessarily.
  // Legacy disk values (the removed `'direct'` from 0.2.16 dev) fall
  // through the literal narrowing and read as default `'myagents'`,
  // matching the server-side `resolveAgentEnvPolicy` validator.
  const rc = (agent.runtimeConfig as Record<string, unknown> | undefined) ?? {};
  const rawPolicy = (rc.envPolicy as { proxy?: unknown } | undefined)?.proxy;
  const proxyMode: 'myagents' | 'terminal' =
    rawPolicy === 'terminal' ? 'terminal' : 'myagents';

  const onSelect = (next: 'myagents' | 'terminal') => {
    onOpenChange(false);
    anchor.current?.focus({ preventScroll: true });
    if (next === proxyMode) return;
    void patchAgentConfig(agent.id, { runtimeConfigPatch: { preference, fields: { envPolicy: { proxy: next } } } })
      .catch(() => toast.warning(tChat('shell.toasts.configPartiallySaved')));
  };

  const labels = {
    myagents: t('agentSettings.basics.proxyMyAgents'),
    terminal: t('agentSettings.basics.proxyTerminal'),
  };
  const groupLabel = t('agentSettings.basics.networkProxy');

  return (
    <div className="workspace-choice workspace-proxy">
      <span className={workspaceFieldLabelClass}>{groupLabel}</span>
      <button type="button" ref={anchor} aria-expanded={open} aria-label={`${groupLabel} ${labels[proxyMode]}`}
        className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
        onClick={() => onOpenChange(!open)}>
        <span>{labels[proxyMode]}</span>
        <ChevronDownIcon className="size-3.5 shrink-0 text-[var(--ink-subtle)]" />
      </button>
      <Popover open={open} onClose={() => onOpenChange(false)} anchorRef={anchor} placement="bottom-start"
        className="w-56 max-w-[calc(100vw-16px)] rounded-xl p-1.5">
        {(['myagents', 'terminal'] as const).map(value => (
          <button key={value} type="button" aria-pressed={proxyMode === value}
            className={choiceOptionClass}
            onClick={() => onSelect(value)}>
            {labels[value]}
            {proxyMode === value && <CheckIcon aria-hidden="true" className="size-4 shrink-0" />}
          </button>
        ))}
      </Popover>
    </div>
  );
}
