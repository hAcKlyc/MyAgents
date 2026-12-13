import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ReplyIcon,
  LoaderIcon,
  UndoIcon,
  SendIcon,
  CloseIcon,
} from '@/components/icons';
import { useTranslation } from "react-i18next";

import {
  taskCreateUserComment,
  taskGetCommentContext,
  taskListComments,
  taskRetryComment,
} from "@/api/taskCenter";
import Markdown from "@/components/Markdown";
import { listenWithCleanup } from "@/utils/tauriListen";
import { CUSTOM_EVENTS } from "@/../shared/constants";
import type { Task } from "@/../shared/types/task";
import type {
  TaskComment,
  TaskCommentReplySummary,
} from "@/../shared/types/taskComment";
import { extractErrorMessage } from "./errors";

interface Props {
  task: Task;
  targetCommentId?: string | null;
  targetGeneration?: number | null;
  onTargetReady?: (found: boolean) => void;
  agentLabel?: string | null;
  availableSessions?: ReadonlySet<string>;
  onBeforeOpenSession?: () => void;
  children?: ReactNode;
}

const COMPOSER_MAX_HEIGHT_PX = 144;

function mergeReplyParents(
  current: TaskCommentReplySummary[],
  incoming: TaskCommentReplySummary[] | undefined,
): TaskCommentReplySummary[] {
  if (!incoming?.length) return current;
  const merged = new Map(
    current.map((summary) => [summary.commentId, summary]),
  );
  for (const summary of incoming) merged.set(summary.commentId, summary);
  return [...merged.values()];
}

