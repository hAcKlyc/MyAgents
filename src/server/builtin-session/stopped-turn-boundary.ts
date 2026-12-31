import type { SessionMessage as SdkMessage } from '@anthropic-ai/claude-agent-sdk';
import type { TranscriptProjection } from '../../shared/sessionTranscript';
import type { SessionMessage } from '../../shared/types/session-message';
import { isBuiltinNativeUserRecord } from '../utils/builtin-user-anchors';

type NativeMessage = Pick<SdkMessage, 'type' | 'uuid' | 'message' | 'parent_tool_use_id'>;

/** Direct sends are visible before the Query starts. If a probe failed,
 * their undispatched rows may also survive a cold reopen. They cannot move
 * the explicit resume point past the last stopped turn. */
export function stoppedBuiltinTail(projection: TranscriptProjection, explicit = false) {
  const rows = [...projection.messages.values()];
  const tail = rows.findLast(row => {
    const status = row.turnId ? projection.turns.get(row.turnId)?.status : undefined;
    if (status === 'running' && row.role === 'user') return false;
    if (explicit && (status === 'error' || status === 'interrupted')
      && (row.role === 'user' || row.messageKind === 'diagnostic')) return false;
    return true;
  });
  if (tail?.turnId && projection.turns.get(tail.turnId)?.status === 'stopped') return tail;
}

/** Stop keeps the input and any completed tool calls on the native branch.
 * Resolve that exact turn, never the SDK's arbitrary newest message. A tool
 * result is a context boundary only, never a user or file checkpoint. */
export function stoppedBuiltinResumeAt(
  projection: TranscriptProjection,
  tail: Pick<SessionMessage, 'id' | 'role' | 'turnId' | 'sdkUuid'>,
  native: readonly NativeMessage[],
  previous?: string,
): string | undefined {
  const turn = tail.turnId ? projection.turns.get(tail.turnId) : undefined;
  if (!turn || turn.status !== 'stopped' || !turn.rootUserMessageId) return;
  const root = projection.messages.get(turn.rootUserMessageId);
  if (root?.role !== 'user' || root.turnId !== turn.id || (tail.role === 'user' && tail.id !== root.id)) return;
  const receipt = root.sdkInputUuid ?? root.sdkUuid;
  const start = native.findIndex(row => row.uuid === receipt && isBuiltinNativeUserRecord(row));
  if (start < 0) return;
  let end = start;
  const last = native.length - 1;
  if (tail.role === 'assistant' && tail.sdkUuid) {
    end = native.findIndex(row => row.type === 'assistant' && !row.parent_tool_use_id && row.uuid === tail.sdkUuid);
    if (end <= start) return;
  } else if (native[last].uuid === root.sdkRetryInputUuids?.at(-1) && isBuiltinNativeUserRecord(native[last])) {
    // Stop may arrive during the retry's first text delta. Verify every
    // intervening input below before accepting that final retry.
    end = last;
  } else if (tail.role === 'assistant' && start !== last) {
    // An unstamped UI fragment alone cannot identify native content.
    return;
  }
  if (end > start) {
    // The last assistant can be a tool_use. Slicing there strands its result
    // and invites the model to execute the tool again.
    const tools = new Set<string>();
    let retry = 0;
    for (let index = start + 1; index <= end; index++) {
      const row = native[index];
      if (row.type === 'user' && !isToolResult(row, tools)) {
        if (row.uuid !== root.sdkRetryInputUuids?.[retry] || !isBuiltinNativeUserRecord(row)) return;
        retry++;
      }
      if (row.type === 'assistant') {
        for (const block of blocks(row)) {
          if (block?.type === 'tool_use' && typeof block.id === 'string') tools.add(block.id);
        }
      }
    }
    while (isToolResult(native[end + 1], tools)) end++;
  }
  if (previous) {
    const prior = native.findIndex(row => row.uuid === previous);
    if (prior < 0 || prior > end) return;
  }
  return native[end].uuid;
}

function blocks(row: NativeMessage) {
  const content = (row.message as { content?: unknown } | null)?.content;
  return Array.isArray(content) ? content : [];
}

function isToolResult(row: NativeMessage | undefined, tools: ReadonlySet<string>): boolean {
  if (row?.type !== 'user' || row.parent_tool_use_id) return false;
  const content = blocks(row);
  return content.length > 0 && content.every(block => block?.type === 'tool_result' && tools.has(block.tool_use_id));
}
