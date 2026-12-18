import { NETWORK_BUDGETS } from '@myagents/agent-network-protocol';
import { isHistoryVisibleSession, getSessionData } from './SessionStore';
import { getSessionEngine } from './session-engine';
import { managementApi } from './utils/management-api-client';
import { parseLeadingSystemReminder, parseSessionSendRequestDisplay } from '../shared/systemReminder';
import { projectSessionActivity } from './session-engine/observation';
import type { SessionMessage } from './types/session';
import { sessionHistoryText, type SessionHistoryBlock } from '../shared/sessionHistoryBlocks';

export class SessionTextProjectionError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SessionTextProjectionError';
  }
}

export type SessionTextMessage = {
  id: string;
  role: 'user' | 'assistant';
  timestamp: string;
  turnId?: string;
  transcriptState?: SessionMessage['transcriptState'];
} & ({ content: string; blocks?: SessionHistoryBlock[] } | { content?: never; blocks: SessionHistoryBlock[] });

type SessionHistoryProjection = 'text' | 'history' | 'history-wire' | 'desktop';
export interface SessionTextPageInput {
  sessionId: string;
  limit?: number;
  before?: string;
  after?: string;
  around?: string;
  offset?: number;
  projection?: SessionHistoryProjection;
  window?: import('../shared/sessionQuotes').HistoryWindowRequest;
}

function structuredBlocks(content: string): Record<string, unknown>[] | null {
  const trimmed = content.trim();
  if (!trimmed.startsWith('[') || !trimmed.includes('"type"')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new SessionTextProjectionError(
      'SESSION_CONTENT_UNREADABLE',
      'A structured transcript message is malformed and cannot be projected safely.',
    );
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every(
      (block) =>
        block &&
        typeof block === 'object' &&
        typeof (block as { type?: unknown }).type === 'string' &&
        ((block as { type: string }).type !== 'text' ||
          typeof (block as { text?: unknown }).text === 'string'),
    )
  ) {
    throw new SessionTextProjectionError(
      'SESSION_CONTENT_UNREADABLE',
      'A structured transcript message is malformed and cannot be projected safely.',
    );
  }
  return parsed as Record<string, unknown>[];
}

export function strictAssistantText(content: string): string {
  const blocks = structuredBlocks(content);
  return blocks ? joinAssistantText(blocks) : content;
}

function joinAssistantText(blocks: Record<string, unknown>[]): string {
  return blocks
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('\n\n');
}

function projectAssistantHistory(blocks: Record<string, unknown>[]): SessionHistoryBlock[] | undefined {
  const result: SessionHistoryBlock[] = [];
  let hasTool = false;
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      result.push({ type: 'text', text: block.text });
    } else if (block.type === 'tool_use' || block.type === 'server_tool_use') {
      const tool = block.tool;
      // Product history uses tool.name. Some legacy rows use the SDK block shape.
      const name = tool && typeof tool === 'object' && 'name' in tool ? tool.name : block.name;
      if (typeof name === 'string' && name.trim()) {
        result.push({ type: 'tool_call', name });
        hasTool = true;
      }
    }
  }
  return hasTool ? result : undefined;
}

// Legacy transcripts can contain real arrays or serialized product
// envelopes. Ordinary user-authored JSON, including block-shaped text, is literal.
export function userHistoryText(value: unknown): string {
  let raw = value;
  if (typeof value === 'string') {
    if (!value.trimStart().startsWith('[') || !value.includes('<system-reminder>')) return value;
    try { raw = JSON.parse(value); } catch { return value; }
    if (!Array.isArray(raw) || typeof raw[0]?.text !== 'string' || !raw[0].text.trimStart().startsWith('<system-reminder>')) return value;
  }
  if (!Array.isArray(raw)) throw new SessionTextProjectionError('SESSION_CONTENT_UNREADABLE', 'Invalid message body.');
  return raw.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n\n');
}

function strictUserText(content: string): string {
  // A user can intentionally send JSON that resembles an assistant block
  // array. Without a typed persisted discriminator, parsing that text would
  // corrupt the user's own words and pagination anchors. Match the chat bubble:
  // visible tail first, then the displayable send.request payload; other pure
  // reminders remain hidden, including result/watch control events.
  const reminder = parseLeadingSystemReminder(content);
  return reminder.visibleText || parseSessionSendRequestDisplay(reminder)?.payload || '';
}

