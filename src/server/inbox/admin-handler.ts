// Session Inbox admin API handler — POST /api/session/inbox (PRD 0.2.18 §5.2).
//
// 由 CLI `myagents session send` 通过 sidecar admin API 调用。流程:
//   1. 解析 body: { toSessionId, prompt, replyBack }
//   2. 推导 caller label(从本 sidecar 的 session metadata)
//   3. 构造 PendingInboxMessage(kind=Request)
//   4. 查 target session 的 workspace path(从 SessionStore;同 agent 同盘)
//   5. POST 到 Rust /api/inbox/deliver
//   6. Rust 内部:查 target sidecar → push + HTTP /api/inbox/drain
//   7. 把 DeliverOutcome 转换为 admin API 响应

import { randomUUID } from 'crypto';
import { cancellableFetch } from '../utils/cancellation';
import { managementRequestHeaders } from '../utils/management-api-client';
import { sanitizeInboxLabel } from './sanitize-label';
import { deriveSessionLabel } from './derive-label';
import { getSessionMetadata, getSessionData } from '../SessionStore';
import type {
  PendingInboxMessage,
  DeliverOutcome,
  InboxSourceKind,
} from './types';
import type { SessionMetadata } from '../types/session';

/// Request body shape — matches CLI surface (`-p` / `--no-reply`)
export interface AdminInboxRequest {
  /** Target session id (must exist) */
  toSessionId: string;
  /** Prompt text (CLI -p / --prompt or --prompt-file content) */
  prompt: string;
  /** Whether to push target's turn output back to caller (default true) */
  replyBack: boolean;
}

/// Response shape — used by CLI for success/error display + exit code
export interface AdminInboxResponse {
  delivered: boolean;
  unconfirmed?: boolean;
  /** Echoed back label so CLI can show e.g. "Sent as 'Cron: ...' " */
  fromLabel?: string;
  /** UUID of the dispatched message — used by debug logs / reply correlation */
  messageId?: string;
  /** Whether MyAgents will push the target turn result back to the caller. */
  replyBack?: boolean;
  /** Error code when delivered=false:
   *  'session_not_found' | 'delivery_failed' | 'admission_unconfirmed' |
   *  'invalid_args' | 'rejected' */
  error?: { code: string; message: string };
}

/// First user message extractor for unnamed desktop sessions in derive-label.
/// Empty string when not derivable (will fall back to "桌面对话").
async function getFirstUserMessageText(sessionId: string): Promise<string> {
  try {
    const data = (await getSessionData(sessionId));
    if (!data) return '';
    for (const msg of data.messages) {
      if (msg.role === 'user') {
        const content = msg.content;
        if (typeof content === 'string') return content;
        return '';
      }
    }
  } catch {
    // Don't fail derive-label over storage hiccups
  }
  return '';
}

export async function deriveCallerInboxLabel(
  callerSessionId: string,
  callerMeta: SessionMetadata | null = getSessionMetadata(callerSessionId) ?? null,
): Promise<string> {
  const rawLabel = deriveSessionLabel(
    callerMeta,
    callerMeta ? await getFirstUserMessageText(callerSessionId) : undefined,
  );
  return sanitizeInboxLabel(rawLabel);
}

/// Build the PendingInboxMessage envelope (kind=Request) from admin API input.
async function buildRequestMessage(
  callerSessionId: string,
  callerMeta: SessionMetadata | null,
  toSessionId: string,
  prompt: string,
  replyBack: boolean,
  sourceKind: InboxSourceKind,
): Promise<PendingInboxMessage> {
  // sanitize at construction; recipients will receive only sanitized form
  const fromLabel =
    sourceKind === 'external-cli'
      ? 'External CLI'
      : await deriveCallerInboxLabel(callerSessionId, callerMeta);

  const messageId = randomUUID();
  const createdAt = new Date().toISOString();

  return {
    messageId,
    sourceKind,
    ...(sourceKind === 'internal-session'
      ? { fromSessionId: callerSessionId }
      : {}),
    fromLabel,
    toSessionId,
    text: prompt,
    replyBack,
    timestampMs: Date.now(),
    kind: 'request',
    inReplyTo: null,
    sessionEvent: {
      version: 1,
      type: 'send.request',
      eventId: messageId,
      sourceKind,
      ...(sourceKind === 'internal-session'
        ? { sourceSessionId: callerSessionId }
        : {}),
      sourceLabel: fromLabel,
      targetSessionId: toSessionId,
      sourceNotification: replyBack ? 'auto' : 'none',
      createdAt,
      payload: prompt,
    },
  };
}

/// Resolve target session workspace path for dead-session resume.
/// Returns undefined if target session metadata not accessible (e.g. cross-agent),
/// in which case the Rust deliver path returns SessionNotFound for dead targets.
function resolveResumeWorkspacePath(toSessionId: string): string | undefined {
  const meta = getSessionMetadata(toSessionId);
  if (!meta) return undefined;
  return meta.agentDir;
}

