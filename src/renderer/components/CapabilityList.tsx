import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRightIcon, LockIcon, PlusIcon } from '@/components/icons';
import type { CommandItem, SkillItem } from '../../shared/skillsTypes';

export const capabilityRows = 'divide-y divide-[var(--line-subtle)] overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)]';

export function CapabilityRow({ name, description, title, meta, onOpen, enabled = true, busy, action, onToggle, toggleLabel }: {
    name: string;
    title?: string;
    description: string;
    meta?: ReactNode;
    onOpen: () => void;
    enabled?: boolean;
    busy?: boolean;
    action?: ReactNode;
    onToggle?: (enabled: boolean) => void;
    toggleLabel?: string;
}) {
    const { t } = useTranslation('settings');
    return (
        <div className="group relative flex items-center gap-3 px-4 py-3 transition-colors hover:bg-[var(--hover-bg)]">
            <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                    {/* A press transform would re-anchor the stretched hit area to the title in WebKit. */}
                    <button type="button" data-capability-open onClick={onOpen} title={title || name}
                        className={`transform-none! truncate text-left text-sm after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-[var(--accent)] ${enabled ? 'font-semibold text-[var(--ink)]' : 'font-medium text-[var(--ink-muted)]'}`}>
                        {name}
                    </button>
                    {meta && <span className="shrink-0 text-xs text-[var(--ink-muted)]">{meta}</span>}
                </div>
                <p className="mt-0.5 line-clamp-2 text-sm leading-5 text-[var(--ink-muted)] [overflow-wrap:anywhere]">
                    {description || t('agentSettings.common.noDescription')}
                </p>
            </div>
            {action}
            {onToggle && (
                <button type="button" role="switch" aria-checked={enabled} aria-label={toggleLabel || name}
                    disabled={busy} aria-busy={busy} onClick={() => onToggle(!enabled)}
                    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border-2 border-transparent transition-colors focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:cursor-wait ${enabled ? 'bg-[var(--accent)]' : 'bg-[var(--toggle-off-bg)]'}`}>
                    <span className={`size-3.5 rounded-full bg-[var(--toggle-thumb)] shadow-sm transition-transform ${enabled ? 'translate-x-4' : 'translate-x-0.5'}`} />
                </button>
            )}
            <ChevronRightIcon className="pointer-events-none size-3.5 shrink-0 text-[var(--ink-subtle)]" />
        </div>
    );
}

export function CapabilitySectionTitle({ title, count, onCreate, createLabel, children }: {
    title: string; count: ReactNode; onCreate: () => void; createLabel: string; children?: ReactNode;
}) {
    const { t } = useTranslation('settings');
    return <div className="mb-2.5 flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold text-[var(--ink)]">{title}</h3>
        <span className="mr-auto text-xs text-[var(--ink-muted)]">{count}</span>
        {children}
        <button type="button" aria-label={createLabel} onClick={onCreate}
            className="inline-flex items-center gap-1 rounded-full border border-[var(--line)] bg-[var(--paper-elevated)] px-2.5 py-1 text-sm font-medium text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)]">
            <PlusIcon className="size-3.5" />{t('agentSettings.common.new')}
        </button>
    </div>;
}

interface CapabilityListProps {
    workspace: boolean;
    header?: ReactNode;
    issues: ReactNode;
    skills: SkillItem[];
    commands: CommandItem[];
    busy?: boolean;
    openSkill: (item: SkillItem) => void;
    openCommand: (item: CommandItem) => void;
    newSkill: () => void;
    newCommand: () => void;
    toggleSkill?: (skill: SkillItem, enabled: boolean) => void;
    toggleCommand?: (id: string, enabled: boolean) => void;
}

// Group the effective inventory only. Duplicate resolution and override IDs belong to the server.
export function CapabilityList({ workspace, header, issues, skills, commands, busy, openSkill, openCommand, newSkill, newCommand, toggleSkill, toggleCommand }: CapabilityListProps) {
    const { t } = useTranslation('settings');
    const required = skills.filter(item => item.required);
    const optional = skills.filter(item => !item.required);
    const count = (items: (CommandItem | SkillItem)[]) => workspace
        ? t('agentSettings.skillCommandList.enabledCount', { enabled: items.filter(item => item.enabled !== false).length, total: items.length })
        : items.length;
    const create = <button type="button" onClick={newSkill}
        className="ml-auto inline-flex items-center gap-1 rounded-full bg-[var(--button-primary-bg)] px-3 py-1.5 text-sm font-medium text-[var(--button-primary-text)] hover:bg-[var(--button-primary-bg-hover)]">
        <PlusIcon className="size-4" />{t('agentSettings.panel.newSkill')}
    </button>;
    const renderSkills = (items: SkillItem[]) => <div className={capabilityRows}>
        {items.map(s => <CapabilityRow key={s.capabilityId || s.folderName} name={s.name} description={s.description}
            title={s.author ? `${s.name} · ${s.author}` : s.name} onOpen={() => openSkill(s)} enabled={s.enabled} busy={busy}
            toggleLabel={t('agentSettings.skillCommandList.toggleSkill', { name: s.name })}
            onToggle={toggleSkill && !s.required && (!workspace || s.capabilityId)
                ? enabled => toggleSkill(s, enabled) : undefined} />)}
    </div>;
    const group = (title: string, items: SkillItem[], inherited = false) => (
        <section>
            <div className="mb-2.5 flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-semibold text-[var(--ink)]">{title}</h3>
                <span className="text-xs text-[var(--ink-muted)]">{count(items)}</span>
                {inherited && <span className="ml-auto text-xs text-[var(--ink-muted)]">{t('capabilities.localOnly')}</span>}
                {!workspace && create}
            </div>
            {items.length > 0 && renderSkills(items)}
        </section>
    );
    const local = optional.filter(s => s.scope === 'project');
    const shared = optional.filter(s => s.scope === 'user');
    return <div className="space-y-6">
        {workspace && <div className="flex flex-wrap items-center gap-2">{header}{create}</div>}
        {issues}
        {!workspace && group(t('capabilities.globalSkills'), optional)}
        {workspace && local.length > 0 && group(t('capabilities.projectSkills'), local)}
        {workspace && shared.length > 0 && group(t('capabilities.inherited'), shared, true)}
        {!skills.length && <p className="text-sm text-[var(--ink-muted)]">{t(workspace ? 'agentSettings.skillCommandList.emptyProjectSkills' : 'agentSettings.skillCommandList.emptyUserSkills')}</p>}
        {required.length > 0 && <details data-system-skills className="group/system border-b border-[var(--line-subtle)] pb-3">
            <summary className="flex cursor-pointer list-none items-center gap-2 text-xs text-[var(--ink-muted)] hover:text-[var(--ink)] [&::-webkit-details-marker]:hidden">
                <ChevronRightIcon className="size-3.5 group-open/system:rotate-90" />
                <span>{t('capabilities.systemSkills')}</span> <span className="mr-auto">{required.length}</span>
                <LockIcon className="size-3.5" />{t('capabilities.alwaysOn')}
            </summary>
            <div className="mt-3">{renderSkills(required)}</div>
        </details>}
        <section>
            <CapabilitySectionTitle title={t('agentSettings.panel.capabilities.command')} count={count(commands)}
                onCreate={newCommand} createLabel={t('agentSettings.panel.newCommand')} />
            {commands.length > 0 && <div className={capabilityRows}>
                {commands.map(c => {
                    const id = c.capabilityId;
                    return <CapabilityRow key={id || c.fileName} name={`/${(c.invocationName || c.fileName || c.name).replace(/^\//, '')}`}
                        title={c.author ? `${c.name} · ${c.author}` : c.name} description={c.description} onOpen={() => openCommand(c)}
                        meta={workspace && t(c.scope === 'user' ? 'agentSettings.capabilities.scopeUser' : 'agentSettings.capabilities.scopeProject')}
                        enabled={c.enabled} busy={busy} toggleLabel={t('agentSettings.skillCommandList.toggleCommand', { name: c.name })}
                        onToggle={toggleCommand && id ? enabled => toggleCommand(id, enabled) : undefined} />;
                })}
            </div>}
        </section>
    </div>;
}
