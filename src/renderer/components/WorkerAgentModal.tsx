import CustomSelect from './CustomSelect';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRightIcon } from '@/components/icons';
import { useConfig } from '@/hooks/useConfig';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { useRuntimeDetections } from '@/hooks/useRuntimeDetections';
import { useRuntimeModelCatalog } from '@/hooks/useRuntimeModelCatalog';
import { formatRuntimeModelCatalogNotice } from '@/utils/runtimeModelCatalog';
import { CODEX_SUBSCRIPTION_PROVIDER_ID, type Provider } from '@/config/types';
import { saveWorkspaceWorker } from '@/config/services/agentConfigService';
import { agentRuntimePreferenceForRuntime, runtimeTypeForAgentRuntimePreference } from '../../shared/integrated-runtimes/identity';
import { normalizeReasoningEffort, reasoningEffortAfterModelChange, reasoningEffortChoices, reasoningEffortForProviderModel } from '../../shared/reasoningEffort';
import { isProviderModelCompatibleWithRuntime, projectProvidersForRuntime } from '../../shared/runtimeProviderProjection';
import { getWorkerPermissionModes, limitWorkerDescription, workerNameError, type WorkerAgentConfig, type WorkerAgentDraft } from '../../shared/workerAgents';
import { executionInputClass, permissionText, WorkspacePermissionField, WorkspaceProviderModelField, WorkspaceRuntimeField } from './AgentSettings/WorkspaceExecutionFields';
import { GroupedModelList } from './GroupedModelList';
import OverlayBackdrop from './OverlayBackdrop';
import { Popover } from './ui/Popover';
import { runtimeOption, type RuntimeOption } from './runtimePresentation';

