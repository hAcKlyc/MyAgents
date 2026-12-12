import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDownIcon, ChevronRightIcon, EditIcon, HelperIcon, MoreIcon, TrashIcon } from '@/components/icons';
import { workerAvatarSrc } from '@/assets/worker-avatars';
import type { Provider } from '@/config/types';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { useConfig } from '@/hooks/useConfig';
import { useTabActive } from '@/context/TabContext';
import { saveWorkspaceWorker } from '@/config/services/agentConfigService';
import { ensureWorkspaceSessions, getSnapshot, getWorkerActivitySnapshot, registerPassiveWorkspaceSessionDemand,
  registerWorkerActivityDemand, sortSessionsByLastActive, subscribePassive, subscribeWorkerActivity } from '@/hooks/taskCenterStore';
import { formatPastRelativeTime } from '@/i18n/format';
import { type WorkerAgentConfig, orderWorkerAgents } from '../../shared/workerAgents';
import type { SessionMetadata } from '@/api/sessionClient';
import ConfirmDialog from './ConfirmDialog';
import ContextMenu from './ContextMenu';
import TabActivityIndicator from './TabActivityIndicator';
import WorkerAgentModal from './WorkerAgentModal';
import { Popover } from './ui/Popover';
import { sessionRuntimePresentation } from './runtimePresentation';
import { useToast } from './Toast';

const EMPTY_WORKERS: readonly WorkerAgentConfig[] = [];
const RECENT_TASK_LIMIT = 5;

