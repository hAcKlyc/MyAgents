import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import type { Root, Element, ElementContent } from 'hast';
import { markdownComponents } from '@/components/Markdown';
import { MessageIcon, ChevronLeftIcon, ChevronRightIcon, QuoteIcon, CopyIcon, LoaderIcon } from '@/components/icons';
import { copyPlainText } from '@/utils/clipboard';
import { getSessionDisplayText } from '@/utils/taskCenterUtils';
import type { SessionMetadata } from '@/api/sessionClient';
import type { SessionSearchHit } from '@/api/searchClient';
import type { HistoryWindow, HistoryRow, SessionQuote } from '../../../shared/sessionQuotes';
import { readWindow, type HistoryPicker } from './history';
import Tip from '@/components/Tip';
import { useToast } from '@/components/Toast';

function markText(words: string[]) {
  const pattern = words.length
    ? new RegExp('(' + words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')', 'giu')
    : null;
  return () => (tree: Root) => {
    if (!pattern) return;
    const visit = (node: Element | Root) => {
      const children: ElementContent[] = [];
      for (const child of node.children) {
        if (child.type === 'element') {
          visit(child);
          children.push(child);
        } else if (child.type === 'text') {
          child.value.split(pattern).forEach((value, i) => {
            if (value)
              children.push(
                i % 2
                  ? { type: 'element', tagName: 'mark', properties: {}, children: [{ type: 'text', value }] }
                  : { type: 'text', value },
              );
          });
        }
      }
      node.children = children;
    };
    visit(tree);
  };
}

// Preserve Chat typography without mounting tools, external media, Mermaid or editor actions.
export const HistoryText = memo(function HistoryText({ row, terms }: { row: HistoryRow; terms?: string[] }) {
  return (
    <div className="markdown-content min-w-0 max-w-full break-words" data-history-text={row.id}>
      <ReactMarkdown
        remarkPlugins={row.role === 'user' ? [remarkGfm, remarkBreaks] : [remarkGfm]}
        rehypePlugins={terms?.length ? [markText(terms)] : []}
        components={{
          ...markdownComponents,
          img: ({ alt }) => <span>{alt}</span>,
          a: ({ children, href }) => (
            <span className="underline" title={href}>
              {children}
            </span>
          ),
          pre: ({ children }) => (
            <pre className="overflow-x-auto rounded-lg bg-[var(--paper-inset)] p-3">{children}</pre>
          ),
          code: ({ children }) => <code>{children}</code>,
        }}
      >
        {row.text}
      </ReactMarkdown>
    </div>
  );
});

interface Props {
  session: SessionMetadata;
  workspace?: string;
  hit?: SessionSearchHit;
  position: number;
  expectedMessageId?: string;
  delay: number;
  picker?: HistoryPicker;
  onBack: () => void;
  onRefresh: () => void;
  onMissing: () => void;
  onNavigate: (n: number) => void;
  onOpen: (ordinary?: boolean) => void;
  onQuote: (quote: SessionQuote) => void;
  resolveHit: (id: string, n: number) => Promise<SessionSearchHit | undefined>;
  onResolved: (hit: SessionSearchHit) => void;
}
export function NoHistorySelection() {
  const { t } = useTranslation('app');
  return (
    <div className="history-placeholder">
      <MessageIcon className="size-8" />
      {t('historyOverlay.preview')}
    </div>
  );
}

