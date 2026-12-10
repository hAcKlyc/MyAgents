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

type SessionHistoryProjection = 'text' | 'history' | 'history-wire';
export interface SessionTextPageInput {
  sessionId: string;
  limit?: number;
  before?: string;
  projection?: SessionHistoryProjection;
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
  if (message.role !== 'user' && message.role !== 'assistant') return null;
  const assistantBlocks = message.role === 'assistant' ? structuredBlocks(message.content) : null;
  const blocks = assistantBlocks && projection !== 'text' ? projectAssistantHistory(assistantBlocks) : undefined;
  const identity = {
    id: message.id,
    role: message.role,
    timestamp: message.timestamp,
    ...(message.turnId ? { turnId: message.turnId } : {}),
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
  const merged = [...diskMessages];
  const indexById = new Map(
    merged.map((message, index) => [message.id, index]),
  );
  for (const message of memoryMessages ?? []) {
    const index = indexById.get(message.id);
    if (index === undefined) {
      indexById.set(message.id, merged.length);
      merged.push(message);
    } else {
      merged[index] = message;
    }
  }
  if (streamingMessage) {
    const index = indexById.get(streamingMessage.id);
    if (index === undefined) merged.push(streamingMessage);
    else merged[index] = streamingMessage;
  }
  return merged;
}

export function paginateSessionTextMessages(
  projected: SessionTextMessage[],
  input: { limit: number; before?: string },
): { messages: SessionTextMessage[]; hasMoreBefore: boolean } {
  let end = projected.length;
  if (input.before) {
    end = projected.findIndex((message) => message.id === input.before);
    if (end < 0) {
      throw new SessionTextProjectionError(
        'SESSION_BEFORE_ANCHOR_NOT_FOUND',
        'The --before transcript message no longer exists in the readable text history. Read the latest page again.',
      );
    }
  }
  const start = Math.max(0, end - input.limit);
  return {
    messages: projected.slice(start, end),
    hasMoreBefore: start > 0,
  };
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
  const projected = merged
    .map(message => projectSessionTextMessage(message, input.projection))
    .filter((message): message is SessionTextMessage => message !== null);

  const { messages, hasMoreBefore } = paginateSessionTextMessages(projected, {
    limit,
    before: input.before,
  });
  return {
    success: true,
    session: {
      id: input.sessionId,
      messages,
      hasMoreBefore,
      isLive: overlay.isActive,
      liveSessionState: overlay.isActive ? projectSessionActivity(engine.getLiveSessionState()) : null,
      snapshotRevision: overlay.snapshotRevision ?? 0,
    },
  };
}

export async function readSessionTextPage(input: SessionTextPageInput): Promise<Record<string, unknown>> {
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
  return readLocalSessionTextPage(input);
}