export default function WorkerAgentModal({ projectId, agentId, workers, worker, onClose }: {
  projectId: string;
  agentId: string;
  workers: readonly WorkerAgentConfig[];
  worker?: WorkerAgentConfig;
  onClose: () => void;
}) {
  const { t } = useTranslation('settings');
  const { t: common } = useTranslation('common');
  const { t: chat } = useTranslation('chat');
  const { providers, managedCodexRuntimeModels, managedCodexModelCatalogStatus, refreshProviders, refreshConfig } = useConfig();
  const detection = useRuntimeDetections();
  const [draft, setDraft] = useState<WorkerAgentDraft>(() => worker ?? {
    name: '', runtimePreference: { family: 'integrated', id: 'claude-agent-sdk' }, permissionMode: 'fullAgency',
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [modelOpen, setModelOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const nameInput = useRef<HTMLInputElement>(null);
  const runtime = runtimeTypeForAgentRuntimePreference(draft.runtimePreference);
  const integrated = runtime === 'builtin' || runtime === 'dsh';
  const managed = draft.runtimePreference.family === 'managed-provider';
  const source = managed ? 'managed-provider' : undefined;
  const option = runtimeOption(runtime, source);
  const availableProviders = integrated ? projectProvidersForRuntime(providers, runtime) : [];
  const provider = availableProviders.find(candidate => candidate.id === draft.providerId);
  const systemRuntime = !managed && !integrated ? runtime : undefined;
  const catalog = useRuntimeModelCatalog(systemRuntime, modelOpen || Boolean(draft.model || draft.reasoningEffort),
    'system-cli', systemRuntime ? detection.detections[systemRuntime].revision : undefined);
  const models = managed ? managedCodexRuntimeModels : catalog.models;
  const selectedNativeModel = models.find(candidate => candidate.value === draft.model);
  const effortModel = draft.model ? selectedNativeModel : models.find(item => item.isDefault);
  const selectedEffort = normalizeReasoningEffort(draft.reasoningEffort);
  const effort = runtime === 'codex' || runtime === 'antigravity'
    ? effortModel?.supportedReasoningEfforts?.map(item => item.reasoningEffort) ?? []
    : reasoningEffortChoices(runtime, provider?.apiProtocol, provider?.id, draft.model ?? provider?.primaryModel, provider?.config.baseUrl) ?? [];
  const permissionChoices = getWorkerPermissionModes(runtime).map(mode => runtime === 'builtin' ? permissionText(mode.value, t) : ({
    ...mode,
    label: runtime === 'codex'
      ? chat('input.permissionModes.no-restrictions.label')
      : runtime === 'dsh' ? chat(`input.permissionModes.${mode.value}.label`)
        : runtime === 'antigravity' ? t('workers.permissions.fullAccess') : mode.label,
  }));
  const currentPermission = permissionChoices.find(item => item.value === draft.permissionMode);
  const nameError = workerNameError(draft.name, workers, worker?.id);
  const modelLoading = managed ? managedCodexModelCatalogStatus === 'loading' : catalog.loading;
  const modelError = managed ? managedCodexModelCatalogStatus === 'error' : catalog.error;
  const close = () => { if (!saving) onClose(); };
  useCloseLayer(() => { close(); return true; }, 220);
  useEffect(() => {
    const trigger = document.activeElement;
    nameInput.current?.focus();
    return () => { if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus(); };
  }, []);

  function changeRuntime(next: RuntimeOption) {
    const nextRuntime = next === 'managed-codex' ? 'codex' : next;
    const nextSource = next === 'managed-codex' ? 'managed-provider' : undefined;
    if (next === option) return;
    setDraft(previous => ({
      name: previous.name,
      description: previous.description,
      runtimePreference: agentRuntimePreferenceForRuntime(nextRuntime, nextSource),
      providerId: nextSource ? CODEX_SUBSCRIPTION_PROVIDER_ID : undefined,
      permissionMode: getWorkerPermissionModes(nextRuntime)[0].value,
    }));
  }

  async function submit() {
    if (saving || nameError || !currentPermission || (integrated && !draft.providerId)) return;
    setSaving(true);
    setError(undefined);
    try {
      await saveWorkspaceWorker(projectId, agentId, worker?.id, draft);
      await refreshConfig();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'saveFailed');
      setSaving(false);
    }
  }

  function applyModel(model: string, nextProvider?: Provider) {
    setDraft(previous => {
      const effort = integrated && nextProvider
        ? reasoningEffortForProviderModel(previous.reasoningEffort, runtime, nextProvider, model)
        : reasoningEffortAfterModelChange(previous.reasoningEffort, models.find(item => item.value === model));
      return {
        ...previous,
        providerId: nextProvider?.id ?? previous.providerId,
        model,
        reasoningEffort: normalizeReasoningEffort(effort),
      };
    });
  }
  const providerChoices = availableProviders.map(candidate => ({
    ...candidate,
    models: candidate.models.filter(item => isProviderModelCompatibleWithRuntime(runtime, candidate, item.model)),
  }));
  const providerName = provider?.name ?? draft.providerId;
  const selectedModelName = provider?.models.find(item => item.model === draft.model)?.modelName || selectedNativeModel?.displayName || draft.model;
  const unavailable = !integrated && !managed && !detection.detecting && !detection.detections[runtime].installed;
  return (
    <OverlayBackdrop onClose={close} className="z-[220] px-4" portal>
      <form role="dialog" aria-modal="true" aria-labelledby={titleId}
        className="glass-panel max-h-[90vh] w-full max-w-md space-y-3 overflow-y-auto p-5"
        onSubmit={event => { event.preventDefault(); void submit(); }}
        onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented) { event.stopPropagation(); close(); } }}>
        <h2 id={titleId} className="text-base font-semibold text-[var(--ink)]">{t(worker ? 'workers.edit' : 'workers.createTitle')}</h2>
        <p className="text-sm text-[var(--ink-muted)]">{t('workers.intro')}</p>
        <label className="flex items-center gap-3">
          <span className="w-20 shrink-0 text-sm text-[var(--ink-muted)]">{t('workers.name')}</span>
          <input required ref={nameInput} value={draft.name} className={executionInputClass} placeholder={t('workers.namePlaceholder')}
            onChange={event => setDraft({ ...draft, name: event.target.value })} />
        </label>
        {draft.name && nameError && <p role="alert" className="text-xs text-[var(--error)]">{t(`workers.${nameError}`)}</p>}
        <WorkspaceRuntimeField value={option} detection={detection} onChange={changeRuntime} allowUnavailable />
        {unavailable && <p role="status" className="text-xs text-[var(--ink-muted)]">{t('workers.runtimeUnavailable')}</p>}
        {integrated ? (
          <WorkspaceProviderModelField modal open={modelOpen} onOpenChange={setModelOpen}
            providers={providerChoices} providerId={draft.providerId} modelId={draft.model}
            summary={providerName && selectedModelName ? `${providerName} / ${selectedModelName}` : undefined}
            onSelect={(providerId, model) => {
              const nextProvider = availableProviders.find(item => item.id === providerId);
              if (nextProvider) applyModel(model, nextProvider);
            }} />
        ) : <div className="flex items-center gap-3">
          <span className="w-20 shrink-0 text-sm text-[var(--ink-muted)]">{t('agentSettings.basics.model')}</span>
          <button type="button" ref={anchor} aria-expanded={modelOpen}
            className={`${executionInputClass} flex items-center justify-between text-left`} onClick={() => setModelOpen(!modelOpen)}>
            <span className={`truncate ${selectedModelName ? '' : 'text-[var(--ink-muted)]'}`}>{selectedModelName ?? chat('input.selectModel')}</span>
            <ChevronRightIcon className="h-3.5 w-3.5 shrink-0" />
          </button>
          <Popover open={modelOpen} onClose={() => setModelOpen(false)} anchorRef={anchor} matchAnchorWidth maxHeight="19rem">
            <GroupedModelList flat selectedGroupId={option} selectedModelId={draft.model}
              groups={[{ id: option, name: t('agentSettings.basics.model'), models: models.map(item => ({
                id: item.value, name: item.displayName, select: () => { applyModel(item.value); setModelOpen(false); },
              })) }]}
              onDismiss={() => setModelOpen(false)}>
              {modelLoading && <p role="status" className="px-2 py-2 text-xs">{chat('input.modelCatalogLoading')}</p>}
              {modelError && (
                <div className="flex items-start justify-between gap-2 px-2 py-2 text-xs text-[var(--ink-muted)]">
                  <span role="status">
                    {formatRuntimeModelCatalogNotice({
                      failure: managed ? null : catalog.errorDetail,
                      t: chat,
                    })}
                  </span>
                  <button type="button" className="shrink-0 text-[var(--accent)] hover:underline"
                    onClick={managed ? refreshProviders : catalog.retry}>{chat('input.refreshModelCatalog')}</button>
                </div>
              )}
              {!modelError && !managed && catalog.degradedWarning && (
                <div className="flex items-start justify-between gap-2 px-2 py-2 text-xs text-[var(--ink-muted)]">
                  <span role="status">
                    {formatRuntimeModelCatalogNotice({
                      failure: catalog.degradedWarning,
                      degraded: true,
                      t: chat,
                    })}
                  </span>
                  <button type="button" className="shrink-0 text-[var(--accent)] hover:underline"
                    onClick={catalog.retry}>{chat('input.refreshModelCatalog')}</button>
                </div>
              )}
            </GroupedModelList>
          </Popover>
        </div>}
        {(effort.length > 0 || selectedEffort) && <div className="flex items-center gap-3">
          <span className="w-20 shrink-0 text-sm text-[var(--ink-muted)]">{t('agentSettings.basics.reasoningEffort')}</span>
          <CustomSelect value={selectedEffort ?? ''} ariaLabel={t('agentSettings.basics.reasoningEffort')}
            className="min-w-0 flex-1" size="toolbar" options={[
              { value: '', label: t('agentSettings.basics.defaultValue') },
              ...[...new Set([...effort, ...(selectedEffort ? [selectedEffort] : [])])]
                .map(level => ({ value: level, label: level })),
            ]} onChange={level => setDraft({ ...draft, reasoningEffort: level || undefined })} />
        </div>}
        <WorkspacePermissionField items={permissionChoices} value={currentPermission ?? { value: draft.permissionMode, label: draft.permissionMode }}
          onChange={permissionMode => setDraft({ ...draft, permissionMode })} />
        <label className="flex items-center gap-3">
          <span className="w-20 shrink-0 text-sm text-[var(--ink-muted)]">{t('workers.description')}</span>
          <input value={draft.description ?? ''} className={executionInputClass} placeholder={t('workers.descriptionPlaceholder')}
            onChange={event => setDraft({ ...draft, description: limitWorkerDescription(event.target.value) })} />
        </label>
        {error && <p role="alert" className="text-xs text-[var(--error)]">{t(`workers.${error}`, { defaultValue: t('workers.saveFailed') })}</p>}
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" className="px-3 py-1.5 text-sm text-[var(--ink-muted)]" onClick={close}>{common('actions.cancel')}</button>
          <button type="submit" disabled={saving || Boolean(nameError) || !currentPermission || (integrated && !draft.providerId)}
            className="rounded-lg bg-[var(--accent)] px-3 py-1.5 text-sm text-[var(--paper)] disabled:opacity-40">{common('actions.save')}</button>
        </div>
      </form>
    </OverlayBackdrop>
  );
}