/// Main entry: handle POST /api/session/inbox.
/// Source kind comes from Host admission, never from payload or an empty ID.
/// Only internal callers use the current sidecar's `callerSessionId`.
export async function handleAdminInbox(
  callerSessionId: string,
  body: AdminInboxRequest,
  sourceKind: InboxSourceKind,
  historyScope?: string,
): Promise<{ status: number; response: AdminInboxResponse }> {
  // Validation
  if (!body.toSessionId || typeof body.toSessionId !== 'string') {
    return {
      status: 400,
      response: {
        delivered: false,
        error: { code: 'invalid_args', message: 'toSessionId is required' },
      },
    };
  }
  if (typeof body.prompt !== 'string' || body.prompt.length === 0) {
    return {
      status: 400,
      response: {
        delivered: false,
        error: { code: 'invalid_args', message: 'prompt is required and non-empty' },
      },
    };
  }
  // Require callerSessionId to be present — without it, "send to self" check
  // is meaningless (empty === empty would slip through). PRD 0.2.18 cross-
  // review CC: empty-empty match was a soft hole.
  if (sourceKind === 'internal-session' && !callerSessionId) {
    return {
      status: 500,
      response: {
        delivered: false,
        error: { code: 'delivery_failed', message: 'caller sidecar has no session id (not initialized)' },
      },
    };
  }
  if (
    sourceKind === 'internal-session' &&
    body.toSessionId === callerSessionId
  ) {
    return {
      status: 400,
      response: {
        delivered: false,
        error: { code: 'invalid_args', message: 'cannot send to self' },
      },
    };
  }

  // Derive caller label from this sidecar's metadata
  const callerMeta =
    sourceKind === 'internal-session'
      ? (getSessionMetadata(callerSessionId) ?? null)
      : null;

  // Build envelope
  const message = await buildRequestMessage(
    callerSessionId,
    callerMeta,
    body.toSessionId,
    body.prompt,
    sourceKind === 'external-cli' ? false : body.replyBack !== false,
    sourceKind,
  );

  if (historyScope) message.historyScope = historyScope;

  // Resolve target workspace_path for dead-session resume
  const resumeWorkspacePath = resolveResumeWorkspacePath(body.toSessionId);

  // POST to Rust management API
  const managementPort = process.env.MYAGENTS_MANAGEMENT_PORT;
  if (!managementPort) {
    return {
      status: 500,
      response: {
        delivered: false,
        error: { code: 'delivery_failed', message: 'MYAGENTS_MANAGEMENT_PORT not set' },
      },
    };
  }

  let resp: Response;
  try {
    resp = await cancellableFetch(
      `http://127.0.0.1:${managementPort}/api/inbox/deliver`,
      {
        method: 'POST',
        headers: managementRequestHeaders(),
        body: JSON.stringify({
          message,
          resumeWorkspacePath,
        }),
      },
      // Stay above Rust's 30s target acknowledgement budget.
      { timeoutMs: 35_000 },
    );
  } catch (err) {
    console.error('[inbox/admin] HTTP to management API failed:', err);
    return {
      status: 502,
      response: {
        delivered: false,
        fromLabel: message.fromLabel,
        messageId: message.messageId,
        unconfirmed: true,
        error: {
          code: 'admission_unconfirmed',
          message: `delivery acknowledgement was not confirmed: ${err instanceof Error ? err.message : String(err)}`,
        },
      },
    };
  }

  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    return {
      status: 502,
      response: {
        delivered: false,
        fromLabel: message.fromLabel,
        messageId: message.messageId,
        error: {
          code: 'admission_unconfirmed',
          message: `delivery acknowledgement was not confirmed (management API ${resp.status}): ${text.slice(0, 200)}`,
        },
        unconfirmed: true,
      },
    };
  }

  const json = (await resp.json().catch(() => null)) as
    | { ok: boolean; outcome?: DeliverOutcome; error?: string }
    | null;
  if (!json || !json.ok) {
    return {
      status: 502,
      response: {
        delivered: false,
        fromLabel: message.fromLabel,
        messageId: message.messageId,
        error: {
          code: 'admission_unconfirmed',
          message: json?.error ?? 'management API acknowledgement was invalid',
        },
        unconfirmed: true,
      },
    };
  }

  const outcome = json.outcome;
  if (!outcome) {
    return {
      status: 502,
      response: {
        delivered: false,
        fromLabel: message.fromLabel,
        messageId: message.messageId,
        unconfirmed: true,
        error: { code: 'admission_unconfirmed', message: 'no outcome in management API response' },
      },
    };
  }

  switch (outcome.status) {
    case 'delivered':
      if (typeof outcome.message_id !== 'string' || !outcome.message_id) {
        return {
          status: 502,
          response: {
            delivered: false,
            unconfirmed: true,
            fromLabel: message.fromLabel,
            messageId: message.messageId,
            error: {
              code: 'admission_unconfirmed',
              message: 'delivery acknowledgement omitted the admitted message id',
            },
          },
        };
      }
      return {
        status: 200,
        response: {
          delivered: true,
          fromLabel: message.fromLabel,
          messageId: outcome.message_id,
          replyBack: message.replyBack,
        },
      };
    case 'session_not_found':
      return {
        status: 404,
        response: {
          delivered: false,
          fromLabel: message.fromLabel,
          messageId: message.messageId,
          error: {
            code: 'session_not_found',
            message: `target session ${body.toSessionId} not found or not deliverable`,
          },
        },
      };
    case 'rejected':
      return {
        status: 409,
        response: {
          delivered: false,
          fromLabel: message.fromLabel,
          messageId: message.messageId,
          error: { code: 'rejected', message: outcome.reason },
        },
      };
    case 'unconfirmed':
      return {
        status: 502,
        response: {
          delivered: false,
          unconfirmed: true,
          fromLabel: message.fromLabel,
          messageId: message.messageId,
          error: { code: 'admission_unconfirmed', message: outcome.reason },
        },
      };
    case 'delivery_failed':
      return {
        status: 502,
        response: {
          delivered: false,
          fromLabel: message.fromLabel,
          messageId: message.messageId,
          error: {
            code: 'delivery_failed',
            message: outcome.reason,
          },
        },
      };
    default:
      return {
        status: 502,
        response: {
          delivered: false,
          unconfirmed: true,
          fromLabel: message.fromLabel,
          messageId: message.messageId,
          error: {
            code: 'admission_unconfirmed',
            message: 'management API returned an unknown delivery outcome',
          },
        },
      };
  }
}
