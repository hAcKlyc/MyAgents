import { useOverlayOwnerActive } from '@/context/OverlayOwnerActiveContext';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { CloseIcon, ChevronLeftIcon, GridIcon, ClockIcon, HeartPulseIcon, DocumentIcon, CapabilitiesIcon, BookIcon, SidebarIcon, AlertIcon } from '@/components/icons';
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useState, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { useCloseLayer } from '@/hooks/useCloseLayer';
import OverlayBackdrop from '@/components/OverlayBackdrop';
import { dismissTopmost } from '@/utils/closeLayer';

import { CUSTOM_EVENTS } from '../../shared/constants';
import { useToast } from '@/components/Toast';
import SystemPromptsPanel from './SystemPromptsPanel';
import type { SystemPromptsPanelRef } from './SystemPromptsPanel';
import SkillsCommandsList from './SkillsCommandsList';
import SkillDetailPanel from './SkillDetailPanel';
import type { SkillDetailPanelRef } from './SkillDetailPanel';
import CommandDetailPanel from './CommandDetailPanel';
import type { CommandDetailPanelRef } from './CommandDetailPanel';
import WorkspaceAgentsList from './WorkspaceAgentsList';
import AgentDetailPanel from './AgentDetailPanel';
import type { AgentDetailPanelRef } from './AgentDetailPanel';
import IntroductionPanel from './IntroductionPanel';
import type { IntroductionPanelRef } from './IntroductionPanel';
import { WorkspaceGeneralTab } from './AgentSettings';
import type { CapabilityInitialSelect } from '../../shared/skillsTypes';
import type { TaskCreateRequest } from '../../shared/taskDiscussion';
import type { ChannelType } from '../../shared/types/agent';
import { useWorkspaceSettingsTarget } from './AgentSettings/useWorkspaceSettingsTarget';
import { normalizeWorkspacePathIdentity, workspacePathsEqual } from '../../shared/workspacePath';

import { resolveAgentRuntimeSelection } from '../../shared/types/runtime';
import { agentUsesManagedCodexProvider } from '../../shared/providerExecution';
import WorkspaceProfile from './AgentSettings/WorkspaceProfile';
import WorkspacePlugins from './AgentSettings/WorkspacePlugins';
import { Popover } from './ui/Popover';

interface WorkspaceConfigPanelProps {
    agentDir: string;
    projectId?: string;
    onClose: () => void;
    /** Ask the panel to close through its unsaved-edit guard if its owner disappears. */
    requestClose?: boolean;
    /** External refresh key from parent - when changed, triggers list refresh */
    refreshKey?: number;
    /** Initial tab to show when opening */
    initialTab?: Tab | 'tasks';
    /** When set on first mount, open the matching item's detail view directly.
     *  Project-scoped items only — global items are routed through the Settings page. */
    initialSelect?: CapabilityInitialSelect;
    /** Called when the user clicks "智能生成" in the system-prompts empty state. The
     *  parent (Chat) is expected to close this overlay and dispatch `/init` to its
     *  current Tab session. Omit to hide the action. */
    onRequestInit?: () => void;
    /** Open the General tab directly in the selected Channel wizard. */
    initialAddChannelPlatform?: ChannelType;
    /** Acknowledge the one-shot Channel deep-link after General consumes it. */
    onInitialAddChannelPlatformConsumed?: () => void;
}

export type Tab = 'general' | 'system-prompts' | 'introduction' | 'skills' | 'agent';
type DetailView =
    | { type: 'none' }
    | { type: 'skill'; name: string; scope: 'user' | 'project'; isNewSkill?: boolean }
    | { type: 'command'; name: string; scope: 'user' | 'project' }
    | { type: 'agent'; name: string; scope: 'user' | 'project'; isNewAgent?: boolean };

/** Map a (kind, identifier, scope) selection to the matching DetailView shape.
 *  Returns 'none' for selections this panel doesn't accept (e.g. user scope).
 *  Exhaustive switch — adding a new CapabilityKind triggers a TS error here. */
