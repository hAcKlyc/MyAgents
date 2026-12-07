import {
  SESSION_EVENT_TAG,
  SYSTEM_REMINDER_CLOSE,
  SYSTEM_REMINDER_OPEN,
} from '../../shared/systemReminder';
import { channelHandoffSchema, type ChannelHandoff } from '../../shared/channelHandoff';

export type SessionEventType =
  | 'send.request'
  | 'send.result'
  | 'watch.already_idle'
  | 'watch.completed'
  | 'watch.error'
  | 'space.issue_delivery'
  | 'task.comment'
  | 'task.result'
  | 'network.return_unavailable';

export type SourceNotification = 'auto' | 'none';
export type SessionEventStatus = 'ok' | 'error';

interface SessionEventBase {
  version: 1 | 2;
  type: SessionEventType;
  eventId: string;
  createdAt: string;
  sourceSessionId?: string;
  sourceKind?: 'internal-session' | 'external-cli';
  sourceLabel?: string;
  targetSessionId?: string;
  targetLabel?: string;
  turnId?: string;
  terminalStatus?: 'complete' | 'stopped' | 'error';
  requestEventIds?: string[];
  watchIds?: string[];
  resultSource?: 'live' | 'history' | 'none' | 'unavailable';
  resultScope?: 'latest-session-result';
  sourceAgentName?: string;
  sourceDeviceName?: string;
}

export interface SendRequestEvent extends SessionEventBase {
  type: 'send.request';
  sourceSessionId?: string;
  targetSessionId: string;
  sourceNotification: SourceNotification;
  payload: string;
  channelHandoff?: ChannelHandoff;
}

export interface SendResultEvent extends SessionEventBase {
  type: 'send.result';
  sourceSessionId: string;
  targetSessionId: string;
  requestEventId?: string;
  status: SessionEventStatus;
  terminalReason?: string;
  errorCode?: string;
  payload: string;
}

export interface WatchEvent extends SessionEventBase {
  type: 'watch.already_idle' | 'watch.completed' | 'watch.error';
  watchId: string;
  sourceSessionId: string;
  targetSessionId: string;
  targetStateAtRegistration: string;
  finalState?: string;
  terminalReason?: string;
  latestResult: string;
}

export interface SpaceIssueDeliveryEvent extends SessionEventBase {
  type: 'space.issue_delivery';
  spaceId: string;
  registeredAgentId: string;
  deliveryId: string;
  deliveryKind?: 'subscription' | 'assignment' | 'claim_followup' | string | null;
  deliveryReason?: 'issue_update' | 'subscription_backfill' | 'scope_reevaluation' | string | null;
  claimId?: string | null;
  issueId: string;
  issueTitle: string;
  issueState: string;
  goalId?: string | null;
  goalPathLabel?: string | null;
  notificationVersion?: number;
  sourceIssueUpdateId?: string;
  fromNotificationVersionExclusive?: number;
  toNotificationVersionInclusive?: number;
  protocolVersion?: 2;
  instructionRevision?: number;
  deliveryCount?: number;
  updateSummary?: string | null;
}

export interface TaskCommentEvent extends SessionEventBase {
  type: 'task.comment';
  taskId: string;
  taskName: string;
  taskMdPath: string;
  commentId: string;
  targetSessionId: string;
  replyContext?: {
    commentId: string;
    author: string;
    createdAt: string;
    quote: string;
  };
}

export interface TaskResultEvent extends SessionEventBase {
  type: 'task.result';
  taskId: string;
  deliveryId: string;
  attemptId: string;
  targetSessionId: string;
  conversation?: { channelId: string; sessionKey: string } | null;
  primaryOnly?: boolean;
  primaryGuard?: boolean;
  title: string;
  payload: string;
  statusOnly: boolean;
  sameSession: boolean;
}

/** Local App transport notification; never accepted as a remote return event. */
export interface NetworkReturnUnavailableEvent extends SessionEventBase {
  type: 'network.return_unavailable';
  targetSessionId: string;
  requestEventId?: string;
  watchId?: string;
  reason: string;
  payload: string;
}

export type SessionEvent = TaskResultEvent | NetworkReturnUnavailableEvent | SendRequestEvent | SendResultEvent | WatchEvent | SpaceIssueDeliveryEvent | TaskCommentEvent;
type RenderableSessionEvent = Exclude<SessionEvent, SpaceIssueDeliveryEvent | TaskCommentEvent>;