export function TaskCommentTimeline({
  task,
  targetCommentId,
  targetGeneration,
  onTargetReady,
  agentLabel,
  availableSessions,
  onBeforeOpenSession,
  children,
}: Props) {
  const { t, i18n } = useTranslation("task");
  const [comments, setComments] = useState<TaskComment[]>([]);
  const [nextBefore, setNextBefore] = useState<string | undefined>();
  const [nextAfter, setNextAfter] = useState<string | undefined>();
  const [replyParents, setReplyParents] = useState<TaskCommentReplySummary[]>(
    [],
  );
  const [loading, setLoading] = useState(true);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [loadingNewer, setLoadingNewer] = useState(false);
  const [body, setBody] = useState("");
  const [replyTo, setReplyTo] = useState<TaskComment | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef(new Map<string, HTMLDivElement>());
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const isComposingRef = useRef(false);
  // A second notification may address the same comment in an already open drawer.
  const targetKey = targetCommentId ? `${targetGeneration ?? ""}:${targetCommentId}` : null;
  const [loadedTarget, setLoadedTarget] = useState<string | null>(null);
  const currentTarget = useRef(targetKey);
  useLayoutEffect(() => { currentTarget.current = targetKey; }, [targetKey]);
  const notifiedTargetRef = useRef<string | null>(null);
  const loadSequenceRef = useRef(0);
  const onTargetReadyRef = useRef(onTargetReady);

  useEffect(() => {
    onTargetReadyRef.current = onTargetReady;
  }, [onTargetReady]);

  const scrollToComment = useCallback((
    commentId: string,
    block: "center" | "nearest",
    behavior: ScrollBehavior = "smooth",
  ) => {
    const viewport = scrollRef.current;
    const target = itemRefs.current.get(commentId);
    if (!viewport || !target) return;
    const bounds = target.getBoundingClientRect();
    const top = bounds.top - viewport.getBoundingClientRect().top - viewport.clientTop;
    const bottom = top + bounds.height;
    const height = viewport.clientHeight;
    let delta = top + (bounds.height - height) / 2;
    if (block === "nearest") {
      // Visible rows, including a tall row spanning the viewport, stay put.
      if (top < 0 && bottom > height) delta = 0;
      else if (top < 0) delta = bounds.height <= height ? top : bottom - height;
      else if (bottom > height) delta = bounds.height <= height ? bottom - height : top;
      else delta = 0;
    }
    // Reading navigation owns only this viewport. Element.scrollIntoView also
    // scrolls ancestors (even overflow:hidden), which can displace drawer chrome.
    // Issue even a zero delta so the newest navigation cancels an older animation.
    viewport.scrollTo({ top: viewport.scrollTop + delta, behavior });
  }, []);

  const resizeTextarea = useCallback(() => {
    const textarea = textareaRef.current;
    if (!textarea || isComposingRef.current) return;
    textarea.style.height = "auto";
    const nextHeight = Math.min(
      textarea.scrollHeight,
      COMPOSER_MAX_HEIGHT_PX,
    );
    textarea.style.height = `${nextHeight}px`;
    textarea.style.overflowY =
      textarea.scrollHeight > COMPOSER_MAX_HEIGHT_PX ? "auto" : "hidden";
  }, []);

  useLayoutEffect(() => {
    resizeTextarea();
  }, [body, resizeTextarea]);

  useEffect(() => {
    const root = timelineRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    let previousWidth = root.getBoundingClientRect().width;
    const observer = new ResizeObserver((entries) => {
      const width =
        entries[0]?.contentRect.width ?? root.getBoundingClientRect().width;
      if (width === previousWidth) return;
      previousWidth = width;
      resizeTextarea();
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [resizeTextarea]);

  useEffect(() => {
    if (loading || !targetCommentId || loadedTarget !== targetKey) return;
    if (notifiedTargetRef.current === targetKey) return;
    const target = itemRefs.current.get(targetCommentId);
    scrollToComment(targetCommentId, "center");
    target?.focus({ preventScroll: true });
    if (!target) return;
    notifiedTargetRef.current = targetKey;
    onTargetReadyRef.current?.(true);
  }, [loading, targetCommentId, targetKey, loadedTarget, comments, scrollToComment]);

  useEffect(() => {
    if (!targetCommentId) notifiedTargetRef.current = null;
  }, [targetCommentId]);

  const load = useCallback(async (preferLatest = false) => {
    const sequence = ++loadSequenceRef.current;
    setLoading(true);
    setLoadedTarget(null);
    setError(null);
    try {
      if (targetCommentId && !preferLatest) {
        const page = await taskGetCommentContext(task.id, targetCommentId);
        if (sequence !== loadSequenceRef.current) return;
        setLoadedTarget(targetKey);
        setComments(page.items);
        setNextBefore(page.previousBefore);
        setNextAfter(page.nextAfter);
        setReplyParents(page.replyParents ?? []);
      } else {
        const page = await taskListComments(task.id, { limit: 50 });
        if (sequence !== loadSequenceRef.current) return;
        setComments(page.items);
        setNextBefore(page.nextBefore);
        setNextAfter(undefined);
        setReplyParents(page.replyParents ?? []);
      }
    } catch (loadError) {
      if (sequence !== loadSequenceRef.current) return;
      const message = extractErrorMessage(loadError);
      setError(message);
      if (targetCommentId && /comment not found/i.test(message)) {
        onTargetReadyRef.current?.(false);
      }
    } finally {
      if (sequence === loadSequenceRef.current) setLoading(false);
    }
  }, [targetCommentId, targetKey, task.id]);

  useEffect(() => {
    void load();
    return () => { loadSequenceRef.current++; };
  }, [load]);

  useEffect(() => {
    const ac = new AbortController();
    void listenWithCleanup<{ taskId?: string }>(
      "task:comment-changed",
      (event) => {
        if (event.payload?.taskId === task.id) {
          // Once an exact route has been announced, subsequent mutations are
          // ordinary timeline updates. Reload the newest page instead of
          // snapping back to the old around-window forever.
          const targetResolved = Boolean(
            targetKey && notifiedTargetRef.current === targetKey,
          );
          void load(targetResolved);
        }
      },
      ac.signal,
    );
    return () => ac.abort();
  }, [load, targetKey, task.id]);

  const byId = useMemo(
    () => new Map(comments.map((comment) => [comment.id, comment])),
    [comments],
  );
  const replyParentById = useMemo(
    () => new Map(replyParents.map((parent) => [parent.commentId, parent])),
    [replyParents],
  );

  const loadEarlier = useCallback(async () => {
    if (!nextBefore || loadingEarlier) return;
    setLoadingEarlier(true);
    const anchor = comments[0]?.id;
    try {
      const page = await taskListComments(task.id, {
        before: nextBefore,
        limit: 50,
      });
      setComments((current) => [...page.items, ...current]);
      setNextBefore(page.nextBefore);
      setReplyParents((current) =>
        mergeReplyParents(current, page.replyParents),
      );
      requestAnimationFrame(() => {
        if (!anchor) return;
        scrollToComment(anchor, "nearest", "auto");
      });
    } catch (loadError) {
      setError(extractErrorMessage(loadError));
    } finally {
      setLoadingEarlier(false);
    }
  }, [comments, loadingEarlier, nextBefore, task.id, scrollToComment]);

  const loadNewer = useCallback(async () => {
    if (!nextAfter || loadingNewer) return;
    setLoadingNewer(true);
    try {
      const page = await taskListComments(task.id, {
        after: nextAfter,
        limit: 50,
      });
      setComments((current) => [...current, ...page.items]);
      setNextAfter(page.nextAfter);
      setReplyParents((current) =>
        mergeReplyParents(current, page.replyParents),
      );
    } catch (loadError) {
      setError(extractErrorMessage(loadError));
    } finally {
      setLoadingNewer(false);
    }
  }, [loadingNewer, nextAfter, task.id]);

  const submit = useCallback(async () => {
    if (!body.trim() || sending) return;
    const submitted = body;
    setSending(true);
    setError(null);
    try {
      const comment = await taskCreateUserComment({
        id: task.id,
        body: submitted,
        replyToCommentId: replyTo?.id,
      });
      setBody("");
      setReplyTo(null);
      // A notification owns its context read and scroll, even if an older
      // submission settles first. Only supersede ordinary timeline refreshes.
      const pendingTarget = currentTarget.current && currentTarget.current !== notifiedTargetRef.current;
      if (!pendingTarget) {
        loadSequenceRef.current += 1;
        setLoading(false);
      }
      setComments((current) => [
        ...current.filter((item) => item.id !== comment.id),
        comment,
      ]);
      requestAnimationFrame(() => {
        if (!pendingTarget && currentTarget.current === targetKey) scrollToComment(comment.id, "nearest");
      });
    } catch (submitError) {
      // Persistence failures retain the draft. A persisted-but-rejected
      // delivery returns a successful Comment with failed admission instead.
      setError(extractErrorMessage(submitError));
    } finally {
      setSending(false);
    }
  }, [body, replyTo?.id, sending, task.id, targetKey, scrollToComment]);

  const retry = useCallback(
    async (comment: TaskComment) => {
      setError(null);
      try {
        const updated = await taskRetryComment(task.id, comment.id);
        setComments((current) =>
          current.map((item) => (item.id === updated.id ? updated : item)),
        );
      } catch (retryError) {
        setError(extractErrorMessage(retryError));
      }
    },
    [task.id],
  );

  const openCommentSession = useCallback(
    (sessionId: string) => {
      onBeforeOpenSession?.();
      window.dispatchEvent(
        new CustomEvent(CUSTOM_EVENTS.OPEN_SESSION_IN_NEW_TAB, {
          detail: {
            sessionId,
            workspacePath: task.workspacePath,
            historyEntrySource: "task_run_history",
          },
        }),
      );
    },
    [onBeforeOpenSession, task.workspacePath],
  );

  return (
    <div ref={timelineRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div ref={scrollRef} className="min-h-0 min-w-0 flex-1 overflow-y-auto px-7 pb-6 pt-6 max-sm:px-5">
        <div className="mx-auto w-full min-w-0 max-w-[860px]">
          {children}
          <section
            className="mt-7 border-t border-[var(--line-subtle)] pt-5"
            aria-labelledby="task-comments-heading"
          >
            <div className="mb-2 flex items-baseline gap-2">
              <h3
                id="task-comments-heading"
                className="text-base font-semibold text-[var(--ink)]"
              >
                {t("comments.title")}
              </h3>
              <span className="text-xs tabular-nums text-[var(--ink-muted)]">
                {comments.length}
              </span>
            </div>

            {loading ? (
              <div className="flex items-center gap-2 py-8 text-sm text-[var(--ink-muted)]">
                <LoaderIcon className="h-4 w-4 animate-spin" />{" "}
                {t("comments.loading")}
              </div>
            ) : (
              <div className="space-y-1">
                {nextBefore && (
                  <button
                    type="button"
                    onClick={() => void loadEarlier()}
                    className="mb-3 text-xs text-[var(--ink-muted)] hover:text-[var(--ink)]"
                  >
                    {loadingEarlier
                      ? t("comments.loading")
                      : t("comments.loadEarlier")}
                  </button>
                )}
                {comments.length === 0 && (
                  <div className="rounded-xl border border-dashed border-[var(--line)] px-4 py-8 text-center text-sm text-[var(--ink-muted)]">
                    {t("comments.empty")}
                  </div>
                )}
                {comments.map((comment) => {
                  const parent = comment.replyToCommentId
                    ? byId.get(comment.replyToCommentId)
                    : undefined;
                  const parentSummary = comment.replyToCommentId
                    ? replyParentById.get(comment.replyToCommentId)
                    : undefined;
                  const parentAuthor = parent
                    ? parent.author.kind === "agent"
                      ? parent.author.label || "Agent"
                      : parent.author.label || t("comments.you")
                    : parentSummary
                      ? parentSummary.author.kind === "agent"
                        ? parentSummary.author.label || "Agent"
                        : parentSummary.author.label || t("comments.you")
                      : "";
                  const parentQuote = parent
                    ? parent.body.trim()
                    : parentSummary?.quote;
                  const highlighted = targetCommentId === comment.id;
                  const retryable =
                    comment.admission?.state === "failed" ||
                    comment.admission?.state === "unknown";
                  const resolvedAgentLabel =
                    agentLabel || comment.author.label || null;
                  const authorLabel =
                    comment.author.kind === "agent"
                      ? `Agent(${resolvedAgentLabel || "Agent"})`
                      : comment.author.label || t("comments.you");
                  const canOpenSession =
                    comment.author.kind === "agent" &&
                    !!comment.conversationSessionId &&
                    (!availableSessions || availableSessions.has(comment.conversationSessionId));
                  const commentIdentity = (
                    <>
                      <span className="min-w-0 truncate text-sm font-medium text-[var(--ink)]" title={authorLabel}>
                        {authorLabel}
                      </span>
                      <span>·</span>
                      <time className="shrink-0 tabular-nums" title={new Date(comment.createdAt).toLocaleString(i18n.language)}>
                        {new Date(comment.createdAt).toLocaleString(i18n.language, {
                          month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
                        })}
                      </time>
                      {canOpenSession && <span className="text-xs text-[var(--accent)]">{t("comments.viewConversation")}</span>}
                    </>
                  );
                  return (
                    <div
                      key={comment.id}
                      ref={(node) => {
                        if (node) itemRefs.current.set(comment.id, node);
                        else itemRefs.current.delete(comment.id);
                      }}
                      tabIndex={-1}
                      className={`-mx-2 rounded-xl px-2 py-2.5 ${highlighted ? "bg-[var(--accent-warm)]/10 ring-1 ring-[var(--accent-warm)]/35" : ""}`}
                    >
                      {highlighted && (
                        <div
                          className="mb-2 text-xs font-medium text-[var(--accent-warm)]"
                          role="status"
                          aria-live="polite"
                        >
                          {t("comments.notificationTarget")}
                        </div>
                      )}
                      <div className="flex items-center justify-between gap-2">
                        {canOpenSession ? (
                          <button
                            type="button"
                            onClick={() =>
                              openCommentSession(comment.conversationSessionId!)
                            }
                            className="flex max-w-full min-w-0 items-center gap-2 overflow-hidden whitespace-nowrap text-left text-xs text-[var(--ink-muted)] transition-colors hover:text-[var(--accent-warm)]"
                          >
                            {commentIdentity}
                          </button>
                        ) : (
                          <div className="flex min-w-0 items-center gap-2 text-xs text-[var(--ink-muted)]">
                            {commentIdentity}
                          </div>
                        )}
                        <button
                          type="button"
                          onClick={() => setReplyTo(comment)}
                          className="inline-flex shrink-0 items-center gap-1 text-xs text-[var(--ink-muted)] hover:text-[var(--ink)]"
                        >
                          <ReplyIcon className="h-3 w-3" />{" "}
                          {t("comments.reply")}
                        </button>
                      </div>
                      {parentQuote && (
                        <button
                          type="button"
                          disabled={!parent}
                          onClick={() =>
                            parent &&
                            scrollToComment(parent.id, "center")
                          }
                          aria-label={t("comments.replyQuote", {
                            author: parentAuthor,
                            quote: parentQuote,
                          })}
                          className="mt-2 block w-full min-w-0 truncate rounded-r-md border-l-2 border-[var(--line)] bg-[var(--hover-bg)] px-2 py-1 text-left text-xs text-[var(--ink-muted)] disabled:cursor-default"
                        >
                          {parentQuote}
                        </button>
                      )}
                      <div className="mt-1 text-sm leading-6 text-[var(--ink-secondary)] [&_.markdown-content]:text-sm">
                        <Markdown compact raw preserveNewlines>
                          {comment.body}
                        </Markdown>
                      </div>
                      {comment.admission && <div className="mt-2 flex items-center gap-3 text-xs">
                        {comment.admission && (
                          <span
                            role="status"
                            aria-live="polite"
                            className={
                              comment.admission.state === "failed"
                                ? "text-[var(--error)]"
                                : "text-[var(--ink-muted)]"
                            }
                          >
                            {t(`comments.admission.${comment.admission.state}`)}
                          </span>
                        )}
                        {retryable && (
                          <button
                            type="button"
                            onClick={() => void retry(comment)}
                            className="inline-flex items-center gap-1 text-[var(--accent-warm)] hover:underline"
                          >
                            <UndoIcon className="h-3 w-3" />{" "}
                            {t("comments.retry")}
                          </button>
                        )}
                      </div>}
                    </div>
                  );
                })}
                {nextAfter && (
                  <button
                    type="button"
                    onClick={() => void loadNewer()}
                    className="mt-3 text-xs text-[var(--ink-muted)] hover:text-[var(--ink)]"
                  >
                    {loadingNewer
                      ? t("comments.loading")
                      : t("comments.loadNewer")}
                  </button>
                )}
              </div>
            )}
          </section>
        </div>
      </div>

      <div className="z-10 shrink-0 bg-[var(--paper-elevated)] px-7 pb-5 pt-2 max-sm:px-5">
        <div className="mx-auto max-w-[860px]">
          {replyTo && (
            <div className="mb-1.5 flex items-center gap-2 rounded-r-lg border-l-2 border-[var(--line)] bg-[var(--hover-bg)] px-2.5 py-1.5 text-xs text-[var(--ink-muted)]">
              <ReplyIcon className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 flex-1 truncate">
                {replyTo.body.trim()}
              </span>
              <button
                type="button"
                onClick={() => setReplyTo(null)}
                aria-label={t("comments.cancelReply")}
              >
                <CloseIcon className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
          <div className="flex items-end gap-3 rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)] py-3 pl-4 pr-3 shadow-sm transition-shadow focus-within:border-[var(--line-strong)] focus-within:shadow-md">
            <textarea
              ref={textareaRef}
              value={body}
              onChange={(event) => setBody(event.target.value)}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                isComposingRef.current = false;
                requestAnimationFrame(resizeTextarea);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) {
                  return;
                }
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  void submit();
                }
              }}
              rows={1}
              placeholder={t("comments.placeholder")}
              className="min-h-8 max-h-36 min-w-0 flex-1 py-1.5 resize-none overflow-y-hidden bg-transparent text-sm leading-5 text-[var(--ink)] outline-none placeholder:text-[var(--ink-muted)]/70"
            />
            <div className="flex shrink-0 justify-end">
              <button
                type="button"
                onClick={() => void submit()}
                disabled={!body.trim() || sending}
                className="grid h-8 w-8 place-items-center rounded-full bg-[var(--button-primary-bg)] text-[var(--button-primary-text)] disabled:bg-[var(--paper-inset)] disabled:text-[var(--ink-subtle)]"
                aria-label={t("comments.send")}
              >
                {sending ? (
                  <LoaderIcon className="h-4 w-4 animate-spin" />
                ) : (
                  <SendIcon className="h-4 w-4" />
                )}
              </button>
            </div>
          </div>
          {error && (
            <div
              className="mt-2 flex items-center gap-3 text-xs text-[var(--error)]"
              role="alert"
            >
              <span className="min-w-0 flex-1">{error}</span>
              <button
                type="button"
                className="shrink-0 font-medium underline underline-offset-2"
                onClick={() => void load()}
              >
                {t("comments.retryLoad")}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
