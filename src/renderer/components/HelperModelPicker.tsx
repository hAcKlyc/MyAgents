// HelperModelPicker — model selector for MA helper invocation surfaces.
//
// Self-contained Ghost-style toolbar trigger + Popover menu, used by both
// BugReportOverlay (floating dialog) and SettingsHelperInbox (inline entry
// in the Providers settings page). Both surfaces share the same logical
// concern: pick a (providerId, model) tuple from the user's available
// providers, defaulting to the helper Agent's persisted choice.
//
// Why a single component instead of two: the menu visual (provider-grouped
// list, "请先配置模型 →" empty state, selection styling) is what users
// associate with "this is the same helper across the app". Diverging visuals
// would invite drift — keeping one component keeps both surfaces in lock
// step on the picker.

import { useCallback, useRef, useState } from 'react';
import { ChevronUpIcon } from '@/components/icons';
import { useTranslation } from 'react-i18next';

import type { Provider, ProviderVerifyStatus } from '@/config/types';
import { isProviderAvailable } from '@/config/configService';
import { useConfigData } from '@/config/useConfigData';
import { isRuntimeBackedProvider } from '../../shared/providerExecution';
import RuntimeSelector from './RuntimeSelector';
import { type RuntimeOption, RUNTIME_PRESENTATION } from './runtimePresentation';
import { useRuntimeDetections } from '@/hooks/useRuntimeDetections';
import { useRuntimeModelCatalog } from '@/hooks/useRuntimeModelCatalog';
import { CC_MODELS, type RuntimeModelInfo } from '../../shared/types/runtime';
import { projectProvidersForRuntime } from '@/utils/runtimeProviderProjection';
import type { AppConfig } from '@/config/types';
import { Popover, type PopoverPlacement } from '@/components/ui/Popover';
import { GroupedModelList, providerModelGroups } from '@/components/GroupedModelList';

export interface HelperModelPickerValue {
    providerId: string;
    model: string;
}

export interface HelperRuntimeSelection {
    option: RuntimeOption;
    config: AppConfig;
    onChange: (option: RuntimeOption) => void;
}

export function resolveHelperSelection(option: RuntimeOption, providers: Provider[], keys: Record<string, string>,
    status: Record<string, ProviderVerifyStatus>, providerId?: string, model?: string): HelperModelPickerValue {
    return option === 'builtin' || option === 'dsh'
        ? resolveInitialHelperModel(projectProvidersForRuntime(providers, option, providerId), keys, status, { providerId, model })
        : { providerId: '', model: model ?? '' };
}

export interface HelperModelPickerProps {
    runtimeSelection?: HelperRuntimeSelection;
    providers: Provider[];
    apiKeys: Record<string, string>;
    verifyStatus: Record<string, ProviderVerifyStatus>;
    value: HelperModelPickerValue;
    onChange?: (providerId: string, model: string, modelCatalog?: readonly RuntimeModelInfo[]) => void;
    /** Called when the user clicks the empty-state CTA (no provider configured). */
    onNavigateToProviders?: () => void;
    onNavigateToRuntimeSettings?: () => void;
    /** Popover placement. Default `'top-start'` (toolbar at bottom of card). */
    placement?: PopoverPlacement;
    /**
     * Notified when the picker menu opens or closes. Surfaces that need to
     * coordinate Esc behavior (e.g. dialog Esc-to-close should defer to
     * picker Esc-to-close-menu) read this to know whether the menu is open.
     */
    onOpenChange?: (open: boolean) => void;
    /** Override the trigger button class. Default = Ghost toolbar style. */
    triggerClassName?: string;
}

const DEFAULT_TRIGGER_CLASS =
    'flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-sm font-medium ' +
    'text-[var(--ink-muted)] transition-colors ' +
    'hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]';

/**
 * Resolve a sensible default `(providerId, model)` for surfaces that mount
 * with no prior selection: prefer the helper Agent's persisted defaults if
 * (a) the provider is still usable AND (b) the model still exists in
 * provider.models (managed runtime models are validated by the runtime) — falling back to first available provider's primaryModel
 * otherwise. The membership check matters when a user removes a model from
 * a provider while the helper Agent still references it: without it the
 * picker would show a stale name while App.tsx's handler silently rebases
 * to primaryModel.
 *
 * Exposed as a named export so callers can compute their initial state
 * synchronously without inlining the same precedence logic. Returns empty
 * strings (caller treats as "no selection yet") when nothing is available.
 */
