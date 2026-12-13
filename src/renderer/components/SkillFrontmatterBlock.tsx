import { useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { SkillFrontmatter } from '../../shared/skillsTypes';
import { ChevronDownIcon } from './icons';

// The skill API already splits SKILL.md and normalizes supported YAML fields.
// The top-level author may be a projection of metadata.author, not a second field.
function fieldsForPreview({ name, description, author, metadata, ...options }: Partial<SkillFrontmatter>) {
    const fields: [string, string][] = [];
    function add(key: string, value: string | boolean | undefined) {
        if (value == null || !String(value).trim()) return;
        fields.push([key, String(value).trimEnd()]);
    }
    add('name', name);
    add('description', description);
    if (!metadata?.author && !metadata?.Author) add('author', author);
    for (const [key, value] of Object.entries(metadata ?? {})) add(`metadata.${key}`, value);
    for (const [key, value] of Object.entries(options)) add(key, value);
    return fields;
}

function FieldValue({ value }: { value: string }) {
    const { t } = useTranslation('settings');
    const id = useId();
    const text = useRef<HTMLDivElement>(null);
    const [expanded, setExpanded] = useState(false);
    const [overflow, setOverflow] = useState(false);

    useLayoutEffect(() => {
        const node = text.current;
        if (!node || expanded) return;
        const measure = () => setOverflow(node.scrollHeight > node.clientHeight + 1);
        measure();
        if (typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(measure);
        observer.observe(node);
        return () => observer.disconnect();
    }, [expanded, value]);

    return (
        <dd className="min-w-0 text-sm leading-relaxed text-[var(--ink-secondary)]">
            <div ref={text} id={id} className={`whitespace-pre-wrap [overflow-wrap:anywhere] ${expanded ? '' : 'line-clamp-4'}`}>
                {value}
            </div>
            {overflow && (
                <button type="button" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}
                    className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-[var(--accent-warm)] hover:underline">
                    {t(expanded ? 'resourceDetail.skill.collapseField' : 'resourceDetail.skill.expandField')}
                    <ChevronDownIcon aria-hidden="true" className={`size-3.5 ${expanded ? 'rotate-180' : ''}`} />
                </button>
            )}
        </dd>
    );
}

export function SkillFrontmatterBlock({ frontmatter }: { frontmatter: Partial<SkillFrontmatter> }) {
    const { t } = useTranslation('settings');
    const fields = fieldsForPreview(frontmatter);
    const [showAll, setShowAll] = useState(false);
    const id = useId();
    if (!fields.length) return null;

    // Include collapsed keys when sizing the column so expanding doesn't shift the values.
    const columns = fields.some(([key]) => key.length > 12)
        ? '@[22rem]:grid-cols-[7.5rem_minmax(0,1fr)]'
        : '@[22rem]:grid-cols-[5.5rem_minmax(0,1fr)]';
    const extra = fields.length - 4;
    return (
        <div className="@container overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--paper-inset)]/40">
            <dl id={id} aria-label={t('resourceDetail.skill.metadata')} className="divide-y divide-[var(--line-subtle)]">
                {(showAll ? fields : fields.slice(0, 4)).map(([key, value]) => (
                    <div key={key} className={`grid grid-cols-1 gap-x-4 gap-y-1 px-4 py-2.5 ${columns}`}>
                        <dt className="font-mono text-xs leading-[1.4rem] text-[var(--ink-muted)] [overflow-wrap:anywhere]">{key}</dt>
                        <FieldValue value={value} />
                    </div>
                ))}
            </dl>
            {extra > 0 && (
                <button type="button" aria-expanded={showAll} aria-controls={id} onClick={() => setShowAll(!showAll)}
                    className="flex w-full items-center gap-1.5 border-t border-[var(--line-subtle)] px-4 py-2.5 text-xs text-[var(--ink-muted)] hover:text-[var(--ink)]">
                    <ChevronDownIcon aria-hidden="true" className={`size-3.5 ${showAll ? 'rotate-180' : ''}`} />
                    {t(showAll ? 'resourceDetail.skill.lessFields' : 'resourceDetail.skill.moreFields', { count: extra })}
                </button>
            )}
        </div>
    );
}
