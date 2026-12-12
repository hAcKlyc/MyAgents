import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FolderOpenIcon, FolderIcon, PlusIcon, ChevronDownIcon } from '@/components/icons';
import { DropdownMenu } from '@/components/ui/DropdownMenu';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { useToast } from '@/components/Toast';
import { apiFetch, apiGetJson } from '@/api/apiFetch';
import type { Project } from '@/config/types';
import { useConfig } from '@/hooks/useConfig';
import { shortenPathForDisplay } from '@/utils/pathDetection';
import { pickLocalFolder } from '@/utils/pickLocalFolder';

type DirectoryAction = 'add' | 'promote' | 'remove';

export default function WorkspaceDirectories({ project, agentDir }: { project?: Project; agentDir: string }) {
  const { t } = useTranslation('settings');
  const { refreshConfig } = useConfig();
  const toast = useToast();
  const [expanded, setExpanded] = useState(false);
  const [menuPath, setMenuPath] = useState<string>();
  useCloseLayer(() => {
    if (!menuPath) return false;
    setMenuPath(undefined);
    return true;
  }, menuPath ? 260 : -1);
  const [busy, setBusy] = useState(false);
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const [savedAt, setSavedAt] = useState<number>();
  const related = project?.relatedWorkspacePaths ?? [];
  const primary = project?.path ?? agentDir;

  useEffect(() => {
    if (!expanded || !project?.relatedWorkspacePaths?.length) return;
    const controller = new AbortController();
    void apiGetJson<{ unavailable: string[] }>(`/api/workspace/directories?projectId=${encodeURIComponent(project.id)}`, { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setUnavailable(result.unavailable); })
      .catch(() => {});
    return () => controller.abort();
  }, [expanded, project?.id, project?.relatedWorkspacePaths]);

  useEffect(() => {
    if (savedAt === undefined) return;
    const timer = window.setTimeout(() => setSavedAt(undefined), 4000);
    return () => window.clearTimeout(timer);
  }, [savedAt]);

  async function update(action: DirectoryAction, selected?: string) {
    if (busy || !project) return;
    setBusy(true);
    try {
      const path = selected ?? await pickLocalFolder(t('agentSettings.basics.directories.add'));
      if (!path) return;
      const response = await apiFetch('/api/workspace/directories', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: project.id, action, path }),
      });
      const result = await response.json() as { success?: boolean; changed?: boolean; project?: Project; code?: string; error?: string };
      if (!response.ok || !result.success || !result.project) {
        toast.error(result.code === 'primary-conflict'
          ? t('agentSettings.basics.directories.primaryConflict')
          : result.error ?? t('agentSettings.general.operationFailed'));
        return;
      }
      if (!result.changed) return;
      if (!result.project.relatedWorkspacePaths?.length) setExpanded(false);
      await refreshConfig();
      setSavedAt(Date.now());
    } catch {
      toast.error(t('agentSettings.general.operationFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-1 text-sm text-[var(--ink-muted)]">
      <button type="button" disabled={busy} aria-expanded={expanded} onClick={() => setExpanded(value => !value)}
        className="flex min-h-9 w-full items-center gap-2 rounded-lg px-1.5 text-left hover:bg-[var(--hover-bg)]">
        <FolderOpenIcon className="size-4 shrink-0" />
        <span className="shrink-0">{t('agentSettings.basics.directories.primary')}</span>
        <span dir="rtl" className="min-w-0 flex-1 truncate text-left font-medium text-[var(--ink)]" title={primary}><bdi>{shortenPathForDisplay(primary)}</bdi></span>
        <span className="shrink-0 text-xs">{related.length
          ? t('agentSettings.basics.directories.expand', { count: related.length })
          : t('agentSettings.basics.directories.manage')}</span>
        <ChevronDownIcon className={`size-3.5 shrink-0 ${expanded ? 'rotate-180' : ''}`} />
      </button>
      {expanded && <div className="mt-1 rounded-xl border border-[var(--line)] p-1">
        {related.map(path => (
          <div key={path} className="group flex min-w-0 items-center gap-2 rounded-lg px-3 py-1 hover:bg-[var(--paper-inset)]">
            <FolderIcon className="h-4 w-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate" title={path}>{shortenPathForDisplay(path)}</span>
            {unavailable.includes(path) && <span className="shrink-0 text-xs text-[var(--ink-muted)]">
              {t('agentSettings.basics.unavailable')}
            </span>}
            <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
              <DropdownMenu disabled={busy} open={menuPath === path}
                onOpenChange={open => setMenuPath(open ? path : undefined)}
                title={t('agentSettings.basics.directories.actions', { path })} sections={[
                { items: [{ label: t('agentSettings.basics.directories.promote'), disabled: unavailable.includes(path), onClick: () => void update('promote', path) }] },
                { items: [{ label: t('agentSettings.basics.directories.remove'), danger: true, onClick: () => void update('remove', path) }] },
              ]} />
            </div>
          </div>
        ))}
        <button type="button" disabled={busy} onClick={() => void update('add')}
          className="flex items-center gap-1 rounded-md px-3 py-1.5 text-[var(--ink)] hover:bg-[var(--paper-inset)] disabled:opacity-50">
          <PlusIcon className="size-4" />{t('agentSettings.basics.directories.add')}
        </button>
      </div>}
      <div role="status" className="px-3 text-xs text-[var(--ink-muted)]">
        {savedAt !== undefined && t('agentSettings.basics.directories.saved')}
      </div>
    </div>
  );
}