export function resolveInitialHelperModel(
    providers: Provider[],
    apiKeys: Record<string, string>,
    verifyStatus: Record<string, ProviderVerifyStatus>,
    persisted?: { providerId?: string; model?: string },
): HelperModelPickerValue {
    if (persisted?.providerId && persisted?.model) {
        const p = providers.find(x => x.id === persisted.providerId);
        if (
            p &&
            isProviderAvailable(p, apiKeys, verifyStatus) &&
            (isRuntimeBackedProvider(p) || p.models.some(m => m.model === persisted.model))
        ) {
            return { providerId: p.id, model: persisted.model };
        }
    }
    const first = providers.find(p => isProviderAvailable(p, apiKeys, verifyStatus) && p.primaryModel);
    return { providerId: first?.id ?? '', model: first?.primaryModel ?? '' };
}

export function HelperModelPicker({
    runtimeSelection,
    providers,
    apiKeys,
    verifyStatus,
    value,
    onChange,
    onNavigateToProviders, onNavigateToRuntimeSettings,
    placement = 'top-start',
    onOpenChange,
    triggerClassName,
}: HelperModelPickerProps) {
    const { t } = useTranslation('app');
    const [open, setOpenState] = useState(false);
    const btnRef = useRef<HTMLButtonElement>(null);

    const setOpen = useCallback((v: boolean) => {
        setOpenState(v);
        onOpenChange?.(v);
    }, [onOpenChange]);

    const detection = useRuntimeDetections();
    const { managedCodexRuntimeModels } = useConfigData();
    const option = runtimeSelection?.option ?? 'builtin';
    const native = option !== 'builtin' && option !== 'dsh';
    const catalogRuntime = option === 'codex' || option === 'antigravity' ? option : undefined;
    const nativeCatalog = useRuntimeModelCatalog(catalogRuntime, open, 'system-cli',
        catalogRuntime ? detection.detections[catalogRuntime].revision : undefined);
    const nativeModels: readonly RuntimeModelInfo[] = option === 'managed-codex'
        ? managedCodexRuntimeModels
        : option === 'claude-code' ? CC_MODELS : nativeCatalog.models;
    const selectedProvider = providers.find(p => p.id === value.providerId);
    const modelDisplayName = (() => {
        if (native) return nativeModels.find(model => model.value === value.model)?.displayName || value.model || t('teamAi.defaultModel');
        if (!selectedProvider || !value.model) return t('helperModelPicker.noModelSelected');
        const m = selectedProvider.models.find(mod => mod.model === value.model);
        return m?.modelName || value.model;
    })();

    return (
        <>
            {runtimeSelection && <RuntimeSelector value={option} managedCodexConfig={runtimeSelection.config}
                detections={detection.detections} detecting={detection.detecting} detectionFailed={detection.detectionFailed}
                onDetectAgain={detection.retry} onChange={runtimeSelection.onChange} onOpenChange={onOpenChange}
                onNavigateToProvider={onNavigateToRuntimeSettings} />}
            <button
                ref={btnRef}
                type="button"
                onClick={() => setOpen(!open)}
                className={triggerClassName ?? DEFAULT_TRIGGER_CLASS}
            >
                <span className="max-w-[180px] truncate">{modelDisplayName}</span>
                <ChevronUpIcon className="h-3 w-3" />
            </button>
            <Popover
                open={open}
                onClose={() => setOpen(false)}
                anchorRef={btnRef}
                placement={placement}
                maxHeight="364px" className="flex w-[292px] max-w-[calc(100vw-16px)] flex-col rounded-xl shadow-lg"
            >
                {(() => {
                    if (native) return <GroupedModelList flat selectedModelId={value.model} onDismiss={() => setOpen(false)}
                        follow={{ name: t('teamAi.defaultModel'), selected: !value.model, select: () => { onChange?.('', '', nativeModels); setOpen(false); } }}
                        groups={[{ id: option, name: RUNTIME_PRESENTATION[option].name, models: nativeModels.map(model => ({
                            id: model.value, name: model.displayName, select: () => { onChange?.('', model.value, nativeModels); setOpen(false); },
                        })) }]} />;
                    const availableProviders = projectProvidersForRuntime(providers, option, value.providerId).filter(p =>
                        isProviderAvailable(p, apiKeys, verifyStatus),
                    );
                    if (availableProviders.length === 0) {
                        return (
                            <button
                                type="button"
                                onClick={() => {
                                    setOpen(false);
                                    onNavigateToProviders?.();
                                }}
                                className="w-full px-3 py-2.5 text-left text-sm text-[var(--accent)] transition-colors hover:bg-[var(--paper-inset)]"
                            >
                                {t('helperModelPicker.configureModel')}
                            </button>
                        );
                    }
                    return (
                        <GroupedModelList onDismiss={() => setOpen(false)}
                            selectedGroupId={value.providerId} selectedModelId={value.model}
                            groups={providerModelGroups(availableProviders, (providerId, model) => {
                                onChange?.(providerId, model);
                                setOpen(false);
                            }, true)} />
                    );
                })()}
            </Popover>
        </>
    );
}

export default HelperModelPicker;