export default function WorkspaceWorkersPanel({ agentId, projectId, agentDir, workers = EMPTY_WORKERS,
  expanded, bodyMaxHeight, onToggle, onOpenSession }: {
  agentId: string;
  projectId: string;
  agentDir: string;
  workers?: readonly WorkerAgentConfig[];
  expanded: boolean;
  bodyMaxHeight?: number;
  onToggle: () => void;
  onOpenSession?: (sessionId: string, projectId: string) => Promise<boolean>;
}) {
  const { t } = useTranslation('settings');
  const { refreshConfig, providers } = useConfig();
  const active = useTabActive();
  const toast = useToast();
  const [selectedId, setSelectedId] = useState<string>();
  const [dialog, setDialog] = useState<{ worker?: WorkerAgentConfig }>();
  const [deleteTarget, setDeleteTarget] = useState<WorkerAgentConfig>();
  const [deleting, setDeleting] = useState(false);
  const [menu, setMenu] = useState<{ worker: WorkerAgentConfig; x: number; y: number }>();
  const { sessions: allSessions } = useSyncExternalStore(subscribePassive, getSnapshot);
  const running = useSyncExternalStore(subscribeWorkerActivity, getWorkerActivitySnapshot);
  const ordered = useMemo(() => orderWorkerAgents(workers), [workers]);
  const byWorker = useMemo(() => {
    const workerIds = new Set(workers.map(worker => worker.id));
    const groups = new Map<string, SessionMetadata[]>();
    for (const session of sortSessionsByLastActive(allSessions)) {
      const id = session.workerOrigin?.workerId;
      if (!id || session.projectId !== projectId || !workerIds.has(id)) continue;
      const group = groups.get(id) ?? [];
      group.push(session);
      groups.set(id, group);
    }
    return groups;
  }, [workers, projectId, allSessions]);
  const activityKey = [...byWorker.values()].flatMap(sessions => sessions.map(session => session.id)).join(',');
  useEffect(() => active && expanded && workers.length > 0
    ? registerPassiveWorkspaceSessionDemand(agentDir) : undefined, [active, expanded, workers.length, agentDir]);
  useEffect(() => active && expanded && activityKey
    ? registerWorkerActivityDemand(activityKey.split(',')) : undefined, [active, expanded, activityKey]);
  const edit = (worker: WorkerAgentConfig) => { setSelectedId(undefined); setDialog({ worker }); };
  function openMenu(event: MouseEvent, worker: WorkerAgentConfig, fromButton = false) {
    event.preventDefault();
    const anchor = event.currentTarget.getBoundingClientRect();
    setMenu({ worker, x: fromButton ? anchor.left : event.clientX, y: fromButton ? anchor.bottom : event.clientY });
  }

  async function deleteWorker() {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await saveWorkspaceWorker(projectId, agentId, deleteTarget.id, null);
      await refreshConfig();
      setDeleteTarget(undefined);
    } catch {
      toast.error(t('workers.saveFailed'));
    } finally {
      setDeleting(false);
    }
  }

  async function openSession(session: SessionMetadata) {
    setSelectedId(undefined);
    const opened = await onOpenSession?.(session.id, projectId).catch(() => false);
    if (opened) return;
    ensureWorkspaceSessions([agentDir], true);
    toast.error(t('workers.sessionUnavailable'));
  }

  return (
    <section className="flex shrink-0 flex-col">
      <div className="flex w-full shrink-0 items-center px-3 py-2">
        <button type="button" aria-expanded={expanded} onClick={() => { setSelectedId(undefined); onToggle(); }}
          aria-label={workers.length ? t('workers.titleWithCount', { count: workers.length }) : undefined}
          className="flex min-w-0 flex-1 items-center gap-2 text-sm text-[var(--ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]">
          {expanded ? <ChevronDownIcon className="h-3 w-3 shrink-0" /> : <ChevronRightIcon className="h-3 w-3 shrink-0" />}
          <HelperIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          <span className="truncate font-medium">{t('workers.title')}</span>
          {workers.length > 0 && <span className="shrink-0 text-xs font-normal tabular-nums text-[var(--ink-muted)]">({workers.length})</span>}
        </button>
        <button type="button" onClick={() => setDialog({})}
          className="ml-2 shrink-0 rounded-md px-1.5 py-0.5 text-xs text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]">
          {t('workers.create')}
        </button>
      </div>
      {expanded && (ordered.length ? (
        <div data-workspace-bottom-body className="min-h-0 overflow-y-auto overscroll-contain px-3 pb-1.5" style={{ maxHeight: bodyMaxHeight }}>
          {ordered.map(worker => (
            <WorkerRow key={worker.id} worker={worker} provider={providers.find(provider => provider.id === worker.providerId)}
              sessions={byWorker.get(worker.id) ?? []} running={running} open={selectedId === worker.id}
              onToggle={() => setSelectedId(selectedId === worker.id ? undefined : worker.id)}
              onClose={() => setSelectedId(undefined)} onEdit={() => edit(worker)} onOpenSession={openSession}
              onMenu={openMenu} />
          ))}
        </div>
      ) : (
        <p className="pb-3 pl-13.5 pr-4 text-xs text-[var(--ink-muted)]">{t('workers.empty')}</p>
      ))}
      {dialog && <WorkerAgentModal projectId={projectId} agentId={agentId} workers={workers} worker={dialog.worker} onClose={() => setDialog(undefined)} />}
      {menu && <ContextMenu {...menu} onClose={() => setMenu(undefined)} items={[
        { label: t('workers.edit'), icon: <EditIcon className="h-3.5 w-3.5" />, onClick: () => edit(menu.worker) },
        { separator: true },
        { label: t('workers.delete'), icon: <TrashIcon className="h-3.5 w-3.5" />, danger: true,
          onClick: () => { setSelectedId(undefined); setDeleteTarget(menu.worker); } },
      ]} />}
      {deleteTarget && <ConfirmDialog title={t('workers.deleteTitle', { name: deleteTarget.name })} message={t('workers.deleteMessage')}
        confirmText={t('workers.delete')} confirmVariant="danger" disableEnterShortcut loading={deleting}
        onConfirm={() => void deleteWorker()} onCancel={() => { if (!deleting) setDeleteTarget(undefined); }} />}
    </section>
  );
}

