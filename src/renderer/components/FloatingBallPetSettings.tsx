import {
  CheckIcon,
  ExternalIcon as ExternalLinkIcon,
  LinkIcon,
  LoaderIcon,
  RefreshIcon,
  TrashIcon,
  UploadCloudIcon,
  CloseIcon,
} from '@/components/icons';
import type { TFunction } from 'i18next';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';

import ConfirmDialog from '@/components/ConfirmDialog';
import { ExternalLink } from '@/components/ExternalLink';
import OverlayBackdrop from '@/components/OverlayBackdrop';
import Tip from '@/components/Tip';
import { useToast } from '@/components/Toast';
import WorkspaceSelector from '@/components/launcher/WorkspaceSelector';
import { isProjectActiveForUser, type Project } from '@/config/types';
import { useConfig } from '@/hooks/useConfig';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { useTauriFileDrop } from '@/hooks/useTauriFileDrop';
import { track } from '@/analytics';
import { isTauriEnvironment } from '@/utils/browserMock';
import { workspacePathsEqual } from '../../shared/workspacePath';
import {
    BUILTIN_PET_PACKS,
    BUILTIN_PET_PACK_IDS,
    DEFAULT_PET_PACK_ID,
    normalizeBuiltinPetPackId,
} from '@/floating-ball/defaultPetPack';
import {
    describeNativeFloatingBallError,
    runFloatingBallToggleTransaction,
    setNativeFloatingBallEnabled,
} from '@/floating-ball/nativeFloatingBall';
import {
    deleteInstalledPetPack,
    importPetFromPath,
    importPetFromPetdex,
    importPetsFromCodex,
    installedPetRecordsToPacks,
    listInstalledPetPacks,
    type PetImportSummary,
} from '@/floating-ball/petPackLibrary';
import { PetSprite } from '@/floating-ball/PetSprite';
import { derivePetPreviewPlayback } from '@/floating-ball/petPlayback';
import type { PetPack } from '@/floating-ball/petAtlas';
import '@/floating-ball/fb.css';

function notifyBallConfigChanged() {
    if (!isTauriEnvironment()) return;
    void invoke('cmd_fb_relay', {
        target: 'ball',
        event: 'fb:config-changed',
        payload: {},
    }).catch((err) => {
        console.warn('[FloatingBallPetSettings] relay config change failed:', err);
    });
}

function formatImportToast(summary: PetImportSummary, t: TFunction<'settings'>): string {
    if (summary.imported === 0 && summary.skipped === 0) return t('floatingBallPet.importToast.empty');
    if (summary.skipped > 0) {
        return t('floatingBallPet.importToast.withSkipped', {
            imported: summary.imported,
            skipped: summary.skipped,
        });
    }
    return t('floatingBallPet.importToast.imported', { imported: summary.imported });
}