function detailViewForSelect(select: CapabilityInitialSelect | undefined): DetailView {
    if (!select || select.scope !== 'project') return { type: 'none' };
    switch (select.kind) {
        case 'skill': return { type: 'skill', name: select.folderName, scope: 'project' };
        case 'command': return { type: 'command', name: select.fileName, scope: 'project' };
        case 'agent': return { type: 'agent', name: select.folderName, scope: 'project' };
        default: {
            const _exhaustive: never = select;
            return _exhaustive;
        }
    }
}

const pages = {
    general: ['general', GridIcon],
    tasks: ['tasks', ClockIcon],
    memory: ['memory', HeartPulseIcon],
    'system-prompts': ['systemPrompts', DocumentIcon],
    skills: ['skills', CapabilitiesIcon],
    introduction: ['introduction', BookIcon],
} as const;
type Page = keyof typeof pages;
type Capability = 'skill' | 'plugins';

function FileHelp({ page }: { page: 'system-prompts' | 'introduction' }) {
    const { t } = useTranslation('settings');
    const anchor = useRef<HTMLButtonElement>(null);
    const [open, setOpen] = useState(false);
    useCloseLayer(() => { if (!open) return false; setOpen(false); return true; }, open ? 260 : -1);
    return <>
        <button type="button" ref={anchor} aria-expanded={open} onClick={() => setOpen(!open)}
            aria-label={t('agentSettings.panel.help')}
            className="rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]">
            <AlertIcon className="size-4" />
        </button>
        <Popover anchorRef={anchor} placement="right" open={open} onClose={() => setOpen(false)}
            className="max-w-[min(20rem,85vw)] rounded-lg px-3 py-2 text-sm text-[var(--ink-secondary)]">
            {t(page === 'system-prompts' ? 'agentSettings.systemPrompts.ruleTooltip' : 'agentSettings.introduction.hint')}
        </Popover>
    </>;
}

