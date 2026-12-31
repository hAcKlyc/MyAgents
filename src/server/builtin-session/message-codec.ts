import { browserResultPreview, isProductBrowserTool, PLAYWRIGHT_RESULT_SENTINEL } from '../../shared/browserTools';
import { parseStoredAssistantBlocks } from '../../shared/sessionTranscript';
import type { SessionMessage } from '../types/session';
import type { ContentBlock, MessageWire } from './types';

/** Product filtering is identical for legacy rows and V2 full-block confirmation. */
export { PLAYWRIGHT_RESULT_SENTINEL };

export function stripPlaywrightResults(content: ContentBlock[]): ContentBlock[] {
  return content.map(block => {
    if (
      block.type === 'tool_use' &&
      block.tool && isProductBrowserTool(block.tool.name) &&
      block.tool.result &&
      block.tool.result !== PLAYWRIGHT_RESULT_SENTINEL
    ) {
      return { ...block, tool: { ...block.tool, result: browserResultPreview(block.tool.result) } };
    }
    return block;
  });
}

export function messageWireToSessionMessage(msg: MessageWire): SessionMessage {
  const contentForDisk = typeof msg.content === 'string'
    ? msg.content
    : JSON.stringify(stripPlaywrightResults(msg.content));
  const isAssistant = msg.role === 'assistant';
  return {
    id: msg.id,
    role: msg.role,
    content: contentForDisk,
    timestamp: msg.timestamp,
    ...(msg.turnId ? { turnId: msg.turnId } : {}),
    ...(msg.transcriptState ? { transcriptState: msg.transcriptState } : {}),
    ...(msg.messageKind ? { messageKind: msg.messageKind } : {}),
    sdkUuid: msg.sdkUuid,
    sdkInputUuid: msg.sdkInputUuid,
    sdkRetryInputUuids: msg.sdkRetryInputUuids,
    attachments: msg.attachments?.map((att) => ({
      id: att.id,
      name: att.name,
      mimeType: att.mimeType,
      path: att.relativePath ?? '',
    })),
    metadata: msg.metadata,
    desktopQuery: msg.desktopQuery,
    usage: isAssistant ? msg.usage : undefined,
    toolCount: isAssistant ? msg.toolCount : undefined,
    durationMs: isAssistant ? msg.durationMs : undefined,
    completedAt: isAssistant ? msg.completedAt : undefined,
    ...(isAssistant && msg.silentHeartbeat ? { silentHeartbeat: msg.silentHeartbeat } : {}),
  };
}

export function sessionMessageToMessageWire(storedMsg: SessionMessage): MessageWire {
  const blocks = parseStoredAssistantBlocks(storedMsg.role, storedMsg.content);
  return {
    id: storedMsg.id,
    role: storedMsg.role,
    content: (blocks as ContentBlock[] | null) ?? storedMsg.content,
    timestamp: storedMsg.timestamp,
    ...(storedMsg.turnId ? { turnId: storedMsg.turnId } : {}),
    ...(storedMsg.transcriptState ? { transcriptState: storedMsg.transcriptState } : {}),
    ...(storedMsg.messageKind ? { messageKind: storedMsg.messageKind } : {}),
    sdkUuid: storedMsg.sdkUuid,
    sdkInputUuid: storedMsg.sdkInputUuid,
    sdkRetryInputUuids: storedMsg.sdkRetryInputUuids,
    attachments: storedMsg.attachments?.map((att) => ({
      id: att.id,
      name: att.name,
      size: 0,
      mimeType: att.mimeType,
      relativePath: att.path,
    })),
    metadata: storedMsg.metadata,
    desktopQuery: storedMsg.desktopQuery,
    usage: storedMsg.usage,
    toolCount: storedMsg.toolCount,
    durationMs: storedMsg.durationMs,
    completedAt: storedMsg.completedAt,
    ...(storedMsg.silentHeartbeat ? { silentHeartbeat: storedMsg.silentHeartbeat } : {}),
  };
}