export function PetStyleCard({
    pack,
    active,
    deleting = false,
    removable = false,
    onSelect,
    onDelete,
}: {
    pack: PetPack;
    active: boolean;
    deleting?: boolean;
    removable?: boolean;
    onSelect: () => void;
    onDelete?: () => void;
}) {
    const { t } = useTranslation('settings');
    const description = pack.description?.trim();
    const [previewHovered, setPreviewHovered] = useState(false);
    const [previewFocused, setPreviewFocused] = useState(false);
    const previewActive = previewHovered || previewFocused;

    return (
        <div className="group relative min-w-0">
            <button
                type="button"
                onClick={onSelect}
                onMouseEnter={() => setPreviewHovered(true)}
                onMouseLeave={() => setPreviewHovered(false)}
                onFocus={() => setPreviewFocused(true)}
                onBlur={() => setPreviewFocused(false)}
                disabled={deleting}
                aria-pressed={active}
                className={`flex h-full w-full items-center gap-4 rounded-lg border py-2 pr-10 pl-3.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] disabled:cursor-wait disabled:opacity-70 @[461px]:flex-col @[461px]:gap-2.5 @[461px]:px-3 @[461px]:pt-3 @[461px]:pb-4 @[461px]:text-center ${
                    active
                        ? 'border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_4%,var(--paper-elevated))] ring-2 ring-[var(--accent-warm-subtle)]'
                        : 'border-[var(--line)] bg-[var(--paper-elevated)] hover:border-[var(--line-strong)]'
                }`}
            >
                {active && (
                    <span className="absolute top-1/2 right-3 z-10 grid size-4.5 -translate-y-1/2 place-items-center rounded-full bg-[var(--accent)] text-[var(--on-accent)] @[461px]:top-3 @[461px]:translate-y-0">
                        <CheckIcon aria-hidden="true" className="size-3.5" strokeWidth={2.5} />
                    </span>
                )}
                {/* The atlas uses fixed frame offsets. Scale the entire preview without
                    changing those offsets or the native desktop pet's display size. */}
                <div className="grid h-21 shrink-0 place-items-center @[461px]:h-30 @[660px]:h-38">
                    <PetSprite
                        pack={pack}
                        className="@[461px]:scale-[1.4] @[660px]:scale-[1.8]"
                        animation="idle"
                        playback={derivePetPreviewPlayback(previewActive)}
                        title={pack.displayName}
                    />
                </div>
                <div className="min-w-0 max-w-full">
                    <span title={pack.displayName} className={`block truncate text-sm font-medium ${active ? 'text-[color-mix(in_srgb,var(--accent)_82%,var(--ink))]' : 'text-[var(--ink)]'}`}>
                        {pack.displayName}
                    </span>
                    {description && (
                        <p title={description} className="mt-1 line-clamp-2 text-xs leading-relaxed text-[var(--ink-muted)] [overflow-wrap:anywhere]">
                            {description}
                        </p>
                    )}
                </div>
            </button>
            {removable && onDelete && (
                <button
                    type="button"
                    onClick={(event) => {
                        event.stopPropagation();
                        onDelete();
                    }}
                    disabled={deleting}
                    className={`compact-action absolute top-1 left-1 z-10 bg-[var(--paper-elevated)] text-[var(--ink-muted)] transition-opacity hover:bg-[var(--error-bg)] hover:text-[var(--error)] focus:opacity-100 disabled:cursor-wait @[461px]:top-2 @[461px]:left-2 ${
                        deleting ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                    }`}
                    aria-label={t('floatingBallPet.deletePackAria', { name: pack.displayName })}
                    title={t('floatingBallPet.delete')}
                >
                    {deleting ? (
                        <LoaderIcon className="h-4 w-4 animate-spin" />
                    ) : (
                        <TrashIcon className="h-4 w-4" />
                    )}
                </button>
            )}
        </div>
    );
}

function DeletePetConfirmDialog({
    target,
    deleting,
    onConfirm,
    onCancel,
}: {
    target: PetPack | null;
    deleting: boolean;
    onConfirm: (pack: PetPack) => void;
    onCancel: () => void;
}) {
    const { t } = useTranslation('settings');
    if (!target) return null;

    return (
        <ConfirmDialog
            title={t('floatingBallPet.deleteDialogTitle')}
            message={t('floatingBallPet.deleteDialogMessage', { name: target.displayName })}
            confirmText={t('floatingBallPet.delete')}
            cancelText={t('floatingBallPet.cancel')}
            confirmVariant="danger"
            loading={deleting}
            onConfirm={() => onConfirm(target)}
            onCancel={onCancel}
        />
    );
}