export default function WorkspaceConfigPanel({ agentDir: openingPath, projectId, onClose, requestClose, refreshKey: externalRefreshKey = 0, initialTab, initialSelect, onRequestInit, initialAddChannelPlatform, onInitialAddChannelPlatformConsumed }: WorkspaceConfigPanelProps) {
    const ownerActive = useOverlayOwnerActive();
    const { t } = useTranslation('settings');
    const toast = useToast();
    const [openingProjectId, setOpeningProjectId] = useState(projectId);
    const stableProjectId = projectId ?? openingProjectId;
    const { project, agent, config, mode, identityError } = useWorkspaceSettingsTarget(openingPath, stableProjectId);
    if (!stableProjectId && project) setOpeningProjectId(project.id);
    const agentDir = project?.path ?? openingPath;
    const hasHeartbeat = mode !== 'standard';
    const runtime = resolveAgentRuntimeSelection(agent, config.defaultIntegratedRuntime);
    const showPlugins = !!project && !identityError && (runtime === 'builtin' || runtime === 'dsh' || agentUsesManagedCodexProvider(agent))
        && config.plugins?.some(plugin => config.enabledPlugins?.[plugin.id] === true);
    const [capability, setCapability] = useState<Capability>('skill');
    const selected = capability === 'plugins' && !showPlugins ? 'skill' : capability;
    const [fileSlot, setFileSlot] = useState<HTMLDivElement | null>(null);
    const [navOpen, setNavOpen] = useState(false);
    const menuButton = useRef<HTMLButtonElement>(null);
    const navigation = useRef<HTMLElement>(null);
    const closeNav = useCallback(() => {
        setNavOpen(false);
        requestAnimationFrame(() => menuButton.current?.focus());
    }, []);
    useEffect(() => {
        if (!navOpen) return;
        navigation.current?.querySelector<HTMLElement>('[aria-current="page"]')?.focus();
        const wide = window.matchMedia('(min-width: 52rem)');
        const reset = () => { if (wide.matches) setNavOpen(false); };
        wide.addEventListener('change', reset);
        return () => wide.removeEventListener('change', reset);
    }, [navOpen]);
    const workspaceIdentity = normalizeWorkspacePathIdentity(agentDir);
    // Stabilize toast reference to avoid unnecessary effect re-runs
    const toastRef = useRef(toast);

    // Update ref in useEffect to comply with React rules
    useEffect(() => {
        toastRef.current = toast;
    }, [toast]);

    // Map legacy 'agent' tab to 'general' for backward compat (Settings page passes 'agent')
    const resolvedInitialTab: Tab | 'tasks' = initialTab === 'agent' ? 'general' : (initialTab ?? 'general');
    const [tab, setActiveTab] = useState<Page>(initialSelect?.scope === 'project' ? 'skills' : resolvedInitialTab);
    const activeTab = tab === 'memory' && !hasHeartbeat ? 'general' : tab;
    if (activeTab !== tab) setActiveTab(activeTab);
    // Lazy-init from initialSelect — overlay re-mounts on each open, so first-mount
    // capture is enough; the user cannot trigger a second "设置" while the overlay
    // is up (it grabs focus via OverlayBackdrop).
    const [detailView, setDetailView] = useState<DetailView & { fromList?: boolean }>(() => detailViewForSelect(initialSelect));
    const listTrigger = useRef<HTMLButtonElement | null>(null);
    const backButton = useRef<HTMLButtonElement>(null);
    useLayoutEffect(() => {
        if (detailView.type !== 'none') {
            if (detailView.fromList) backButton.current?.focus({ preventScroll: true });
        } else {
            listTrigger.current?.focus({ preventScroll: true });
            listTrigger.current = null;
        }
    }, [detailView]);
    const [internalRefreshKey, setInternalRefreshKey] = useState(0);

    // Combine external and internal refresh keys
    const refreshKey = externalRefreshKey + internalRefreshKey;

    // Refs for checking editing state
    const systemPromptsRef = useRef<SystemPromptsPanelRef>(null);
    const introductionRef = useRef<IntroductionPanelRef>(null);
    const skillDetailRef = useRef<SkillDetailPanelRef>(null);
    const commandDetailRef = useRef<CommandDetailPanelRef>(null);
    const agentDetailRef = useRef<AgentDetailPanelRef>(null);

    // Check if any component is in editing mode
    const isAnyEditing = useCallback(() => {
        if (activeTab === 'system-prompts' && systemPromptsRef.current?.isEditing()) {
            return true;
        }
        if (activeTab === 'introduction' && introductionRef.current?.isEditing()) {
            return true;
        }
        if (detailView.type === 'skill' && skillDetailRef.current?.isEditing()) {
            return true;
        }
        if (detailView.type === 'command' && commandDetailRef.current?.isEditing()) {
            return true;
        }
        if (detailView.type === 'agent' && agentDetailRef.current?.isEditing()) {
            return true;
        }
        return false;
    }, [activeTab, detailView]);

    // Handle close with editing check
    const handleClose = useCallback(() => {
        if (isAnyEditing()) {
            toastRef.current.warning(t('agentSettings.panel.unsavedWarning'));
            return;
        }
        onClose();
    }, [isAnyEditing, onClose, t]);
    const closeIfClean = useEffectEvent(handleClose);
    useEffect(() => {
        if (requestClose) closeIfClean();
    }, [requestClose]);

    // Handle back with editing check
    const handleBackFromDetail = useCallback(() => {
        if (isAnyEditing()) {
            toastRef.current.warning(t('agentSettings.panel.unsavedWarning'));
            return;
        }
        setDetailView({ type: 'none' });
    }, [isAnyEditing, t]);

    useCloseLayer(() => {
        if (navOpen) closeNav();
        else if (detailView.type !== 'none') handleBackFromDetail();
        else handleClose();
        return true;
    }, 200, { deferNavigation: true });

    useEffect(() => {
        if (!ownerActive) return;
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.defaultPrevented || isImeComposingEvent(e)) return;
            if (e.key === 'Escape' && dismissTopmost()) {
                e.preventDefault();
                e.stopImmediatePropagation();
            }
        };
        document.addEventListener('keydown', handleKeyDown);
        return () => document.removeEventListener('keydown', handleKeyDown);
    }, [ownerActive]);

    // Prevent background scroll
    useEffect(() => {
        if (!ownerActive) return;
        document.body.style.overflow = 'hidden';
        return () => {
            document.body.style.overflow = '';
        };
    }, [ownerActive]);

    // Keep this panel on the same persisted capability generation as Chat.
    useEffect(() => {
        const handleCapabilitiesChanged = () => {
            setInternalRefreshKey(k => k + 1);
        };
        window.addEventListener(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED, handleCapabilitiesChanged);
        return () => window.removeEventListener(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED, handleCapabilitiesChanged);
    }, []);

    const handleSelectSkill = useCallback((name: string, scope: 'user' | 'project', isNewSkill?: boolean) => {
        setDetailView({ type: 'skill', name, scope, isNewSkill, fromList: true });
    }, []);

    const handleSelectCommand = useCallback((name: string, scope: 'user' | 'project') => {
        setDetailView({ type: 'command', name, scope, fromList: true });
    }, []);

    const handleSelectAgent = useCallback((name: string, scope: 'user' | 'project', isNewAgent?: boolean) => {
        setDetailView({ type: 'agent', name, scope, isNewAgent, fromList: true });
    }, []);

    const handleItemSaved = useCallback((autoClose?: boolean) => {
        setInternalRefreshKey(k => k + 1);
        if (autoClose) {
            setDetailView({ type: 'none' });
        }
    }, []);

    const handleItemDeleted = useCallback(() => {
        setDetailView({ type: 'none' });
        setInternalRefreshKey(k => k + 1);
    }, []);

    const handleCapabilityItemSaved = useCallback((autoClose?: boolean) => {
        handleItemSaved(autoClose);
        window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
    }, [handleItemSaved]);

    const handleCapabilityItemDeleted = useCallback(() => {
        handleItemDeleted();
        window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
    }, [handleItemDeleted]);

    // Handle tab switch with editing check
    const handleTabSwitch = (next: Page) => {
        if (navOpen) closeNav();
        if (next === activeTab && detailView.type === 'none') return;
        if (isAnyEditing()) {
            toastRef.current.warning(t('agentSettings.panel.unsavedWarning'));
            return;
        }
        setDetailView({ type: 'none' });
        setActiveTab(next);
    };
    const label = (key: Page) => key === 'memory' && mode === 'team-ai' ? t('agentSettings.heartbeat.title') : t(`agentSettings.panel.tabs.${pages[key][0]}`);
    const navItem = (key: Page) => {
        const Icon = pages[key][1];
        return (
            <button type="button" onClick={() => handleTabSwitch(key)}
                aria-current={activeTab === key ? 'page' : undefined}
                className="flex min-h-10 w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)] aria-[current=page]:bg-[var(--accent-warm-muted)] aria-[current=page]:font-semibold aria-[current=page]:text-[var(--accent-warm)]">
                <Icon className="size-4 shrink-0" />{label(key)}
            </button>
        );
    };
    const capabilityTabs = !showPlugins ? (
        <h3 className="text-base font-semibold text-[var(--ink)]">{t('agentSettings.panel.capabilities.skill')}</h3>
    ) : (
        <div className="inline-flex max-w-full flex-wrap gap-0.5 rounded-lg bg-[var(--paper-inset)] p-0.5">
            {(['skill', 'plugins'] as const).map(kind => (
                <button type="button" key={kind} aria-pressed={selected === kind} onClick={() => setCapability(kind)}
                    className="rounded-md px-3 py-1.5 text-sm font-medium text-[var(--ink-muted)] hover:text-[var(--ink)] aria-pressed:bg-[var(--paper-elevated)] aria-pressed:text-[var(--ink)] aria-pressed:shadow-xs">
                    {t(`agentSettings.panel.capabilities.${kind}`)}
                </button>
            ))}
        </div>
    );

    return createPortal(
        <OverlayBackdrop onClose={handleClose} className="z-[200] [&:has([data-task-detail-open])]:invisible">
            <div role="dialog" aria-modal="true" aria-label={t('agentSettings.panel.title')}
                className="relative flex h-[min(90dvh,48rem)] w-[min(94vw,62rem)] overflow-hidden rounded-2xl bg-[var(--paper-elevated)] shadow-2xl max-sm:h-[96dvh]">
                {navOpen && <button type="button" aria-label={t('agentSettings.panel.closeNav')} onClick={closeNav}
                    className="absolute inset-0 z-10 bg-black/25 min-[52rem]:hidden" />}
                <aside ref={navigation} className={`flex w-56 shrink-0 flex-col overflow-y-auto border-r border-[var(--line)] bg-[var(--paper)] max-[52rem]:absolute max-[52rem]:inset-y-0 max-[52rem]:left-0 max-[52rem]:z-20 ${navOpen ? '' : 'max-[52rem]:hidden'}`}>
                    {project && <WorkspaceProfile key={JSON.stringify([project.id, agent?.id, identityError])} project={project} agentId={agent?.id} readOnly={identityError} />}
                    <nav aria-label={t('agentSettings.panel.title')} className="mx-3 border-t border-[var(--line)] px-0.5 pt-3 pb-5">
                        {navItem('general')}
                        <h3 className="px-3 pt-5 pb-1 text-xs font-medium text-[var(--ink-muted)]">{t('agentSettings.panel.proactive')}</h3>
                        {navItem('tasks')}
                        {hasHeartbeat && navItem('memory')}
                        <h3 className="px-3 pt-5 pb-1 text-xs font-medium text-[var(--ink-muted)]">{t('agentSettings.panel.content')}</h3>
                        {navItem('system-prompts')}
                        <div ref={setFileSlot} />
                        {navItem('skills')}
                        {navItem('introduction')}
                    </nav>
                </aside>
                <div inert={navOpen} className="@container flex min-w-0 flex-1 flex-col">
                    <header className="flex shrink-0 items-center gap-1 pt-6 pr-6 pb-5 pl-[clamp(1rem,5.4cqw,2.5rem)] [@media(max-height:760px)]:py-3 max-sm:pr-3">
                        <button type="button" ref={menuButton} aria-label={t('agentSettings.panel.navigation')}
                            onClick={() => setNavOpen(true)} className="mr-1 rounded-lg p-1.5 hover:bg-[var(--hover-bg)] min-[52rem]:hidden">
                            <SidebarIcon className="size-4" />
                        </button>
                        {detailView.type !== 'none' && (
                            <button ref={backButton} type="button" onClick={handleBackFromDetail} className="mr-1 rounded-lg p-1 hover:bg-[var(--hover-bg)]"
                                aria-label={t('agentSettings.panel.backToList')}>
                                <ChevronLeftIcon className="size-5" />
                            </button>
                        )}
                        <h2 className="text-xl font-semibold text-[var(--ink)]">{label(activeTab)}</h2>
                        {(activeTab === 'system-prompts' || activeTab === 'introduction') && <FileHelp key={activeTab} page={activeTab} />}
                        <button type="button" onClick={handleClose} aria-label={t('agentSettings.panel.closeEsc')}
                            title={t('agentSettings.panel.closeEsc')} className="ml-auto rounded-lg p-1.5 text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]">
                            <CloseIcon className="size-5" />
                        </button>
                    </header>
                    <div key={activeTab} className="min-h-0 flex-1 overflow-hidden">
                        {/* Keep the originating list mounted for scroll restoration. Direct links skip its fetch. */}
                        {activeTab === 'skills' && (detailView.type === 'none' || detailView.fromList) && (
                            <div key={workspaceIdentity} hidden={detailView.type !== 'none'}
                                onClickCapture={event => {
                                    if (event.target instanceof Element) listTrigger.current = event.target.closest('button');
                                }}
                                className="h-full overflow-auto px-[clamp(1rem,5.4cqw,2.5rem)] pb-8">
                                {selected === 'plugins' ? (
                                    <div className="space-y-4">{capabilityTabs}{project && <WorkspacePlugins project={project} agent={agent} />}</div>
                                ) : (
                                    <div className="space-y-7">
                                        <SkillsCommandsList header={capabilityTabs} scope="project" agentDir={agentDir}
                                            onSelectSkill={handleSelectSkill} onSelectCommand={handleSelectCommand} refreshKey={refreshKey} />
                                        <WorkspaceAgentsList agentDir={agentDir}
                                            onSelectAgent={handleSelectAgent} refreshKey={refreshKey} />
                                    </div>
                                )}
                            </div>
                        )}
                        {detailView.type === 'none' ? (
                            <>
                                {(activeTab === 'general' || activeTab === 'tasks' || activeTab === 'memory') && (
                                    <WorkspaceGeneralTab
                                        onLeaveSettings={onClose}
                                        onCreateTask={(onCreated) => {
                                            const detail: TaskCreateRequest & import('@/features/task-center/navigation').TaskCreateReturn = {
                                                source: 'sidebar', initialMode: 'manual', defaultWorkspacePath: agentDir,
                                                onCreated, onLeaveSettings: onClose,
                                            };
                                            window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_TASK_CREATE, { detail }));
                                        }}
                                        page={activeTab} agentDir={agentDir} projectId={stableProjectId}
                                        initialAddChannelPlatform={initialAddChannelPlatform}
                                        onInitialAddChannelPlatformConsumed={onInitialAddChannelPlatformConsumed}
                                    />
                                )}
                                {activeTab === 'system-prompts' && (
                                    <SystemPromptsPanel key={workspaceIdentity} ref={systemPromptsRef} agentDir={agentDir}
                                        fileSlot={fileSlot} onFileSelected={navOpen ? closeNav : undefined}
                                        onRequestInit={workspacePathsEqual(agentDir, openingPath) ? onRequestInit : undefined} />
                                )}
                                {activeTab === 'introduction' && (
                                    <IntroductionPanel key={workspaceIdentity} ref={introductionRef} agentDir={agentDir} />
                                )}
                            </>
                        ) : detailView.type === 'skill' ? (
                            <SkillDetailPanel
                                ref={skillDetailRef}
                                name={detailView.name}
                                scope={detailView.scope}
                                onBack={handleBackFromDetail}
                                onSaved={handleCapabilityItemSaved}
                                onDeleted={handleCapabilityItemDeleted}
                                startInEditMode={detailView.isNewSkill}
                                agentDir={agentDir}
                            />
                        ) : detailView.type === 'command' ? (
                            <CommandDetailPanel
                                ref={commandDetailRef}
                                name={detailView.name}
                                scope={detailView.scope}
                                onBack={handleBackFromDetail}
                                onSaved={handleCapabilityItemSaved}
                                onDeleted={handleCapabilityItemDeleted}
                                agentDir={agentDir}
                            />
                        ) : detailView.type === 'agent' ? (
                            <AgentDetailPanel
                                ref={agentDetailRef}
                                name={detailView.name}
                                scope={detailView.scope}
                                onBack={handleBackFromDetail}
                                onSaved={handleItemSaved}
                                onDeleted={handleItemDeleted}
                                startInEditMode={detailView.isNewAgent}
                                agentDir={agentDir}
                            />
                        ) : null}
                    </div>
                </div>
            </div>
        </OverlayBackdrop>,
        document.body
    );
}