export function projectSessionTextMessage(
  message: SessionMessage,
  projection: SessionHistoryProjection = 'history',
): SessionTextMessage | null {
  if (message.silentHeartbeat || (message.role !== 'user' && message.role !== 'assistant')) return null;
  if (message.role === 'user') message = {...message, content: userHistoryText(message.content)};
  if (message.role === 'assistant' && Array.isArray(message.content)) {
    if (!message.content.length) return null;
    if (!message.content.every(block => block && typeof block.type === 'string')) {
      throw new SessionTextProjectionError('SESSION_CONTENT_UNREADABLE', 'Invalid assistant blocks.');
    }
    message = { ...message, content: JSON.stringify(message.content) };
  }
  if (typeof message.content !== 'string') {
    throw new SessionTextProjectionError('SESSION_CONTENT_UNREADABLE', 'Invalid message body.');
  }
  const assistantBlocks = message.role === 'assistant' ? structuredBlocks(message.content) : null;
  const blocks = assistantBlocks && projection !== 'text' ? projectAssistantHistory(assistantBlocks) : undefined;
  const identity = {
    id: message.id,
    role: message.role,
    // V1 messages can predate timestamps. The get contract represents an
    // unknown time as an empty string, never a synthesized date.
    timestamp: typeof message.timestamp === 'string' && message.timestamp.length <= 128 ? message.timestamp : '',
    ...(message.turnId && message.turnId.length <= 256 ? { turnId: message.turnId } : {}),
    ...(message.transcriptState
      ? { transcriptState: message.transcriptState }
      : {}),
  };
  if (blocks) {
    return projection === 'history-wire' ? { ...identity, blocks }
      : { ...identity, content: sessionHistoryText(blocks), blocks };
  }
  const content = message.role === 'user' ? strictUserText(message.content)
    : assistantBlocks ? joinAssistantText(assistantBlocks) : message.content;
  return content.trim() ? { ...identity, content } : null;
}

export function mergeSessionMessagesByIdentity(
  diskMessages: SessionMessage[],
  memoryMessages: SessionMessage[] | undefined,
  streamingMessage: SessionMessage | null | undefined,
): SessionMessage[] {
  const identifiable = (message: SessionMessage) => typeof message?.id === 'string'
    && message.id.length > 0 && message.id.length <= 256 && message.id.trim() === message.id;
  const merged = diskMessages.filter(identifiable);
  const indexById = new Map(
    merged.map((message, index) => [message.id, index]),
  );
  for (const message of memoryMessages ?? []) {
    if (!identifiable(message)) continue;
    const index = indexById.get(message.id);
    if (index === undefined) {
      indexById.set(message.id, merged.length);
      merged.push(message);
    } else {
      merged[index] = message;
    }
  }
  if (streamingMessage && identifiable(streamingMessage)) {
    const index = indexById.get(streamingMessage.id);
    if (index === undefined) merged.push(streamingMessage);
    else merged[index] = streamingMessage;
  }
  return merged;
}

export function paginateSessionTextMessages(
  projected: SessionTextMessage[],
  input: Omit<SessionTextPageInput, 'sessionId'> & { limit: number },
): { messages: SessionTextMessage[]; hasMoreBefore: boolean; hasMoreAfter: boolean; offset?: number; nextOffset?: number | null } {
  const { limit, before, after, around, offset } = input;
  const anchors = [before, after, around].filter(value => value !== undefined);
  if (anchors.length > 1 || anchors.some(id => typeof id !== 'string' || !id.trim())
    || (offset !== undefined && (!around || limit !== 1 || !Number.isSafeInteger(offset) || offset < 0))) {
    throw new SessionTextProjectionError('SESSION_ANCHOR_INVALID', 'Choose one direction. A text offset requires --around and reads one message.');
  }
  const position = anchors.length ? projected.findIndex(message => message.id === anchors[0]) : projected.length;
  if (position < 0) {
    throw new SessionTextProjectionError(
      before ? 'SESSION_BEFORE_ANCHOR_NOT_FOUND' : 'SESSION_ANCHOR_NOT_FOUND',
      'The transcript message no longer exists in the readable history. Search again.',
    );
  }
  if (offset !== undefined) {
    const { blocks, ...message } = projected[position];
    const text = message.content ?? sessionHistoryText(blocks ?? []);
    let cursor = 0;
    let content = '';
    let more = false;
    for (const character of text) {
      if (cursor >= offset + NETWORK_BUDGETS.historyWindowCharacters) { more = true; break; }
      if (cursor >= offset) content += character;
      cursor++;
    }
    if (cursor <= offset) throw new SessionTextProjectionError('SESSION_ANCHOR_NOT_FOUND', 'Text offset is outside this message. Search again.');
    return {
      messages: [{ ...message, content }], offset,
      nextOffset: more ? cursor : null,
      hasMoreBefore: position > 0, hasMoreAfter: position + 1 < projected.length,
    };
  }
  const start = after ? position + 1 : around
    ? Math.max(0, Math.min(position - Math.floor((limit - 1) / 2), projected.length - limit))
    : Math.max(0, position - limit);
  const end = after || around ? Math.min(projected.length, start + limit) : position;
  return { messages: projected.slice(start, end), hasMoreBefore: start > 0, hasMoreAfter: end < projected.length };
}

