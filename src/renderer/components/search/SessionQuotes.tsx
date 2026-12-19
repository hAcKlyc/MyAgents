import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import OverlayBackdrop from '@/components/OverlayBackdrop';
import { CloseIcon, QuoteIcon, LoaderIcon } from '@/components/icons';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { quoteIdentity, type HistoryWindow, type SessionQuote } from '../../../shared/sessionQuotes';
import { quoteSubtitle, readWindow } from './history';

export function DraftQuotes({
  items,
  images,
  onRemove,
}: {
  items: SessionQuote[];
  images: boolean;
  onRemove: (item: SessionQuote) => void;
}) {
  const { t } = useTranslation('app');
  const area = useRef<HTMLDivElement>(null);
  const length = useRef(0);
  useEffect(() => {
    if (area.current && items.length > length.current) area.current.scrollTop = area.current.scrollHeight;
    length.current = items.length;
  }, [items.length]);
  if (!items.length) return null;
  return (
    <div
      ref={area}
      role="list"
      className={`overflow-y-auto overscroll-contain bg-[var(--paper-inset)] px-4 text-sm ${images ? 'max-h-[min(72px,15vh)]' : 'max-h-[min(108px,22vh)]'}`}
    >
      {items.map((item) => (
        <div
          role="listitem"
          key={quoteIdentity(item)}
          className="flex h-9 cursor-default items-center gap-2 text-[var(--ink-muted)]"
        >
          <QuoteIcon className="size-4 shrink-0" />
          <span className="max-w-[45%] shrink-0 truncate font-medium text-[var(--ink)]">{item.title}</span>
          <span className="min-w-0 max-w-[20em] truncate">
            {quoteSubtitle(
              item,
              t('historyOverlay.whole'),
              t('historyOverlay.turn', { count: item.kind === 'turn' ? item.turnNumber : 0 }),
            )}
          </span>
          <button
            className="ml-auto grid size-7 shrink-0 place-items-center rounded-md hover:bg-[var(--hover-bg)]"
            type="button"
            aria-label={t('historyOverlay.removeQuote', { title: item.title })}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onRemove(item)}
          >
            <CloseIcon className="size-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
}

// A window cursor may point outside the quoted message or turn.
function canPage(item: SessionQuote, page: HistoryWindow, direction: 'previous' | 'next') {
  if (!page[direction] || item.kind === 'selection') return false;
  if (item.kind === 'session') return true;
  const previous = direction === 'previous';
  const edge = previous ? page.rows[0] : page.rows.at(-1);
  if (!edge || (item.kind === 'turn' ? edge.turn?.id !== item.turnId : edge.id !== item.messageId)) return false;
  return previous
    ? edge.start > 0 || (item.kind === 'turn' && edge.id !== item.firstMessageId)
    : edge.start + edge.text.length < edge.length || (item.kind === 'turn' && edge.id !== item.lastMessageId);
}

function QuoteDetails({ item, onClose }: { item: SessionQuote; onClose: () => void }) {
  const { t } = useTranslation('app');
  const [page, setPage] = useState<HistoryWindow>();
  const [failed, setFailed] = useState(false);
  const [request, setRequest] = useState<{ direction: 'previous' | 'next' }>();
  const current = useRef<HistoryWindow | undefined>(undefined);
  useCloseLayer(() => {
    onClose();
    return true;
  }, 300);
  useEffect(() => {
    let disposed = false;
    const sessionId = item.sessionId;
    const old = current.current;
    const direction = request?.direction;
    const cursor = direction && old?.[direction];
    const input = cursor
      ? { version: old?.version, ...(direction === 'previous' ? { beforeCursor: cursor } : { afterCursor: cursor }) }
      : {
          around: item.kind === 'session' ? undefined : item.messageId,
          focus: item.kind === 'selection' ? item.quote.slice(0, 4096) : undefined,
        };
    void readWindow({ sessionId, ...input })
      .then((data) => {
        if (disposed) {
          void readWindow({ sessionId, version: data.version, release: true }).catch(() => {});
          return;
        }
        const row = item.kind === 'session' ? null : data.rows.find((r) => r.id === item.messageId);
        if (
          !cursor &&
          item.kind !== 'session' &&
          item.fingerprint !== (item.kind === 'turn' ? row?.turn?.fingerprint : row?.fingerprint)
        ) {
          void readWindow({ sessionId, version: data.version, release: true }).catch(() => {});
          throw Error();
        }
        current.current = data;
        setPage(data);
      })
      .catch(() => {
        if (!disposed) setFailed(true);
      });
    return () => {
      disposed = true;
    };
  }, [item, request]);
  useEffect(
    () => () => {
      if (current.current)
        void readWindow({ sessionId: item.sessionId, version: current.current.version, release: true }).catch(
          () => {},
        );
    },
    [item],
  );
  const directions = page && !failed
    ? (['previous', 'next'] as const).filter((direction) => canPage(item, page, direction))
    : [];
  return (
    <OverlayBackdrop portal onClose={onClose} className="z-[300]">
      <section
        role="dialog"
        aria-modal="true"
        aria-label={item.title}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            onClose();
          }
        }}
        className="flex max-h-[75vh] w-[min(600px,90vw)] flex-col rounded-2xl bg-[var(--paper-elevated)] p-5 shadow-lg"
      >
        <header className="mb-4 flex items-center justify-between gap-2">
          <h3 className="truncate font-medium">{item.title}</h3>
          <button type="button" autoFocus onClick={onClose} aria-label={t('common:actions.close')}>
            <CloseIcon className="size-4" />
          </button>
        </header>
        <div className="space-y-4 overflow-y-auto text-sm">
          {failed ? (
            t('historyOverlay.unavailable')
          ) : !page ? (
            <LoaderIcon className="size-4 animate-spin" />
          ) : item.kind === 'selection' ? (
            <p className="whitespace-pre-wrap break-words">{item.quote}</p>
          ) : (
            page.rows
              .filter(
                (r) =>
                  item.kind === 'session' ||
                  (item.kind === 'turn' ? item.turnId === r.turn?.id : item.messageId === r.id),
              )
              .map((r) => (
                <p className="whitespace-pre-wrap break-words" key={r.id}>
                  {r.text}
                </p>
              ))
          )}
        </div>
        {directions.length > 0 && (
          <div className="mt-4 flex text-xs">
            {directions.map((d) => (
              <button
                key={d}
                type="button"
                className={d === 'next' ? 'ml-auto' : undefined}
                onClick={() => {
                  setPage(undefined);
                  setRequest({ direction: d });
                }}
              >
                {t(d === 'next' ? 'historyOverlay.nextPage' : 'historyOverlay.previousPage')}
              </button>
            ))}
          </div>
        )}
      </section>
    </OverlayBackdrop>
  );
}
export function SentQuotes({ items }: { items: SessionQuote[] }) {
  const [detail, setDetail] = useState<SessionQuote>();
  const { t } = useTranslation('app');
  return (
    <div className="my-1 flex flex-col gap-1.5">
      {items.map((item) => (
        <button
          type="button"
          key={quoteIdentity(item)}
          onClick={() => setDetail(item)}
          className="flex w-[min(316px,55vw)] max-w-full items-center gap-2 rounded-lg bg-[var(--paper-elevated)] px-3 py-2 text-left"
        >
          <QuoteIcon className="size-4 shrink-0 text-[var(--ink-muted)]" />
          <span className="min-w-0">
            <span className="block truncate text-sm font-medium">{item.title}</span>
            <span className="block truncate text-xs text-[var(--ink-muted)]">
              {quoteSubtitle(
                item,
                t('historyOverlay.whole'),
                t('historyOverlay.turn', { count: item.kind === 'turn' ? item.turnNumber : 0 }),
              )}
            </span>
          </span>
        </button>
      ))}
      {detail && <QuoteDetails item={detail} onClose={() => setDetail(undefined)} />}
    </div>
  );
}