const HTML_ESCAPE_MAP: Record<string, string> = {
  '<': '&lt;',
  '>': '&gt;',
  '&': '&amp;',
  '"': '&quot;',
  "'": '&#39;',
};

const TAG_BRACKET_OPEN = '[<\\uFF1C]';
const TAG_BRACKET_CLOSE = '[>\\uFF1E]';

const STRUCTURAL_TAGS = [
  'myagents-session-event',
  'event-summary',
  'payload',
  'latest-result',
  'inbox-message',
  'inbox-reply',
  'system-reminder',
  'instruction',
  'CHANNEL_CONTEXT',
  'channel-handoff',
  'source',
  'context',
];

export function sanitizeSessionEventAttribute(raw: string | undefined | null): string {
  if (!raw) return '';
  return raw.replace(/[<>&"']/g, (c) => HTML_ESCAPE_MAP[c]!);
}

export function neutralizeSessionEventStructuralTags(body: string): string {
  let safe = body;
  for (const tag of STRUCTURAL_TAGS) {
    safe = safe
      .replace(
        new RegExp(`${TAG_BRACKET_OPEN}/${tag}\\s*${TAG_BRACKET_CLOSE}`, 'gi'),
        `&lt;/${tag}&gt;`,
      )
      .replace(
        new RegExp(`${TAG_BRACKET_OPEN}${tag}\\b`, 'gi'),
        `&lt;${tag}`,
      );
  }
  return safe;
}

function attr(name: string, value: string | number | undefined | null): string | null {
  if (value === undefined || value === null || value === '') return null;
  return `${name}="${sanitizeSessionEventAttribute(String(value))}"`;
}

function assertRenderableSessionEvent(event: SessionEvent): asserts event is RenderableSessionEvent {
  if (event.type === 'space.issue_delivery' || event.type === 'task.comment') {
    throw new Error(`${event.type} prompts must bypass renderSessionEventPrompt`);
  }
}

function isWatchEvent(event: RenderableSessionEvent): event is WatchEvent {
  return event.type === 'watch.already_idle'
    || event.type === 'watch.completed'
    || event.type === 'watch.error';
}

function renderOpenTag(event: RenderableSessionEvent): string {
  const attrs = [
    attr('version', event.version),
    attr('type', event.type),
    attr('event_id', event.eventId),
    attr('source_session_id', event.sourceSessionId),
    attr('source_kind', event.sourceKind),
    attr('source_label', event.sourceLabel),
    attr('source_agent', event.sourceAgentName),
    attr('source_device', event.sourceDeviceName),
    attr('turn_id', event.turnId),
    attr('terminal_status', event.terminalStatus),
    attr('request_event_ids', event.requestEventIds?.join(',')),
    attr('watch_ids', event.watchIds?.join(',')),
    attr('result_source', event.resultSource),
    attr('result_scope', event.resultScope),
    attr('target_session_id', event.targetSessionId),
    attr('target_label', event.targetLabel),
    event.type === 'send.request' ? attr('source_notification', event.sourceNotification) : null,
    event.type === 'send.result' ? attr('request_event_id', event.requestEventId) : null,
    event.type === 'send.result' ? attr('status', event.status) : null,
    event.type === 'send.result' ? attr('terminal_reason', event.terminalReason) : null,
    event.type === 'send.result' ? attr('error_code', event.errorCode) : null,
    isWatchEvent(event) ? attr('watch_id', event.watchId) : null,
    isWatchEvent(event)
      ? attr('target_state_at_registration', event.targetStateAtRegistration)
      : null,
    isWatchEvent(event) ? attr('final_state', event.finalState) : null,
    isWatchEvent(event) ? attr('terminal_reason', event.terminalReason) : null,
    event.type === 'network.return_unavailable' ? attr('reason', event.reason) : null,
    event.type === 'network.return_unavailable' ? attr('request_event_id', event.requestEventId) : null,
    event.type === 'network.return_unavailable' ? attr('watch_id', event.watchId) : null,
    event.type === 'task.result' ? attr('task_id', event.taskId) : null,
    event.type === 'task.result' ? attr('task_title', event.title) : null,
    event.type === 'task.result' ? attr('delivery_id', event.deliveryId) : null,
    attr('created_at', event.createdAt),
  ].filter(Boolean);

  return `<myagents-session-event\n  ${attrs.join('\n  ')}>`;
}

function summaryForEvent(event: RenderableSessionEvent): string {
  switch (event.type) {
    case 'task.result':
      if (event.primaryOnly) {
        return 'MyAgents returned a Task result to this workspace’s main chat. Tell the user the outcome and preserve the Task/result reference for follow-up. Do not rerun the Task, send the result to a messaging channel, or reply to the execution Session.';
      }
      return 'MyAgents returned a Task result to this conversation. Use this information to decide whether and how to inform the user, following this turn’s Channel delivery instruction. The Task only hands information to this Session; it does not send your response. Do not rerun the Task or reply to its execution Session. Preserve the Task/result reference for follow-up.';
    case 'network.return_unavailable':
      return 'MyAgents could not deliver the remote result after connection recovery ended. This notification does not determine whether the remote task succeeded or failed.';
    case 'send.request':
      if (event.sourceKind === 'external-cli') {
        return 'An authenticated local program sent this session a one-way request through MyAgents. There is no source Session and no automatic result delivery.';
      }
      return event.sourceNotification === 'none'
        ? "Another MyAgents session sent this session a one-way request or notification. The source session will not automatically receive this turn's final result."
        : "Another MyAgents session sent this session a request. Work on it normally in this session. When this turn finishes, MyAgents will automatically deliver this turn's final result back to the source session.";
    case 'send.result':
      return event.status === 'error'
        ? 'MyAgents attempted to deliver the final result of the target session turn triggered by your previous `session send` request, but that turn did not complete successfully.'
        : 'MyAgents automatically delivered the final result of the target session turn triggered by your previous `session send` request.';
    case 'watch.already_idle':
      return 'The target session was already idle when this watch was registered, so no long-running watcher was created.';
    case 'watch.completed':
      return 'The watched target session has finished the turn that was active when this watch was registered.';
    case 'watch.error':
      return 'MyAgents could not confirm normal completion for the watched target session.';
  }
}

function payloadForEvent(event: RenderableSessionEvent): string {
  if (isWatchEvent(event)) {
    const result = neutralizeSessionEventStructuralTags(event.latestResult || '(no text response)');
    return `<latest-result>\n${result}\n</latest-result>`;
  }
  return neutralizeSessionEventStructuralTags(event.payload || '(no text response)');
}

export function renderSessionEventPrompt(event: SessionEvent): string {
  assertRenderableSessionEvent(event);
  if (event.type === 'send.request' && event.channelHandoff) {
    const handoff = channelHandoffSchema.parse(event.channelHandoff);
    if (!event.sourceSessionId || !event.targetSessionId || event.sourceKind !== 'internal-session'
      || event.sourceNotification !== 'none' || !event.payload.trim()) {
      throw new Error('Invalid Channel handoff event');
    }
    // The target's turn admission adds the effective delivery instruction and
    // current CHANNEL_CONTEXT. Never freeze its mode in the sending Session.
    return [
      SYSTEM_REMINDER_OPEN,
      `<myagents-session-event ${[
        attr('version', event.version), attr('type', event.type),
        attr('source_session_id', event.sourceSessionId), attr('source_label', event.sourceLabel),
        attr('target_session_id', event.targetSessionId),
      ].filter(Boolean).join(' ')}>`,
      '<instruction>',
      handoff.source ? '这是一条来自其他 Channel 会话所关联 Session 的消息。' : '这是一条来自其他 Session 的消息。',
      '结合 context 向当前会话用户转达 payload；本次尚未外发。',
      '</instruction>',
      '<channel-handoff>',
      ...(handoff.source ? ['<source>', neutralizeSessionEventStructuralTags(JSON.stringify(handoff.source)), '</source>'] : []),
      '<payload>', neutralizeSessionEventStructuralTags(event.payload),
      ...(handoff.attachments?.length ? [neutralizeSessionEventStructuralTags('附件（可读取或使用 CLI 转达）：\n' + handoff.attachments.map(a => `@${a.path}${a.caption ? ` — ${a.caption}` : ''}`).join('\n'))] : []),
      '</payload>',
      '<context>', neutralizeSessionEventStructuralTags(handoff.context), '</context>',
      '</channel-handoff>',
      '</myagents-session-event>', SYSTEM_REMINDER_CLOSE,
    ].join('\n');
  }
  return [
    SYSTEM_REMINDER_OPEN,
    renderOpenTag(event),
    '<event-summary>',
    summaryForEvent(event),
    '</event-summary>',
    '<payload>',
    payloadForEvent(event),
    '</payload>',
    `</${SESSION_EVENT_TAG}>`,
    SYSTEM_REMINDER_CLOSE,
  ].join('\n');
}