export async function readLocalSessionTextPage(input: SessionTextPageInput): Promise<Record<string, unknown>> {
  const limit = input.limit ?? 5;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new SessionTextProjectionError(
      'SESSION_LIMIT_INVALID',
      '--limit must be an integer from 1 to 500.',
    );
  }
  const engine = getSessionEngine();
  const session = await getSessionData(input.sessionId);
  const overlay = engine.getLiveSessionOverlay(input.sessionId);
  if (!session && !overlay.isActive) {
    throw new SessionTextProjectionError(
      'SESSION_NOT_FOUND',
      'Session not found.',
    );
  }
  if (
    session &&
    !isHistoryVisibleSession(session) &&
    !(overlay.isActive && session.materializationState === 'prepared')
  ) {
    throw new SessionTextProjectionError(
      'SESSION_NOT_FOUND',
      'Session not found.',
    );
  }

  const storedMessages = session?.messages ?? [];
  const baseMessages =
    session?.transcriptFormat === 2 && overlay.isActive ? [] : storedMessages;
  const merged = mergeSessionMessagesByIdentity(
    baseMessages,
    overlay.isActive ? overlay.inMemoryMessages : undefined,
    overlay.isActive ? overlay.liveStreamingMessage : undefined,
  );
  const projected: SessionTextMessage[] = [];
  for (const message of merged) {
    try {
      const visible = projectSessionTextMessage(message, input.projection);
      if (visible) projected.push(visible);
    } catch (error) {
      // Preserve the failure for an unreadable anchor. An unrelated damaged
      // row cannot hide a valid search hit and never consumes a visible slot.
      if (!(error instanceof SessionTextProjectionError) || error.code !== 'SESSION_CONTENT_UNREADABLE'
        || [input.around, input.before, input.after].some(id => id && id === message.id)
        || !(input.around || input.after || input.before)) throw error;
    }
  }

  const page = paginateSessionTextMessages(projected, { ...input, limit });
  const sizes = page.messages.map(message => Buffer.byteLength(JSON.stringify(message)));
  const max = NETWORK_BUDGETS.objectBytes - NETWORK_BUDGETS.controlBytes;
  if (sizes.reduce((sum, bytes) => sum + bytes, 0) > max) {
    const large = page.messages[sizes.indexOf(Math.max(...sizes))];
    throw new SessionTextProjectionError('SESSION_RESULT_TOO_LARGE',
      `Reduce --limit or read one message with --around ${large.id} --offset 0.`);
  }
  return {
    success: true,
    session: {
      id: input.sessionId,
      ...page,
      isLive: overlay.isActive,
      liveSessionState: overlay.isActive ? projectSessionActivity(engine.getLiveSessionState()) : null,
      snapshotRevision: overlay.snapshotRevision ?? 0,
    },
  };
}

export async function readSessionTextPage(
  input: SessionTextPageInput,
  readInactive: typeof readLocalSessionTextPage = readLocalSessionTextPage,
): Promise<Record<string, unknown>> {
  const ownerResult = await managementApi(
    '/api/session/text-page',
    'POST',
    { ...input, projection: input.projection ?? 'history' },
    { timeoutMs: 18_000 },
  );
  if (ownerResult.ok !== true) {
    const ownerCode = typeof ownerResult.code === 'string'
      ? ownerResult.code.toUpperCase()
      : 'SESSION_OWNER_UNAVAILABLE';
    throw new SessionTextProjectionError(
      ownerCode.startsWith('SESSION_')
        ? ownerCode
        : 'SESSION_OWNER_UNAVAILABLE',
      typeof ownerResult.error === 'string'
        ? ownerResult.error
        : 'The target Session owner is unavailable.',
    );
  }
  if (ownerResult.active === true) {
    const result = ownerResult.result;
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new SessionTextProjectionError(
        'SESSION_CONTENT_UNREADABLE',
        'The target Session owner returned an invalid text projection.',
      );
    }
    return result as Record<string, unknown>;
  }
  return readInactive(input);
}
