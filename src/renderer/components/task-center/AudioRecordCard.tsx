import { useId, useRef, useState } from 'react';
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  TasksIcon,
  MessageIcon,
  CheckIcon,
  MoreIcon,
  TrashIcon,
} from '@/components/icons';
import { useTranslation } from 'react-i18next';

import type {
  AudioRecordSummary,
  CaptureStatus,
  RecordSummary,
  RecordingSnapshot,
} from '@/../shared/types/record';
import type { RecordSearchHit } from '@/api/searchClient';
import { Popover } from '@/components/ui/Popover';
import { formatRecordDuration } from '@/utils/recordPlayback';
import { relativeTime } from '@/utils/taskCenterUtils';
import { isSupportedLocale } from '@/../shared/i18n';
import { RecordWorkspacePicker } from './RecordWorkspacePicker';

interface Props {
  record: RecordSummary;
  onOpen: (
    recordId: string,
    mediaMs?: number,
    activeRecording?: boolean,
  ) => void;
  onArchive: (recordId: string, archived: boolean) => void | Promise<void>;
  onDelete: (recordId: string) => void | Promise<void>;
  onDiscuss?: (record: RecordSummary, workspaceId: string) => void;
  onTagClick?: (tag: string) => void;
  selectMode?: boolean;
  selected?: boolean;
  onToggleSelect?: () => void;
  onEnterSelectMode?: () => void;
  searchHit?: RecordSearchHit;
  activeRecordingSnapshot?: RecordingSnapshot | null;
}

function recordingStatus(capture: CaptureStatus, audio: AudioRecordSummary) {
  switch (capture) {
    case 'recording':
      return 'recording';
    case 'paused':
      return 'paused';
    case 'preparing':
      return 'startingRecording';
    case 'stopping':
    case 'finalizing':
      return 'processing';
    case 'interrupted':
      return 'interrupted';
    case 'failed':
      return 'captureFailed';
  }
  if (audio.transcriptionStatus === 'failed') return 'transcriptionFailed';
  if (audio.diarizationStatus === 'failed') return 'speakersFailed';
  if (audio.diarizationStatus === 'running') return 'transcriptSpeakers';
  switch (audio.transcriptionStatus) {
    case 'ready':
      return 'transcribed';
    case 'unavailable':
    case 'not_started':
    case 'not_applicable':
      return 'notTranscribed';
    case 'queued':
      return 'transcriptQueued';
    default:
      return 'transcribing';
  }
}

function isCardControl(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('button, a, input, textarea, select, [role="menuitem"]') !==
      null
  );
}

