import { useCloseLayer } from '@/hooks/useCloseLayer';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EditIcon } from '@/components/icons';
import { useConfig } from '@/hooks/useConfig';
import { useToast } from '@/components/Toast';
import { patchAgentProjectConfig } from '@/config/services/agentConfigService';
import type { Project } from '@/config/types';
import { DEFAULT_WORKSPACE_ICON } from '@/assets/workspace-icons';
import WorkspaceIconGrid from '../launcher/WorkspaceIconGrid';
import WorkspaceIcon from '../launcher/WorkspaceIcon';
import { Popover } from '../ui/Popover';
import day from './cover-day.webp';
import night from './cover-night.webp';

export default function WorkspaceProfile({ project, agentId, readOnly }: { project: Project; agentId?: string; readOnly: boolean }) {
  const { t } = useTranslation('settings');
  const { patchProject, refreshConfig } = useConfig();
  const toast = useToast();
  const anchor = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const name = project.displayName || project.name;
  const [draft, setDraft] = useState<{ name: string; icon?: string; initialName: string; initialIcon?: string }>();
  const [saving, setSaving] = useState(false);
  const close = () => { if (!saving) setDraft(undefined); };
  useCloseLayer(() => { if (!draft) return false; close(); return true; }, draft ? 260 : -1);
  const save = async () => {
    if (!draft || saving || readOnly) return;
    const trimmed = draft.name.trim();
    if (!trimmed) return;
    const rename = trimmed !== draft.initialName;
    const icon = draft.icon !== draft.initialIcon ? { icon: draft.icon } : {};
    if (!rename && draft.icon === draft.initialIcon) return close();
    const updates = { ...(rename && { displayName: trimmed }), ...icon };
    setSaving(true);
    try {
      if (agentId) {
        await patchAgentProjectConfig(agentId, { ...(rename && { name: trimmed }), ...icon }, project.id, updates);
      } else {
        await patchProject(project.id, updates);
      }
      await refreshConfig();
      setDraft(undefined);
    } catch {
      toast.error(t('agentSettings.common.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="shrink-0">
      <div className="h-24 [@media(max-height:760px)]:h-18">
        <img src={day} alt="" className="h-full w-full object-cover dark:hidden" />
        <img src={night} alt="" className="hidden h-full w-full object-cover dark:block" />
      </div>
      <button type="button" ref={anchor} disabled={readOnly} aria-expanded={!!draft}
        aria-label={readOnly ? name : t('agentSettings.panel.editProfile', { name })}
        onClick={() => draft ? close() : setDraft({ name, icon: project.icon, initialName: name, initialIcon: project.icon })}
        className="group flex w-full items-center gap-2 px-4 pb-4 text-left text-[var(--ink)]">
        <span className="-mt-5 grid size-12 shrink-0 place-items-center rounded-2xl bg-[var(--paper-elevated)] shadow-sm ring-3 ring-[var(--paper)]">
          <WorkspaceIcon icon={project.icon || DEFAULT_WORKSPACE_ICON} size={36} />
        </span>
        <span className="mt-1 line-clamp-2 min-w-0 flex-1 text-base font-semibold leading-snug [overflow-wrap:anywhere]" title={name}>{name}</span>
        {!readOnly && <EditIcon className="mt-1 size-4 shrink-0 text-[var(--ink-muted)] group-hover:text-[var(--accent)]" />}
      </button>
      <Popover open={!!draft} anchorRef={anchor} placement="right-start" onClose={close}
        onPositioned={() => input.current?.focus({ preventScroll: true })}
        className="w-[344px] max-w-[calc(100vw-16px)] rounded-xl p-4">
        {draft && <form onSubmit={event => { event.preventDefault(); void save(); }}>
          <fieldset disabled={saving} className="min-w-0 space-y-3 text-sm text-[var(--ink)]">
            <label className="block">{t('agentSettings.basics.name')}
              <input ref={input} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })}
                className="mt-1 block w-full rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2" />
            </label>
            <div className="max-h-[min(13.5rem,42dvh)] overflow-y-auto overscroll-contain p-1">
              <WorkspaceIconGrid value={draft.icon} onSelect={icon => setDraft({ ...draft, icon: icon || undefined })} />
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" className="rounded-lg px-3 py-1.5 hover:bg-[var(--hover-bg)]" onClick={close}>{t('agentSettings.common.cancel')}</button>
              <button type="submit" disabled={!draft.name.trim()} className="rounded-lg bg-[var(--button-primary-bg)] px-3 py-1.5 text-[var(--button-primary-text)] disabled:opacity-50">{t('agentSettings.common.save')}</button>
            </div>
          </fieldset>
        </form>}
      </Popover>
    </div>
  );
}
