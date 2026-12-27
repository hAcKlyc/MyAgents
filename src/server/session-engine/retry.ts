import {
  assertKnownProductSystemSkillRequirement,
  TASK_ALIGNMENT_SKILL_REQUIREMENT,
} from "../../shared/systemSkills";
import { randomUUID } from "node:crypto";
import { renderSessionEventPrompt } from "../inbox/session-event";
import { hasLiteralReminderTail, parseLeadingSystemReminder, parseSessionSendRequestDisplay, SESSION_EVENT_TAG } from "../../shared/systemReminder";
import { desktopContextOf } from "../../shared/agentMentions";
import type {
  CapabilityOperationResult,
  DesktopMessageRequest,
  DesktopRetryOptions,
  SessionEngineCurrentContext,
} from "./types";

// Automatic Inbox receipts have no user input to replay. Check inside the
// mutation owner, before either native or product history can be truncated.
export function sessionEventRetryFailure(row: { content?: unknown; desktopQuery?: unknown }) {
  if (row.desktopQuery || typeof row.content !== 'string') return;
  const reminder = parseLeadingSystemReminder(row.content);
  if (reminder.kind === SESSION_EVENT_TAG && !reminder.visibleText.trim()
    && !parseSessionSendRequestDisplay(reminder)) {
    return { success: false as const, status: 409, error: 'Automatic session events cannot be retried.' };
  }
}

// Validate the stored draft under the mutation owner before changing native
// history or workspace checkpoints. Admission checks the references again.
export async function retrySourceFailure(
  target: {content?: unknown; desktopQuery?: DesktopMessageRequest['desktopQuery']},
  sessionId: string | undefined,
  guard: DesktopRetryOptions['guardQuotes'],
) {
  const failure = sessionEventRetryFailure(target);
  const quotes = target.desktopQuery?.sessionQuotes;
  if (failure || !quotes?.length) return failure;
  if (sessionId && guard) {
    try { await guard(sessionId, quotes); return; } catch { /* fail closed */ }
  }
  return {success: false as const, status: 409, error: 'History reference is no longer available.'};
}

// A historical reminder can restrict a replay, never grant it access. User-authored
// reminder text is distinguished by the desktop draft retained at admission.
export function legacyHistoryRestriction(reminder: ReturnType<typeof parseLeadingSystemReminder>) {
  // Older clients could prepend a channel, sibling or worker update.
  // Inspect the second envelope only for authorization, never to rewrite text.
  if (reminder.kind === SESSION_EVENT_TAG || reminder.kind === 'CRON_TASK') return 'deny';
  if (!hasLiteralReminderTail(reminder.body)) return;
  const { kind } = parseLeadingSystemReminder(reminder.visibleText);
  return kind === SESSION_EVENT_TAG || kind === 'CRON_TASK' ? 'deny' : undefined;
}

/** Replay the stored user input through ordinary desktop admission. */
export function retryDesktopRequest(
  context: SessionEngineCurrentContext,
  rewind: CapabilityOperationResult,
  options: DesktopRetryOptions = {},
): DesktopMessageRequest {
  if (!context.sessionId || !context.workspacePath)
    throw new Error("Retry session is unavailable");
  const requiredSystemSkill =
    rewind.desktopQuery?.requiredSystemSkill ??
    (desktopContextOf(rewind.desktopQuery?.primaryContext)?.kind ===
    "task-discussion"
      ? TASK_ALIGNMENT_SKILL_REQUIREMENT
      : undefined);
  if (requiredSystemSkill)
    assertKnownProductSystemSkillRequirement(requiredSystemSkill);
  const failure = sessionEventRetryFailure(rewind);
  if (failure) throw new Error(failure.error);
  const stored = rewind.content ?? "";
  const reminder = parseLeadingSystemReminder(stored);
  const visible = reminder.hasReminder && hasLiteralReminderTail(reminder.body) ? reminder.visibleText : stored;
  // Old collaboration events have no durable proof. Their text may only
  // tighten access. A retry never reuses the original reply-back envelope.
  const event = !rewind.desktopQuery && reminder.kind === SESSION_EVENT_TAG;
  const retryHistoryScope = rewind.retryHistoryScope ?? (!rewind.desktopQuery ? legacyHistoryRestriction(reminder) : undefined);
  // Only replay the displayed request. Drop stale channel, worker, and
  // notification fields and keep the payload inside a single owned event.
  const request = event && !reminder.visibleText.trim() ? parseSessionSendRequestDisplay(reminder) : null;
  const text = request ? renderSessionEventPrompt({
    version: 1, type: 'send.request', eventId: randomUUID(), createdAt: new Date().toISOString(),
    targetSessionId: context.sessionId, sourceNotification: 'none', sourceLabel: request.sourceLabel,
    payload: request.payload,
  }) : rewind.desktopQuery?.visibleText ?? (event ? reminder.visibleText : visible);
  return {
    ...(rewind.retryBrowserRoot ? { retryBrowserRoot: rewind.retryBrowserRoot, turnBoundaryOnly: true as const } : {}),
    ...(retryHistoryScope !== undefined ? { retryHistoryScope, turnBoundaryOnly: true as const } : {}),
    requiredSystemSkill,
    sessionId: context.sessionId,
    workspacePath: context.workspacePath,
    scenario: { type: "desktop" },
    ...(request ? { analyticsOrigin: { kind: 'session-inbox' as const, surface: 'session_send' as const } } : {}),
    text,
    ...(rewind.desktopQuery?.sessionQuotes?.length
      ? { sessionQuotes: rewind.desktopQuery.sessionQuotes, guardQuotes: options.guardQuotes }
      : {}),
    agentMentions: rewind.desktopQuery?.agentMentions,
    queryPrimaryContext: rewind.desktopQuery?.primaryContext,
    model: options.model,
    reasoningEffort: options.reasoningEffort,
    images: rewind.attachments
      ?.filter(
        (attachment) =>
          attachment.isImage || attachment.mimeType?.startsWith("image/"),
      )
      .map((attachment) => {
        const relativePath = attachment.relativePath || attachment.savedPath;
        if (!relativePath)
          throw new Error("The original image is unavailable for retry");
        return {
          kind: "attachment_ref" as const,
          id: attachment.id,
          name: attachment.name,
          mimeType: attachment.mimeType || "application/octet-stream",
          relativePath,
          sizeBytes: attachment.size,
        };
      }),
  };
}