function WorkerRow({ worker, provider, sessions, running, open, onToggle, onClose, onEdit, onOpenSession, onMenu }: {
  worker: WorkerAgentConfig;
  provider?: Provider;
  sessions: readonly SessionMetadata[];
  running: ReadonlySet<string>;
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  onEdit: () => void;
  onOpenSession: (session: SessionMetadata) => Promise<void>;
  onMenu: (event: MouseEvent, worker: WorkerAgentConfig, fromButton?: boolean) => void;
}) {
  const { t } = useTranslation('settings');
  const anchor = useRef<HTMLButtonElement>(null);
  useCloseLayer(() => { if (!open) return false; onClose(); anchor.current?.focus(); return true; }, 260);
  const avatarSrc = workerAvatarSrc(worker.id);
  const runtime = sessionRuntimePresentation(worker.runtime, worker.runtimeSource).name;
  const modelName = provider?.models.find(model => model.model === worker.model)?.modelName || worker.model;
  const model = modelName ?? t('agentSettings.basics.defaultModel');
  const details = [
    [t('agentSettings.basics.runtime'), runtime],
    [t('workers.provider'), provider?.name ?? worker.providerId],
    [t('agentSettings.basics.model'), model],
    [t('agentSettings.basics.reasoningEffort'), worker.reasoningEffort ?? t('agentSettings.basics.defaultValue')],
    [t('agentSettings.basics.permission'), t(`workers.permissionLabels.${worker.permissionMode}`, { defaultValue: worker.permissionMode })],
  ];
  return (
    <div className={`group/worker flex items-center rounded-lg ${open ? 'bg-[var(--paper-inset)]' : 'hover:bg-[var(--hover-bg)]'}`}
      onContextMenu={event => onMenu(event, worker)}>
      <button type="button" ref={anchor} onClick={onToggle} aria-expanded={open} title={worker.description}
        className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left">
        <img src={avatarSrc} alt="" width={32} height={32} draggable={false}
          className="size-8 shrink-0 rounded-lg bg-[var(--paper-inset)] object-cover" />
        <span className="min-w-0">
          <span className="flex items-center gap-1.5 text-sm font-medium text-[var(--ink)]">
            <span className="truncate">{worker.name}</span>
            <TabActivityIndicator isGenerating={sessions.some(session => running.has(session.id))} />
          </span>
          <span className="block truncate text-xs text-[var(--ink-muted)]">{[runtime, modelName ?? provider?.name ?? model].join(' · ')}</span>
        </span>
      </button>
      <button type="button" onClick={event => onMenu(event, worker, true)} aria-label={t('workers.more', { name: worker.name })}
        className="mr-1 rounded p-1 text-[var(--ink-muted)] opacity-0 hover:bg-[var(--paper-inset)] group-hover/worker:opacity-100 focus-visible:opacity-100">
        <MoreIcon className="h-4 w-4" />
      </button>
      <Popover open={open} onClose={onClose} anchorRef={anchor} placement="left-start" viewportPadding={12}
        className="w-96 max-w-[calc(100vw-24px)] text-sm">
        <div className="border-b border-[var(--line-subtle)] px-4 pb-4 pt-3.5">
          <div className="mb-3 flex items-center gap-3">
            <img src={avatarSrc} alt="" width={40} height={40} draggable={false}
              className="size-10 shrink-0 rounded-lg bg-[var(--paper-inset)] object-cover" />
            <div className="min-w-0 flex-1">
              <h3 className="truncate text-base font-semibold leading-tight text-[var(--ink)]" title={worker.name}>{worker.name}</h3>
              {worker.description && <p className="mt-0.5 break-words text-sm text-[var(--ink-muted)]">{worker.description}</p>}
            </div>
            <button type="button" onClick={onEdit} className="shrink-0 text-sm text-[var(--accent)] hover:underline">{t('workers.edit')}</button>
          </div>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 rounded-lg bg-[var(--paper-inset)] px-3 py-2.5">
            {details.filter(([, value]) => value).map(([key, value]) => (
              <div className="min-w-0" key={key}>
                <dt className="text-xs text-[var(--ink-muted)]">{key}</dt>
                <dd className="break-words text-sm text-[var(--ink)]">{value}</dd>
              </div>
            ))}
          </dl>
        </div>
        <div className="px-2.5 pb-2.5 pt-3">
          <h4 className="mb-1 px-1.5 text-sm font-semibold text-[var(--ink)]">{t('workers.recentTasks')}</h4>
          {sessions.length === 0 && <p className="px-1.5 py-1.5 text-xs text-[var(--ink-muted)]">{t('workers.noSessions')}</p>}
          <div className="max-h-[calc(var(--task-row-height)*4.2)] overflow-y-auto overscroll-contain [--task-row-height:2rem]">
            {sessions.slice(0, RECENT_TASK_LIMIT).map(session => (
              <button type="button" key={session.id} onClick={() => void onOpenSession(session)}
                className="flex h-[var(--task-row-height)] w-full items-baseline justify-between gap-3 rounded-md px-1.5 pt-0.5 text-left text-sm hover:bg-[var(--hover-bg)]">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate">{session.title}</span>
                  <TabActivityIndicator isGenerating={running.has(session.id)} />
                </span>
                <time dateTime={session.lastActiveAt} className="shrink-0 text-xs text-[var(--ink-muted)]">
                  {formatPastRelativeTime(Date.parse(session.lastActiveAt))}
                </time>
              </button>
            ))}
          </div>
        </div>
      </Popover>
    </div>
  );
}