export default function HistoryPreview(props: Props) {
  const { session, hit, position, delay, workspace, picker, onOpen, onQuote } = props;
  const { t, i18n } = useTranslation('app');
  const toast = useToast();
  const [page, setPage] = useState<HistoryWindow>();
  const [error, setError] = useState<'changed' | 'readFailed'>();
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const [selection, setSelection] = useState<{ row: HistoryRow; text: string }>();
  const body = useRef<HTMLDivElement>(null);
  const placed = useRef(false);
  const scrolled = useRef(false);
  const offset = useRef<{ node: HTMLElement; top: number } | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const title = getSessionDisplayText(session);
  const anchor = hit?.messageId;
  const sessionId = session.id;
  const resolved = useRef<SessionSearchHit | undefined>(undefined);
  const current = resolved.current ?? hit;
  const active = page?.rows.find((r) => r.id === current?.messageId);
  const count = current?.occurrenceCount ?? 0;
  const target = current?.messageId ?? page?.anchor;
  const row = active ?? page?.rows.find((r) => r.id === target);
  const time = row?.timestamp || session.lastActiveAt;
  const day =
    time && Number.isFinite(Date.parse(time)) ? new Date(time).toLocaleDateString(i18n.language) : undefined;
  const turn = row?.turn?.number;
  const alive = useRef(false);
  const version = useRef<string | undefined>(undefined);
  function fail(reason: unknown) {
    if (String(reason).includes('SESSION_NOT_FOUND')) latest.current.onMissing();
    else setError(/CHANGED|expired/.test(String(reason)) ? 'changed' : 'readFailed');
  }
  useEffect(() => {
    alive.current = true;
    let cancelled = false;
    let settled = false;
    const load = async () => {
      try {
        const match = anchor ? await latest.current.resolveHit(sessionId, position) : undefined;
        if (cancelled) return;
        if (anchor && (!match || (!position && anchor !== match.messageId))) throw Error('SESSION_HISTORY_CHANGED');
        if (latest.current.expectedMessageId && match?.messageId !== latest.current.expectedMessageId)
          throw Error('SESSION_HISTORY_CHANGED');
        const evidence = match?.evidence?.[0];
        const data = await readWindow({
          sessionId,
          around: match?.messageId ?? undefined,
          focus: evidence?.terms[0],
          evidence: match?.evidence?.map(({ messageId, fingerprint }) => ({ messageId, fingerprint })),
        });
        if (cancelled) {
          void readWindow({ sessionId, version: data.version, release: true }).catch(() => {});
          return;
        }
        version.current = data.version;
        if (
          data.sessionId !== sessionId ||
          (evidence && data.rows.find((r) => r.id === evidence.messageId)?.fingerprint !== evidence.fingerprint)
        )
          throw Error('SESSION_HISTORY_CHANGED');
        resolved.current = match;
        if (match) latest.current.onResolved(match);
        setPage(data);
      } catch (e) {
        if (!cancelled) fail(e);
      } finally {
        settled = true;
      }
    };
    const timer = setTimeout(() => void load(), delay);
    const indicator = setTimeout(() => {
      if (!cancelled && !settled) setLoading(true);
    }, 200);
    return () => {
      cancelled = true;
      alive.current = false;
      clearTimeout(timer);
      clearTimeout(indicator);
      if (version.current) void readWindow({ sessionId, version: version.current, release: true }).catch(() => {});
    };
  }, [sessionId, anchor, position, retry, delay]);
  useLayoutEffect(() => {
    const root = body.current;
    if (!root || !page) return;
    if (offset.current !== null) {
      const { node, top } = offset.current;
      if (node.isConnected) root.scrollTop += node.getBoundingClientRect().top - top;
      offset.current = null;
      return;
    }
    if (placed.current || scrolled.current) return;
    placed.current = true;
    const node = Array.from(root.querySelectorAll<HTMLElement>('[data-history-text]')).find(
      (el) => el.dataset.historyText === target,
    );
    if (!node) return;
    const bounds = root.getBoundingClientRect();
    const focus = (current?.messageId ? node.querySelector('mark') : null) ?? node;
    const box = focus.getBoundingClientRect();
    const top = box.top - bounds.top + root.scrollTop;
    root.scrollTop = current?.messageId
      ? Math.max(0, top - (root.clientHeight - Math.min(box.height, 32)) / 2)
      : Math.min(root.scrollHeight - root.clientHeight, Math.max(0, top - 32));
  }, [page, target, current]);
  const fetching = useRef(false);
  async function more(before: boolean) {
    const cursor = before ? page?.previous : page?.next;
    if (!page || !cursor || fetching.current) return;
    fetching.current = true;
    try {
      const next = await readWindow({
        sessionId,
        version: page.version,
        ...(before ? { beforeCursor: cursor } : { afterCursor: cursor }),
      });
      if (!alive.current || next.version !== page.version) return;
      const rows = before ? [...next.rows, ...page.rows] : [...page.rows, ...next.rows];
      const combined = {
        ...page,
        rows,
        previous: before ? next.previous : page.previous,
        next: before ? page.next : next.next,
      };
      const root = body.current;
      if (root) {
        const nodes = Array.from(root.querySelectorAll<HTMLElement>('[data-history-text]'));
        const top = root.getBoundingClientRect().top;
        const anchor = nodes.find((node) => node.getBoundingClientRect().bottom > top);
        if (anchor) offset.current = { node: anchor, top: anchor.getBoundingClientRect().top };
      }
      if (rows.length > 96) {
        if (before) {
          const firstRemoved = rows.splice(96)[0];
          combined.next = { id: firstRemoved.id, offset: firstRemoved.start };
        } else {
          const removed = rows.splice(0, rows.length - 96);
          const prev = removed.at(-1)!;
          combined.previous = { id: prev.id, offset: prev.start + prev.text.length };
        }
      }
      setPage(combined);
    } catch (e) {
      if (alive.current) fail(e);
    } finally {
      fetching.current = false;
    }
  }
  const capture = () => {
    if (!picker || !page) return;
    const sel = window.getSelection();
    const text = sel?.toString();
    const el = sel?.anchorNode?.parentElement?.closest<HTMLElement>('[data-history-text]');
    const quoteRow = page.rows.find((r) => r.id === el?.dataset.historyText && text && r.text.includes(text));
    setSelection(
      quoteRow &&
        !quoteRow.unanchored &&
        !quoteRow.collaboration &&
        text?.trim() &&
        el &&
        sel?.focusNode &&
        el.contains(sel.focusNode)
        ? { row: quoteRow, text }
        : undefined,
    );
  };
  const quote = (m: HistoryRow, scope: 'selection' | 'message' | 'turn', text?: string) => {
    if (m.unanchored || m.collaboration) return;
    const base = {
      sessionId,
      title: title.slice(0, 320),
      messageId: m.id,
      role: m.role,
      excerpt:
        scope === 'selection' && text
          ? text.slice(0, 140)
          : m.text
              .trim()
              .split(/\n|(?<=[。！？])/u)[0]
              .slice(0, 140),
      fingerprint: m.fingerprint,
    };
    if (scope === 'selection' && text) onQuote({ ...base, kind: 'selection', quote: text });
    else if (scope === 'turn' && m.turn)
      onQuote({
        ...base,
        kind: 'turn',
        turnId: m.turn.id,
        firstMessageId: m.turn.first,
        lastMessageId: m.turn.last,
        turnNumber: m.turn.number,
        fingerprint: m.turn.fingerprint,
      });
    else onQuote({ ...base, kind: 'message' });
  };
  const navigable = !!page && !error;
  return (
    <section className="history-preview">
      <div className="history-preview-head">
        <button type="button" className="history-back" aria-label={t('historyOverlay.back')} onClick={props.onBack}>
          <ChevronLeftIcon className="size-5" />
        </button>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-base font-medium">{title}</h2>
          <div className="truncate text-xs text-[var(--ink-muted)]">
            {[
              workspace,
              session.source && session.source !== 'desktop' ? session.source : null,
              day,
              turn ? t('historyOverlay.turn', { count: turn }) : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </div>
        </div>
        {navigable && count > 1 && (
          <div className="flex items-center gap-1 text-xs">
            <button
              aria-label={t('historyOverlay.prev')}
              data-history-prev
              disabled={position === 0}
              onClick={() => props.onNavigate(position - 1)}
            >
              <ChevronLeftIcon className="size-4" />
            </button>
            <span role="status">
              {position + 1} / {count}
            </span>
            <button
              aria-label={t('historyOverlay.next')}
              data-history-next
              disabled={position >= count - 1}
              onClick={() => props.onNavigate(position + 1)}
            >
              <ChevronRightIcon className="size-4" />
            </button>
          </div>
        )}
      </div>
      {error ? (
        <div role="alert" className="history-placeholder">
          {t('historyOverlay.' + error)}
          <button
            onClick={() => {
              if (error === 'changed') props.onRefresh();
              else {
                setError(undefined);
                setRetry((n) => n + 1);
              }
            }}
          >
            {t(error === 'changed' ? 'historyOverlay.refresh' : 'historyOverlay.retry')}
          </button>
        </div>
      ) : !page ? (
        <div className="history-placeholder" aria-busy="true">
          {loading && <LoaderIcon className="size-5 animate-spin" />}
        </div>
      ) : !page.rows.length ? (
        <div className="history-placeholder">{t('historyOverlay.emptyText')}</div>
      ) : (
        <div
          className="history-reader"
          tabIndex={0}
          ref={body}
          onMouseUp={capture}
          onKeyUp={capture}
          onWheel={() => {
            scrolled.current = true;
          }}
          onKeyDown={() => {
            scrolled.current = true;
          }}
          onPointerDown={() => {
            scrolled.current = true;
          }}
          onTouchStart={() => {
            scrolled.current = true;
          }}
          onScroll={(e) => {
            const root = e.currentTarget;
            if (!scrolled.current) return;
            if (root.scrollTop < 70 && page.previous) void more(true);
            else if (root.scrollHeight - root.clientHeight - root.scrollTop < 70 && page.next) void more(false);
          }}
        >
          <div className="history-column">
            {page.previous && (
              <button className="history-page" onClick={() => void more(true)}>
                {t('historyOverlay.previousPage')}
              </button>
            )}
            {page.rows.map((m) => {
              const mine = m.role === 'user' && !m.collaboration;
              const evidence = current?.evidence?.find(
                (item) => item.messageId === m.id && item.fingerprint === m.fingerprint,
              );
              return (
                <div className={`history-message group ${mine ? 'mine' : ''}`} key={m.id + ':' + m.start}>
                  {m.collaboration && <small>{t('historyOverlay.collaboration')}</small>}
                  <HistoryText row={m} terms={evidence?.terms} />
                  {m.state && <small>{t('historyOverlay.' + m.state)}</small>}
                  <div className="history-message-actions">
                    <Tip label={t('historyOverlay.copy')} position="bottom">
                      <button
                        className="compact-action"
                        aria-label={t('historyOverlay.copy')}
                        onClick={() => {
                          void copyPlainText(m.text).catch(() => toast.error(t('historyOverlay.readFailed')));
                        }}
                      >
                        <CopyIcon className="size-4" />
                      </button>
                    </Tip>
                    {picker && !m.unanchored && !m.collaboration && (
                      <Tip label={t('historyOverlay.quoteMessage')} position="bottom">
                        <button
                          className="compact-action"
                          aria-label={t('historyOverlay.quoteMessage')}
                          onClick={() => quote(m, 'message')}
                        >
                          <QuoteIcon className="size-4" />
                        </button>
                      </Tip>
                    )}
                  </div>
                </div>
              );
            })}
            {page.next && (
              <button className="history-page" onClick={() => void more(false)}>
                {t('historyOverlay.nextPage')}
              </button>
            )}
          </div>
        </div>
      )}
      <footer className="history-preview-foot">
        {picker && navigable && (
          <>
            {picker.shared && <span className="text-xs text-[var(--ink-muted)]">{t('historyOverlay.shared')}</span>}
            <button
              className="action-button"
              onClick={() => onQuote({ kind: 'session', sessionId, title: title.slice(0, 320) })}
            >
              {t('historyOverlay.quoteSession')}
            </button>
            {(selection || active?.turn) && (
              <button
                className="action-button"
                data-history-quote
                onMouseDown={(e) => e.preventDefault()}
                onClick={() =>
                  selection ? quote(selection.row, 'selection', selection.text) : active && quote(active, 'turn')
                }
              >
                {t(selection ? 'historyOverlay.quoteText' : 'historyOverlay.quoteTurn')}
              </button>
            )}
          </>
        )}
        <button
          className="history-primary"
          disabled={!!anchor && !error && !navigable}
          onClick={() => onOpen(!!error)}
        >
          {t('historyOverlay.open')}
        </button>
      </footer>
    </section>
  );
}