export function AudioRecordCard({
  record,
  onOpen,
  onArchive,
  onDelete,
  onDiscuss,
  onTagClick,
  selectMode = false,
  selected = false,
  onToggleSelect,
  onEnterSelectMode,
  searchHit,
  activeRecordingSnapshot,
}: Props) {
  const { t, i18n } = useTranslation('task');
  const [showMenu, setShowMenu] = useState(false);
  const [showWorkspacePicker, setShowWorkspacePicker] = useState(false);
  const menuAnchorRef = useRef<HTMLButtonElement>(null);
  const discussAnchorRef = useRef<HTMLButtonElement>(null);
  const locale = isSupportedLocale(i18n.language) ? i18n.language : 'zh-CN';
  const metadataId = useId();
  const durationId = useId();
  const audio = record.audio;
  if (!audio) return null;
  const activeSnapshot =
    activeRecordingSnapshot?.recordId === record.id
      ? activeRecordingSnapshot
      : null;
  const capture = activeSnapshot?.captureStatus ?? audio.captureStatus;
  const active = [
    'preparing',
    'recording',
    'paused',
    'stopping',
    'finalizing',
  ].includes(capture);
  const duration = formatRecordDuration(
    activeSnapshot?.mediaDurationMs ?? audio.mediaDurationMs,
  );
  const status = recordingStatus(capture, audio);
  const needsAttention = [
    'interrupted',
    'captureFailed',
    'transcriptionFailed',
    'speakersFailed',
  ].includes(status);
  const tracks = activeSnapshot?.sources.length
    ? activeSnapshot.sources.map((source) => source.track)
    : audio.tracks;
  const sources =
    [
      tracks.includes('microphone') && t('records.microphone'),
      tracks.includes('system') && t('records.system'),
    ]
      .filter(Boolean)
      .join(' + ') || (tracks.includes('mixed') ? t('records.mixedTrack') : '');
  const title = record.title || t('records.untitled');
  const dateLabel = relativeTime(record.createdAt, locale);
  const openRecord = () =>
    onOpen(record.id, searchHit?.mediaMs ?? undefined, active);
  const handleCardClick = (event: React.MouseEvent<HTMLElement>) => {
    if (selectMode) {
      if (!active) onToggleSelect?.();
      return;
    }
    if (isCardControl(event.target)) return;
    openRecord();
  };
  const handleCardKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    if (selectMode) {
      if (!active) onToggleSelect?.();
      return;
    }
    openRecord();
  };
  return (
    <article
      role={selectMode ? 'checkbox' : 'button'}
      aria-label={title}
      aria-describedby={`${metadataId} ${durationId}`}
      aria-checked={selectMode ? selected : undefined}
      aria-disabled={selectMode && active ? true : undefined}
      tabIndex={selectMode && active ? undefined : 0}
      onClick={handleCardClick}
      onKeyDown={handleCardKeyDown}
      className={`record-audio group @container relative w-full min-w-0 max-w-full overflow-hidden rounded-[14px] p-4 outline-none transition-shadow focus-visible:ring-1 focus-visible:ring-[var(--accent-warm)] ${
        !selectMode || !active ? 'cursor-pointer' : ''
      } ${
        selected
          ? 'bg-[var(--accent-warm-subtle)] ring-1 ring-[var(--accent-warm)]'
          : 'bg-[var(--record-card-bg,var(--paper-elevated))] shadow-xs hover:shadow-sm'
      }`}
    >
      <div className="relative flex min-w-0 items-center gap-3 @max-[420px]:gap-2">
        <div className="min-w-0 flex-1">
          <div
            title={title}
            className="truncate text-sm font-medium text-[var(--ink)]"
          >
            {title}
          </div>
          <div
            id={metadataId}
            className="mt-1.5 flex min-w-0 items-center gap-2 text-xs text-[var(--ink-muted)]"
          >
            <span className="shrink-0">{dateLabel}</span>
            {sources && (
              <span className="flex min-w-0 items-center gap-2 @max-[520px]:hidden">
                <span aria-hidden="true">·</span>
                <span className="truncate">{sources}</span>
              </span>
            )}
            <span aria-hidden="true">·</span>
            <span
              className={`truncate ${needsAttention ? 'text-[var(--warning)]' : active ? 'text-[var(--accent-warm)]' : ''}`}
            >
              {t(`records.${status}`)}
            </span>
            {record.tags.length > 0 && (
              <span className="flex min-w-0 items-center gap-2 @max-[560px]:hidden">
                {record.tags.slice(0, 2).map((tag) =>
                  selectMode || !onTagClick ? (
                    <span key={tag} className="max-w-28 truncate">
                      #{tag}
                    </span>
                  ) : (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => onTagClick(tag)}
                      className="max-w-28 truncate text-[var(--ink-muted)] transition-colors hover:text-[var(--accent-warm)]"
                    >
                      #{tag}
                    </button>
                  ),
                )}
              </span>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-3 text-[var(--ink-muted)] @max-[420px]:gap-1.5">
          {!selectMode && !active && onDiscuss && (
            <button
              aria-label={t('thoughts.aiDiscuss')}
              ref={discussAnchorRef}
              type="button"
              onClick={() => setShowWorkspacePicker((value) => !value)}
              className="flex items-center gap-1 rounded-[var(--radius-md)] px-2 py-1 text-sm @max-[520px]:px-1 text-[var(--ink-muted)] opacity-0 transition-opacity hover:bg-[var(--paper-inset)] hover:text-[var(--accent-cool)] group-hover:opacity-100 group-focus-within:opacity-100"
            >
              <MessageIcon className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span className="@max-[520px]:hidden">
                {t('thoughts.aiDiscuss')}
              </span>
            </button>
          )}
          <span id={durationId} className="text-sm tabular-nums">
            {duration}
          </span>
          {selectMode ? (
            !active && (
              <span
                className={`flex size-5 items-center justify-center rounded-full border ${
                  selected
                    ? 'border-[var(--accent-warm)] bg-[var(--accent-warm)] text-[var(--on-accent)]'
                    : 'border-[var(--line-strong)]'
                }`}
              >
                {selected && <CheckIcon className="size-3" strokeWidth={3} />}
              </span>
            )
          ) : (
            <>
              <button
                ref={menuAnchorRef}
                type="button"
                onClick={() => setShowMenu((value) => !value)}
                disabled={active}
                title={t('thoughts.moreActions')}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--radius-md)] text-[var(--ink-muted)]/70 transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] disabled:opacity-40"
              >
                <MoreIcon className="h-4 w-4" strokeWidth={1.5} />
              </button>
              <Popover
                open={showMenu}
                onClose={() => setShowMenu(false)}
                anchorRef={menuAnchorRef}
                placement="bottom-end"
                className="record-menu min-w-[140px] py-1"
              >
                {onEnterSelectMode && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowMenu(false);
                      onEnterSelectMode();
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                  >
                    <TasksIcon className="h-3.5 w-3.5" strokeWidth={1.5} />
                    {t('thoughts.multiSelect')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setShowMenu(false);
                    void onArchive(record.id, !record.archived);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                >
                  {record.archived ? (
                    <ArchiveRestoreIcon
                      className="h-3.5 w-3.5"
                      strokeWidth={1.5}
                    />
                  ) : (
                    <ArchiveIcon className="h-3.5 w-3.5" strokeWidth={1.5} />
                  )}
                  {record.archived
                    ? t('thoughts.unarchive')
                    : t('thoughts.archive')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowMenu(false);
                    void onDelete(record.id);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-[var(--error)] hover:bg-[var(--error-bg)]"
                >
                  <TrashIcon className="h-3.5 w-3.5" strokeWidth={1.5} />
                  {t('common.delete')}
                </button>
              </Popover>
            </>
          )}
        </div>
      </div>

      {searchHit?.snippet && (
        <p className="relative mt-2 line-clamp-2 break-words text-left text-sm leading-5 text-[var(--ink-secondary)]">
          {searchHit.mediaMs != null && (
            <span className="mr-2 tabular-nums text-xs text-[var(--accent-warm)]">
              {formatRecordDuration(searchHit.mediaMs)}
            </span>
          )}
          {searchHit.snippet}
        </p>
      )}

      {onDiscuss && (
        <RecordWorkspacePicker
          open={showWorkspacePicker}
          onClose={() => setShowWorkspacePicker(false)}
          anchorRef={discussAnchorRef}
          tags={record.tags}
          onSelect={(workspaceId) => onDiscuss(record, workspaceId)}
        />
      )}
    </article>
  );
}

export default AudioRecordCard;