function PetdexImportDialog({
    open,
    value,
    importing,
    onValueChange,
    onSubmit,
    onClose,
}: {
    open: boolean;
    value: string;
    importing: boolean;
    onValueChange: (value: string) => void;
    onSubmit: () => void;
    onClose: () => void;
}) {
    const { t } = useTranslation('settings');
    const inputRef = useRef<HTMLInputElement | null>(null);
    useCloseLayer(() => {
        if (!open) return false;
        if (importing) return true;
        onClose();
        return true;
    }, 100);

    useEffect(() => {
        if (!open) return;
        const frame = requestAnimationFrame(() => {
            inputRef.current?.focus();
            inputRef.current?.select();
        });
        return () => cancelAnimationFrame(frame);
    }, [open]);

    if (!open) return null;

    return (
        <OverlayBackdrop portal onClose={importing ? undefined : onClose} className="z-[100] px-4">
            <form
                className="w-full max-w-lg rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5 shadow-2xl"
                onSubmit={(event) => {
                    event.preventDefault();
                    onSubmit();
                }}
            >
                <div className="flex items-start justify-between gap-4">
                    <div>
                        <h3 className="text-lg font-semibold text-[var(--ink)]">{t('floatingBallPet.petdexDialog.title')}</h3>
                        <p className="mt-1 text-sm leading-6 text-[var(--ink-muted)]">
                            {t('floatingBallPet.petdexDialog.description')}
                        </p>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        disabled={importing}
                        className="rounded-lg p-1 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] disabled:cursor-wait disabled:opacity-60"
                        aria-label={t('floatingBallPet.close')}
                    >
                        <CloseIcon className="h-5 w-5" />
                    </button>
                </div>

                <label className="mt-5 block text-sm font-medium text-[var(--ink)]" htmlFor="petdex-import-url">
                    {t('floatingBallPet.petdexDialog.urlLabel')}
                </label>
                <input
                    ref={inputRef}
                    id="petdex-import-url"
                    type="url"
                    value={value}
                    onChange={(event) => onValueChange(event.target.value)}
                    disabled={importing}
                    placeholder={t('floatingBallPet.petdexDialog.placeholder')}
                    className="mt-2 w-full rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-base text-[var(--ink)] placeholder-[var(--ink-muted)] outline-none transition-colors focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)]/20 disabled:cursor-wait disabled:opacity-70"
                />

                <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                    <button
                        type="button"
                        onClick={onClose}
                        disabled={importing}
                        className="rounded-lg border border-[var(--line)] bg-[var(--paper)] px-4 py-2 text-sm font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--paper-inset)] disabled:cursor-wait disabled:opacity-70"
                    >
                        {t('floatingBallPet.cancel')}
                    </button>
                    <button
                        type="submit"
                        disabled={importing || !value.trim()}
                        className="inline-flex items-center justify-center gap-2 rounded-lg bg-[var(--button-primary-bg)] px-4 py-2 text-sm font-semibold text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:cursor-wait disabled:opacity-70"
                    >
                        {importing ? <LoaderIcon className="h-4 w-4 animate-spin" /> : <LinkIcon className="h-4 w-4" />}
                        {t('floatingBallPet.import')}
                    </button>
                </div>
            </form>
        </OverlayBackdrop>
    );
}

export default function FloatingBallPetSettings() {
    const { t } = useTranslation('settings');
    const tRef = useRef(t);
    const { config, updateConfig, projects } = useConfig();
    const toast = useToast();
    const [installedPacks, setInstalledPacks] = useState<PetPack[]>([]);
    const [loadingInstalled, setLoadingInstalled] = useState(false);
    const [importing, setImporting] = useState(false);
    const [petdexDialogOpen, setPetdexDialogOpen] = useState(false);
    const [petdexUrl, setPetdexUrl] = useState('');
    const [deleteTarget, setDeleteTarget] = useState<PetPack | null>(null);
    const [deletingPetId, setDeletingPetId] = useState<string | null>(null);
    const dropZoneRef = useRef<HTMLDivElement | null>(null);
    const refreshSeqRef = useRef(0);
    const mountedRef = useRef(true);

    useEffect(() => {
        tRef.current = t;
    }, [t]);

    const selectedPetId = normalizeBuiltinPetPackId(config.floatingBallPetId) ?? DEFAULT_PET_PACK_ID;
    const hoverPeekEnabled = config.floatingBallHoverPeekEnabled !== false;
    const stylePacks = useMemo<PetPack[]>(() => {
        const builtinIds = new Set(BUILTIN_PET_PACK_IDS);
        return [
            ...BUILTIN_PET_PACKS,
            ...installedPacks.filter((pack) => !builtinIds.has(pack.id)),
        ];
    }, [installedPacks]);
    const workspaceProjects = useMemo(() => projects.filter(isProjectActiveForUser), [projects]);
    const { floatingBallWorkspaceOverride: boundPath, floatingBallWorkspaceOverrideProjectId: boundId } = config;
    const boundProject = projects.find(project =>
        boundId ? project.id === boundId : workspacePathsEqual(project.path, boundPath)
    ) ?? null;

    const setWorkspaceBinding = async (project: Project | null) => {
        try {
            await updateConfig({
                floatingBallWorkspaceOverride: project?.path ?? null,
                floatingBallWorkspaceOverrideProjectId: project?.id,
            });
            toast.success(t('floatingBallPet.toasts.workspaceBindingUpdated'));
        } catch (error) {
            toast.error(t('floatingBallPet.toasts.workspaceBindingFailed', {
                message: error instanceof Error ? error.message : String(error),
            }));
        }
    };

    const refreshInstalled = useCallback(async () => {
        const seq = refreshSeqRef.current + 1;
        refreshSeqRef.current = seq;
        setLoadingInstalled(true);
        try {
            const packs = await listInstalledPetPacks();
            if (mountedRef.current && refreshSeqRef.current === seq) {
                setInstalledPacks(packs);
            }
        } catch (err) {
            console.warn('[FloatingBallPetSettings] list installed pets failed:', err);
            if (mountedRef.current && refreshSeqRef.current === seq) {
                toast.error(tRef.current('floatingBallPet.toasts.loadInstalledFailed', {
                    message: err instanceof Error ? err.message : String(err),
                }));
            }
        } finally {
            if (mountedRef.current && refreshSeqRef.current === seq) {
                setLoadingInstalled(false);
            }
        }
    }, [toast]);

    useEffect(() => {
        mountedRef.current = true;
        void refreshInstalled();
        return () => {
            mountedRef.current = false;
        };
    }, [refreshInstalled]);

    const selectPetPack = useCallback(
        async (pack: PetPack) => {
            await updateConfig({
                floatingBallAppearance: 'pet',
                floatingBallPetId: pack.id,
            });
            notifyBallConfigChanged();
            track('floating_ball_pet_select', { pet_id: pack.id, source: pack.source ?? 'builtin' });
        },
        [updateConfig],
    );

    const deletePetPack = useCallback(
        async (pack: PetPack) => {
            if (pack.source !== 'imported' || deletingPetId) return;
            setDeletingPetId(pack.id);
            try {
                await deleteInstalledPetPack(pack.id);
                if (selectedPetId === pack.id) {
                    await updateConfig({ floatingBallPetId: DEFAULT_PET_PACK_ID });
                    if ((config.floatingBallAppearance ?? 'pet') === 'pet') {
                        notifyBallConfigChanged();
                    }
                }
                await refreshInstalled();
                setDeleteTarget(null);
                toast.success(tRef.current('floatingBallPet.toasts.deleted'));
            } catch (err) {
                toast.error(tRef.current('floatingBallPet.toasts.deleteFailed', {
                    message: err instanceof Error ? err.message : String(err),
                }));
            } finally {
                if (mountedRef.current) {
                    setDeletingPetId(null);
                }
            }
        },
        [config.floatingBallAppearance, deletingPetId, refreshInstalled, selectedPetId, toast, updateConfig],
    );

    const setEnabled = useCallback(
        async (enabled: boolean) => {
            try {
                await runFloatingBallToggleTransaction({
                    enabled,
                    persistDesiredState: next => updateConfig({ floatingBallEnabled: next }),
                    applyNativeState: next => setNativeFloatingBallEnabled(next, {
                        unsupported: tRef.current('floatingBallPet.toasts.unsupportedSystem'),
                    }),
                });
            } catch (err) {
                toast.error(tRef.current('floatingBallPet.toasts.toggleFailed', {
                    action: enabled
                        ? tRef.current('floatingBallPet.enableAction')
                        : tRef.current('floatingBallPet.disableAction'),
                    message: describeNativeFloatingBallError(err),
                }));
                return;
            }
            track('floating_ball_toggle', { gate: false, enabled });
            toast.success(enabled
                ? tRef.current('floatingBallPet.toasts.enabled')
                : tRef.current('floatingBallPet.toasts.disabled'));
        },
        [toast, updateConfig],
    );

    const importPaths = useCallback(
        async (paths: string[]) => {
            if (paths.length === 0) return;
            setImporting(true);
            let imported = 0;
            let skipped = 0;
            const importedPacks: PetPack[] = [];
            try {
                for (const path of paths) {
                    try {
                        const summary = await importPetFromPath(path);
                        imported += summary.imported;
                        skipped += summary.skipped;
                        importedPacks.push(...installedPetRecordsToPacks(summary.pets));
                    } catch (err) {
                        skipped += 1;
                        console.warn('[FloatingBallPetSettings] import path failed:', path, err);
                    }
                }
                await refreshInstalled();
                if (importedPacks.length > 0) {
                    await selectPetPack(importedPacks[0]);
                }
                toast.success(formatImportToast({ imported, skipped, pets: [] }, tRef.current));
            } finally {
                setImporting(false);
            }
        },
        [refreshInstalled, selectPetPack, toast],
    );

    const importFromCodex = useCallback(async () => {
        setImporting(true);
        try {
            const summary = await importPetsFromCodex();
            const packs = installedPetRecordsToPacks(summary.pets);
            await refreshInstalled();
            if (packs.length > 0) {
                await selectPetPack(packs[0]);
            }
            toast.success(formatImportToast(summary, tRef.current));
        } catch (err) {
            toast.error(tRef.current('floatingBallPet.toasts.importCodexFailed', {
                message: err instanceof Error ? err.message : String(err),
            }));
        } finally {
            setImporting(false);
        }
    }, [refreshInstalled, selectPetPack, toast]);

    const importFromPetdex = useCallback(async () => {
        const url = petdexUrl.trim();
        if (!url) {
            toast.error(tRef.current('floatingBallPet.toasts.petdexUrlRequired'));
            return;
        }
        setImporting(true);
        try {
            const summary = await importPetFromPetdex(url);
            const packs = installedPetRecordsToPacks(summary.pets);
            await refreshInstalled();
            if (packs.length > 0) {
                await selectPetPack(packs[0]);
            }
            setPetdexDialogOpen(false);
            setPetdexUrl('');
            toast.success(formatImportToast(summary, tRef.current));
        } catch (err) {
            toast.error(tRef.current('floatingBallPet.toasts.importPetdexFailed', {
                message: err instanceof Error ? err.message : String(err),
            }));
        } finally {
            setImporting(false);
        }
    }, [petdexUrl, refreshInstalled, selectPetPack, toast]);

    const chooseFile = useCallback(async () => {
        try {
            const { open } = await import('@tauri-apps/plugin-dialog');
            const selected = await open({
                multiple: true,
                title: tRef.current('floatingBallPet.fileDialogTitle'),
                filters: [
                    { name: 'Codex Pets ZIP', extensions: ['zip'] },
                ],
            });
            if (!selected) return;
            await importPaths(Array.isArray(selected) ? selected : [selected]);
        } catch (err) {
            toast.error(tRef.current('floatingBallPet.toasts.chooseFileFailed', {
                message: err instanceof Error ? err.message : String(err),
            }));
        }
    }, [importPaths, toast]);

    const { isDragging, activeZoneId, registerZone, unregisterZone } = useTauriFileDrop();

    useEffect(() => {
        registerZone('floating-pet-import', dropZoneRef.current, (paths) => {
            void importPaths(paths);
        });
        return () => unregisterZone('floating-pet-import');
    }, [importPaths, registerZone, unregisterZone]);

    return (
        <div className="settings-page settings-page-wide">
            <PetdexImportDialog
                open={petdexDialogOpen}
                value={petdexUrl}
                importing={importing}
                onValueChange={setPetdexUrl}
                onSubmit={() => void importFromPetdex()}
                onClose={() => setPetdexDialogOpen(false)}
            />
            <DeletePetConfirmDialog
                target={deleteTarget}
                deleting={!!deleteTarget && deletingPetId === deleteTarget.id}
                onConfirm={(pack) => void deletePetPack(pack)}
                onCancel={() => {
                    if (deletingPetId) return;
                    setDeleteTarget(null);
                }}
            />
            <h2 className="settings-page-title">{t('floatingBallPet.title')}</h2>

            <section className="settings-surface">
                <div className="settings-row">
                    <div className="settings-copy">
                        <p className="settings-label">{t('floatingBallPet.enableTitle')}</p>
                    </div>
                    <button
                        type="button"
                        onClick={() => void setEnabled(!config.floatingBallEnabled)}
                        className="settings-toggle"
                        aria-label={t('floatingBallPet.enableTitle')}
                        aria-pressed={!!config.floatingBallEnabled}
                    >
                        <span />
                    </button>
                </div>
                <div className="settings-row">
                    <div className="settings-copy">
                        <p className="settings-label">{t('floatingBallPet.workspaceBindingTitle')}</p>
                        <p className="settings-hint">{t('floatingBallPet.workspaceBindingDescription')}</p>
                    </div>
                    <div className="settings-control w-60">
                        <WorkspaceSelector
                            projects={workspaceProjects}
                            selectedProject={boundProject}
                            defaultWorkspacePath={config.defaultWorkspacePath}
                            variant="panel"
                            onSelect={setWorkspaceBinding}
                            followDefault={{
                                label: t('floatingBallPet.followDefaultWorkspace'),
                                onSelect: () => void setWorkspaceBinding(null),
                            }}
                        />
                    </div>
                </div>
                <div className="settings-row">
                    <div className="settings-copy">
                        <p className="settings-label">{t('floatingBallPet.hoverPeekTitle')}</p>
                        <p className="settings-hint">{t('floatingBallPet.hoverPeekDescription')}</p>
                    </div>
                    <button
                        type="button"
                        onClick={async () => {
                            const next = !hoverPeekEnabled;
                            await updateConfig({ floatingBallHoverPeekEnabled: next });
                            notifyBallConfigChanged();
                            toast.success(next
                                ? t('floatingBallPet.toasts.hoverPeekEnabled')
                                : t('floatingBallPet.toasts.hoverPeekDisabled'));
                        }}
                        className="settings-toggle"
                        aria-label={t('floatingBallPet.hoverPeekTitle')}
                        aria-pressed={hoverPeekEnabled}
                    >
                        <span />
                    </button>
                </div>
            </section>

            <section className="settings-group">
                <div className="flex items-center justify-between gap-4">
                    <h3 className="settings-group-title">{t('floatingBallPet.petStyleTitle')}</h3>
                    <Tip label={t('floatingBallPet.refreshImported')} align="end">
                        <button
                            type="button"
                            onClick={() => void refreshInstalled()}
                            className="compact-action text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
                            aria-label={t('floatingBallPet.refreshImported')}
                        >
                            {loadingInstalled ? <LoaderIcon className="size-4 animate-spin" /> : <RefreshIcon className="size-4" />}
                        </button>
                    </Tip>
                </div>

                <div className="grid grid-cols-1 gap-2.5 @[461px]:grid-cols-3 @[461px]:gap-3 @[660px]:gap-4">
                    {stylePacks.map((pack) => (
                        <PetStyleCard
                            key={pack.id}
                            pack={pack}
                            active={(config.floatingBallAppearance ?? 'pet') === 'pet' && selectedPetId === pack.id}
                            deleting={deletingPetId === pack.id}
                            removable={pack.source === 'imported'}
                            onSelect={() => void selectPetPack(pack)}
                            onDelete={() => setDeleteTarget(pack)}
                        />
                    ))}
                </div>

                <div
                    ref={dropZoneRef}
                    className={`mt-1.5 flex flex-wrap items-center justify-center gap-3 rounded-lg border border-dashed px-3 py-4 transition-colors @[660px]:justify-between @[660px]:px-4.5 ${
                        isDragging && activeZoneId === 'floating-pet-import'
                            ? 'border-[var(--accent)] bg-[var(--accent-warm-subtle)]'
                            : 'border-[var(--line-strong)]'
                    }`}
                >
                    <Tip label={t('floatingBallPet.dropImportDescription')} disabled={isDragging} wrap>
                        <span tabIndex={0} aria-description={t('floatingBallPet.dropImportDescription')} className="flex items-center gap-2.5 rounded-md text-sm text-[var(--ink-muted)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]">
                            <UploadCloudIcon className="size-5 shrink-0" />
                            {t('floatingBallPet.dropImportTitle')}
                        </span>
                    </Tip>
                    <div className="flex flex-wrap items-center justify-center gap-2">
                        <button
                            type="button"
                            onClick={() => void importFromCodex()}
                            disabled={importing}
                            className="settings-action"
                        >
                            {importing && <LoaderIcon className="size-4 animate-spin" />}
                            {t('floatingBallPet.importFromCodex')}
                        </button>
                        <button
                            type="button"
                            onClick={() => void chooseFile()}
                            disabled={importing}
                            className="settings-action"
                        >
                            {t('floatingBallPet.chooseZip')}
                        </button>
                        <button
                            type="button"
                            onClick={() => setPetdexDialogOpen(true)}
                            disabled={importing}
                            className="settings-action"
                        >
                            {t('floatingBallPet.importFromPetdex')}
                        </button>
                    </div>
                </div>
                <nav aria-label={t('floatingBallPet.downloadSitesTitle')} className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--ink-muted)]">
                    <span>{t('floatingBallPet.downloadSitesTitle')}</span>
                    <Tip label={t('floatingBallPet.petdexSiteDescription')}>
                        <ExternalLink
                            href="https://petdex.dev"
                            className="inline-flex items-center gap-1 py-1 text-[var(--ink-secondary)] transition-colors hover:text-[var(--accent)]"
                        >
                            Petdex <ExternalLinkIcon className="size-3" />
                        </ExternalLink>
                    </Tip>
                    <Tip label={t('floatingBallPet.githubSiteDescription')}>
                        <ExternalLink
                            href="https://github.com/topics/codex-pet"
                            className="inline-flex items-center gap-1 py-1 text-[var(--ink-secondary)] transition-colors hover:text-[var(--accent)]"
                        >
                            GitHub Topic <ExternalLinkIcon className="size-3" />
                        </ExternalLink>
                    </Tip>
                </nav>
            </section>
        </div>
    );
}
