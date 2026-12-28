import { antigravityToolTelemetryName } from '../../shared/antigravityToolTelemetry';
import { perfMark } from '@/utils/perfMark';
import { releaseTabSession } from '@/api/tauriClient';
import { transitionDesktopSession } from './desktopSessionTransition';
import { LOG_SESSION_HEADER } from '../../shared/types/log';
import { messageCompletionParams } from '@/analytics/conversation';
import type { AskUserQuestionAnswers } from '../../shared/types/askUserQuestion';
import { NATIVE_RESUME_BOUNDARY_MESSAGE } from '../../shared/nativeResumeBoundary';
import { useToastOptional } from '@/components/Toast';
import {
  appendStreamingText,
  completeStreamingText,
} from '@/utils/streamingTextBlocks';
import {
  sameAsyncQuestionReply,
  type AsyncQuestionSet,
  type AsyncQuestionReply,
} from '../../shared/asyncUserQuestions';
/**
 * TabProvider - Provides isolated state for each Tab
 *
 * Each TabProvider instance manages:
 * - Its own Sidecar instance (per-Tab isolation)
 * - Its own SSE connection
 * - Its own message history
 * - Its own loading/session state
 * - Its own logs and system info
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import type { ReactNode, SetStateAction } from 'react';

import {
  track,
  consumePendingSessionBirth,
  peekPendingSessionBirth,
  setPendingSessionBirth,
  hashAgentNameSync,
  birthContextForSurface,
} from '@/analytics';
import type { PendingSessionBirthContext } from '@/analytics';
import { desktopSessionBirthProperties } from '@/analytics/pendingSurface';
import { useConfigData } from '@/config/useConfigData';
import { getProjectAgent } from '@/config/services/agentConfigService';
import { notifyConfigChanged } from '@/config/services/appConfigService';
import {
  normalizeRuntime,
  resolveEffectiveRuntime,
} from '@/utils/sessionOpenPlan';
import {
  runtimeSourceForRuntimeType,
  type RuntimeDiagnostics,
  type RuntimeSource,
  type RuntimeType,
} from '@/../shared/types/runtime';
import { updateSession } from '@/api/sessionClient';
import type { SessionMetadata } from '@/api/sessionClient';
import {
  originFromDesktopSurface,
} from '../../shared/session-origin';
import {
  createSseConnection,
  type SseConnection,
  type SseEventMetadata,
} from '@/api/SseConnection';
import type { ImageAttachment } from '@/components/SimpleChatInput';
import { useBlockBulkClose } from '@/tab-workspace/bulkClose';
import type { PermissionRequest } from '@/components/PermissionPrompt';
import type {
  AskUserQuestionRequest,
  AskUserQuestion,
} from '../../shared/types/askUserQuestion';
import type {
  ExitPlanModeRequest,
  EnterPlanModeRequest,
  ExitPlanModeAllowedPrompt,
} from '../../shared/types/planMode';
import { CUSTOM_EVENTS, createPendingSessionId, isPendingSessionId } from '../../shared/constants';
import {
  TabContext,
  TabApiContext,
  TabActiveContext,
  type AdoptMigratedSessionOptions,
  type CurrentSessionRestoreResult,
  type LoadOlderMessagesOptions,
  type SessionState,
  type SystemNotice,
  type TabContextValue,
  type TabApiContextValue,
} from './TabContext';
import {
  appendUniqueMessageById,
  upsertMessageById,
  updateMessageById,
  shouldAcceptLiveTurnEvent,
  shouldSkipHistoryReplay,
  shouldClearHistoryOnInit,
  reconcileLiveRecoveryHistory,
  normalizeSessionMessageContent,
  isRestoreActionBlocked,
  resolvePersistedRestoreMode,
} from './sessionRestoreGuards';
import {
  classifySessionActivity,
  decideSystemInitSessionId,
  decidePersistedContextUsageSeed,
  shouldAcceptSessionScopedSseSnapshot,
  shouldPreserveSnapshotOnPendingBirthPropSync,
} from './sessionScopedEventGuards';
import { isSubagentContainerTool } from '@/components/tools/toolBadgeConfig';
import type {
  AgentStatusTodoSnapshot,
  Message,
  MessageAttachment,
  ContentBlock,
  ToolUseSimple,
  ToolInput,
  TaskStats,
  SubagentToolCall,
  ProviderToolUsePayload,
} from '@/types/chat';
import type { ToolUse } from '@/types/stream';
import type { SystemInitInfo } from '../../shared/types/system';
import {
  finalizeResidualSubagentCall,
  type SubagentLifecycle,
} from '../../shared/types/subagent-lifecycle';
import type { ContextUsage } from '../../shared/types/context-usage';
import type { TerminalReason } from '../../shared/terminalReason';
import type { SlashCommand } from '../../shared/slashCommands';
import type { LogEntry } from '@/types/log';
import { applySubagentLifecycleToContent } from '@/components/tools/subagentActivity';
import type { ProviderRoute } from '../../shared/providerRoute';
import type { ProductSystemSkillRequirement } from '../../shared/systemSkills';
import { stripLeadingSystemReminder } from '../../shared/systemReminder';
import { deriveSessionTitle } from '../../shared/sessionTitle';
import {
  reduceMcpEffectiveSnapshot,
  type McpEffectiveSnapshot,
} from '../../shared/mcpEffectiveState';
import {
  COLD_HISTORY_REPLAY_KIND,
  LIVE_USER_ECHO_REPLAY_KIND,
  type ChatMessageReplayPayload,
} from '../../shared/chatMessageReplay';
import {
  imagePayloadForSend,
  mergeAttachmentPreviews,
} from './userImageAttachmentProjection';
import { parsePartialJson } from '@/utils/parsePartialJson';
import { useQueryElapsedClock } from '@/hooks/useQueryElapsedClock';
import {
  enqueuePermissionRequest,
  peekPermissionRequest,
  removePermissionRequest,
} from '@/utils/permissionQueue';
import { i18n } from '@/i18n';
import { useTranscriptSaveToast } from './useTranscriptSaveToast';
import { TranscriptPage } from './transcriptPage';
import { applyTranscriptDisplayOperation } from './transcriptDisplay';
import {
  transcriptToolBatchUpdater,
  TRANSCRIPT_TOOL_DISPLAY_EVENTS,
} from './transcriptToolDisplay';
import type {
  TranscriptOperation,
  TranscriptSaveStatus,
} from '../../shared/sessionTranscript';
import { appendFrontendLog, setCurrentTabId } from '@/utils/frontendLogger';
import {
  getTabServerUrl,
  sessionSidecarFetch,
  isTauri,
  getSessionPort,
  resetTabServerUrlCache,
  setActiveCorrelation,
} from '@/api/tauriClient';
import { fetchJsonLargeValueRef } from '@/api/largeValueRef';
import { resolveAttachmentUrl } from '@/utils/attachmentUrl';
import {
  isResetSessionBirth,
  shouldDegradedLoad,
  shouldReuseSseSubscriptionForSessionChange,
} from '@/utils/optionResolve';
import { getSessionDisplayText } from '@/utils/sessionDisplay';
import { listenWithCleanup } from '@/utils/tauriListen';
import type { PermissionMode } from '@/config/types';
import type { QueuedImageInfo, QueuedMessageInfo } from '@/types/queue';
import {
  notifyPermissionRequest,
  notifyAskUserQuestion,
  notifyPlanModeRequest,
  shouldNotifyUser,
} from '@/services/notificationService';
import {
  setBackgroundTaskStatus,
  getBackgroundTaskDescription,
  clearAllBackgroundTaskStatuses,
  registerBackgroundTask,
} from '@/utils/backgroundTaskStatus';
import {
  countVisibleChatTimelineRows,
  projectOptimisticUserMessages,
  shiftFirstItemIndexForVisiblePrepend,
} from '@/utils/chatTimelineRows';
import {
  EMPTY_LIVE_REVISION_FENCE,
  beginLiveRevisionRestore,
  completeLiveRevisionRestore,
  ingestLiveRevisionEvent,
  type LiveRevisionFence,
} from './liveRevisionFence';

// Pattern 3 §3.2.2 — display cap on streaming tool results. The renderer
// truncates the inline result to this many characters; the full result is
// available on completion (and Pattern 2's maybeSpill makes it accessible
// via the /refs/:id endpoint when oversize).
const TOOL_RESULT_DISPLAY_CAP = 8 * 1024;
const TOOL_RESULT_TAIL_KEEP = 1024;

function replaceFinalToolInput(
  message: Message,
  toolId: string,
  input: Record<string, unknown>,
): Message {
  if (message.role !== 'assistant' || typeof message.content === 'string')
    return message;
  const toolIdx = message.content.findIndex(
    (block) => isToolBlock(block) && block.tool?.id === toolId,
  );
  if (toolIdx === -1) return message;
  const block = message.content[toolIdx];
  if (!isToolBlock(block) || !block.tool) return message;
  const updated = [...message.content];
  updated[toolIdx] = {
    ...block,
    tool: {
      ...block.tool,
      input,
      inputJson: undefined,
      parsedInput: input as ToolInput,
    },
  };
  return { ...message, content: updated };
}

function appText(key: string, options?: Record<string, unknown>): string {
  return String(i18n.t(`app:${key}`, options));
}

function queueDisplayText(raw: string): string {
  const visible = stripLeadingSystemReminder(raw).trim();
  return visible || appText('tabProvider.hiddenSystemMessage');
}

type QueueSnapshotItem = Pick<QueuedMessageInfo,
  'clientRequestId' | 'isInFlight' | 'deliveryMode' | 'asyncQuestionReply' |
  'sessionQuotes' | 'agentMentions' | 'primaryContext' | 'canCancel' | 'canForceExecute'
> & { id: string; messagePreview: string };

function restoreQueueSnapshot(previous: QueuedMessageInfo[], snapshot: QueueSnapshotItem[]): QueuedMessageInfo[] {
  return snapshot.map(item => {
    const local = item.clientRequestId
      ? previous.find(row => row.clientRequestId === item.clientRequestId)
      : undefined;
    return {
      ...item,
      queueId: item.id,
      text: local?.text ?? item.messagePreview,
      timestamp: local?.timestamp ?? Date.now(),
      images: local?.images,
    };
  });
}

function analyticsRuntimeSource(
  runtime: RuntimeType,
  runtimeSource: RuntimeSource | null | undefined,
): RuntimeSource | null {
  return runtimeSourceForRuntimeType(runtime, runtimeSource) ?? null;
}

function imageAttachmentName(img: ImageAttachment): string {
  return img.name || img.file.name;
}

function imageAttachmentMimeType(img: ImageAttachment): string {
  return img.mimeType || img.file.type || 'application/octet-stream';
}

function imageAttachmentSize(img: ImageAttachment): number {
  return img.sizeBytes ?? img.file.size;
}

function queuedImageInfo(img: ImageAttachment): QueuedImageInfo {
  return {
    id: img.id,
    name: imageAttachmentName(img),
    preview: img.preview,
    mimeType: imageAttachmentMimeType(img),
    sizeBytes: imageAttachmentSize(img),
    source: img.source,
    relativePath: img.relativePath,
  };
}

type WireMessageAttachment = {
  id: string;
  name: string;
  size?: number;
  mimeType: string;
  path?: string;
  relativePath?: string;
  savedPath?: string;
  previewUrl?: string;
  isImage?: boolean;
};

type WireMessageUsage = NonNullable<Message['usage']>;

type WireSessionMessage = {
  desktopQuery?: Message['desktopQuery'];
  turnId?: string;
  transcriptState?: Message['transcriptState'];
  silentHeartbeat?: true;
  asyncQuestionReply?: AsyncQuestionReply;
  id: string;
  role: 'user' | 'assistant';
  content: string | ContentBlock[];
  timestamp: string;
  sdkUuid?: string;
  runtimeTurnAnchor?: Message['runtimeTurnAnchor'];
  metadata?: Message['metadata'];
  attachments?: WireMessageAttachment[];
  usage?: WireMessageUsage;
  toolCount?: number;
  durationMs?: number | null;
  completedAt?: string;
};

type PersistedRestoreMode = 'initial' | 'live-recovery';

// A metadata GET can outlive a desktop PATCH. Restore the history normally,
// but never replace a newer selection committed while the read was in flight.
function metadataAfterRead(
  current: SessionMetadata | null,
  before: SessionMetadata | null,
  incoming: SessionMetadata,
): SessionMetadata {
  if (current?.id === incoming.id && current.configSnapshotAt &&
      current !== before && current.configSnapshotAt >= (incoming.configSnapshotAt ?? '')) {
    return current;
  }
  return incoming;
}

type PersistedRestoreLifecycle = {
  phase: 'inactive' | 'restoring' | 'ready' | 'failed';
  mode: PersistedRestoreMode;
  transcriptRecovery?: 'incomplete' | 'unavailable';
  sessionId: string | null;
  restoreToken: number;
  connectionGeneration: number;
  error: string | null;
};

type AssistantCompletionPatch = {
  realId?: string;
  sdkUuid?: string;
  usage?: Message['usage'];
  toolCount?: number;
  durationMs?: number;
  completedAt?: string;
  silentHeartbeat?: true;
  runtimeTurnAnchor?: Message['runtimeTurnAnchor'];
};

function applyAssistantCompletionPatch(
  message: Message,
  patch: AssistantCompletionPatch | undefined,
): Message {
  if (!patch || message.role !== 'assistant') return message;
  const needsUuid = patch.sdkUuid && message.sdkUuid !== patch.sdkUuid;
  const needsId = patch.realId && message.id !== patch.realId;
  const needsUsage = patch.usage && message.usage !== patch.usage;
  const needsToolCount =
    patch.toolCount !== undefined && message.toolCount !== patch.toolCount;
  const needsDuration =
    patch.durationMs !== undefined && message.durationMs !== patch.durationMs;
  const needsCompletedAt = patch.completedAt !== undefined && message.completedAt !== patch.completedAt;
  const needsRuntimeTurnAnchor =
    patch.runtimeTurnAnchor !== undefined &&
    message.runtimeTurnAnchor !== patch.runtimeTurnAnchor;
  if (
    !needsUuid &&
    !needsId &&
    !needsUsage &&
    !needsToolCount &&
    !needsDuration &&
    !needsCompletedAt &&
    !needsRuntimeTurnAnchor &&
    (!patch.silentHeartbeat || message.silentHeartbeat)
  )
    return message;
  return {
    ...message,
    ...(needsId ? { id: patch.realId } : {}),
    ...(needsUuid ? { sdkUuid: patch.sdkUuid } : {}),
    ...(patch.usage ? { usage: patch.usage } : {}),
    ...(patch.toolCount !== undefined ? { toolCount: patch.toolCount } : {}),
    ...(patch.durationMs !== undefined ? { durationMs: patch.durationMs } : {}),
    ...(patch.completedAt !== undefined ? { completedAt: patch.completedAt } : {}),
    ...(patch.silentHeartbeat ? { silentHeartbeat: patch.silentHeartbeat } : {}),
    ...(patch.runtimeTurnAnchor
      ? { runtimeTurnAnchor: patch.runtimeTurnAnchor }
      : {}),
  };
}

// Force-close incomplete thinking/tool blocks on an assistant message before it
// moves into history. Shared by moveStreamingToHistory (turn terminal) and the
// queue:started midTurnBreak split — a force-send interrupts the old turn, so the
// snapshot must mark its thinking as stopped rather than leave it "in progress".
function finalizeAssistantForHistory(
  msg: Message,
  status: 'completed' | 'stopped' | 'failed',
): Message {
  if (msg.role !== 'assistant' || !Array.isArray(msg.content)) return msg;
  const statusFlags =
    status === 'stopped'
      ? { isStopped: true }
      : status === 'failed'
        ? { isFailed: true }
        : {};
  const hasIncomplete = msg.content.some(
    (b) =>
      (b.type === 'thinking' && !b.isComplete) ||
      ((b.type === 'tool_use' || b.type === 'server_tool_use') &&
        b.tool?.isLoading),
  );
  if (!hasIncomplete) return msg;
  return {
    ...msg,
    content: msg.content.map((block) => {
      if (block.type === 'thinking' && !block.isComplete) {
        return {
          ...block,
          isComplete: true,
          ...statusFlags,
          thinkingDurationMs: block.thinkingStartedAt
            ? Date.now() - block.thinkingStartedAt
            : undefined,
        };
      }
      if (
        (block.type === 'tool_use' || block.type === 'server_tool_use') &&
        block.tool?.isLoading
      ) {
        return {
          ...block,
          tool: { ...block.tool, isLoading: false, ...statusFlags },
        };
      }
      return block;
    }),
  };
}

function normalizeFiniteNumber(
  value: number | null | undefined,
): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function normalizeTurnDurationMs(
  value: number | null | undefined,
): number | undefined {
  return normalizeFiniteNumber(value);
}

function getAssistantTurnMetrics(
  msg: Pick<WireSessionMessage, 'role' | 'usage' | 'toolCount' | 'durationMs' | 'completedAt'>,
): Pick<Message, 'usage' | 'toolCount' | 'durationMs' | 'completedAt'> {
  if (msg.role !== 'assistant') return {};
  return {
    usage: msg.usage,
    toolCount:
      typeof msg.toolCount === 'number' && Number.isFinite(msg.toolCount)
        ? msg.toolCount
        : undefined,
    durationMs: normalizeTurnDurationMs(msg.durationMs),
    completedAt: msg.completedAt,
  };
}

function wireAssistantToStreamingMessage(
  message: WireSessionMessage | null | undefined,
): Message | null {
  if (!message || message.role !== 'assistant') return null;
  return {
    id: message.id,
    role: 'assistant',
    content: normalizeSessionMessageContent(message.content, message.role),
    timestamp: new Date(message.timestamp),
    sdkUuid: message.sdkUuid,
    runtimeTurnAnchor: message.runtimeTurnAnchor,
    turnId: message.turnId,
    transcriptState: message.transcriptState,
    ...(message.silentHeartbeat ? { silentHeartbeat: message.silentHeartbeat } : {}),
    ...getAssistantTurnMetrics(message),
  };
}

function normalizeWireAttachments(
  attachments: WireMessageAttachment[] | undefined,
): MessageAttachment[] | undefined {
  if (!attachments || attachments.length === 0) return undefined;
  return attachments.map((att) => {
    const relativePath = att.relativePath ?? att.path ?? att.savedPath;
    const normalized: MessageAttachment = {
      id: att.id,
      name: att.name,
      size: att.size ?? 0,
      mimeType: att.mimeType,
      relativePath,
      savedPath: att.savedPath,
      isImage: att.isImage ?? att.mimeType.startsWith('image/'),
    };
    const previewUrl = att.previewUrl ?? resolveAttachmentUrl(normalized);
    return previewUrl ? { ...normalized, previewUrl } : normalized;
  });
}

function wireSessionMessageToMessage(message: WireSessionMessage): Message {
  return {
    id: message.id,
    role: message.role,
    content: normalizeSessionMessageContent(message.content, message.role),
    timestamp: new Date(message.timestamp),
    sdkUuid: message.sdkUuid,
    runtimeTurnAnchor: message.runtimeTurnAnchor,
    turnId: message.turnId,
    transcriptState: message.transcriptState,
    ...(message.silentHeartbeat ? { silentHeartbeat: message.silentHeartbeat } : {}),
    attachments: normalizeWireAttachments(message.attachments),
    metadata: message.metadata,
    desktopQuery: message.desktopQuery,
    asyncQuestionReply: message.asyncQuestionReply,
    ...getAssistantTurnMetrics(message),
  };
}

function normalizeAgentPlanTodos(value: unknown): AgentStatusTodoSnapshot[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw, idx): AgentStatusTodoSnapshot[] => {
    if (!raw || typeof raw !== 'object') return [];
    const item = raw as Record<string, unknown>;
    const content = typeof item.content === 'string' ? item.content.trim() : '';
    if (!content) return [];
    const status =
      item.status === 'completed' ||
      item.status === 'in_progress' ||
      item.status === 'pending'
        ? item.status
        : 'pending';
    return [
      {
        key:
          typeof item.key === 'string' && item.key
            ? item.key
            : `runtime-plan-${idx}`,
        content,
        activeForm:
          typeof item.activeForm === 'string' && item.activeForm
            ? item.activeForm
            : content,
        status,
      },
    ];
  });
}

/**
 * Force-complete any unclosed thinking blocks in a content array.
 * Used as a safety net at multiple points: when new content arrives (text/tool/thinking),
 * the previous thinking block must have ended. Returns the original array if no changes needed.
 */
function closeOpenThinkingBlocks(content: ContentBlock[]): ContentBlock[] {
  if (!content.some((b) => b.type === 'thinking' && !b.isComplete))
    return content;
  return content.map((b) =>
    b.type === 'thinking' && !b.isComplete
      ? {
          ...b,
          isComplete: true,
          thinkingDurationMs: b.thinkingStartedAt
            ? Date.now() - b.thinkingStartedAt
            : undefined,
        }
      : b,
  );
}

// File-modifying tools that should trigger workspace refresh
// These tools can create, modify, or delete files in the workspace
const FILE_MODIFYING_TOOLS = new Set([
  'Bash', // Shell commands can modify files
  'Edit', // Single file edit
  'edit', // DSH native single file edit
  'MultiEdit', // Multiple file edits
  'Write', // Create/overwrite files
  'write', // DSH native create/overwrite
  'NotebookEdit', // Jupyter notebook edits
]);

/**
 * Check if a content block is a tool block (either local tool_use or server_tool_use)
 * Used to unify handling of both tool types in event handlers
 */
const isToolBlock = (b: ContentBlock): boolean =>
  b.type === 'tool_use' || b.type === 'server_tool_use';

/**
 * Helper to update subagent calls in a message's content blocks
 * Returns the updated message, or null if no matching tool block found.
 */
function applySubagentCallsUpdate(
  msg: Message,
  parentToolUseId: string,
  updater: (
    calls: SubagentToolCall[],
    tool: ToolUseSimple,
  ) => { calls: SubagentToolCall[]; stats?: TaskStats },
): Message | null {
  if (msg.role !== 'assistant' || typeof msg.content === 'string') return null;

  const contentArray = msg.content;
  const idx = contentArray.findIndex(
    (b) => b.type === 'tool_use' && b.tool?.id === parentToolUseId,
  );
  if (idx === -1) return null;

  const block = contentArray[idx];
  if (block.type !== 'tool_use' || !block.tool) return null;

  const { calls, stats } = updater(block.tool.subagentCalls || [], block.tool);
  const updated = [...contentArray];
  updated[idx] = {
    ...block,
    tool: {
      ...block.tool,
      subagentCalls: calls,
      ...(stats !== undefined && { taskStats: stats }),
    },
  };
  return { ...msg, content: updated };
}

export function applySubagentLifecycleUpdate(
  msg: Message,
  parentToolUseId: string,
  lifecycle: SubagentLifecycle,
): Message | null {
  if (msg.role !== 'assistant' || typeof msg.content === 'string') return null;
  const content = applySubagentLifecycleToContent(
    msg.content,
    parentToolUseId,
    lifecycle,
  );
  if (!content) return null;
  if (content === msg.content) return msg;
  return { ...msg, content };
}

export function finalizeMessageSubagentProjection(
  message: Message,
  rootStatus: 'completed' | 'stopped' | 'failed',
  observedAt = Date.now(),
): Message {
  if (message.role !== 'assistant' || typeof message.content === 'string')
    return message;
  let changed = false;
  const fallbackStatus = rootStatus === 'stopped' ? 'interrupted' : 'failed';
  const content = message.content.map((block) => {
    if (block.type !== 'tool_use' || !block.tool?.subagentLifecycle)
      return block;
    const tool = block.tool;
    let lifecycle: SubagentLifecycle = block.tool.subagentLifecycle;
    if (lifecycle.status === 'running') {
      lifecycle = {
        status: fallbackStatus,
        startedAt: lifecycle.startedAt,
        finishedAt: Math.max(lifecycle.startedAt, observedAt),
      };
      changed = true;
    }
    const subagentCalls = tool.subagentCalls?.map((call) => {
      const finalized = finalizeResidualSubagentCall(call, fallbackStatus);
      if (finalized !== call) changed = true;
      return finalized;
    });
    if (
      lifecycle === tool.subagentLifecycle &&
      subagentCalls === tool.subagentCalls
    )
      return block;
    return {
      ...block,
      tool: {
        ...tool,
        subagentLifecycle: lifecycle,
        subagentCalls,
      },
    };
  });
  return changed ? { ...message, content } : message;
}

function replaceFinalSubagentToolInput(
  message: Message,
  parentToolUseId: string,
  toolId: string,
  input: Record<string, unknown>,
): Message {
  return (
    applySubagentCallsUpdate(message, parentToolUseId, (calls) => ({
      calls: calls.map((call) =>
        call.id === toolId
          ? {
              ...call,
              input,
              inputJson: undefined,
              parsedInput: input as ToolInput,
            }
          : call,
      ),
    })) ?? message
  );
}

interface TabProviderProps {
  children: ReactNode;
  tabId: string;
  agentDir: string;
  sessionId?: string | null;
  /** Current App-shell title projection, used to preserve newer manual/AI titles during rollback. */
  sessionTitle?: string;
  sidecarConfigDisposition?: import("@/features/chat/tabContract").SidecarConfigDisposition;
  /** Whether this Tab is currently visible — fed into TabActiveContext for useTabActive() consumers */
  isActive?: boolean;
  surfaceAvailable?: boolean;
  /** Callback when generating state changes (for close confirmation) */
  parking?: import('@/features/chat/tabContract').ChatTab['parking'];
  onParkingIdle?: (tabId: string, idle: boolean) => void;
  onTabWakeSettled?: (tabId: string, sessionId: string, restored: boolean) => void;
  onGeneratingChange?: (isGenerating: boolean | undefined, waitingForUser: boolean) => void;
  /** Callback when sessionId changes (e.g., backend creates real session from pending-xxx) */
  onSessionIdChange?: (
    newSessionId: string,
    options?: AdoptMigratedSessionOptions,
  ) => boolean | void | Promise<boolean | void>;
  /** Callback when session title changes (auto-generated or renamed) */
  onTitleChange?: (title: string) => void;
  /** Callback when unread state changes (message completed on non-active tab) */
  onUnreadChange?: (hasUnread: boolean) => void;
  /**
   * App-owned admission for fixed-Session recovery and turn submission.
   * Neither may race deletion of the same Session identity.
   */
  claimSessionOpeningTransition: (sessionId: string) => (() => void) | null;
  // Note: sidecarPort prop removed - now using Session-centric Sidecar (Owner model)
  // Ready port is dynamically retrieved via getSessionPort(sessionId)
}

/**
 * Handle API response - check for errors and throw if not ok
 */
export async function handleApiResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const errorData = (await response.json().catch(() => ({}))) as {
      error?: unknown;
      errorCode?: unknown;
    };
    const error = new Error(
      typeof errorData.error === 'string'
        ? errorData.error
        : `HTTP ${response.status}`,
    ) as Error & { status: number; errorCode?: string };
    error.status = response.status;
    if (typeof errorData.errorCode === 'string')
      error.errorCode = errorData.errorCode;
    throw error;
  }
  return (await response.json()) as T;
}

/**
 * Get the base URL for a Tab's Sidecar
 * With Session-centric Sidecar (Owner model), we first try to get the port from sessionId,
 * then fall back to tabId lookup for legacy compatibility.
 * @param tabId - Tab identifier
 * @param sessionId - Session identifier (optional, for Session-centric lookup)
 */
/**
 * Merge `incoming` ToolAttachment array into `existing`, preserving any entries
 * in `existing` that have already been resolved (no pendingId, or pendingId
 * present but refPath populated) when the corresponding `incoming` entry is
 * still a placeholder. Codex review SM1.
 *
 * Identity key: `pendingId` if present; falls back to `refPath` if not.
 */
function mergeAttachmentsByPendingId(
  existing: import('@/types/chat').ToolAttachment[] | undefined,
  incoming: import('@/types/chat').ToolAttachment[] | undefined,
): import('@/types/chat').ToolAttachment[] | undefined {
  if (!incoming) return existing;
  if (!existing) return incoming;
  return incoming.map((inc) => {
    const key = inc.pendingId || inc.refPath;
    const prior = existing.find((e) => (e.pendingId || e.refPath) === key);
    // If we already have a resolved version (refPath non-empty + no pendingId),
    // keep it instead of accepting an incoming placeholder.
    if (prior && prior.refPath && !prior.pendingId) return prior;
    return inc;
  });
}

async function getDataPlaneBaseUrl(
  tabId: string,
  sessionId?: string | null,
): Promise<string> {
  // Session-centric: try to get a ready port from sessionId first.
  if (sessionId) {
    const port = await getSessionPort(sessionId);
    if (port !== null) {
      return `http://127.0.0.1:${port}`;
    }
  }
  // Fallback to Tab-based lookup (legacy compatibility)
  return getTabServerUrl(tabId);
}

/** Optional per-call options for Tab-scoped fetch helpers. */
interface TabApiCallOptions {
  /**
   * Pass an AbortSignal to cancel the request from the renderer side. The
   * underlying Tauri invoke can't truly be cancelled, but if the signal is
   * aborted before / during the call, the control dispatcher throws AbortError
   * instead of logging a "Sidecar gone" warning. The classic use case is a
   * useEffect cleanup that fires when the tab is closing — without this,
   * every tab close emits noisy lifecycle warnings for in-flight prewarm /
   * runtime/models requests that would have succeeded had the tab survived
   * a few more milliseconds.
   */
  signal?: AbortSignal;
  historyTrace?: string;
}

function tabCorrelationHeaders(
  tabId: string,
  sessionId?: string | null,
): Record<string, string> {
  return {
    'X-MyAgents-Tab-Id': tabId,
    ...(sessionId ? { [LOG_SESSION_HEADER]: sessionId } : {}),
  };
}

/**
 * Create a Tab-scoped POST function
 * Uses Session-centric port lookup when sessionId is available
 */
function createPostJson(
  tabId: string,
  sessionIdRef: React.MutableRefObject<string | null>,
) {
  return async <T,>(
    path: string,
    body?: unknown,
    opts?: TabApiCallOptions,
  ): Promise<T> => {
    const sessionId = sessionIdRef.current;
    const response = await sessionSidecarFetch(
      sessionId ?? '',
      { type: 'tab', id: tabId },
      path,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...tabCorrelationHeaders(tabId, sessionId),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: opts?.signal,
      },
    );
    return handleApiResponse<T>(response);
  };
}

/**
 * Create a Tab-scoped GET function
 * Uses Session-centric port lookup when sessionId is available
 */
function createApiGetJson(
  tabId: string,
  sessionIdRef: React.MutableRefObject<string | null>,
) {
  return async <T,>(path: string, opts?: TabApiCallOptions): Promise<T> => {
    const sessionId = sessionIdRef.current;
    const start = opts?.historyTrace ? performance.now() : 0;
    const response = await sessionSidecarFetch(
      sessionId ?? '',
      { type: 'tab', id: tabId },
      path,
      {
        headers: {
          ...tabCorrelationHeaders(tabId, sessionId),
          ...(opts?.historyTrace && { 'X-MyAgents-Request-Id': opts.historyTrace }),
        },
        signal: opts?.signal,
      },
    );
    if (!opts?.historyTrace) return handleApiResponse<T>(response);
    const received = performance.now();
    const data = await handleApiResponse<T>(response);
    perfMark('history_response_decoded', { tabId, requestId: opts.historyTrace,
      transportMs: received - start, decodeMs: performance.now() - received });
    return data;
  };
}

/**
 * Create a Tab-scoped PUT function
 * Uses Session-centric port lookup when sessionId is available
 */
function createApiPutJson(
  tabId: string,
  sessionIdRef: React.MutableRefObject<string | null>,
) {
  return async <T,>(
    path: string,
    body?: unknown,
    opts?: TabApiCallOptions,
  ): Promise<T> => {
    const sessionId = sessionIdRef.current;
    const response = await sessionSidecarFetch(
      sessionId ?? '',
      { type: 'tab', id: tabId },
      path,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          ...tabCorrelationHeaders(tabId, sessionId),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: opts?.signal,
      },
    );
    return handleApiResponse<T>(response);
  };
}

/**
 * Create a Tab-scoped DELETE function
 * Uses Session-centric port lookup when sessionId is available
 */
function createApiDelete(
  tabId: string,
  sessionIdRef: React.MutableRefObject<string | null>,
) {
  return async <T,>(path: string, opts?: TabApiCallOptions): Promise<T> => {
    const sessionId = sessionIdRef.current;
    const response = await sessionSidecarFetch(
      sessionId ?? '',
      { type: 'tab', id: tabId },
      path,
      {
        method: 'DELETE',
        headers: tabCorrelationHeaders(tabId, sessionId),
        signal: opts?.signal,
      },
    );
    return handleApiResponse<T>(response);
  };
}

export default function TabProvider({
  children,
  tabId,
  agentDir,
  sessionId = null,
  sessionTitle,
  sidecarConfigDisposition = 'push',
  isActive,
  surfaceAvailable = true,
  parking, onParkingIdle, onTabWakeSettled,
  onGeneratingChange,
  onSessionIdChange,
  onTitleChange,
  onUnreadChange,
  claimSessionOpeningTransition,
}: TabProviderProps) {
  const parkingOwned = Boolean(parking);
  const wakeFailed = parking?.failed === true;
  const wakingOwnerReady = parking?.ownerReady === true;
  const parkingPausesMutations = parkingOwned && !wakingOwnerReady;
  // A parking reservation can be declined. Keep receiving from the current
  // Session until Rust confirms retirement, so a decline needs no reattach.
  const sseTransportPaused = parkingPausesMutations && parking?.phase !== 'parking';
  const pausedRef = useRef(sseTransportPaused);
  const parkingPausesMutationsRef = useRef(parkingPausesMutations);
  useLayoutEffect(() => {
    pausedRef.current = sseTransportPaused;
    parkingPausesMutationsRef.current = parkingPausesMutations;
  }, [sseTransportPaused, parkingPausesMutations]);
  const needsParkReconcile = useRef(false);
  const [parkReconcilePending, setParkReconcilePending] = useState(false);
  const setNeedsParkReconcile = useCallback((pending: boolean) => {
    needsParkReconcile.current = pending;
    setParkReconcilePending(pending);
  }, []);
  const transportPaused = parkingPausesMutations || parkReconcilePending;
  const toast = useToastOptional();
  const initialPersistedSessionId =
    sessionId && !isPendingSessionId(sessionId) ? sessionId : null;
  // Core state
  // currentSessionId tracks the actual loaded session (starts from prop, updated by loadSession)
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(
    sessionId,
  );
  // Ref to track currentSessionId in SSE event handlers and API functions (avoid stale closure)
  const currentSessionIdRef = useRef<string | null>(currentSessionId);
  currentSessionIdRef.current = currentSessionId;

  // Create Tab-scoped API functions
  // Uses Session-centric port lookup via currentSessionIdRef
  const postJson = useMemo(
    () => createPostJson(tabId, currentSessionIdRef),
    [tabId],
  );
  const apiGetJson = useMemo(
    () => createApiGetJson(tabId, currentSessionIdRef),
    [tabId],
  );
  const apiPutJson = useMemo(
    () => createApiPutJson(tabId, currentSessionIdRef),
    [tabId],
  );
  const apiDeleteJson = useMemo(
    () => createApiDelete(tabId, currentSessionIdRef),
    [tabId],
  );

  // Analytics meta resolver — used by session_new tracking.
  // Reads through config to look up the agent bound to this tab's agentDir;
  // returns ('unknown' / null) when no agent is bound, which is itself a
  // useful signal (means launcher / no-agent session).
  const { config: appConfig, projects: configProjects } = useConfigData();
  // sendMessage is a useCallback keyed only on [tabId] (exhaustive-deps off), so
  // reading appConfig directly inside it would capture a stale render. Mirror it
  // into a ref (updated every render) so the per-send background-agent policy echo
  // reflects the user's latest Settings choice without recreating the callback.
  const appConfigRef = useRef(appConfig);
  appConfigRef.current = appConfig;
  const analyticsMetaRef = useRef({
    runtime: 'builtin' as RuntimeType,
    runtimeSource: null as RuntimeSource | null,
    agentHash: null as string | null,
  });
  // NOTE: the effect that POPULATES analyticsMetaRef lives below, after the
  // `sessionRuntime` state declaration — it depends on the session-frozen
  // runtime (cross-review C1) which isn't in scope here yet.

  // PRD 0.2.19 cross-review fix (B2): Tab-scoped track wrapper that always
  // attaches THIS tab's session_id (from `currentSessionIdRef`) AND tab_id
  // (from the closure-captured `tabId` prop), not the global Active Context.
  //
  // Without this, SSE callbacks that fire on an inactive Tab inherit the
  // foreground Tab's session_id/tab_id from `setAnalyticsContext`, join to
  // the wrong session/tab, and make multi-tab analytics actively misleading
  // (Codex BLOCKER #1 + cross-review fix: tab_id was previously bypassed).
  // Stable callback — `tabId` is a stable prop, `currentSessionIdRef` is a
  // ref so it always reads the latest id.
  const trackTabEvent = useCallback(
    (
      event: string,
      params: Record<string, string | number | boolean | null | undefined> = {},
    ): void => {
      track(event, {
        session_id: currentSessionIdRef.current ?? null,
        tab_id: tabId,
        source: 'desktop',
        runtime: analyticsMetaRef.current.runtime,
        runtime_source: analyticsMetaRef.current.runtimeSource,
        ...params,
      });
    },
    [tabId],
  );

  // ── Split message state: history (stable during streaming) + streaming (updates on every SSE event)
  const [pendingDesktopMessages, rawSetPendingDesktopMessages] = useState<Message[]>([]);
  const pendingDesktopMessagesRef = useRef<Message[]>([]);
  const setPendingDesktopMessages = useCallback((action: React.SetStateAction<Message[]>) => {
    const next = typeof action === 'function' ? action(pendingDesktopMessagesRef.current) : action;
    pendingDesktopMessagesRef.current = next;
    rawSetPendingDesktopMessages(next);
  }, []);
  const [historyMessages, rawSetHistoryMessages] = useState<Message[]>([]);
  // Publish each event's projection before React batches its rendering. A
  // second SSE event/RAF callback in the same batch must see the first one.
  const transcriptSessionIdRef = useRef<string | null>(null);
  const historyMessagesRef = useRef<Message[]>(historyMessages);
  const setHistoryMessages = useCallback(
    (action: React.SetStateAction<Message[]>) => {
      let next =
        typeof action === 'function'
          ? action(historyMessagesRef.current)
          : action;
      const pending = pendingDesktopMessagesRef.current;
      if (pending.length) {
        next = next.map(row => {
          const preview = row.role === 'user' && row.metadata?.clientRequestId
            ? pending.find(candidate => candidate.metadata?.clientRequestId === row.metadata?.clientRequestId)
            : undefined;
          return preview?.attachments
            ? { ...row, attachments: mergeAttachmentPreviews(row.attachments, preview.attachments) }
            : row;
        });
        const remaining = pending.filter(preview => !next.some(row => (
          row.role === 'user' && row.metadata?.clientRequestId === preview.metadata?.clientRequestId &&
          (row.content !== '' || preview.content === '')
        )));
        if (remaining.length !== pending.length) setPendingDesktopMessages(remaining);
      }
      historyMessagesRef.current = next;
      rawSetHistoryMessages(next);
    },
    [setPendingDesktopMessages],
  );
  const [streamingMessage, rawSetStreamingMessage] = useState<Message | null>(
    null,
  );
  const streamingMessageRef = useRef<Message | null>(null);
  const presenting = (isActive ?? true) && surfaceAvailable;
  const presentingRef = useRef(presenting);

  // State and ref share one update entry, including terminal and steer drains.
  const setStreamingMessage = useCallback(
    (action: React.SetStateAction<Message | null>) => {
      const next =
        typeof action === 'function'
          ? action(streamingMessageRef.current)
          : action;
      streamingMessageRef.current = next;
      // History, acceptance, terminal and interaction state have non-visual
      // consumers. Suppress only the in-progress assistant presentation.
      if (presentingRef.current || next === null) rawSetStreamingMessage(next);
    },
    [],
  );

  const updateDisplayedMessages = useCallback(
    (update: (message: Message) => Message) => {
      setStreamingMessage((previous) =>
        previous ? update(previous) : previous,
      );
      setHistoryMessages((previous) => {
        let changed = false;
        const next = previous.map((message) => {
          const updated = update(message);
          changed ||= updated !== message;
          return updated;
        });
        return changed ? next : previous;
      });
    },
    [setStreamingMessage, setHistoryMessages],
  );

  // Mid-turn injection: user messages yielded to SDK during active streaming.
  // Combined view for backward compat (used by Chat.tsx messagesRef, rewind, error handling)
  // Mid-turn injected user messages are inserted into historyMessages via the mid-turn break
  // mechanism (queue:started with midTurnBreak=true splits the streaming message).
  const displayedHistoryMessages = useMemo(
    () => projectOptimisticUserMessages(historyMessages, pendingDesktopMessages),
    [historyMessages, pendingDesktopMessages],
  );
  const messages = useMemo<Message[]>(() => {
    return streamingMessage
      ? [...displayedHistoryMessages, streamingMessage]
      : displayedHistoryMessages;
  }, [displayedHistoryMessages, streamingMessage]);

  // Compat wrapper: setMessages operates on combined array, drains streaming into history.
  // Note: The functional-update path has side effects (clearing streamingMessage) inside
  // setHistoryMessages updater — technically impure, but safe because: (1) StrictMode is off,
  // (2) callers (rewind, error) only invoke this when NOT streaming (streamingMessage is already null).
  const setMessages = useCallback(
    (action: React.SetStateAction<Message[]>) => {
    if (typeof action === 'function') {
      setHistoryMessages((prevHistory) => {
        const combined = streamingMessageRef.current
          ? [...prevHistory, streamingMessageRef.current]
          : prevHistory;
        const next = action(combined);
        streamingMessageRef.current = null;
        rawSetStreamingMessage(null);
        return next;
      });
    } else {
      streamingMessageRef.current = null;
      rawSetStreamingMessage(null);
      setHistoryMessages(action);
    }
    },
    [setHistoryMessages],
  );

  const [backendIsLoading, setIsLoading] = useState(false);
  const isLoading = backendIsLoading || pendingDesktopMessages.some(row => row.deliveryStatus === 'sending');
  // Persisted history owns the first visible frame. Seed the shell during
  // render so the synchronous cold-history replay sent on initial SSE attach
  // can never become an intermediate projection.
  const initialPersistedRestoreLifecycle: PersistedRestoreLifecycle =
    initialPersistedSessionId
      ? {
          phase: 'restoring',
          mode: 'initial',
          sessionId: initialPersistedSessionId,
          restoreToken: 1,
          connectionGeneration: 0,
          error: null,
        }
      : {
          phase: 'inactive',
          mode: 'initial',
          sessionId: null,
          restoreToken: 0,
          connectionGeneration: 0,
          error: null,
        };
  const [persistedRestoreLifecycle, setPersistedRestoreLifecycle] =
    useState<PersistedRestoreLifecycle>(initialPersistedRestoreLifecycle);
  const persistedRestoreLifecycleRef = useRef<PersistedRestoreLifecycle>(
    initialPersistedRestoreLifecycle,
  );
  const publishPersistedRestoreLifecycle = useCallback(
    (next: PersistedRestoreLifecycle) => {
      persistedRestoreLifecycleRef.current = next;
      setPersistedRestoreLifecycle(next);
    },
    [],
  );
  const isSessionLoading =
    persistedRestoreLifecycle.phase === 'restoring' ||
    persistedRestoreLifecycle.phase === 'failed';
  const sessionRestoreError =
    persistedRestoreLifecycle.phase === 'failed'
      ? persistedRestoreLifecycle.error
      : null;
  const sessionRestoreMode = persistedRestoreLifecycle.mode;
  const historyTrace = persistedRestoreLifecycle.phase === 'ready'
    ? `${tabId}-${persistedRestoreLifecycle.restoreToken}` : null;
  // Pagination state for large sessions. firstItemIndex is Virtuoso's
  // mechanism for maintaining visible scroll position when items are
  // prepended — on prepend we decrement it by the number of added items.
  // Starts at a large constant so it can decrement without ever going
  // negative (even for sessions with millions of historical messages).
  const PAGINATION_START_INDEX = 1_000_000;
  const INITIAL_PAGE_SIZE = 80;
  const OLDER_PAGE_SIZE = 80;
  const [firstItemIndex, setFirstItemIndex] = useState(PAGINATION_START_INDEX);
  const [hasMoreBefore, setHasMoreBefore] = useState(false);
  const hasMoreBeforeRef = useRef(false);
  hasMoreBeforeRef.current = hasMoreBefore;
  const [olderPageFailed, setOlderPageFailed] = useState(false);
  const olderRequest = useRef<{
    before: string;
    window?: boolean;
    sessionId: string;
    token: number;
    generation: number;
    controller: AbortController;
    adopting: boolean;
    page: TranscriptPage | null;
    response: Promise<{ success: boolean; session?: {
      messages: WireSessionMessage[]; snapshotRevision?: number; hasMoreBefore?: boolean; hasMoreAfter?: boolean;
    }}>;
  } | null>(null);
  const discardOlderRequest = useCallback(() => {
    olderRequest.current?.controller.abort();
    olderRequest.current = null;
    setOlderPageFailed(false);
  }, []);
  useEffect(() => discardOlderRequest, [discardOlderRequest]);
  const [sessionState, setSessionState] = useState<SessionState>('idle');
  const [sessionRuntime, setSessionRuntime] = useState<string | null>(null);
  const [sessionRuntimeSource, setSessionRuntimeSource] =
    useState<RuntimeSource | null>(null);
  const [sessionRuntimeSessionId, setSessionRuntimeSessionId] =
    useState<string | null>(null);
  // Populate analyticsMetaRef (declared above). The session-FROZEN runtime is
  // authoritative once known — it mirrors the runtime the sidecar was actually
  // spawned with (Rust resolve_session_runtime takes precedence over agent
  // config), which is exactly what the server-side ai_turn_complete.runtime
  // reports. This is the canonical `sessionRuntime ?? agentRuntime` precedence
  // (see Chat.tsx currentRuntime). resolveEffectiveRuntime(agent config) is
  // only the pre-session / new-session fallback. Without the frozen value,
  // session_new / message_send / message_complete would diverge from
  // ai_turn_complete after a user changes an agent's runtime (cross-review C1).
  useEffect(() => {
    const agent = agentDir
      ? getProjectAgent(appConfig, configProjects, agentDir)
      : undefined;
    const runtime: RuntimeType = sessionRuntime
      ? normalizeRuntime(sessionRuntime)
      : resolveEffectiveRuntime(
          agent?.runtime,
          agent?.runtimePreference,
          agent?.runtimeConfig?.source,
          agent?.providerId,
          undefined,
          appConfig.defaultIntegratedRuntime,
        );
    const runtimeSource = sessionRuntime
      ? analyticsRuntimeSource(runtime, sessionRuntimeSource)
      : analyticsRuntimeSource(runtime, agent?.runtimeConfig?.source);
    const agentHash = hashAgentNameSync(agent?.name ?? null);
    analyticsMetaRef.current = { runtime, runtimeSource, agentHash };
  }, [
    appConfig,
    configProjects,
    agentDir,
    sessionRuntime,
    sessionRuntimeSource,
  ]);
  const [sessionMeta, setSessionMeta] = useState<SessionMetadata | null>(null);
  const sessionMetaRef = useRef(sessionMeta);
  useLayoutEffect(() => { sessionMetaRef.current = sessionMeta; }, [sessionMeta]);
  const configRefreshRef = useRef(0);
  const loadBornSessionMetadata = useCallback((bornSessionId: string) => {
    if (sessionMetaRef.current?.id === bornSessionId) return;
    void apiGetJson<{ success: boolean; session?: SessionMetadata }>(
      `/sessions/${encodeURIComponent(bornSessionId)}?limit=1`,
    ).then((response) => {
      if (
        currentSessionIdRef.current !== bornSessionId ||
        !response.success ||
        response.session?.id !== bornSessionId ||
        !response.session.agentDir
      ) return;
      setSessionMeta((current) =>
        current?.id === bornSessionId ? current : response.session!,
      );
    }).catch((error) => {
      console.warn(
        `[TabProvider ${tabId}] Session birth metadata load failed for ${bornSessionId}:`,
        error,
      );
    });
  }, [apiGetJson, tabId]);
  const [systemInitInfo, setSystemInitInfo] = useState<SystemInitInfo | null>(
    null,
  );
  const [mcpEffectiveSnapshot, setMcpEffectiveSnapshot] =
    useState<McpEffectiveSnapshot | null>(null);
  const [sdkSlashCommands, setSdkSlashCommands] = useState<SlashCommand[]>([]);
  // Issue #194 — runtime diagnostics snapshot for external runtimes (Codex
  // today; Claude Code later). Replaces the previously-hardcoded
  // `systemInitInfo.tools: []` signal with a real diagnostic surface.
  const [runtimeDiagnostics, setRuntimeDiagnostics] =
    useState<RuntimeDiagnostics | null>(null);
  const [agentError, setAgentErrorState] = useState<string | null>(null);
  const [agentErrorUserMessageId, setAgentErrorUserMessageId] = useState<
    string | null
  >(null);
  const setAgentError = useCallback((value: SetStateAction<string | null>) => {
    setAgentErrorUserMessageId(null);
    setAgentErrorState(value);
  }, []);
  const [systemStatus, setSystemStatus] = useState<string | null>(null); // e.g., 'compacting'
  const [systemNotice, setSystemNotice] = useState<SystemNotice | null>(null);
  // PRD 0.2.32 — 归一化 context 用量快照（tab-scoped）。Set on chat:context-usage,
  // cleared on session switch / reset. 见 ContextUsageIndicator。
  const [contextUsage, setContextUsage] = useState<ContextUsage | null>(null);
  const liveContextUsageSessionIdRef = useRef<string | null>(null);
  const [agentPlanTodos, setAgentPlanTodos] = useState<
    AgentStatusTodoSnapshot[] | null
  >(null);
  const clearRuntimePlanTodos = useCallback(() => {
    setAgentPlanTodos((prev) => (prev === null ? prev : []));
  }, []);
  const [lastTerminalReason, setLastTerminalReason] =
    useState<TerminalReason | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const connectedRef = useRef(false);
  const updateConnection = useCallback((connected: boolean) => {
    connectedRef.current = connected;
    if (!connected) discardOlderRequest();
    setIsConnected(connected);
  }, [discardOlderRequest]);
  const [pendingPermissions, setPendingPermissions] = useState<
    PermissionRequest[]
  >([]);
  const pendingPermission = useMemo(
    () => peekPermissionRequest(pendingPermissions),
    [pendingPermissions],
  );
  const [pendingAskUserQuestion, setPendingAskUserQuestion] =
    useState<AskUserQuestionRequest | null>(null);
  const [pendingExitPlanMode, setPendingExitPlanMode] =
    useState<ExitPlanModeRequest | null>(null);
  const [pendingEnterPlanMode, setPendingEnterPlanMode] =
    useState<EnterPlanModeRequest | null>(null);
  const { getElapsedSeconds: getQueryElapsedSeconds, reset: resetQueryElapsedClock } = useQueryElapsedClock(
    isLoading || classifySessionActivity(sessionState) === 'active',
    Boolean(
      pendingPermission ||
        pendingAskUserQuestion ||
        (pendingExitPlanMode && !pendingExitPlanMode.resolved),
    ),
    currentSessionId,
  );
  const [toolCompleteCount, setToolCompleteCount] = useState(0);
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessageInfo[]>([]);
  const queuedMessagesRef = useRef<QueuedMessageInfo[]>([]);
  queuedMessagesRef.current = queuedMessages;

  // Track started queueIds to prevent sendMessage .then() from re-adding them
  const startedQueueIdsRef = useRef(new Set<string>());
  // An exact queue event outranks its earlier HTTP receipt, even during live restore.
  const queueReceiptsRef = useRef(new Map<string, boolean>());
  // Busy sends start in the optimistic queue. Before admission or replay
  // this Tab may still hold the only copy of the input and attachments.
  useBlockBulkClose(useCallback(() =>
    queueReceiptsRef.current.size > 0 || pendingDesktopMessagesRef.current.length > 0, []));
  const previousSessionPropRef = useRef<string | null>(sessionId);
  const pendingAttachmentsRef = useRef<MessageAttachment[] | null>(null);
  const clearPendingSends = useCallback(() => {
    pendingAttachmentsRef.current = null;
    setPendingDesktopMessages([]);
    setQueuedMessages([]);
    startedQueueIdsRef.current.clear();
    queueReceiptsRef.current.clear();
  }, [setPendingDesktopMessages]);

  // Sync currentSessionId when prop changes (e.g., from parent re-initializing)
  useEffect(() => {
    const previousSessionId = previousSessionPropRef.current;
    const currentSessionIdBeforePropSync = currentSessionIdRef.current;
    previousSessionPropRef.current = sessionId;
    const shouldPreservePendingBirthSnapshots =
      shouldPreserveSnapshotOnPendingBirthPropSync({
        previousSessionId,
        nextSessionId: sessionId,
        currentSessionIdBeforeSync: currentSessionIdBeforePropSync,
        wasPreviousSessionPending: previousSessionId
          ? isPendingSessionId(previousSessionId)
          : false,
        isNextSessionPending: sessionId ? isPendingSessionId(sessionId) : false,
      });

    currentSessionIdRef.current = sessionId;
    setCurrentSessionId(sessionId);
    // PRD 0.2.32 — clear the context 用量 ring synchronously the moment the session
    // PROP changes. Keyed on the prop (not currentSessionId) so loadSession's post-await
    // seed (which doesn't change the prop) is NOT clobbered. This fires BEFORE loadSession
    // (which may be deferred until SSE re-attach), so a cold builtin→external switch never
    // paints the previous session's ring / builtin compact button on the new session
    // (review: stale-source transient). loadSession then re-seeds from the persisted
    // lastContextUsage; new-session paths (reset/adopt) also clear explicitly for immediacy.
    liveContextUsageSessionIdRef.current = null;
    setContextUsage(null);
    setMcpEffectiveSnapshot((previous) => previous?.sessionId === sessionId ? previous : null);
    if (!shouldPreservePendingBirthSnapshots) {
      setAgentPlanTodos(null);
      setSdkSlashCommands([]);
      setSystemInitInfo(null);
    }
  }, [sessionId]);

  // Store callbacks in refs to avoid triggering effects on every render
  const onGeneratingChangeRef = useRef(onGeneratingChange);
  onGeneratingChangeRef.current = onGeneratingChange;
  const onSessionIdChangeRef = useRef(onSessionIdChange);
  onSessionIdChangeRef.current = onSessionIdChange;
  const onTitleChangeRef = useRef(onTitleChange);
  onTitleChangeRef.current = onTitleChange;
  const currentSessionTitleRef = useRef(sessionTitle);
  currentSessionTitleRef.current = sessionTitle;
  type FirstUserTitleProjection =
    | 'established'
    | {
        messageId: string;
        title: string;
      }
    | null;
  // The SessionStore owns the persisted default title, but the active Tab is
  // a live App-shell projection. Keep one Tab-local marker so a provisional
  // accepted-user echo can be compensated by chat:messages-retracted without
  // ever replacing a newer manual/AI title.
  const firstUserTitleProjectionRef = useRef<FirstUserTitleProjection>(null);
  const projectAcceptedFirstUserTitle = useCallback(
    (params: { content: unknown; messageId: string }) => {
      if (firstUserTitleProjectionRef.current !== null) return;
      if (
        historyMessagesRef.current.some(
          (message) =>
            message.role === 'user' &&
            typeof message.content === 'string' &&
            Boolean(deriveSessionTitle(message.content, 40)),
        )
      ) {
        firstUserTitleProjectionRef.current = 'established';
        return;
      }
      if (typeof params.content !== 'string') return;
      const title = deriveSessionTitle(params.content, 40);
      if (!title) return;
      firstUserTitleProjectionRef.current = {
        messageId: params.messageId,
        title,
      };
      currentSessionTitleRef.current = title;
      onTitleChangeRef.current?.(title);
    },
    [],
  );
  const onUnreadChangeRef = useRef(onUnreadChange);
  onUnreadChangeRef.current = onUnreadChange;
  // Ref for isActive to avoid stale closures in SSE event handlers
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;

  // Auto-title generation is backend-owned (#296): the sidecar triggers it
  // after a successful turn and pushes the result via the
  // `chat:session-title-changed` SSE event (handled below). The frontend does
  // not accumulate rounds or decide AI-title policy. It only projects the
  // shared deterministic first-query title at the accepted-user boundary and
  // displays later backend title changes.

  const waitingForUser = Boolean(pendingPermission || pendingAskUserQuestion
    || (pendingExitPlanMode && !pendingExitPlanMode.resolved)
    || (pendingEnterPlanMode && !pendingEnterPlanMode.resolved));
  useEffect(() => {
    // An unattached or disconnected Tab cannot certify that a shared
    // session is idle. Keep positive local signals while the stream recovers.
    onGeneratingChangeRef.current?.(isLoading || isConnected ? isLoading : undefined, waitingForUser);
  }, [isConnected, isLoading, waitingForUser]);

  const idleForParking = isConnected && sessionState === 'idle' && !isLoading && !isSessionLoading
    && !queuedMessages.length && !waitingForUser;
  useEffect(() => {
    if (!parking) onParkingIdle?.(tabId, idleForParking);
  }, [parking, tabId, onParkingIdle, idleForParking]);

  // Refs for SSE handling
  const sseRef = useRef<SseConnection | null>(null);
  // A published replacement owns a separate process. Keep the predecessor Tab owner until this
  // Tab applies its new Session's live baseline, including rapid rotations.
  const publishedHandoffsRef = useRef(new Map<string, { target: string; transport?: SseConnection }>());
  const releasePredecessors = useCallback((connectedTarget?: string) => {
    const handoffs = publishedHandoffsRef.current;
    if (!handoffs.size) return;
    // Walk backwards so a queued successor cannot retire a still-active predecessor early.
    const sources: string[] = [];
    if (connectedTarget) {
      let target = connectedTarget;
      for (const [source, next] of [...handoffs].reverse()) {
        if (next.target === target) { sources.push(source); target = source; }
      }
    } else {
      sources.push(...handoffs.keys());
    }
    for (const source of sources) {
      const previous = handoffs.get(source)?.transport;
      handoffs.delete(source);
      // Each retained transport retires its own exact key and generation.
      void (async () => {
        try {
          await previous?.disconnect();
        } finally {
          await releaseTabSession(source, tabId, { preserveWork: true });
        }
      })().catch(error => console.warn('[TabProvider] Failed to retire previous Tab attachment', error));
    }
  }, [tabId]);
  // The sessionId owned by the currently attached SSE subscription. App.tsx can
  // switch a tab to a new Session Sidecar without remounting this provider,
  // so attachment must be scoped to THIS session independently of transport liveness.
  const attachedSseSessionIdRef = useRef<string | null>(null);
  const sseReconnectGenerationRef = useRef(0);
  const liveRevisionFenceRef = useRef<LiveRevisionFence>(
    initialPersistedSessionId
      ? {
          sessionId: initialPersistedSessionId,
          connectionGeneration: 0,
          restoreToken: 1,
          restoring: true,
          lastAppliedRevision: null,
          buffered: [],
        }
      : { ...EMPTY_LIVE_REVISION_FENCE },
  );
  const requestLiveRestoreRef = useRef<
    (
      sessionId: string,
      restoreToken: number,
      mode?: PersistedRestoreMode,
      gapRecoveryAttempted?: boolean,
    ) => void
  >(() => {});
  const activeRestoreRequestRef = useRef<{
    sessionId: string;
    restoreToken: number;
    connectionGeneration: number;
    controller: AbortController;
  } | null>(null);
  const abortActiveRestoreRequest = useCallback(() => {
    activeRestoreRequestRef.current?.controller.abort();
    activeRestoreRequestRef.current = null;
  }, []);
  const beginPersistedRestore = useCallback(
    (
      targetSessionId: string,
      connectionGeneration: number,
      mode: PersistedRestoreMode,
    ): LiveRevisionFence => {
      abortActiveRestoreRequest();
      const fence = beginLiveRevisionRestore(
        liveRevisionFenceRef.current,
        targetSessionId,
        connectionGeneration,
      );
      liveRevisionFenceRef.current = fence;
      publishPersistedRestoreLifecycle({
        phase: 'restoring',
        mode,
        sessionId: targetSessionId,
        restoreToken: fence.restoreToken,
        connectionGeneration,
        error: null,
      });
      return fence;
    },
    [abortActiveRestoreRequest, publishPersistedRestoreLifecycle],
  );
  const isStreamingRef = useRef(false);
  // Tracks whether the authoritative backend session state is starting/running.
  // Separate from isStreamingRef which means "a streaming message exists in React state".
  // Used to prevent loadSession from running during pending→real session ID upgrade.
  const isSessionActiveRef = useRef(false);

  /** Only backend terminal state or Session reset ends execution activity. */
  const clearSessionActive = useCallback(() => {
    isStreamingRef.current = false;
    isSessionActiveRef.current = false;
  }, []);

  const settleTurnActivity = useCallback(() => {
    const active = isSessionActiveRef.current;
    setIsLoading(active);
    setSessionState((previous) => previous === 'stopping' ? (active ? 'running' : 'idle') : previous);
  }, []);

  // Ref for stop timeout cleanup
  const stopTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const executionObservationRef = useRef(0);
  const seenIdsRef = useRef<Set<string>>(new Set());
  // Flag to skip message-replay after user clicks "new session"
  const isNewSessionRef = useRef(false);
  // resetSession's real id may arrive after sendMessage clears isNewSessionRef.
  // Keep the birth identity separately so that live reset turns are not
  // misclassified as user history switches.
  const resetBirthPendingRef = useRef(false);
  const resetBirthSessionIdRef = useRef<string | null>(null);
  const isPersistedRestoreInFlight = useCallback(
    () => persistedRestoreLifecycleRef.current.phase === 'restoring',
    [],
  );
  const restoredPersistedSessionId = useCallback(() => {
    const restore = persistedRestoreLifecycleRef.current;
    return restore.phase === 'ready' ? restore.sessionId : null;
  }, []);
  // Ref for cron task exit handler (set by useCronTask hook via context)
  // Synchronous map: toolUseId → toolName. Updated outside React state updaters
  // to avoid React 18 automatic batching timing issues (state updaters run during
  // render, not during setState call — so reading a local variable set inside an
  // updater is unreliable). This ref is always synchronously up-to-date.
  const toolNameMapRef = useRef<Map<string, string>>(new Map());

  /**
   * Reset session for "新对话" functionality
   * This synchronizes frontend AND backend state:
   * - Stops any ongoing AI response
   * - Clears all messages on both sides
   * - Generates new session ID on backend
   * - Clears logs and permissions
   */

  // Shared cleanup for all session boundary transitions (reset, load, SSE init).
  // Single source of truth — add new interactive states here to avoid leaking across sessions.
  const clearInteractiveState = useCallback(() => {
    setPendingPermissions([]);
    setPendingAskUserQuestion(null);
    setPendingExitPlanMode(null);
    setPendingEnterPlanMode(null);
    clearAllBackgroundTaskStatuses(currentSessionIdRef.current);
  }, []);

  // Reset pagination state (firstItemIndex + hasMoreBefore + in-flight guard)
  // on any boundary where historyMessages is cleared or replaced without a
  // subsequent persisted restore: resetSession, chat:init SSE-reconnect clear
  // path, and as a fallback for places that drop history. The REST restore has its own
  // inline reset that uses the server's `hasMoreBefore` value from the
  // response, so it deliberately does not call this helper.
  const resetPaginationState = useCallback(() => {
    setFirstItemIndex(PAGINATION_START_INDEX);
    setHasMoreBefore(false);
    hasMoreBeforeRef.current = false;
    discardOlderRequest();
  }, [discardOlderRequest]);

  const clearNewConversationProjection = useCallback((published = false) => {
    abortActiveRestoreRequest();

    // Both in-place migration and a separate pending birth start a fresh
    // projection. A reconnect within the same Session must keep its history.
    isNewSessionRef.current = !published;
    resetBirthPendingRef.current = false;
    resetBirthSessionIdRef.current = null;

    // Clear only after the replacement has been admitted and prepared.
    transcriptSessionIdRef.current = null;
    clearPendingSends();
    setHistoryMessages([]);
    resetPaginationState();
    setStreamingMessage(null);
    liveContextUsageSessionIdRef.current = null;
    setContextUsage(null); // PRD 0.2.32 — 新会话无持久占用；仅清展示态（不碰后端持久数据）
    setAgentPlanTodos(null);
    setSdkSlashCommands([]);
    seenIdsRef.current.clear();
    liveRevisionFenceRef.current = {
      ...EMPTY_LIVE_REVISION_FENCE,
      restoreToken: liveRevisionFenceRef.current.restoreToken + 1,
    };
    setNeedsParkReconcile(false);
    publishPersistedRestoreLifecycle({
      phase: 'inactive',
      mode: 'initial',
      sessionId: null,
      restoreToken: liveRevisionFenceRef.current.restoreToken,
      connectionGeneration: 0,
      error: null,
    });
    clearSessionActive();
    toolNameMapRef.current.clear();
    pendingTranscriptToolEventsRef.current = [];
    if (transcriptToolRafRef.current !== null)
      cancelAnimationFrame(transcriptToolRafRef.current);
    transcriptToolRafRef.current = null;
    pendingTextTargetRef.current = null;
    pendingToolResultDeltasRef.current.clear();
    pendingToolInputDeltasRef.current.clear();
    pendingSubagentToolResultDeltasRef.current.clear();
    pendingSubagentToolInputDeltasRef.current.clear();
    // Reveal state is per-tab; a session swap/reset must not let a stale reveal loop or
    // un-revealed pending text bleed into the next session. (Loop-stop is inlined rather
    // than calling stopRevealLoop — these reset callbacks are declared before it, so
    // referencing it in their dep arrays would be a TDZ error. Refs are safe in the body.
    // Staleness of any already-enqueued commit is handled by the message-id guard.)
    pendingTextRef.current = '';
    if (revealRafRef.current != null) {
      cancelAnimationFrame(revealRafRef.current);
      revealRafRef.current = null;
    }
    revealAccRef.current = 0;
    revealLastRef.current = 0;
    adoptedStreamRef.current = false;
    setIsLoading(false);
    setSessionState('idle');
    setSystemStatus(null);
    setSystemNotice(null);
    setAgentError(null);
    setLastTerminalReason(null);
    setSessionMeta(null);
    firstUserTitleProjectionRef.current = null;
    setSessionRuntimeSource(null);
    clearInteractiveState();

    // Reset tab title so SortableTabItem falls back to folder name.
    currentSessionTitleRef.current = 'New Chat';
    onTitleChangeRef.current?.('New Chat');
  }, [
    abortActiveRestoreRequest, clearPendingSends, setHistoryMessages,
    resetPaginationState, setStreamingMessage, setNeedsParkReconcile,
    publishPersistedRestoreLifecycle, clearSessionActive, setAgentError,
    clearInteractiveState,
  ]);

  // A supported persisted-history navigation normally mounts a target-bound
  // Tab. This layout guard also covers a future prop replacement without
  // reopening the old mutable-runtime switch path. Reset and pending births
  // remain SSE-native under their existing owner markers.
  useLayoutEffect(() => {
    const previousSessionId = previousSessionPropRef.current;
    if (previousSessionId === sessionId) return;

    const published = previousSessionId && publishedHandoffsRef.current.get(previousSessionId)?.target === sessionId;
    // A separate transition can leave the target before its baseline arrives.
    // Retire the predecessors whose published target this Tab has abandoned.
    if (previousSessionId && !published) releasePredecessors(previousSessionId);
    abortActiveRestoreRequest();
    if (sessionId && isPendingSessionId(sessionId)) {
      clearNewConversationProjection();
      return;
    }
    if (!sessionId) {
      clearPendingSends();
      liveRevisionFenceRef.current = {
        ...EMPTY_LIVE_REVISION_FENCE,
        restoreToken: liveRevisionFenceRef.current.restoreToken + 1,
      };
      setNeedsParkReconcile(false);
      publishPersistedRestoreLifecycle({
        phase: 'inactive',
        mode: 'initial',
        sessionId: null,
        restoreToken: liveRevisionFenceRef.current.restoreToken,
        connectionGeneration: 0,
        error: null,
      });
      return;
    }

    const isSseNativeBirth =
      (!published && isPendingSessionId(previousSessionId)) ||
      isResetSessionBirth({
        resetBirthSessionId: resetBirthSessionIdRef.current,
        sessionId,
      });
    if (isSseNativeBirth) {
      publishPersistedRestoreLifecycle({
        phase: 'inactive',
        mode: 'initial',
        sessionId,
        restoreToken: liveRevisionFenceRef.current.restoreToken,
        connectionGeneration: liveRevisionFenceRef.current.connectionGeneration,
        error: null,
      });
      return;
    }

    // A pending birth may commit in App before its callback returns. Only a
    // replacement drops local sends, previews and their bulk-close protection.
    if (published) clearNewConversationProjection(true);
    else clearPendingSends();
    beginPersistedRestore(
      sessionId,
      published ? 0 : sseRef.current?.getConnectionGeneration() ?? 0,
      'initial',
    );
  }, [
    sessionId,
    clearNewConversationProjection,
    clearPendingSends,
    abortActiveRestoreRequest,
    beginPersistedRestore,
    releasePredecessors,
    setNeedsParkReconcile,
    publishPersistedRestoreLifecycle,
  ]);
  /** Adopt the identity already committed by Rust. Keep the existing owner-resolved
   * SSE transport and clear only this Tab's presentation of the previous Session. */
  const adoptMigratedSession = useCallback(
    async (
      newSessionId: string,
      options?: AdoptMigratedSessionOptions,
    ): Promise<boolean> => {
      const previousSessionId = currentSessionIdRef.current;
      console.log(
        `[TabProvider ${tabId}] adoptMigratedSession: ${previousSessionId?.slice(0, 8) ?? 'none'} → ${newSessionId.slice(0, 8)}`,
      );
      const source = options?.expectedSourceSessionId;
      if (source && previousSessionId !== source && previousSessionId !== newSessionId) return false;
      // A config change can materialize the current draft without sending it.
      // Preserve its receipts and retry rows just like an SSE-native birth.
      if (options?.newConversation || !source || !isPendingSessionId(source)) clearNewConversationProjection();

      const relabeledAttachment = Boolean(
        sseRef.current?.isActive() &&
          attachedSseSessionIdRef.current === previousSessionId,
      );
      if (relabeledAttachment) {
        attachedSseSessionIdRef.current = newSessionId;
      }
      // This marker is only the one-shot birth/history expectation. Transport
      // ownership was already relabeled above and never consults this ref.
      resetBirthSessionIdRef.current = newSessionId;
      // Rust/backend already accepted the migration. Move the business
      // identity together with the attachment before yielding to App so sends
      // and scoped events cannot observe an A/B split during parent adoption.
      currentSessionIdRef.current = newSessionId;
      setCurrentSessionId(newSessionId);
      let changed: boolean | void;
      try {
        changed = options
          ? await onSessionIdChangeRef.current?.(newSessionId, options)
          : await onSessionIdChangeRef.current?.(newSessionId);
      } catch (error) {
        resetBirthSessionIdRef.current = null;
        if (currentSessionIdRef.current === newSessionId) {
          currentSessionIdRef.current = previousSessionId;
          setCurrentSessionId(previousSessionId);
        }
        if (
          relabeledAttachment &&
          attachedSseSessionIdRef.current === newSessionId
        ) {
          attachedSseSessionIdRef.current = previousSessionId;
        }
        throw error;
      }
      if (changed === false) {
        resetBirthSessionIdRef.current = null;
        if (currentSessionIdRef.current === newSessionId) {
          currentSessionIdRef.current = previousSessionId;
          setCurrentSessionId(previousSessionId);
        }
        if (
          relabeledAttachment &&
          attachedSseSessionIdRef.current === newSessionId
        ) {
          attachedSseSessionIdRef.current = previousSessionId;
        }
        console.error(
          `[TabProvider ${tabId}] adoptMigratedSession aborted: parent refused session id change to ${newSessionId}`,
        );
        return false;
      }
      // Reset/migration keeps the same Session Sidecar and Runtime; carry its
      // live identity to the new Product Session until its own init arrives.
      if (sessionRuntime && sessionRuntimeSessionId === previousSessionId) {
        setSessionRuntimeSessionId(newSessionId);
      }
      return true;
    },
    [
      tabId,
      clearNewConversationProjection,
      sessionRuntime,
      sessionRuntimeSessionId,
    ],
  );

  const resettingSessionRef = useRef(false);
  const resetSession = useCallback<TabContextValue['resetSession']>(async ({ prepare, open }) => {
    const sourceId = currentSessionIdRef.current;
    if (!sourceId || resettingSessionRef.current) return false;
    resettingSessionRef.current = true;
    try {
      const success = await transitionDesktopSession(
        sourceId,
        prepare,
        async (source, target) => {
          publishedHandoffsRef.current.set(source, { target: target.newSessionId });
          let adopted = false;
          try {
            adopted = await open(source, target);
            return adopted;
          } finally {
            if (!adopted) publishedHandoffsRef.current.delete(source);
          }
        },
        message => { setAgentError(message); toast?.error(message); },
      );
      if (success) setPendingSessionBirth(tabId, birthContextForSurface('new_chat_button'));
      return success;
    } finally {
      resettingSessionRef.current = false;
    }
  }, [tabId, setAgentError, toast]);

  const trackSessionNewForBirth = useCallback(
    (
      newSessionId: string,
      fallback: PendingSessionBirthContext,
      runtimeOverride?: RuntimeType,
      runtimeSourceOverride?: RuntimeSource | null,
    ) => {
      const birth = consumePendingSessionBirth(tabId, fallback);
      const meta = analyticsMetaRef.current;
      const runtime = runtimeOverride ?? meta.runtime;
      const runtimeSource =
        runtimeSourceOverride !== undefined
          ? analyticsRuntimeSource(runtime, runtimeSourceOverride)
          : meta.runtimeSource;
      const origin = originFromDesktopSurface(birth.surface);
      track('session_new', desktopSessionBirthProperties(birth, {
        session_id: newSessionId,
        tab_id: tabId,
        runtime,
        runtime_source: runtimeSource,
        agent_hash: meta.agentHash,
      }, origin));
      void updateSession(newSessionId, { origin }).catch((error) => {
        console.warn(
          `[TabProvider] Failed to persist origin for session ${newSessionId}:`,
          error,
        );
      });
    },
    [tabId],
  );

  // Session SSE remains owned by this Tab, but diagnostic UI projection is
  // window-global and never publishes the main Chat Context.
  const appendUnifiedLog = useCallback((entry: LogEntry) => {
    appendFrontendLog({
      ...entry,
      tabId: entry.tabId ?? tabId,
      sessionId: entry.sessionId ?? currentSessionIdRef.current ?? undefined,
    });
  }, [tabId]);

  // Pattern 6 (FIXED): Chat tab registry for renderer correlation. App.tsx
  // owns the active tab across Launcher / Settings / TaskCenter / Chat; each
  // TabProvider only contributes mounted Chat tab context and the fallback
  // focused pointer used when App has not synced yet.
  useEffect(() => {
    setCurrentTabId(tabId, true);
    setActiveCorrelation({ tabId, mounted: true });

    const handleVisibility = (): void => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible'
      ) {
        // The browser/Tauri webview only has one "visible" state per
        // window. Promote this mounted Chat tab as the fallback focused
        // pointer; App-level active-tab sync remains authoritative.
        import('@/utils/frontendLogger')
          .then(({ setFocusedTabId }) => {
            setFocusedTabId(tabId);
          })
          .catch(() => {
            /* ignore */
          });
        import('@/api/tauriClient')
          .then(({ setFocusedCorrelationTabId }) => {
            setFocusedCorrelationTabId(tabId);
          })
          .catch(() => {
            /* ignore */
          });
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
      // Run once at mount to claim focus if we're the visible tab.
      handleVisibility();
    }

    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
      // Pattern 6 fix: unmount cleanly. Without this, a closed tab's id
      // would linger in the registry and could be picked as "fallback"
      // for global logs, mis-tagging them with a dead tab.
      setCurrentTabId(tabId, false);
      setActiveCorrelation({ tabId, mounted: false });
    };
  }, [tabId]);

  // ─── RAF batching for streaming chunks ───
  // Accumulates text chunks and flushes once per animation frame (~16ms),
  // reducing 50 render/s to ~16 render/s during streaming.
  // ── Data-layer typewriter (cross-bugfix: streaming-phantom-thinking-rows) ──
  // Reveal of received text into `streamingMessage` is paced HERE, on the data clock,
  // so ONE clock drives render + autoscroll + Virtuoso measurement together. (The prior
  // view-layer typewriter inside Markdown ran on its own rAF decoupled from scroll &
  // measurement → auto-scroll stopped following, follow got disabled, and a [full]-keyed
  // effect cancelled its own rAF → slow→freeze→burst. See specs/issues/.)
  //
  // pendingTextRef = received-but-not-yet-revealed text; a single persistent rAF reveals
  // a rate-matched prefix (cps = backlog / TAU) into streamingMessage. Every async append is
  // guarded by the TARGET MESSAGE ID (see commitText): a stale rAF from a previous turn/session
  // must never write into a newer message, and — unlike a generation counter bumped
  // synchronously by a same-batch handler — an id guard can't discard a prefix that was
  // already cut from the buffer (the id stays valid until the finalize updater runs last).
  const pendingTextRef = useRef<string>('');
  const pendingTextTargetRef = useRef<{
    messageId: string;
    blockId: string;
  } | null>(null);
  const revealAccRef = useRef(0); // fractional char accumulator (sub-char pacing)
  const revealLastRef = useRef(0); // last commit timestamp (continuous across flushes)
  const revealRafRef = useRef<number | null>(null);
  const adoptedStreamRef = useRef(false); // loadSession mid-turn adopt → reveal instantly (no pacing)

  // ─── Pattern 3 §3.2.2 — RAF batching for tool-result deltas + tool-input deltas ───
  // Per-tool-id buffer. Each tool-result-delta event was previously its own
  // setStreamingMessage(...) update + string concat — that's O(deltas × n)
  // when the SDK emits a 5 MB result in 50 KB chunks. Now we accumulate
  // fragments per tool id and flush once per RAF (~16 ms).
  //
  // Subagent variants are keyed `<parentToolUseId>:<toolUseId>` to avoid
  // colliding with same-id local-tool deltas in nested Task calls.
  interface PendingDeltaBuffer {
    fragments: string[];
    flushScheduled: boolean;
  }
  const pendingToolResultDeltasRef = useRef<Map<string, PendingDeltaBuffer>>(
    new Map(),
  );
  const pendingToolInputDeltasRef = useRef<Map<string, PendingDeltaBuffer>>(
    new Map(),
  );
  const pendingSubagentToolResultDeltasRef = useRef<
    Map<string, PendingDeltaBuffer>
  >(new Map());
  const pendingSubagentToolInputDeltasRef = useRef<
    Map<string, PendingDeltaBuffer>
  >(new Map());

  // Append `text` to the streaming message's trailing text block. Reuses the exact merge
  // semantics the old flushPendingChunks had (string vs blocks, closeOpenThinkingBlocks,
  // merge-into-last-text-block, else open a new text block after a tool/thinking block).
  //
  // Staleness is guarded by TARGET MESSAGE ID, not a generation counter:
  //   - expectedId === null → synchronous-intent DRAIN (flushPendingTextNow): append to
  //                           whatever the current streaming message is (prev at run time).
  //   - expectedId === <id> → async reveal-loop tick captured for a specific message: no-ops
  //                           if `prev` is a different/cleared message (turn/session switched).
  // Why id over a generation ref: the reveal tick removes a prefix from pendingTextRef
  // synchronously, then enqueues this commit. A generation counter bumped synchronously by a
  // later same-batch handler (finalize/midTurnBreak) would make this commit no-op AFTER the
  // prefix was already cut → lost text. The message id stays stable until the finalize updater
  // (which is enqueued LAST) moves it to history, so this commit always lands first; a genuine
  // switch replaces the id, so it correctly no-ops without losing in-stream text.
  // Keep the v0.2.14 invariant: do NOT gate on isStreamingRef (idle can race ahead of
  // message-complete and clear it while text is still pending → would silently drop it).
  const persistedIds = useRef(new WeakMap<readonly Message[], Set<string>>());
  const commitText = useCallback(
    (text: string, expectedId: string | null) => {
      if (!text) return;
      const target = pendingTextTargetRef.current;
      if (target) {
        const append = (message: Message) => message.id === target.messageId
          ? applyTranscriptDisplayOperation(message, { kind: 'text-append', ...target, field: 'text', offset: 0, text })
          : message;
        const rows = historyMessagesRef.current;
        let ids = persistedIds.current.get(rows);
        if (!ids) {
          ids = new Set(rows.map(row => row.id));
          persistedIds.current.set(rows, ids);
        }
        if (streamingMessageRef.current?.id === target.messageId && !ids.has(target.messageId)) {
          setStreamingMessage(previous => previous ? append(previous) : previous);
        } else {
          updateDisplayedMessages(append);
        }
        return;
      }
      setStreamingMessage((prev) => {
        if (!prev || prev.role !== 'assistant') return prev;
        if (expectedId !== null && prev.id !== expectedId) return prev;
        const content =
          typeof prev.content === 'string'
            ? prev.content
            : closeOpenThinkingBlocks(prev.content);
        return { ...prev, content: appendStreamingText(content, text) };
      });
    },
    [setStreamingMessage, updateDisplayedMessages],
  );

  const stopRevealLoop = useCallback(() => {
    if (revealRafRef.current != null) {
      cancelAnimationFrame(revealRafRef.current);
      revealRafRef.current = null;
    }
    revealAccRef.current = 0;
    revealLastRef.current = 0;
  }, []);

  // Persistent rAF that reveals pendingTextRef into streamingMessage at a rate that
  // self-matches the model's output rate (steady-state backlog ≈ TAU × arrival rate), so
  // the chunky SSE/40ms-coalesced cadence becomes a smooth per-character glide. Commits at
  // ~30fps to bound markdown re-parse cost. Stops when caught up; the next chunk restarts it.
  const startRevealLoop = useCallback(() => {
    if (revealRafRef.current != null) return; // already running
    const loopMsgId = streamingMessageRef.current?.id;
    if (!loopMsgId) return; // no streaming message to reveal into yet
    const TAU = 0.32; // steady-state trailing latency / cushion (s); larger = lazier
    const MIN_CPS = 8; // chars/s floor — only bites at a burst's tail
    const COMMIT_MS = 33; // ~30fps commit throttle
    revealLastRef.current = performance.now();
    const tick = (now: number) => {
      // Stop if the streaming message we were revealing into is gone/replaced
      // (finalized to history, session switch, midTurnBreak split).
      if (streamingMessageRef.current?.id !== loopMsgId) {
        revealRafRef.current = null;
        return;
      }
      const buf = pendingTextRef.current;
      if (buf.length === 0) {
        revealRafRef.current = null;
        revealAccRef.current = 0;
        revealLastRef.current = 0;
        return;
      }
      const last = revealLastRef.current || now;
      const elapsed = now - last;
      if (elapsed < COMMIT_MS) {
        revealRafRef.current = requestAnimationFrame(tick);
        return;
      }
      revealLastRef.current = now;
      const dt = Math.min(elapsed / 1000, 0.05); // clamp against tab-throttle / hitches
      const cps = Math.max(buf.length / TAU, MIN_CPS);
      revealAccRef.current += cps * dt;
      let n = Math.floor(revealAccRef.current);
      if (n > 0) {
        if (n > buf.length) n = buf.length;
        // Never cut inside a UTF-16 surrogate pair → no lone-surrogate '�' flash.
        if (n < buf.length) {
          const code = buf.charCodeAt(n - 1);
          if (code >= 0xd800 && code <= 0xdbff) n -= 1;
        }
        if (n > 0) {
          revealAccRef.current -= n;
          pendingTextRef.current = buf.slice(n);
          commitText(buf.slice(0, n), loopMsgId);
        }
      }
      revealRafRef.current = requestAnimationFrame(tick);
    };
    revealRafRef.current = requestAnimationFrame(tick);
  }, [commitText]);

  /**
   * Reveal ALL un-revealed text immediately (no pacing) and stop the loop. Called:
   *  - before a new content block (thinking / tool) so text lands before the block
   *    (the [text-head][tool][text-tail] split the old flushPendingChunksNow prevented);
   *  - at finalize / midTurnBreak split so history captures the full text;
   *  - for adopted (loadSession mid-turn) streams, which bypass pacing entirely.
   * gen=null so a generation bump enqueued immediately after does not discard the drain.
   */
  const flushPendingTextNow = useCallback(() => {
    stopRevealLoop();
    const all = pendingTextRef.current;
    pendingTextRef.current = '';
    if (all) commitText(all, null);
    pendingTextTargetRef.current = null;
  }, [stopRevealLoop, commitText]);

  // ── Pattern 3 §3.2.2 — flush helpers for tool-result / tool-input deltas ──
  // Truncate the displayed inline tool result to 8 KB so an O(n²) re-render
  // does not occur when the SDK emits multi-MB results. Pattern 2's
  // `maybeSpill` already runs on the sidecar before the SSE event leaves
  // the process; the renderer-side cap is a defence-in-depth bound on the
  // *displayed* text length, not on persisted data. Constants live at
  // module scope so the useCallback deps stay clean.

  const flushPendingToolResultDelta = useCallback(
    (toolUseId: string) => {
      const buf = pendingToolResultDeltasRef.current.get(toolUseId);
      if (!buf) return;
      buf.flushScheduled = false;
      if (buf.fragments.length === 0) return;
      const merged = buf.fragments.join('');
      buf.fragments = [];
      setStreamingMessage((prev) => {
        if (
          !prev ||
          prev.role !== 'assistant' ||
          typeof prev.content === 'string'
        )
          return prev;
        const idx = prev.content.findIndex(
          (b) => isToolBlock(b) && b.tool?.id === toolUseId,
        );
        if (idx === -1) return prev;
        const block = prev.content[idx];
        if (!isToolBlock(block) || !block.tool) return prev;
        const existing = block.tool.result || '';
        let nextResult = existing + merged;
        if (nextResult.length > TOOL_RESULT_DISPLAY_CAP) {
          // Keep head + tail; middle is dropped from the *displayed* state.
          const head = nextResult.slice(
            0,
            TOOL_RESULT_DISPLAY_CAP - TOOL_RESULT_TAIL_KEEP,
          );
          const tail = nextResult.slice(-TOOL_RESULT_TAIL_KEEP);
          nextResult = `${head}\n…[truncated for display; full result available on completion]…\n${tail}`;
        }
        const updated = [...prev.content];
        updated[idx] = {
          ...block,
          tool: { ...block.tool, result: nextResult, isLoading: true },
        };
        return { ...prev, content: updated };
      });
    },
    [setStreamingMessage],
  );

  const flushPendingToolInputDelta = useCallback(
    (toolUseId: string) => {
      const buf = pendingToolInputDeltasRef.current.get(toolUseId);
      if (!buf) return;
      buf.flushScheduled = false;
      if (buf.fragments.length === 0) return;
      const merged = buf.fragments.join('');
      buf.fragments = [];
      setStreamingMessage((prev) => {
        if (
          !prev ||
          prev.role !== 'assistant' ||
          typeof prev.content === 'string'
        )
          return prev;
        const contentArray = prev.content;
        const idx = contentArray.findIndex(
          (b) => b.type === 'tool_use' && b.tool?.id === toolUseId,
        );
        if (idx === -1) return prev;
        const block = contentArray[idx];
        if (block.type !== 'tool_use' || !block.tool) return prev;
        const newInputJson = (block.tool.inputJson || '') + merged;
        // Pattern 3 §3.2.2 — only re-parse on flush, not on every delta.
        const parsedInput = parsePartialJson<ToolInput>(newInputJson);
        const updated = [...contentArray];
        updated[idx] = {
          ...block,
          tool: {
            ...block.tool,
            inputJson: newInputJson,
            parsedInput: parsedInput || block.tool.parsedInput,
          },
        };
        return { ...prev, content: updated };
      });
    },
    [setStreamingMessage],
  );

  const flushPendingSubagentToolResultDelta = useCallback(
    (bufKey: string, parentToolUseId: string, toolUseId: string) => {
      const buf = pendingSubagentToolResultDeltasRef.current.get(bufKey);
      if (!buf) return;
      buf.flushScheduled = false;
      if (buf.fragments.length === 0) return;
      const merged = buf.fragments.join('');
      buf.fragments = [];
      setStreamingMessage((prev) => {
        if (!prev) return prev;
        return (
          applySubagentCallsUpdate(prev, parentToolUseId, (calls) => {
            const updatedCalls = calls.map((call) => {
              if (call.id !== toolUseId) return call;
              const existing = call.result || '';
              let nextResult = existing + merged;
              if (nextResult.length > TOOL_RESULT_DISPLAY_CAP) {
                const head = nextResult.slice(
                  0,
                  TOOL_RESULT_DISPLAY_CAP - TOOL_RESULT_TAIL_KEEP,
                );
                const tail = nextResult.slice(-TOOL_RESULT_TAIL_KEEP);
                nextResult = `${head}\n…[truncated for display; full result available on completion]…\n${tail}`;
              }
              return { ...call, result: nextResult, isLoading: true };
            });
            return { calls: updatedCalls };
          }) ?? prev
        );
      });
    },
    [setStreamingMessage],
  );

  const flushPendingSubagentToolInputDelta = useCallback(
    (bufKey: string, parentToolUseId: string, toolUseId: string) => {
      const buf = pendingSubagentToolInputDeltasRef.current.get(bufKey);
      if (!buf) return;
      buf.flushScheduled = false;
      if (buf.fragments.length === 0) return;
      const merged = buf.fragments.join('');
      buf.fragments = [];
      setStreamingMessage((prev) => {
        if (!prev) return prev;
        return (
          applySubagentCallsUpdate(prev, parentToolUseId, (calls) => {
            const updatedCalls = calls.map((call) => {
              if (call.id !== toolUseId) return call;
              const nextInputJson = (call.inputJson || '') + merged;
              const parsedInput = parsePartialJson<ToolInput>(nextInputJson);
              return {
                ...call,
                inputJson: nextInputJson,
                parsedInput: parsedInput || call.parsedInput,
              };
            });
            return { calls: updatedCalls };
          }) ?? prev
        );
      });
    },
    [setStreamingMessage],
  );

  /** Drain all pending tool delta buffers immediately. Used at message-complete. */
  const flushAllPendingToolDeltas = useCallback(() => {
    for (const id of Array.from(pendingToolResultDeltasRef.current.keys())) {
      flushPendingToolResultDelta(id);
    }
    for (const id of Array.from(pendingToolInputDeltasRef.current.keys())) {
      flushPendingToolInputDelta(id);
    }
    for (const key of Array.from(
      pendingSubagentToolResultDeltasRef.current.keys(),
    )) {
      const [parent, tool] = key.split('::');
      if (parent && tool)
        flushPendingSubagentToolResultDelta(key, parent, tool);
    }
    for (const key of Array.from(
      pendingSubagentToolInputDeltasRef.current.keys(),
    )) {
      const [parent, tool] = key.split('::');
      if (parent && tool) flushPendingSubagentToolInputDelta(key, parent, tool);
    }
  }, [
    flushPendingToolResultDelta,
    flushPendingToolInputDelta,
    flushPendingSubagentToolResultDelta,
    flushPendingSubagentToolInputDelta,
  ]);

  // Cleanup reveal RAF on unmount
  useEffect(() => {
    return () => {
      if (revealRafRef.current != null)
        cancelAnimationFrame(revealRafRef.current);
      if (transcriptToolRafRef.current !== null)
        cancelAnimationFrame(transcriptToolRafRef.current);
    };
  }, []);

  /**
   * Move the current streaming message into history, marking incomplete blocks as finished.
   * Replaces the old markIncompleteBlocksAsFinished — does everything in one atomic step.
   */
  const moveStreamingToHistory = useCallback(
    (
      status: 'completed' | 'stopped' | 'failed',
      completionPatch?: AssistantCompletionPatch,
    ) => {
      // Stop the reveal loop + drain ALL un-revealed text into the streaming message before
      // finalizing — history must capture the full text. flushPendingTextNow drains with
      // expectedId=null (append to current message), and the finalize updater below is
      // enqueued AFTER the drain updater, so it sees the complete message. The reveal loop
      // self-stops next tick (its captured message id no longer matches the live one).
      flushPendingTextNow();
      adoptedStreamRef.current = false;
      // Pattern 3 §3.2.2 — also drain tool delta buffers so accumulated
      // fragments land on the streaming message before it is moved into
      // history. Buffers themselves are cleared once the next session/turn
      // begins (initSession path).
      flushAllPendingToolDeltas();

      // The synchronous projection setter observes both drains above even
      // when React has not rendered their changes yet.
      setStreamingMessage((prev) => {
        if (!prev) {
          isStreamingRef.current = false;
          streamingMessageRef.current = null;
          return null;
        }

        const isV2 =
          prev.turnId !== undefined ||
          transcriptSessionIdRef.current === currentSessionIdRef.current;
        let finalMsg = isV2 ? prev : finalizeAssistantForHistory(prev, status);
        if (!isV2) {
        finalMsg = finalizeMessageSubagentProjection(finalMsg, status);
        finalMsg = applyAssistantCompletionPatch(finalMsg, completionPatch);
        }

        setHistoryMessages((prevHistory) => {
          seenIdsRef.current.add(finalMsg.id);
          return upsertMessageById(prevHistory, finalMsg);
        });
        isStreamingRef.current = false;
        streamingMessageRef.current = null;
        return null;
      });
    },
    [
      flushPendingTextNow,
      flushAllPendingToolDeltas,
      setStreamingMessage,
      setHistoryMessages,
    ],
  );

  // Called at the START of every event that can begin a NEW assistant message
  // (message-chunk / thinking-start / tool-use-start / server-tool-use-start) when no
  // stream is active. Ensures a residual streaming message left un-finalized by a lost
  // message-complete is moved to history FIRST (so the new turn never appends into it),
  // and resets reveal state. Without this, a new turn whose first event is thinking/tool
  // (not text) would bleed its first block into the stale message. No-op mid-stream.
  const beginFreshStreamIfNeeded = useCallback(() => {
    if (isStreamingRef.current) return;
    if (streamingMessageRef.current) {
      moveStreamingToHistory('completed'); // drains residual pending + moves to history
    }
    pendingTextRef.current = '';
    if (revealRafRef.current != null) {
      cancelAnimationFrame(revealRafRef.current);
      revealRafRef.current = null;
    }
    revealAccRef.current = 0;
    revealLastRef.current = 0;
    adoptedStreamRef.current = false;
  }, [moveStreamingToHistory]);

  const recoverStreamingUi = useCallback(
    (status: 'stopped' | 'failed') => {
      moveStreamingToHistory(status);
      flushSync(() => {
        clearSessionActive();
        setIsLoading(false);
        setSessionState('idle');
        setSystemStatus(null);
        setSystemNotice(null);
        clearRuntimePlanTodos();
      });
    },
    [moveStreamingToHistory, clearSessionActive, clearRuntimePlanTodos],
  );

  const shouldAcceptInteractiveEvent = useCallback(
    (payloadSessionId?: string | null): boolean => {
      if (!payloadSessionId) return true;
      const currentId = currentSessionIdRef.current;
      const connectedId = attachedSseSessionIdRef.current;
      return shouldAcceptSessionScopedSseSnapshot({
        connectedSessionId: connectedId,
        currentSessionId: currentId,
        payloadSessionId,
        isConnectedSessionPending: connectedId
          ? isPendingSessionId(connectedId)
          : false,
        isCurrentSessionPending: currentId
          ? isPendingSessionId(currentId)
          : false,
      });
    },
    [],
  );

  const showTranscriptSaveToast = useTranscriptSaveToast();
  const consumeTranscriptSaveStatus = useCallback(
    (status?: TranscriptSaveStatus) => {
      if (!status || !shouldAcceptInteractiveEvent(status.sessionId)) return;
      showTranscriptSaveToast(
        status,
        isActiveRef.current
          ? undefined
          : currentSessionTitleRef.current || appText('globalSidebar.newChat'),
      );
    },
    [showTranscriptSaveToast, shouldAcceptInteractiveEvent],
  );

  const pendingTranscriptToolEventsRef = useRef<
    Array<{ eventName: string; data: unknown }>
  >([]);
  const transcriptToolRafRef = useRef<number | null>(null);
  const flushTranscriptToolEvents = useCallback(() => {
    if (transcriptToolRafRef.current !== null)
      cancelAnimationFrame(transcriptToolRafRef.current);
    transcriptToolRafRef.current = null;
    const events = pendingTranscriptToolEventsRef.current;
    pendingTranscriptToolEventsRef.current = [];
    if (!events.length) return;
    updateDisplayedMessages(transcriptToolBatchUpdater(events));
  }, [updateDisplayedMessages]);

  useLayoutEffect(() => {
    presentingRef.current = presenting;
    // A minimized WebView may not receive another animation frame. Drain
    // before hiding and commit any partial hidden batch before painting.
    flushPendingTextNow();
    flushTranscriptToolEvents();
    flushAllPendingToolDeltas();
    if (presenting) rawSetStreamingMessage(streamingMessageRef.current);
  }, [presenting, flushPendingTextNow, flushTranscriptToolEvents, flushAllPendingToolDeltas]);

  // Handle SSE events
  const settleCancelledDesktopMessage = useCallback((receipt: {
    clientRequestId?: string | null; failedUserMessage?: WireSessionMessage;
  }) => {
    const message = receipt.failedUserMessage;
    if (!message) {
      const id = receipt.clientRequestId;
      if (id && pendingDesktopMessagesRef.current.some(row => row.metadata?.clientRequestId === id)) {
        setPendingDesktopMessages(rows => rows.filter(row =>
          row.deliveryStatus !== 'sending' || row.metadata?.clientRequestId !== id));
      }
      return;
    }
    const failed = { ...wireSessionMessageToMessage(message), deliveryStatus: 'failed' as const };
    const clientRequestId = failed.metadata?.clientRequestId;
    setPendingDesktopMessages(rows => [
      ...rows.filter(row => row.id !== failed.id &&
        (!clientRequestId || row.metadata?.clientRequestId !== clientRequestId)),
      failed,
    ]);
  }, [setPendingDesktopMessages]);

  const applySseEvent = useCallback(
    (eventName: string, data: unknown) => {
      // A title or a system notice cannot supersede a stop acknowledgement.
      if (eventName.startsWith('chat:') && eventName !== 'chat:log' &&
          eventName !== 'chat:session-title-changed' && eventName !== 'chat:system-status') {
        executionObservationRef.current += 1;
      }
      const isV2 =
        transcriptSessionIdRef.current !== null &&
        shouldAcceptInteractiveEvent(transcriptSessionIdRef.current);
      if (!presentingRef.current && !eventName.endsWith('-delta')) {
        if (pendingTranscriptToolEventsRef.current.length) flushTranscriptToolEvents();
        if (!isV2) flushAllPendingToolDeltas();
      }
      if (isV2 && TRANSCRIPT_TOOL_DISPLAY_EVENTS.has(eventName)) {
        pendingTranscriptToolEventsRef.current.push({ eventName, data });
        if (
          eventName.endsWith('-delta') &&
          pendingTranscriptToolEventsRef.current.length < 64
        ) {
          if (presentingRef.current && transcriptToolRafRef.current === null) {
            const pending = pendingTranscriptToolEventsRef.current;
            transcriptToolRafRef.current = requestAnimationFrame(() => {
              if (pendingTranscriptToolEventsRef.current === pending)
                flushTranscriptToolEvents();
            });
          }
        } else flushTranscriptToolEvents();
      }
      switch (eventName) {
        case 'chat:transcript-operation': {
          const payload = data as {
            sessionId: string;
            operation: TranscriptOperation;
          };
          if (!shouldAcceptInteractiveEvent(payload.sessionId)) break;
          transcriptSessionIdRef.current = payload.sessionId;
          isNewSessionRef.current = false;
          const operation = payload.operation;
          if (
            operation.kind === 'text-append' &&
            operation.field === 'text' &&
            operation.blockId &&
            streamingMessageRef.current?.id === operation.messageId &&
            !adoptedStreamRef.current
          ) {
            const target = pendingTextTargetRef.current;
            if (
              target?.messageId !== operation.messageId ||
              target?.blockId !== operation.blockId
            )
              flushPendingTextNow();
            pendingTextTargetRef.current = {
              messageId: operation.messageId,
              blockId: operation.blockId,
            };
            pendingTextRef.current += operation.text;
            setStreamingMessage((previous) =>
              previous && !previous.streamingTextActive
                ? { ...previous, streamingTextActive: true }
                : previous,
            );
            if (presentingRef.current) startRevealLoop();
            else flushPendingTextNow();
            break;
          }
          flushPendingTextNow();
          flushTranscriptToolEvents();
          if (operation.kind === 'message-create') {
            const message = wireSessionMessageToMessage(
              operation.message as WireSessionMessage,
            );
            const existing = historyMessagesRef.current.find(
              (row) => row.id === message.id,
            );
            if (
              (existing && message.role !== 'user') ||
              streamingMessageRef.current?.id === message.id
            )
              break;
            // A pre-init legacy echo may have projected this user ID before
            // V2 was known. Canonical creation owns the content baseline;
            // only local image previews survive its adoption.
            if (message.role === 'user') {
              const preview = pendingDesktopMessagesRef.current.find(row =>
                row.metadata?.clientRequestId === message.metadata?.clientRequestId,
              );
              message.attachments = mergeAttachmentPreviews(
                message.attachments,
                preview?.attachments ?? pendingAttachmentsRef.current ?? existing?.attachments,
              );
              pendingAttachmentsRef.current = null;
            }
            if (streamingMessageRef.current) {
              const previous = streamingMessageRef.current;
              // A new Session may receive legacy content before its first V2
              // operation identifies the format. Only a V2-created assistant
              // row has transcriptState; discard the temporary legacy preview.
              if (previous.transcriptState !== undefined)
                setHistoryMessages((rows) => upsertMessageById(rows, previous));
              setStreamingMessage(null);
            }
            seenIdsRef.current.add(message.id);
            if (message.role === 'assistant') {
              setStreamingMessage(message);
              isStreamingRef.current = true;
              setIsLoading(true);
              adoptedStreamRef.current = false;
            } else {
              setHistoryMessages((rows) => upsertMessageById(rows, message));
              isStreamingRef.current = false;
            }
          } else if (operation.kind === 'messages-remove') {
            const removed = new Set(operation.messageIds);
            setHistoryMessages((rows) =>
              rows.filter((row) => !removed.has(row.id)),
            );
            if (
              streamingMessageRef.current &&
              removed.has(streamingMessageRef.current.id)
            )
              setStreamingMessage(null);
            for (const id of removed) seenIdsRef.current.delete(id);
          } else if (operation.kind !== 'turn-update') {
            updateDisplayedMessages((message) =>
              applyTranscriptDisplayOperation(message, operation),
            );
            if (
              operation.kind === 'block-update' ||
              operation.kind === 'content-confirm'
            ) {
              setStreamingMessage((message) =>
                message ? { ...message, streamingTextActive: false } : message,
              );
            }
          }
          break;
        }
        case 'chat:transcript-save-status': {
          consumeTranscriptSaveStatus(data as TranscriptSaveStatus);
          break;
        }
        case 'chat:init': {
          const initPayload = data as {
            transcriptFormat?: 2;
            transcriptSaveStatus?: TranscriptSaveStatus;
            sessionId?: string | null;
            sessionState?: SessionState;
            liveStreamingMessage?: WireSessionMessage | null;
            queuedMessages?: QueueSnapshotItem[];
          } | null;
          const payloadSessionId = initPayload?.sessionId ?? null;
          if (
            payloadSessionId &&
            !shouldAcceptSessionScopedSseSnapshot({
              connectedSessionId: attachedSseSessionIdRef.current,
              currentSessionId: currentSessionIdRef.current,
              payloadSessionId,
              isConnectedSessionPending: attachedSseSessionIdRef.current
                ? isPendingSessionId(attachedSseSessionIdRef.current)
                : false,
              isCurrentSessionPending: currentSessionIdRef.current
                ? isPendingSessionId(currentSessionIdRef.current)
                : false,
            })
          ) {
            break;
          }
          // chat:init is sent on SSE connect/reconnect
          if (initPayload?.transcriptFormat === 2 && initPayload.sessionId)
            transcriptSessionIdRef.current = initPayload.sessionId;
          consumeTranscriptSaveStatus(initPayload?.transcriptSaveStatus);
          // A reset already cleared its local projection, so preserve that
          // boundary while still adopting the scoped live snapshot below.
          const shouldPreserveResetProjection = isNewSessionRef.current;

          // Clear local state only if:
          //   1. loadSession is not in flight (it would overwrite anyway), AND
          //   2. we don't already have loaded history to protect.
          //
          // Rationale: chat:init is broadcast whenever the backend's session
          // state transitions — on first SSE connect (legitimate clear point),
          // on frontend-initiated resetSession (already cleared by the caller),
          // AND on backend-initiated auto-reset (e.g. stale SDK conversation).
          // The last case used to destroy the user's just-loaded history
          // because the old unconditional clear ran after loadSession had
          // already completed its persisted restore lifecycle.
          // With the history-length guard, any session the user can see
          // on screen stays on screen; the only scenario that still clears
          // is "first-ever chat:init before any history loaded", which is
          // exactly the case where the clear is correct (no-op on empty).
          if (
            !shouldPreserveResetProjection &&
            shouldClearHistoryOnInit({
              isLoadingSession: isPersistedRestoreInFlight(),
              historyLength: historyMessagesRef.current.length,
              restoredSessionId: restoredPersistedSessionId(),
              currentSessionId: currentSessionIdRef.current,
            })
          ) {
            seenIdsRef.current.clear();
            setHistoryMessages([]);
            resetPaginationState();
            setStreamingMessage(null);
            // Reset reveal state at this session/reset boundary too (any enqueued commit
            // is id-guarded against the now-null message).
            pendingTextRef.current = '';
            if (revealRafRef.current != null) {
              cancelAnimationFrame(revealRafRef.current);
              revealRafRef.current = null;
            }
            revealAccRef.current = 0;
            revealLastRef.current = 0;
            adoptedStreamRef.current = false;
            setAgentError(null);
            setLastTerminalReason(null);
            setSystemNotice(null);
            setAgentPlanTodos(null);
            clearInteractiveState();
            if (!initPayload?.queuedMessages) setQueuedMessages([]);
          }

          // Sync isLoading with backend state on SSE connect/reconnect
          // When backend reports 'idle', unconditionally reset frontend loading state.
          // This catches: (1) message-complete lost during connection issues,
          // (2) Tab joining a sidecar whose query already finished (no streaming ref set).
          if (initPayload?.sessionState) {
            setSessionState(initPayload.sessionState);
            if (initPayload.sessionState === 'idle') {
              clearSessionActive();
              setIsLoading(false);
              setSystemStatus(null);
              clearRuntimePlanTodos();
            } else if (
              classifySessionActivity(initPayload.sessionState) === 'active'
            ) {
              isSessionActiveRef.current = true;
              setIsLoading(true);
            }
          }

          const queueSnapshot = initPayload?.queuedMessages;
          if (queueSnapshot) setQueuedMessages(prev => restoreQueueSnapshot(prev, queueSnapshot));
          if (
            initPayload &&
            Object.hasOwn(initPayload, 'liveStreamingMessage')
          ) {
            pendingTextRef.current = '';
            if (revealRafRef.current != null) {
              cancelAnimationFrame(revealRafRef.current);
              revealRafRef.current = null;
            }
            revealAccRef.current = 0;
            revealLastRef.current = 0;
            const liveStreamingMessage = wireAssistantToStreamingMessage(
              initPayload.liveStreamingMessage,
            );
            const isLiveActive = initPayload.sessionState
              ? classifySessionActivity(initPayload.sessionState) === 'active'
              : false;
            if (liveStreamingMessage && isLiveActive) {
              isStreamingRef.current = true;
              adoptedStreamRef.current = true;
              streamingMessageRef.current = liveStreamingMessage;
              setStreamingMessage(liveStreamingMessage);
            } else {
              isStreamingRef.current = false;
              adoptedStreamRef.current = false;
              streamingMessageRef.current = null;
              setStreamingMessage(null);
            }
          }
          if (payloadSessionId && payloadSessionId === currentSessionIdRef.current &&
              payloadSessionId === attachedSseSessionIdRef.current) releasePredecessors(payloadSessionId);
          break;
        }

        case 'chat:message-replay': {
          const payload =
            data as ChatMessageReplayPayload<WireSessionMessage> | null;
          if (!payload?.message) break;
          const msg = payload.message;
          // `chat:message-replay` is OVERLOADED: the SSE-connect backfill carries
          // replayKind:'cold-history' (the whole in-memory transcript), while a
          // freshly-sent user / command bubble arrives on the SAME event tagged
          // replayKind:'live-user-echo' with its source session id (the chat
          // bubble's authoritative render path, see agent-session.ts). Skip when
          // a new session is being born or
          // loadSession is in flight (both guard the cold-history race); ADDITIONALLY
          // skip COLD-HISTORY for a REST-restored session (REST owns the ordered,
          // paginated history — older pages come via ?before=). A LIVE echo must
          // retain admission side effects after restore; V2 body text comes
          // from canonical operations, while SSE-native reconnect still
          // adopts the coherent cold snapshot below.
          const isColdHistoryReplay =
            payload.replayKind === COLD_HISTORY_REPLAY_KIND;
          const currentIdForReplay = currentSessionIdRef.current;
          const connectedIdForReplay = attachedSseSessionIdRef.current;
          const isExplicitLiveEcho =
            payload.replayKind === LIVE_USER_ECHO_REPLAY_KIND;
          const isCurrentSessionReplay =
            Boolean(payload.sessionId) &&
            shouldAcceptSessionScopedSseSnapshot({
              connectedSessionId: connectedIdForReplay,
              currentSessionId: currentIdForReplay,
              payloadSessionId: payload.sessionId,
              isConnectedSessionPending: connectedIdForReplay
                ? isPendingSessionId(connectedIdForReplay)
                : false,
              isCurrentSessionPending: currentIdForReplay
                ? isPendingSessionId(currentIdForReplay)
                : false,
            });
          if (
            isExplicitLiveEcho &&
            !shouldAcceptLiveTurnEvent({
              isNewSession: isNewSessionRef.current,
              payloadSessionId: payload.sessionId ?? null,
              isCurrentSessionScope: isCurrentSessionReplay,
            })
          ) {
            break;
          }
          const isResetBirthReplayPending =
            resetBirthPendingRef.current &&
            (resetBirthSessionIdRef.current === null ||
              resetBirthSessionIdRef.current === currentSessionIdRef.current);
          if (
            shouldSkipHistoryReplay({
              isNewSession: isNewSessionRef.current,
              isLoadingSession: isPersistedRestoreInFlight(),
              isColdHistoryReplay,
              isCurrentSessionReplay,
              isResetBirthPending: isResetBirthReplayPending,
              restoredSessionId: restoredPersistedSessionId(),
              currentSessionId: currentSessionIdRef.current,
            })
          ) {
            break;
          }
          if (isNewSessionRef.current && isCurrentSessionReplay) {
            // A session-stamped live echo or reconnect snapshot is the
            // ordered boundary between stale pre-reset events and B.
            isNewSessionRef.current = false;
          }
          const alreadyDisplayed = seenIdsRef.current.has(msg.id);
          if (
            alreadyDisplayed &&
            !(isV2 && (isExplicitLiveEcho || isColdHistoryReplay))
          )
            break;

          if (isExplicitLiveEcho && msg.role === 'user') {
            // This is the authoritative admission signal for an IM turn.
            // A terminal error belongs to the previous turn and must not
            // remain beside the newly-admitted message/model selection.
            setAgentError(null);
            projectAcceptedFirstUserTitle({
              content: msg.content,
              messageId: msg.id,
            });
          }

          if (isV2 && isExplicitLiveEcho) {
            // Admission echoes can precede canonical creation. They do not
            // own V2 body text; otherwise its subsequent append repeats it.
            // Before creation, keep pending previews for that admission.
            if (msg.role === 'user' && alreadyDisplayed) {
              setHistoryMessages((rows) =>
                rows.map((row) =>
                  row.id === msg.id
                    ? {
                        ...row,
                        attachments: mergeAttachmentPreviews(
                          normalizeWireAttachments(msg.attachments),
                          row.attachments,
                        ),
                      }
                    : row,
                ),
              );
            }
            break;
          }

          seenIdsRef.current.add(msg.id);
          let attachments = normalizeWireAttachments(msg.attachments);
          if (msg.role === 'user' && pendingAttachmentsRef.current) {
            // A cold snapshot starts with older users, not necessarily
            // the pending send. V2 preserves attachment IDs on ingress;
            // only its matching new row can claim these local previews.
            const canClaimPendingPreviews =
              !isV2 ||
              !isColdHistoryReplay ||
              (!alreadyDisplayed &&
                attachments?.some((attachment) =>
                  pendingAttachmentsRef.current?.some(
                    (preview) => preview.id === attachment.id,
                  ),
                ));
            if (canClaimPendingPreviews) {
            attachments = mergeAttachmentPreviews(
              attachments,
              pendingAttachmentsRef.current,
            );
            pendingAttachmentsRef.current = null;
          }
          }

          // Replayed assistant messages are completed — mark thinking blocks as isComplete
          // so the UI doesn't show a spinner on them.
          let replayContent = normalizeSessionMessageContent(msg.content, msg.role);
          if (
            !isV2 &&
            msg.role === 'assistant' &&
            Array.isArray(replayContent)
          ) {
            const needsPatch = replayContent.some(
              (b) => b.type === 'thinking' && !b.isComplete,
            );
            if (needsPatch) {
              replayContent = replayContent.map((b) =>
                b.type === 'thinking' && !b.isComplete
                  ? { ...b, isComplete: true }
                  : b,
              );
            }
          }

          const replayMessage: Message = {
            id: msg.id,
            role: msg.role,
            content: replayContent,
            timestamp: new Date(msg.timestamp),
            sdkUuid: msg.sdkUuid,
            runtimeTurnAnchor: msg.runtimeTurnAnchor,
            attachments,
            metadata: msg.metadata,
            desktopQuery: msg.desktopQuery,
            asyncQuestionReply: msg.asyncQuestionReply,
            ...getAssistantTurnMetrics(msg),
          };
          if (isV2 && isColdHistoryReplay) {
            // SSE-native births have no REST baseline yet. Reconnect's
            // coherent snapshot repairs missed creation/text events;
            // REST-restored Tabs rejected this replay above.
            setHistoryMessages((rows) =>
              upsertMessageById(rows, {
                ...wireSessionMessageToMessage(msg),
                attachments: mergeAttachmentPreviews(
                  attachments,
                  rows.find((row) => row.id === msg.id)?.attachments,
                ),
              }),
            );
          } else if (alreadyDisplayed) {
            setHistoryMessages((rows) =>
              rows.map((row) =>
                row.id === msg.id ? { ...row, attachments } : row,
              ),
            );
          } else
          setHistoryMessages((prev) =>
            appendUniqueMessageById(prev, replayMessage),
          );
          break;
        }

        case 'chat:message-sdk-uuid': {
          // Backend assigns sdkUuid after SDK echoes messages — update React state.
          // SDK may emit multiple UUIDs per turn (thinking → text); always accept the
          // LATEST one so resumeSessionAt / fork use the final assistant message UUID.
          const payload = data as { messageId: string; sdkUuid: string } | null;
          if (payload?.messageId && payload?.sdkUuid) {
            if (streamingMessageRef.current?.id === payload.messageId) {
              setStreamingMessage((prev) =>
                prev ? { ...prev, sdkUuid: payload.sdkUuid } : prev,
              );
            } else {
              setHistoryMessages((prev) => {
                const idx = prev.findIndex((m) => m.id === payload.messageId);
                if (idx < 0) return prev;
                if (prev[idx].sdkUuid === payload.sdkUuid) return prev; // no-op
                const updated = [...prev];
                updated[idx] = { ...updated[idx], sdkUuid: payload.sdkUuid };
                return updated;
              });
            }
          }
          break;
        }

        case 'chat:messages-retracted': {
          // SDK refusal-fallback retraction (0.3.162+). Two id spaces:
          // RESTORED-history bubbles carry server messageSequence ids →
          // evicted via the id list. LIVE bubbles carry client Date.now()
          // ids that never match server ids mid-turn (same reason
          // message-complete piggybacks assistant_message_id), so the
          // refused streaming bubble is evicted via the server-computed
          // retractedStreamingTail flag instead. Idempotent — unknown
          // ids no-op, and the no-op path preserves array identity so
          // Virtuoso doesn't reconcile an identical list.
          const payload = data as {
            messageIds?: string[];
            retractedStreamingTail?: boolean;
          } | null;
          const ids = payload?.messageIds;
          if (ids && ids.length > 0) {
            const idSet = new Set(ids);
            const titleProjection = firstUserTitleProjectionRef.current;
            if (
              titleProjection !== null &&
              titleProjection !== 'established' &&
              idSet.has(titleProjection.messageId)
            ) {
              if (currentSessionTitleRef.current === titleProjection.title) {
                currentSessionTitleRef.current = 'New Chat';
                firstUserTitleProjectionRef.current = null;
                onTitleChangeRef.current?.('New Chat');
              } else {
                // A newer manual/AI title superseded the provisional
                // first-query projection before the rejection arrived.
                firstUserTitleProjectionRef.current = 'established';
              }
            }
            setHistoryMessages((prev) =>
              prev.some((m) => idSet.has(m.id))
                ? prev.filter((m) => !idSet.has(m.id))
                : prev,
            );
          }
          if (!isV2 && payload?.retractedStreamingTail) {
            setStreamingMessage(null);
            isStreamingRef.current = false;
            // Un-revealed refused text must not leak into the
            // replacement bubble (mirrors the reset-callback reveal
            // cleanup; loop-stop inlined for the same TDZ reason).
            pendingTextRef.current = '';
            if (revealRafRef.current != null) {
              cancelAnimationFrame(revealRafRef.current);
              revealRafRef.current = null;
            }
            revealAccRef.current = 0;
            revealLastRef.current = 0;
          }
          break;
        }

        case 'chat:status': {
          const payload = data as { sessionState: SessionState } | null;
          if (payload?.sessionState) {
            const nextSessionState = payload.sessionState;
            const activity = classifySessionActivity(nextSessionState);
            setSessionState(nextSessionState);
            if (activity === 'terminal') {
              // Terminal backend state always converges both refs and
              // loading, including cached error snapshots on reconnect.
              clearSessionActive();
              setIsLoading(false);
              setSystemStatus(null);
              clearRuntimePlanTodos();
            } else if (activity === 'active') {
              isSessionActiveRef.current = true;
              // Session is busy (subprocess starting up or actively
              // processing). This can arrive before any streaming
              // event when a Tab connects
              // mid-flight (e.g., IM session in progress) and
              // receives a replayed chat:status from the SSE
              // last-value cache, or during the (issue #174)
              // startup-timeout window where the SDK subprocess is
              // alive but system_init hasn't arrived. Status owns
              // loading so the UI shows it instead of action
              // buttons; the 'starting' branch lets MessageList
              // render a distinct "AI 启动中" hint.
              setIsLoading(true);
            }
          }
          break;
        }

        case 'chat:system-status': {
          // System status from SDK (e.g., 'compacting' for context compression)
          const payload = data as {
            status: string | null;
            compactResult?: 'success' | 'failed' | 'unconfirmed';
            compactError?: string;
          } | null;
          setSystemStatus(payload?.status ?? null);
          if (payload?.status === 'compacting:interruptible') {
            // A queued command can start after the previous result was posted.
            setSystemNotice(previous => previous?.kind === 'compact' ? null : previous);
          }
          if (payload?.compactResult === 'success') {
            setSystemNotice({
              kind: 'compact',
              level: 'success',
              message: appText('tabProvider.compactSuccess'),
            });
          } else if (payload?.compactResult === 'unconfirmed') {
            setSystemNotice({
              kind: 'compact',
              level: 'warning',
              message: appText('tabProvider.compactUnconfirmed'),
            });
          } else if (payload?.compactResult === 'failed') {
            const message =
              payload.compactError?.trim() ||
              appText('tabProvider.compactFailed');
            setSystemNotice({
              kind: 'compact',
              level: 'error',
              message,
            });
            setAgentError(message);
          }
          break;
        }

        case 'chat:permission-mode-changed': {
          // Backend permission mode changed (e.g., ExitPlanMode restored auto).
          // Dispatch to Chat.tsx so it can sync the UI toggle.
          // Include tabId for cross-tab isolation (SSE is tab-scoped but DOM events are global).
          const payload = data as { permissionMode: string } | null;
          if (payload?.permissionMode) {
            window.dispatchEvent(
              new CustomEvent('permission-mode-sync', {
                detail: { permissionMode: payload.permissionMode, tabId },
              }),
            );
          }
          break;
        }

        case 'chat:api-retry': {
          // SDK is retrying API call (rate limit or transient error)
          // null payload = retry resolved, streaming resumed — clear status
          const payload = data as {
            attempt?: number;
            maxRetries?: number;
            delayMs?: number;
          } | null;
          if (payload) {
            const retryKey = `api_retry:${payload.attempt ?? 1}:${payload.maxRetries ?? '?'}`;
            setSystemStatus(retryKey);
          } else {
            // Retry resolved — streaming resumed. Clear both the retry indicator
            // and any error banner from the failed attempt (e.g. api_retry's
            // informational .error field that was surfaced as agent-error).
            setSystemStatus(null);
            setAgentError(null);
          }
          break;
        }

        case 'chat:message-chunk': {
          if (isV2) break;
          // Skip stale chunks if user started a new session
          // (old stream may still be sending events before fully disconnecting)
          if (isNewSessionRef.current) {
            console.log(
              '[TabProvider] Skipping message-chunk (new session, stale event)',
            );
            break;
          }

          const chunk = data as string;

          // If no streaming message exists yet, this is a NEW stream's first chunk.
          if (!isStreamingRef.current) {
            // Finalize any residual (lost-complete) message + reset reveal state.
            beginFreshStreamIfNeeded();
            pendingTextRef.current = chunk; // reveal this chunk via the loop
            revealAccRef.current = 0;
            // Create the (empty) assistant message synchronously so finalize logic always
            // has a rendered message to move into history even if message-complete lands
            // in the same React batch (very short responses). The reveal loop fills it.
            flushSync(() => {
              setIsLoading(true);
              setStreamingMessage({
                id: Date.now().toString(),
                role: 'assistant',
                content: '',
                timestamp: new Date(),
                streamingTextActive: true, // trailing text is the streaming edge → tail-fade on
              });
            });
            // Set AFTER flushSync: if beginFreshStreamIfNeeded finalized a residual message,
            // its finalize updater calls clearSessionActive() (→ isStreamingRef=false) and is
            // flushed synchronously inside the flushSync — setting the flag before would be
            // clobbered back to false, making the next chunk spawn a second message.
            isStreamingRef.current = true;
            adoptedStreamRef.current = false;
            if (presentingRef.current) startRevealLoop();
            else flushPendingTextNow();
            break;
          }

          // Adopted (loadSession mid-turn) streams bypass pacing: reveal instantly so the
          // REST-snapshot / live-SSE boundary race is not amplified by buffered text.
          if (adoptedStreamRef.current) {
            pendingTextRef.current += chunk;
            flushPendingTextNow();
            break;
          }

          // Subsequent chunks of a fresh stream: buffer + pace via the reveal loop
          // (restart it if it stopped after catching up). streamingMessage now grows on
          // the reveal clock → autoscroll + Virtuoso measurement follow the same clock.
          pendingTextRef.current += chunk;
          // Re-arm the tail-fade if a prior text block was closed (text→tool→text):
          // a real model delta just arrived, so the trailing text is streaming again.
          // Only flips on the false→true edge (no churn mid-stream); never set in the
          // reveal loop, so a post-stop drain won't re-activate it.
          setStreamingMessage((prev) =>
            prev && !prev.streamingTextActive
              ? { ...prev, streamingTextActive: true }
              : prev,
          );
          if (presentingRef.current) startRevealLoop();
          else flushPendingTextNow();
          break;
        }

        case 'chat:thinking-start': {
          if (isV2) break;
          // Skip stale events if user started a new session
          if (isNewSessionRef.current) {
            console.log(
              '[TabProvider] Skipping thinking-start (new session, stale event)',
            );
            break;
          }
          // If this thinking block is a new turn's first event, finalize any residual
          // stale message first so the block doesn't bleed into it.
          beginFreshStreamIfNeeded();
          // Drain un-revealed text before opening a new thinking block, otherwise the
          // trailing text of the previous text block lands AFTER the thinking block
          // (see flushPendingTextNow docstring).
          flushPendingTextNow();
          // First event of a new turn: synchronously materialize the assistant message +
          // isStreamingRef so a same-React-batch message-chunk can't see isStreamingRef=false,
          // flushSync-create a competing empty message, and overwrite this block (Codex). The
          // updater below then appends to this (now-assistant) message. Mirrors message-chunk.
          if (!isStreamingRef.current) {
            flushSync(() => {
              setIsLoading(true);
              setStreamingMessage({
                id: Date.now().toString(),
                role: 'assistant',
                content: [],
                timestamp: new Date(),
              });
            });
            isStreamingRef.current = true;
          }
          const { index } = data as { index: number };
          setStreamingMessage((prev) => {
            const thinkingBlock: ContentBlock = {
              type: 'thinking',
              thinking: '',
              thinkingStreamIndex: index,
              thinkingStartedAt: Date.now(),
            };
            if (prev?.role === 'assistant') {
              // Implicit close FIRST: force-complete any unclosed thinking blocks.
              // Must run before dedup check — a stale orphaned block with the same
              // reused index should be closed, not block the new block from being added.
              const content = closeOpenThinkingBlocks(
                typeof prev.content === 'string'
                  ? [{ type: 'text' as const, text: prev.content }]
                  : prev.content,
              );
              // Deduplicate: skip only if an ACTIVE (incomplete) thinking block with this index exists
              if (
                content.some(
                  (b) =>
                    b.type === 'thinking' &&
                    b.thinkingStreamIndex === index &&
                    !b.isComplete,
                )
              ) {
                return prev;
              }
              return { ...prev, content: [...content, thinkingBlock] };
            }
            isStreamingRef.current = true;
            setIsLoading(true);
            return {
              id: Date.now().toString(),
              role: 'assistant',
              content: [thinkingBlock],
              timestamp: new Date(),
            };
          });
          break;
        }

        case 'chat:thinking-chunk': {
          if (isV2) break;
          const { index, delta } = data as { index: number; delta: string };
          setStreamingMessage((prev) => {
            if (
              !prev ||
              prev.role !== 'assistant' ||
              typeof prev.content === 'string'
            )
              return prev;
            const contentArray = prev.content;
            const idx = contentArray.findIndex(
              (b) =>
                b.type === 'thinking' &&
                b.thinkingStreamIndex === index &&
                !b.isComplete,
            );
            if (idx === -1) return prev;
            const block = contentArray[idx];
            if (block.type !== 'thinking') return prev;
            const updated = [...contentArray];
            updated[idx] = {
              ...block,
              thinking: (block.thinking || '') + delta,
            };
            return { ...prev, content: updated };
          });
          break;
        }

        case 'chat:tool-use-start': {
          if (isV2) {
            const tool = data as ToolUse;
            trackTabEvent('tool_use', { tool: tool.name, tool_origin: 'runtime' });
            toolNameMapRef.current.set(tool.id, tool.name);
            break;
          }
          // Skip stale events if user started a new session
          if (isNewSessionRef.current) {
            console.log(
              '[TabProvider] Skipping tool-use-start (new session, stale event)',
            );
            break;
          }
          // If this tool block is a new turn's first event, finalize any residual stale
          // message first so the tool card doesn't bleed into it.
          beginFreshStreamIfNeeded();
          // Drain un-revealed text before opening the tool block, otherwise the tool
          // card ends up wedged inside a single SDK text block (see flushPendingTextNow
          // docstring — this is the primary bug the helper fixes).
          flushPendingTextNow();
          // First event of a new turn: synchronously materialize the message + isStreamingRef
          // so a same-React-batch message-chunk can't overwrite this tool block (see thinking-start).
          if (!isStreamingRef.current) {
            flushSync(() => {
              setIsLoading(true);
              setStreamingMessage({
                id: Date.now().toString(),
                role: 'assistant',
                content: [],
                timestamp: new Date(),
              });
            });
            isStreamingRef.current = true;
          }
          const tool = data as ToolUse;

          // Track tool_use event
          trackTabEvent('tool_use', { tool: tool.name, tool_origin: 'runtime' });

          // Synchronously record toolUseId → toolName for file-modifying tool detection.
          // This map is read in chat:tool-result-complete to trigger directory refresh.
          toolNameMapRef.current.set(tool.id, tool.name);

          // For sub-agent container tools (builtin Task/Agent + Codex CollabAgent,
          // PRD 0.2.27), add taskStartTime + initial taskStats so the running stats
          // bar (with the trace toggle + live elapsed timer) renders. Single source
          // of truth: isSubagentContainerTool() (toolBadgeConfig.tsx).
          const isSubagentContainer = isSubagentContainerTool(tool.name);
          const initialInputJson =
            Object.keys(tool.input ?? {}).length > 0
              ? JSON.stringify(tool.input, null, 2)
              : '';
          const initialParsedInput =
            Object.keys(tool.input ?? {}).length > 0
              ? (tool.input as unknown as ToolInput)
              : undefined;
          const toolSimple: ToolUseSimple = isSubagentContainer
            ? {
                ...tool,
                inputJson: initialInputJson,
                parsedInput: initialParsedInput,
                isLoading: true,
                taskStartTime: Date.now(),
                taskStats: { toolCount: 0, inputTokens: 0, outputTokens: 0 },
              }
            : {
                ...tool,
                inputJson: initialInputJson,
                parsedInput: initialParsedInput,
                isLoading: true,
              };
          setStreamingMessage((prev) => {
            const toolBlock: ContentBlock = {
              type: 'tool_use',
              tool: toolSimple,
            };
            if (prev?.role === 'assistant') {
              const content = closeOpenThinkingBlocks(
                typeof prev.content === 'string'
                  ? [{ type: 'text' as const, text: prev.content }]
                  : prev.content,
              );
              return { ...prev, content: [...content, toolBlock] };
            }
            isStreamingRef.current = true;
            setIsLoading(true);
            return {
              id: Date.now().toString(),
              role: 'assistant',
              content: [toolBlock],
              timestamp: new Date(),
            };
          });
          break;
        }

        case 'chat:server-tool-use-start': {
          if (isV2) {
            const tool = data as ToolUse;
            trackTabEvent('tool_use', { tool: tool.name, tool_origin: 'provider' });
            toolNameMapRef.current.set(tool.id, tool.name);
            break;
          }
          // Server-side tool use (e.g., 智谱 GLM-4.7's webReader, analyze_image)
          // These are executed by the API provider, not locally
          if (isNewSessionRef.current) {
            console.log(
              '[TabProvider] Skipping server-tool-use-start (new session, stale event)',
            );
            break;
          }
          // If this server-tool block is a new turn's first event, finalize any residual
          // stale message first so it doesn't bleed into the previous turn's message.
          beginFreshStreamIfNeeded();
          // Drain un-revealed text before opening the tool block (see flushPendingTextNow docstring).
          flushPendingTextNow();
          // First event of a new turn: synchronously materialize the message + isStreamingRef
          // so a same-React-batch message-chunk can't overwrite this tool block (see thinking-start).
          if (!isStreamingRef.current) {
            flushSync(() => {
              setStreamingMessage({
                id: Date.now().toString(),
                role: 'assistant',
                content: [],
                timestamp: new Date(),
              });
            });
            isStreamingRef.current = true;
          }
          const tool = data as ProviderToolUsePayload;

          // Track tool_use event (server-side tools)
          trackTabEvent('tool_use', { tool: tool.name, tool_origin: 'provider' });

          // Server tools come with complete input, no streaming
          const toolSimple: ToolUseSimple = {
            ...tool,
            inputJson: JSON.stringify(tool.input, null, 2),
            parsedInput: tool.input as unknown as ToolInput,
            isLoading: true,
          };
          setStreamingMessage((prev) => {
            const toolBlock: ContentBlock = {
              type: 'server_tool_use',
              providerRouteId: tool.providerRouteId,
              providerBlockType: tool.providerBlockType,
              tool: toolSimple,
            };
            if (prev?.role === 'assistant') {
              const content = closeOpenThinkingBlocks(
                typeof prev.content === 'string'
                  ? [{ type: 'text' as const, text: prev.content }]
                  : prev.content,
              );
              return { ...prev, content: [...content, toolBlock] };
            }
            isStreamingRef.current = true;
            return {
              id: Date.now().toString(),
              role: 'assistant',
              content: [toolBlock],
              timestamp: new Date(),
            };
          });
          break;
        }

        case 'chat:tool-input-delta': {
          if (isV2) break;
          // Note: Only handle tool_use, NOT server_tool_use
          // server_tool_use comes with complete input, no streaming delta needed
          // Pattern 3 §3.2.2 — RAF-batched. Don't parsePartialJson on every event;
          // accumulate fragments and parse once per RAF tick.
          const { toolId, delta } = data as {
            index: number;
            toolId: string;
            delta: string;
          };
          let buf = pendingToolInputDeltasRef.current.get(toolId);
          if (!buf) {
            buf = { fragments: [], flushScheduled: false };
            pendingToolInputDeltasRef.current.set(toolId, buf);
          }
          buf.fragments.push(delta);
          if (!buf.flushScheduled) {
            buf.flushScheduled = true;
            if (presentingRef.current) requestAnimationFrame(() => flushPendingToolInputDelta(toolId));
            else if (buf.fragments.length >= 64) flushPendingToolInputDelta(toolId);
            else buf.flushScheduled = false;
          }
          break;
        }

        case 'chat:content-block-stop': {
          const {
            index,
            toolId,
            type: blockType,
            input: finalInput,
            inputRef,
            asyncQuestions,
          } = data as {
            index: number;
            toolId?: string;
            type?: string;
            input?: Record<string, unknown>;
            inputRef?: unknown;
            asyncQuestions?: AsyncQuestionSet;
          };
          if (isV2 && !toolId) break;
          if (blockType === 'text') {
            if (
              asyncQuestions &&
              !isStreamingRef.current &&
              !isNewSessionRef.current
            ) {
              beginFreshStreamIfNeeded();
              setIsLoading(true);
              setStreamingMessage({
                id: Date.now().toString(),
                role: 'assistant',
                content: [],
                timestamp: new Date(),
              });
              isStreamingRef.current = true;
            }
            // Close only after all paced deltas for this item have landed.
            flushPendingTextNow();
          }
          // Pattern 3 §3.2.2 — drain RAF-batched tool-input deltas for this
          // tool block before applying the final JSON.parse on the
          // accumulated inputJson; otherwise the terminal parse races
          // against pending fragments.
          if (toolId && pendingToolInputDeltasRef.current.has(toolId)) {
            if (!finalInput && !inputRef) flushPendingToolInputDelta(toolId);
            pendingToolInputDeltasRef.current.delete(toolId);
          }
          if (toolId && inputRef) {
            const targetSessionId = currentSessionIdRef.current;
            const targetRestoreToken =
              liveRevisionFenceRef.current.restoreToken;
            const targetConnection = sseRef.current?.getConnectionGeneration();
            void getDataPlaneBaseUrl(tabId, targetSessionId)
              .then((baseUrl) => fetchJsonLargeValueRef(baseUrl, inputRef))
              .then((resolvedInput) => {
                if (
                  currentSessionIdRef.current !== targetSessionId ||
                  liveRevisionFenceRef.current.restoreToken !==
                    targetRestoreToken ||
                  sseRef.current?.getConnectionGeneration() !== targetConnection
                )
                  return;
                setStreamingMessage((prev) =>
                  prev
                    ? replaceFinalToolInput(prev, toolId, resolvedInput)
                    : prev,
                );
                setHistoryMessages((prev) =>
                  prev.map((message) =>
                    replaceFinalToolInput(message, toolId, resolvedInput),
                  ),
                );
              })
              .catch((err) =>
                console.error(
                  '[TabProvider] Failed to resolve final tool input ref:',
                  err,
                ),
              );
          }
          if (isV2) break;
          setStreamingMessage((prev) => {
            if (!prev || prev.role !== 'assistant') return prev;
            // Trailing text closed → it's no longer the streaming edge: clear the
            // tail-fade flag. Done BEFORE the string-content bail below so pure-text
            // (string) streaming messages are covered too. The flag is SET on text
            // deltas (see chat:message-chunk), never in the reveal loop — so a
            // post-stop reveal drain can't wrongly re-activate the fade.
            if (blockType === 'text') {
              return {
                ...prev,
                content: completeStreamingText(prev.content, asyncQuestions),
                streamingTextActive: false,
              };
            }
            if (typeof prev.content === 'string') return prev;
            const contentArray = prev.content;

            // Check thinking block
            const thinkingIdx = contentArray.findIndex(
              (b) =>
                b.type === 'thinking' &&
                b.thinkingStreamIndex === index &&
                !b.isComplete,
            );
            if (thinkingIdx !== -1) {
              const block = contentArray[thinkingIdx];
              if (block.type === 'thinking') {
                const updated = [...contentArray];
                updated[thinkingIdx] = {
                  ...block,
                  isComplete: true,
                  thinkingDurationMs: block.thinkingStartedAt
                    ? Date.now() - block.thinkingStartedAt
                    : undefined,
                };
                return { ...prev, content: updated };
              }
            }

            // Check tool block (both tool_use and server_tool_use)
            const toolIdx = toolId
              ? contentArray.findIndex(
                  (b) => isToolBlock(b) && b.tool?.id === toolId,
                )
              : contentArray.findIndex(
                  (b) => isToolBlock(b) && b.tool?.streamIndex === index,
                );
            if (toolIdx !== -1) {
              const block = contentArray[toolIdx];
              if (isToolBlock(block) && block.tool && finalInput) {
                return replaceFinalToolInput(
                  prev,
                  toolId ?? block.tool.id,
                  finalInput,
                );
              }
              if (isToolBlock(block) && block.tool?.inputJson != null) {
                let parsedInput: ToolInput | undefined;
                try {
                  parsedInput = JSON.parse(block.tool.inputJson);
                } catch {
                  parsedInput =
                    parsePartialJson<ToolInput>(block.tool.inputJson) ??
                    undefined;
                }
                const updated = [...contentArray];
                updated[toolIdx] = {
                  ...block,
                  tool: { ...block.tool, parsedInput },
                };
                return { ...prev, content: updated };
              }
            }
            return prev;
          });
          break;
        }

        case 'chat:tool-result-delta': {
          if (isV2) break;
          // Pattern 3 §3.2.2 — RAF-batched. Accumulate fragments per tool id
          // and flush once per animation frame instead of one setState per delta.
          const payload = data as { toolUseId: string; delta?: string };
          if (!payload?.toolUseId || !payload.delta) break;
          let buf = pendingToolResultDeltasRef.current.get(payload.toolUseId);
          if (!buf) {
            buf = { fragments: [], flushScheduled: false };
            pendingToolResultDeltasRef.current.set(payload.toolUseId, buf);
          }
          buf.fragments.push(payload.delta);
          if (!buf.flushScheduled) {
            buf.flushScheduled = true;
            const toolUseId = payload.toolUseId;
            if (presentingRef.current) requestAnimationFrame(() => flushPendingToolResultDelta(toolUseId));
            else if (buf.fragments.length >= 64) flushPendingToolResultDelta(toolUseId);
            else buf.flushScheduled = false;
          }
          break;
        }

        case 'chat:tool-attachment-update': {
          if (isV2) break;
          // PRD 0.2.15 §4.7.1 — placeholder attachment fulfillment.
          // Replace the matching pendingId entry inside the target tool's attachments array.
          const payload = data as {
            toolUseId: string;
            pendingId: string;
            attachment: import('@/types/chat').ToolAttachment;
          };
          setStreamingMessage((prev) => {
            if (
              !prev ||
              prev.role !== 'assistant' ||
              typeof prev.content === 'string'
            )
              return prev;
            const contentArray = prev.content;
            const idx = contentArray.findIndex(
              (b) => isToolBlock(b) && b.tool?.id === payload.toolUseId,
            );
            if (idx === -1) return prev;
            const block = contentArray[idx];
            if (!isToolBlock(block) || !block.tool?.attachments) return prev;
            const attIdx = block.tool.attachments.findIndex(
              (a) => a.pendingId === payload.pendingId,
            );
            if (attIdx === -1) return prev;
            const newAttachments = [...block.tool.attachments];
            newAttachments[attIdx] = payload.attachment;
            const updated = [...contentArray];
            updated[idx] = {
              ...block,
              tool: { ...block.tool, attachments: newAttachments },
            };
            return { ...prev, content: updated };
          });
          break;
        }

        case 'chat:tool-result-start':
        case 'chat:tool-result-complete': {
          const payload = data as {
            toolUseId: string;
            content?: string;
            isError?: boolean;
            metadata?: import('@/types/chat').ToolResultMeta;
            attachments?: import('@/types/chat').ToolAttachment[];
            providerRouteId?: string;
            providerBlockType?: string;
          };

          // Pattern 3 §3.2.2 — drain any pending RAF deltas for this tool
          // before applying the terminal start/complete payload, so the
          // accumulated fragments are not stranded behind the final value.
          if (pendingToolResultDeltasRef.current.has(payload.toolUseId)) {
            flushPendingToolResultDelta(payload.toolUseId);
            pendingToolResultDeltasRef.current.delete(payload.toolUseId);
          }

          if (!isV2)
          setStreamingMessage((prev) => {
            if (
              !prev ||
              prev.role !== 'assistant' ||
              typeof prev.content === 'string'
            )
              return prev;
            const contentArray = prev.content;
            // Find tool block (both tool_use and server_tool_use)
            const idx = contentArray.findIndex(
              (b) => isToolBlock(b) && b.tool?.id === payload.toolUseId,
            );
            if (idx === -1) return prev;
            const block = contentArray[idx];
            if (!isToolBlock(block) || !block.tool) return prev;

            // PRD 0.2.15 — merge attachments by pendingId so a tool-result-complete
            // restate doesn't overwrite already-resolved entries. Codex review SM1.
            const mergedAttachments = mergeAttachmentsByPendingId(
              block.tool.attachments,
              payload.attachments,
            );

            const updated = [...contentArray];
            updated[idx] = {
              ...block,
              resultProviderBlockType:
                block.type === 'server_tool_use'
                  ? (payload.providerBlockType ?? block.resultProviderBlockType)
                  : block.resultProviderBlockType,
              tool: {
                ...block.tool,
                result: payload.content ?? block.tool.result,
                isError: payload.isError,
                isLoading: eventName !== 'chat:tool-result-complete',
                resultMeta: payload.metadata ?? block.tool.resultMeta,
                attachments: mergedAttachments,
              },
            };

            return { ...prev, content: updated };
          });

          // Fast-path: trigger workspace refresh for file-modifying tools.
          // Uses synchronous toolNameMapRef (NOT inside state updater) to avoid
          // React 18 automatic batching timing bug — state updaters run during
          // render, so a local variable set inside an updater would always be
          // false when checked outside.
          if (eventName === 'chat:tool-result-complete') {
            const toolName = toolNameMapRef.current.get(payload.toolUseId);
            if (toolName && FILE_MODIFYING_TOOLS.has(toolName)) {
              console.log(
                `[TabProvider] File-modifying tool completed: ${toolName}, triggering workspace refresh`,
              );
              setToolCompleteCount((c) => c + 1);
            }
            toolNameMapRef.current.delete(payload.toolUseId);
          }
          break;
        }

        case 'chat:message-complete': {
          console.log(`[TabProvider ${tabId}] message-complete received`);
          const completedSessionId = currentSessionIdRef.current;
          if (completedSessionId && !isPendingSessionId(completedSessionId)) {
            loadBornSessionMetadata(completedSessionId);
          }
          // Track message_complete event with usage data
          const completePayload = data as {
            model?: string;
            input_tokens?: number;
            output_tokens?: number;
            cache_read_tokens?: number;
            cache_creation_tokens?: number;
            tool_count?: number;
            duration_ms?: number;
            completed_at?: string;
            terminal_reason?: TerminalReason;
            assistant_sdk_uuid?: string;
            assistant_message_id?: string;
            compact_result?: 'success';
            runtime_turn_anchor?: Message['runtimeTurnAnchor'];
            silent_heartbeat?: true;
          } | null;
          const inputTokens = normalizeFiniteNumber(
            completePayload?.input_tokens,
          );
          const outputTokens = normalizeFiniteNumber(
            completePayload?.output_tokens,
          );
          const cacheReadTokens = normalizeFiniteNumber(
            completePayload?.cache_read_tokens,
          );
          const cacheCreationTokens = normalizeFiniteNumber(
            completePayload?.cache_creation_tokens,
          );
          const hasUsagePayload =
            inputTokens !== undefined ||
            outputTokens !== undefined ||
            cacheReadTokens !== undefined ||
            cacheCreationTokens !== undefined;
          const completedUsage: Message['usage'] | undefined = hasUsagePayload
            ? {
                inputTokens: inputTokens ?? 0,
                outputTokens: outputTokens ?? 0,
                cacheReadTokens,
                cacheCreationTokens,
                model: completePayload?.model,
              }
            : undefined;
          const completedToolCount = normalizeFiniteNumber(
            completePayload?.tool_count,
          );
          const completedDurationMs = normalizeTurnDurationMs(
            completePayload?.duration_ms,
          );
          const completionPatch: AssistantCompletionPatch | undefined =
            completePayload?.assistant_sdk_uuid ||
            completePayload?.assistant_message_id ||
            completedUsage ||
            completedToolCount !== undefined ||
            completedDurationMs !== undefined ||
            completePayload?.completed_at ||
            completePayload?.silent_heartbeat ||
            completePayload?.runtime_turn_anchor
              ? {
                  sdkUuid: completePayload?.assistant_sdk_uuid,
                  realId: completePayload?.assistant_message_id,
                  usage: completedUsage,
                  toolCount: completedToolCount,
                  durationMs: completedDurationMs,
                  completedAt: completePayload?.completed_at,
                  runtimeTurnAnchor: completePayload?.runtime_turn_anchor,
                  silentHeartbeat: completePayload?.silent_heartbeat,
                }
              : undefined;
          // Pattern 3 §3.2.2 — drain all pending RAF-batched tool deltas
          // before finalising the message; otherwise stragglers would
          // land on a freshly-cleared streaming slot.
          flushAllPendingToolDeltas();
          flushSync(() => {
            // NOTE: isStreamingRef.current is set to false inside moveStreamingToHistory's
            // updater, NOT here. Setting it here would cause pending message-chunk updaters
            // (queued by React batching) to see false and create a new message instead
            // of appending, losing the accumulated content.
            moveStreamingToHistory('completed', completionPatch);
            // Finalize the message in the same synchronous commit as the loading-state
            // cleanup so ultra-short one-chunk responses do not disappear between batches.
            settleTurnActivity();
            setSystemStatus(null); // Clear system status (e.g., 'compacting') when message completes
            clearRuntimePlanTodos();
            // Do NOT clear agentError here — chat:agent-error is only emitted for terminal,
            // unrecoverable errors (rate_limit, auth fail, SDK is_error result, timeouts).
            // Clearing on message-complete would hide the banner in the race where the error
            // fires ~ms before the turn closes (e.g. five-hour quota hit mid-turn).
            // Transient recoveries use chat:api-retry, not chat:agent-error.
            // Banner is cleared on: new send, session load, api-retry resolved, reset.
          });
          if (!isV2 && completionPatch?.realId) {
            const realId = completionPatch.realId;
            setHistoryMessages((prev) => {
              const next = updateMessageById(prev, realId, (message) =>
                applyAssistantCompletionPatch(message, completionPatch),
              );
              if (next !== prev) {
                seenIdsRef.current.add(realId);
              }
              return next;
            });
          }

          // Mark tab as unread when the result is not immediately visible:
          // either the user is on another tab, or the app/window is not
          // focused even though this tab is logically active.
          if (!completePayload?.silent_heartbeat && (!isActiveRef.current || shouldNotifyUser())) {
            onUnreadChangeRef.current?.(true);
          }

          // SDK 0.2.91+: map terminal_reason to UI banner. Only SET when reason is
          // explicitly provided and non-completed — do NOT wipe to null on every
          // complete event. External-runtime `chat:message-complete` (external-session.ts)
          // never carries terminal_reason, so wiping would silently dismiss a
          // still-actionable banner from the previous builtin turn. Banner clearing
          // happens at send / reset / loadSession / chat:init instead (those are the
          // only events that semantically invalidate the prior turn's outcome).
          {
            const reason = completePayload?.terminal_reason;
            if (reason && reason !== 'completed') {
              setLastTerminalReason(reason);
            }
          }

          if (completePayload?.compact_result === 'success') {
            setSystemNotice({
              kind: 'compact',
              level: 'success',
              message: appText('tabProvider.compactSuccess'),
            });
          }
          trackTabEvent('message_complete', messageCompletionParams(
            analyticsMetaRef.current.runtime,
            analyticsMetaRef.current.runtimeSource,
            completePayload,
          ));

          // Auto-title generation is backend-owned (#296) — the sidecar
          // triggers it off this same turn-success signal and pushes the
          // result via `chat:session-title-changed` (handled below).

          break;
        }

        case 'chat:session-title-changed': {
          // #296 — backend Title Service applied an AI title for a session.
          // This event reaches only this session's sidecar (Tab-scoped SSE),
          // so a payload sessionId match means it's THIS tab's session.
          const titlePayload = data as {
            sessionId?: string;
            title?: string;
          } | null;
          if (
            titlePayload?.title &&
            titlePayload.sessionId &&
            titlePayload.sessionId === currentSessionIdRef.current
          ) {
            firstUserTitleProjectionRef.current = 'established';
            currentSessionTitleRef.current = titlePayload.title;
            onTitleChangeRef.current?.(titlePayload.title);
          }
          // Refresh the session-list surfaces (history dropdown / task center),
          // which re-read titles from disk where the backend already persisted.
          window.dispatchEvent(
            new CustomEvent(CUSTOM_EVENTS.SESSION_TITLE_CHANGED),
          );
          break;
        }

        case 'chat:context-usage': {
          // PRD 0.2.32 — 归一化 context 用量快照（builtin 每轮末 / Codex 亚轮流式）。
          // Session-scoped snapshot: Rust can receive/replay the latest context snapshot
          // while a fresh SSE connection is still being promoted on the renderer side.
          // Trust the payload session id, then store only the display shape.
          const payload = data as
            | (ContextUsage & { sessionId?: string | null })
            | null;
          const payloadSessionId = payload?.sessionId ?? null;
          const currentId = currentSessionIdRef.current;
          const connectedId = attachedSseSessionIdRef.current;
          if (
            !shouldAcceptSessionScopedSseSnapshot({
              connectedSessionId: connectedId,
              currentSessionId: currentId,
              payloadSessionId,
              isConnectedSessionPending: connectedId
                ? isPendingSessionId(connectedId)
                : false,
              isCurrentSessionPending: currentId
                ? isPendingSessionId(currentId)
                : false,
            })
          ) {
            break;
          }
          // 后端已归一化，前端只存最新值供 <ContextUsageIndicator> 消费。
          liveContextUsageSessionIdRef.current = payloadSessionId ?? currentId;
          if (!payload) {
            setContextUsage(null);
          } else {
            const { sessionId: _payloadSessionId, ...usage } = payload;
            void _payloadSessionId;
            setContextUsage(usage);
          }
          break;
        }

        case 'chat:agent-plan-update': {
          const payload = data as {
            sessionId?: string | null;
            todos?: unknown;
          } | null;
          const payloadSessionId = payload?.sessionId ?? null;
          const currentId = currentSessionIdRef.current;
          const connectedId = attachedSseSessionIdRef.current;
          if (
            !shouldAcceptSessionScopedSseSnapshot({
              connectedSessionId: connectedId,
              currentSessionId: currentId,
              payloadSessionId,
              isConnectedSessionPending: connectedId
                ? isPendingSessionId(connectedId)
                : false,
              isCurrentSessionPending: currentId
                ? isPendingSessionId(currentId)
                : false,
            })
          ) {
            break;
          }
          setAgentPlanTodos(normalizeAgentPlanTodos(payload?.todos));
          break;
        }

        case 'chat:message-stopped': {
          console.log(`[TabProvider ${tabId}] message-stopped received`);
          const stoppedSessionId = currentSessionIdRef.current;
          if (stoppedSessionId && !isPendingSessionId(stoppedSessionId)) {
            loadBornSessionMetadata(stoppedSessionId);
          }
          flushSync(() => {
            // isStreamingRef.current set inside moveStreamingToHistory's updater
            moveStreamingToHistory('stopped');
            settleTurnActivity();
            setSystemStatus(null); // Clear system status when user stops response
            clearRuntimePlanTodos();
          });
          // Clear stop timeout since we received confirmation
          if (stopTimeoutRef.current) {
            clearTimeout(stopTimeoutRef.current);
            stopTimeoutRef.current = null;
          }

          // Track message_stop event
          trackTabEvent('message_stop');
          break;
        }

        case 'chat:message-error': {
          console.log(`[TabProvider ${tabId}] message-error received`);
          const failedSessionId = currentSessionIdRef.current;
          if (failedSessionId && !isPendingSessionId(failedSessionId)) {
            loadBornSessionMetadata(failedSessionId);
          }
          const errorMessage =
            typeof data === 'string'
              ? data
              : data && typeof data === 'object' && 'message' in data
                ? String((data as { message?: unknown }).message ?? '')
                : '';
          if (errorMessage === NATIVE_RESUME_BOUNDARY_MESSAGE) toast?.error(errorMessage);
          flushSync(() => {
            // isStreamingRef.current set inside moveStreamingToHistory's updater
            moveStreamingToHistory('failed');
            if (errorMessage) {
              setAgentError(errorMessage);
            }
            settleTurnActivity();
            setSystemStatus(null); // Clear system status on error
            clearRuntimePlanTodos();
          });
          // Clear stop timeout on error too
          if (stopTimeoutRef.current) {
            clearTimeout(stopTimeoutRef.current);
            stopTimeoutRef.current = null;
          }

          // Track message_error event (don't include actual error message for privacy)
          trackTabEvent('message_error');
          break;
        }

        case 'chat:system-init': {
          const payload = data as {
            info: SystemInitInfo;
            sessionId?: string;
            prewarm?: boolean;
            snapshotRevision?: number | null;
            runtime?: string;
            runtimeSource?: RuntimeSource;
          } | null;
          if (payload?.info) {
            const newSessionId = payload.sessionId;
            const currentIdForSystemInit = currentSessionIdRef.current;
            const connectedIdForSystemInit = attachedSseSessionIdRef.current;
            const systemInitSessionDecision = decideSystemInitSessionId({
              connectedSessionId: connectedIdForSystemInit,
              currentSessionId: currentIdForSystemInit,
              payloadSessionId: newSessionId,
              expectedBirthSessionId: resetBirthSessionIdRef.current,
              isConnectedSessionPending: connectedIdForSystemInit
                ? isPendingSessionId(connectedIdForSystemInit)
                : false,
              isCurrentSessionPending: currentIdForSystemInit
                ? isPendingSessionId(currentIdForSystemInit)
                : false,
              isNewSession: isNewSessionRef.current,
              isResetBirthPending: resetBirthPendingRef.current,
            });
            if (!systemInitSessionDecision.accept) {
              console.log(
                `[TabProvider ${tabId}] Ignoring system_init for stale session ${newSessionId ?? 'none'} ` +
                  `(current=${currentIdForSystemInit ?? 'none'}, connected=${connectedIdForSystemInit ?? 'none'}, reason=${systemInitSessionDecision.reason})`,
              );
              break;
            }

            setSystemInitInfo(payload.info);
            // v0.1.69: backend tags every system-init with the runtime that
            // actually spawned the process (builtin / claude-code / codex /
            // Codex). Freezing it here means a session created in this tab
            // gets its sessionRuntime set on first system-init and is never
            // affected by later agent.runtime changes — Chat.tsx's
            // currentRuntime = sessionRuntime ?? agentRuntime then keeps the
            // bottom-bar display consistent with how messages route.
            if (payload.runtime) {
              const runtime = normalizeRuntime(payload.runtime);
              const runtimeSource = runtimeSourceForRuntimeType(runtime, payload.runtimeSource) ?? null;
              // SSE can deliver the next tool/terminal before React runs effects.
              analyticsMetaRef.current = { ...analyticsMetaRef.current, runtime, runtimeSource };
              setSessionRuntime(runtime);
              setSessionRuntimeSource(runtimeSource);
              setSessionRuntimeSessionId(newSessionId ?? currentIdForSystemInit);
              if (runtime !== 'builtin' && runtime !== 'antigravity') {
                setSdkSlashCommands([]);
              }
            }

            // Auto-sync sessionId when a new session is created (e.g., first message in empty session)
            // This ensures currentSessionId stays in sync with the actual session
            // Use our sessionId (for SessionStore matching) not SDK's session_id
            if (newSessionId && systemInitSessionDecision.shouldSyncSessionId) {
              // PRD 0.2.19 cross-review fix (B1, B4): unified session_new tracking
              // happens here for ALL three paths (after we have the real id):
              //
              //   - launcher_input: oldId=null|pending, isNewSessionRef=false
              //     → fallback surface 'launcher_input', has_initial_message=true
              //   - agent_card:     oldId=pending,      isNewSessionRef=false
              //     → pendingSurface set by App.handleLaunchProject = 'agent_card'
              //   - new_chat_button (reset OR App.handleNewSession bg-completion):
              //     either isNewSessionRef=true (explicit resetSession) OR oldId=pending
              //     (handleNewSession created a new sidecar/pending id) →
              //     pendingSurface set to 'new_chat_button'
              //
              // The system-init decision above catches all three and rejects
              // non-birth mismatches from stale history-switch/prewarm snapshots.
              const isSessionBirth = systemInitSessionDecision.isSessionBirth;

              console.log(
                `[TabProvider ${tabId}] Auto-syncing sessionId from system_init: ${newSessionId}`,
              );
              // Notify parent (App.tsx) to update Tab.sessionId for Session singleton constraint
              // before committing the provider-local identity. App owns the
              // pending→real admission boundary, so a concurrent deletion that
              // wins that claim must leave every renderer projection on pending.
              void Promise.resolve(onSessionIdChangeRef.current?.(newSessionId, {
                expectedSourceSessionId: currentIdForSystemInit ?? undefined,
              }))
                .then((changed) => {
                  if (changed === false) {
                    console.error(
                      `[TabProvider ${tabId}] system_init session id sync was refused by parent for ${newSessionId}`,
                    );
                    return;
                  }
                  currentSessionIdRef.current = newSessionId;
                  setCurrentSessionId(newSessionId);
                  setSessionRuntimeSessionId(newSessionId);
                  // SSE-native births skip the persisted-history restore below.
                  // Read the new Session snapshot so menu
                  // actions and the frozen Runtime use the same metadata owner
                  // as restored Sessions. Fence the response against a later
                  // tab switch and keep any newer local metadata mutation.
                  loadBornSessionMetadata(newSessionId);
                  // A reconnect may find a materialized backend before this
                  // pending Tab has accepted its identity. Only that captured
                  // stream snapshot (not a normal live system-init) requests
                  // paginated recovery after the parent's birth admission.
                  if (!isPendingSessionId(newSessionId)
                    && Number.isSafeInteger(payload.snapshotRevision)
                    && payload.snapshotRevision! >= 0) {
                    const fence = beginPersistedRestore(newSessionId,
                      sseRef.current?.getConnectionGeneration() ?? 0, 'live-recovery');
                    requestLiveRestoreRef.current(newSessionId, fence.restoreToken, 'live-recovery');
                  }
                  if (isNewSessionRef.current || resetBirthPendingRef.current) {
                    resetBirthSessionIdRef.current = newSessionId;
                    resetBirthPendingRef.current = false;
                  }

                  if (isSessionBirth) {
                    // Fallback policy:
                    //   - isNewSessionRef.current === true → explicit reset path,
                    //     resetSession should have setPendingSurface('new_chat_button'),
                    //     so fallback to 'new_chat_button' even if pending was lost
                    //   - otherwise → organic mint via launcher input (most common
                    //     case where caller didn't setPendingSurface)
                    const fallback = isNewSessionRef.current
                      ? birthContextForSurface('new_chat_button')
                      : birthContextForSurface('launcher_input');
                    trackSessionNewForBirth(
                      newSessionId,
                      fallback,
                      payload.runtime
                        ? normalizeRuntime(payload.runtime)
                        : undefined,
                      payload.runtime
                        ? (payload.runtimeSource ?? null)
                        : undefined,
                    );
                  }
                })
                .catch((error) => {
                  console.error(
                    `[TabProvider ${tabId}] system_init session id sync failed:`,
                    error,
                  );
                });
            } else if (
              newSessionId &&
              resetBirthPendingRef.current &&
              resetBirthSessionIdRef.current === newSessionId
            ) {
              // /chat/reset already synchronized the renderer/Rust identity.
              // The later system-init confirms the same id and completes the
              // reset-birth analytics/guard lifecycle without waiting for an
              // artificial id change.
              resetBirthPendingRef.current = false;
              trackSessionNewForBirth(
                newSessionId,
                birthContextForSurface('new_chat_button'),
                payload.runtime ? normalizeRuntime(payload.runtime) : undefined,
                payload.runtime ? (payload.runtimeSource ?? null) : undefined,
              );
            }
          }
          break;
        }

        case 'chat:slash-commands': {
          const payload = data as {
            commands?: SlashCommand[];
            sessionId?: string;
            runtime?: string;
          } | null;
          const payloadSessionId = payload?.sessionId;
          const currentId = currentSessionIdRef.current;
          const connectedId = attachedSseSessionIdRef.current;
          if (
            !shouldAcceptSessionScopedSseSnapshot({
              connectedSessionId: connectedId,
              currentSessionId: currentId,
              payloadSessionId,
              isConnectedSessionPending: connectedId
                ? isPendingSessionId(connectedId)
                : false,
              isCurrentSessionPending: currentId
                ? isPendingSessionId(currentId)
                : false,
            })
          ) {
            console.log(
              `[TabProvider ${tabId}] Ignoring slash commands for stale session ${payloadSessionId}`,
            );
            break;
          }
          setSdkSlashCommands(
            Array.isArray(payload?.commands) ? payload.commands : [],
          );
          break;
        }

        case 'chat:runtime-tool-catalog': {
          const payload = data as {
            sessionId?: string;
            tools?: string[];
          } | null;
          const payloadSessionId = payload?.sessionId;
          const currentId = currentSessionIdRef.current;
          const connectedId = attachedSseSessionIdRef.current;
          if (
            !shouldAcceptSessionScopedSseSnapshot({
              connectedSessionId: connectedId,
              currentSessionId: currentId,
              payloadSessionId,
              isConnectedSessionPending: connectedId
                ? isPendingSessionId(connectedId)
                : false,
              isCurrentSessionPending: currentId
                ? isPendingSessionId(currentId)
                : false,
            })
          ) {
            console.log(
              `[TabProvider ${tabId}] Ignoring runtime tool catalog for stale session ${payloadSessionId}`,
            );
            break;
          }
          const tools = Array.isArray(payload?.tools)
            ? payload.tools.filter(
                (tool): tool is string => typeof tool === 'string',
              )
            : [];
          setSystemInitInfo((previous) =>
            previous ? { ...previous, tools } : previous,
          );
          break;
        }

        case 'chat:mcp-effective-snapshot': {
          const payload = data as McpEffectiveSnapshot | null;
          const payloadSessionId = payload?.sessionId;
          const currentId = currentSessionIdRef.current;
          const connectedId = attachedSseSessionIdRef.current;
          if (
            !payload ||
            !payloadSessionId ||
            !shouldAcceptSessionScopedSseSnapshot({
              connectedSessionId: connectedId,
              currentSessionId: currentId,
              payloadSessionId,
              isConnectedSessionPending: connectedId
                ? isPendingSessionId(connectedId)
                : false,
              isCurrentSessionPending: currentId
                ? isPendingSessionId(currentId)
                : false,
            })
          ) {
            console.log(
              `[TabProvider ${tabId}] Ignoring MCP effective snapshot for stale session ${payloadSessionId}`,
            );
            break;
          }
          setMcpEffectiveSnapshot((previous) => {
            if (
              previous && previous.sessionId !== payloadSessionId &&
              !isPendingSessionId(payloadSessionId) &&
              (payloadSessionId === currentId || isPendingSessionId(previous.sessionId))
            ) {
              return payload;
            }
            return reduceMcpEffectiveSnapshot(previous, payload);
          });
          break;
        }

        case 'chat:logs':
          // Legacy string snapshots have no UI consumer. Structured chat:log
          // entries are the diagnostic projection; do not copy snapshots into
          // Chat state on every connection/reconnection.
          break;

        case 'chat:runtime-diagnostics': {
          // Issue #194 — external-runtime self-report (auth/features/MCP/apps/effective env).
          // Replaces the meaningless hardcoded `systemInitInfo.tools: []` as the actual
          // signal users / debuggers should look at. UI components subscribe via context.
          const diag = data as RuntimeDiagnostics | null;
          if (diag && typeof diag === 'object' && 'runtime' in diag) {
            setRuntimeDiagnostics(diag);
          }
          break;
        }

        case 'chat:log': {
          // Handle both legacy string format and new LogEntry format
          if (typeof data === 'string') {
            // Legacy format: plain string
            appendUnifiedLog({ source: 'bun', level: 'info', message: data, timestamp: new Date().toISOString() });
          } else if (
            data &&
            typeof data === 'object' &&
            'source' in data &&
            'message' in data
          ) {
            // New unified logger format: LogEntry
            appendUnifiedLog(data as LogEntry);
          }
          break;
        }

        case 'chat:agent-error': {
          const payload = data as {
            message: string;
            userMessageId?: string;
          } | null;
          if (payload?.message) {
            if (payload.message === NATIVE_RESUME_BOUNDARY_MESSAGE) toast?.error(payload.message);
            recoverStreamingUi('failed');
            setAgentError(payload.message);
            setAgentErrorUserMessageId(payload.userMessageId ?? null);
          }
          break;
        }

        // Subagent event handling for nested tool calls (Task tool)
        case 'chat:subagent-tool-use': {
          const payload = data as {
            parentToolUseId: string;
            tool: ToolUse;
            usage?: { input_tokens?: number; output_tokens?: number };
            finalInput?: boolean;
            inputRef?: unknown;
          };
          if (payload.inputRef) {
            const targetSessionId = currentSessionIdRef.current;
            const targetRestoreToken =
              liveRevisionFenceRef.current.restoreToken;
            const targetConnection = sseRef.current?.getConnectionGeneration();
            void getDataPlaneBaseUrl(tabId, targetSessionId)
              .then((baseUrl) =>
                fetchJsonLargeValueRef(baseUrl, payload.inputRef),
              )
              .then((resolvedInput) => {
                if (
                  currentSessionIdRef.current !== targetSessionId ||
                  liveRevisionFenceRef.current.restoreToken !==
                    targetRestoreToken ||
                  sseRef.current?.getConnectionGeneration() !== targetConnection
                )
                  return;
                setStreamingMessage((prev) =>
                  prev
                    ? replaceFinalSubagentToolInput(
                        prev,
                        payload.parentToolUseId,
                        payload.tool.id,
                        resolvedInput,
                      )
                    : prev,
                );
                setHistoryMessages((prev) =>
                  prev.map((message) =>
                    replaceFinalSubagentToolInput(
                      message,
                      payload.parentToolUseId,
                      payload.tool.id,
                      resolvedInput,
                    ),
                  ),
                );
              })
              .catch((err) =>
                console.error(
                  '[TabProvider] Failed to resolve final nested tool input ref:',
                  err,
                ),
              );
            break;
          }
          if (isV2) break;
          setStreamingMessage((prev) => {
            if (!prev) return prev;
            return (
              applySubagentCallsUpdate(
                prev,
                payload.parentToolUseId,
                (calls, tool) => {
                  const inputJson = payload.finalInput
                    ? undefined
                    : JSON.stringify(payload.tool.input ?? {}, null, 2);
                  const existingIdx = calls.findIndex(
                    (c) => c.id === payload.tool.id,
                  );

                  const updatedCalls: SubagentToolCall[] =
                    existingIdx !== -1
                      ? calls.map((c) =>
                          c.id === payload.tool.id
                            ? {
                                ...c,
                                name: payload.tool.name,
                                input: payload.tool.input ?? {},
                                inputJson,
                                isLoading: payload.finalInput
                                  ? c.isLoading
                                  : true,
                              }
                            : c,
                        )
                      : [
                          ...calls,
                          {
                            id: payload.tool.id,
                            name: payload.tool.name,
                            input: payload.tool.input ?? {},
                            inputJson,
                            isLoading: true,
                          },
                        ];

                  // Update taskStats with new tool count and token usage
                  const prevStats = tool.taskStats || {
                    toolCount: 0,
                    inputTokens: 0,
                    outputTokens: 0,
                  };
                  const newStats: TaskStats = {
                    toolCount: updatedCalls.length,
                    inputTokens:
                      prevStats.inputTokens +
                      (payload.usage?.input_tokens || 0),
                    outputTokens:
                      prevStats.outputTokens +
                      (payload.usage?.output_tokens || 0),
                  };

                  return { calls: updatedCalls, stats: newStats };
                },
              ) ?? prev
            );
          });
          break;
        }

        case 'chat:subagent-tool-input-delta': {
          if (isV2) break;
          // Pattern 3 §3.2.2 — RAF-batched per (parent, tool) key.
          const payload = data as {
            parentToolUseId: string;
            toolId: string;
            delta: string;
          };
          const bufKey = `${payload.parentToolUseId}::${payload.toolId}`;
          let buf = pendingSubagentToolInputDeltasRef.current.get(bufKey);
          if (!buf) {
            buf = { fragments: [], flushScheduled: false };
            pendingSubagentToolInputDeltasRef.current.set(bufKey, buf);
          }
          buf.fragments.push(payload.delta);
          if (!buf.flushScheduled) {
            buf.flushScheduled = true;
            const parent = payload.parentToolUseId;
            const tool = payload.toolId;
            if (presentingRef.current) requestAnimationFrame(() => flushPendingSubagentToolInputDelta(bufKey, parent, tool));
            else if (buf.fragments.length >= 64) flushPendingSubagentToolInputDelta(bufKey, parent, tool);
            else buf.flushScheduled = false;
          }
          break;
        }

        case 'chat:subagent-tool-result-start': {
          if (isV2) break;
          const payload = data as {
            parentToolUseId: string;
            toolUseId: string;
            content: string;
            isError: boolean;
          };
          setStreamingMessage((prev) => {
            if (!prev) return prev;
            return (
              applySubagentCallsUpdate(
                prev,
                payload.parentToolUseId,
                (calls) => {
                  const updatedCalls = calls.map((call) =>
                    call.id === payload.toolUseId
                      ? {
                          ...call,
                          result: payload.content,
                          isError: payload.isError,
                          isLoading: true,
                        }
                      : call,
                  );
                  return { calls: updatedCalls };
                },
              ) ?? prev
            );
          });
          break;
        }

        case 'chat:subagent-tool-result-delta': {
          if (isV2) break;
          // Pattern 3 §3.2.2 — RAF-batched per (parent, tool) key.
          const payload = data as {
            parentToolUseId: string;
            toolUseId: string;
            delta: string;
          };
          const bufKey = `${payload.parentToolUseId}::${payload.toolUseId}`;
          let buf = pendingSubagentToolResultDeltasRef.current.get(bufKey);
          if (!buf) {
            buf = { fragments: [], flushScheduled: false };
            pendingSubagentToolResultDeltasRef.current.set(bufKey, buf);
          }
          buf.fragments.push(payload.delta);
          if (!buf.flushScheduled) {
            buf.flushScheduled = true;
            const parent = payload.parentToolUseId;
            const tool = payload.toolUseId;
            if (presentingRef.current) requestAnimationFrame(() => flushPendingSubagentToolResultDelta(bufKey, parent, tool));
            else if (buf.fragments.length >= 64) flushPendingSubagentToolResultDelta(bufKey, parent, tool);
            else buf.flushScheduled = false;
          }
          break;
        }

        case 'chat:subagent-tool-result-complete': {
          if (isV2) break;
          const payload = data as {
            parentToolUseId: string;
            toolUseId: string;
            content: string;
            isError?: boolean;
            metadata?: ToolUseSimple['resultMeta'];
            attachments?: import('@/types/chat').ToolAttachment[];
          };
          // Drain pending RAF deltas before terminal payload.
          const bufKey = `${payload.parentToolUseId}::${payload.toolUseId}`;
          if (pendingSubagentToolResultDeltasRef.current.has(bufKey)) {
            flushPendingSubagentToolResultDelta(
              bufKey,
              payload.parentToolUseId,
              payload.toolUseId,
            );
            pendingSubagentToolResultDeltasRef.current.delete(bufKey);
          }
          setStreamingMessage((prev) => {
            if (!prev) return prev;
            return (
              applySubagentCallsUpdate(
                prev,
                payload.parentToolUseId,
                (calls) => {
                  const updatedCalls = calls.map((call) =>
                    call.id === payload.toolUseId
                      ? {
                          ...call,
                          result: payload.content,
                          resultMeta: payload.metadata,
                          isError: payload.isError,
                          isLoading: false,
                          attachments: payload.attachments ?? call.attachments,
                        }
                      : call,
                  );
                  return { calls: updatedCalls };
                },
              ) ?? prev
            );
          });
          break;
        }

        case 'chat:subagent-status': {
          const payload = data as {
            parentToolUseId: string;
            lifecycle: SubagentLifecycle;
          };
          setStreamingMessage((prev) =>
            prev
              ? (applySubagentLifecycleUpdate(
                  prev,
                  payload.parentToolUseId,
                  payload.lifecycle,
                ) ?? prev)
              : prev,
          );
          setHistoryMessages((prev) =>
            prev.map(
              (message) =>
                applySubagentLifecycleUpdate(
                  message,
                  payload.parentToolUseId,
                  payload.lifecycle,
                ) ?? message,
            ),
          );
          break;
        }

        case 'chat:subagent-tool-attachment-update': {
          if (isV2) break;
          // Cross-review (#0.2.29) — async fulfillment of a nested sub-agent
          // tool's placeholder attachment (mirrors chat:tool-attachment-update
          // for top-level tools). Replace the matching pendingId in-place.
          const payload = data as {
            parentToolUseId: string;
            toolUseId: string;
            pendingId: string;
            attachment: import('@/types/chat').ToolAttachment;
          };
          setStreamingMessage((prev) => {
            if (!prev) return prev;
            return (
              applySubagentCallsUpdate(
                prev,
                payload.parentToolUseId,
                (calls) => {
                  const updatedCalls = calls.map((call) => {
                    if (call.id !== payload.toolUseId || !call.attachments)
                      return call;
                    const idx = call.attachments.findIndex(
                      (a) => a.pendingId === payload.pendingId,
                    );
                    if (idx === -1) return call;
                    const next = [...call.attachments];
                    next[idx] = payload.attachment;
                    return { ...call, attachments: next };
                  });
                  return { calls: updatedCalls };
                },
              ) ?? prev
            );
          });
          break;
        }

        case 'permission:request': {
          // Agent is requesting permission to use a tool
          const payload = data as PermissionRequest | null;
          console.log(
            '[TabProvider] permission:request received:',
            payload?.requestId,
          );
          if (
            payload?.requestId &&
            shouldAcceptInteractiveEvent(payload.sessionId)
          ) {
            console.log(
              `[TabProvider] Queueing pendingPermission for: ${payload.toolName}`,
            );
            setPendingPermissions((prev) =>
              enqueuePermissionRequest(prev, {
                requestId: payload.requestId,
                sessionId: payload.sessionId,
                toolName: payload.toolName,
                input: payload.input || '',
                inputRef: payload.inputRef,
                permissionOptions: payload.permissionOptions,
                toolUseId: payload.toolUseId,
                rootToolUseId: payload.rootToolUseId,
                review: payload.review,
                reviewRef: payload.reviewRef,
                defaultToNo: payload.defaultToNo,
                suppressAlwaysAllowRule: payload.suppressAlwaysAllowRule,
                ...(payload.display === undefined
                  ? {}
                  : { display: payload.display }),
              }),
            );
            // Send system notification if user is not focused on the app
            notifyPermissionRequest(payload.toolName);
            if (!isActiveRef.current || shouldNotifyUser()) {
              onUnreadChangeRef.current?.(true);
            }
          }
          break;
        }

        case 'permission:expired': {
          const payload = data as {
            requestId?: string;
            sessionId?: string | null;
            reason?: string;
            status?: string;
          } | null;
          if (
            payload?.requestId &&
            shouldAcceptInteractiveEvent(payload.sessionId)
          ) {
            console.log(
              `[TabProvider] permission:expired received for ${payload.requestId} (${payload.reason ?? 'unknown'})`,
            );
            setPendingPermissions((prev) =>
              removePermissionRequest(prev, payload.requestId),
            );
          }
          break;
        }

        case 'ask-user-question:request': {
          // Agent is asking user structured questions
          const payload = data as {
            requestId: string;
            sessionId?: string | null;
            questions: AskUserQuestion[];
            previewFormat?: 'html' | 'markdown';
          } | null;
          console.log(
            `[TabProvider] ask-user-question:request received:`,
            payload,
          );
          if (
            payload?.requestId &&
            shouldAcceptInteractiveEvent(payload.sessionId) &&
            payload.questions?.length > 0
          ) {
            console.log(
              `[TabProvider] Setting pendingAskUserQuestion with ${payload.questions.length} questions`,
            );
            setPendingAskUserQuestion({
              requestId: payload.requestId,
              sessionId: payload.sessionId,
              questions: payload.questions,
              previewFormat: payload.previewFormat,
            });
            // Send system notification if user is not focused on the app
            notifyAskUserQuestion();
            if (!isActiveRef.current || shouldNotifyUser()) {
              onUnreadChangeRef.current?.(true);
            }
          }
          break;
        }

        case 'exit-plan-mode:request': {
          const payload = data as {
            requestId: string;
            sessionId?: string | null;
            plan?: string;
            allowedPrompts?: ExitPlanModeAllowedPrompt[];
          } | null;
          if (
            payload?.requestId &&
            shouldAcceptInteractiveEvent(payload.sessionId)
          ) {
            setPendingExitPlanMode({
              requestId: payload.requestId,
              sessionId: payload.sessionId,
              plan: payload.plan,
              allowedPrompts: payload.allowedPrompts,
            });
            notifyPlanModeRequest();
            if (!isActiveRef.current || shouldNotifyUser()) {
              onUnreadChangeRef.current?.(true);
            }
          }
          break;
        }

        case 'enter-plan-mode:request': {
          const payload = data as {
            requestId: string;
            sessionId?: string | null;
            autoApproved?: boolean;
          } | null;
          if (
            payload?.requestId &&
            shouldAcceptInteractiveEvent(payload.sessionId)
          ) {
            // Always auto-approve EnterPlanMode (no user card needed).
            // For SDK-auto path, backend already proceeded; just update UI state.
            // For canUseTool path, backend is waiting — notify it to proceed.
            setPendingEnterPlanMode({
              requestId: payload.requestId,
              sessionId: payload.sessionId,
              autoApproved: true,
              resolved: 'approved',
            });
            if (!payload.autoApproved) {
              void postJson('/api/enter-plan-mode/respond', {
                requestId: payload.requestId,
                approved: true,
              });
            }
          }
          break;
        }

        // PRD #131 — backend expired the request (timeout / SDK abort).
        // Clear the matching pending state so the modal disappears and the
        // user can't click into a stale card whose backend entry is gone
        // (which would hit "Unknown request" on respond and leave the UI
        // wedged). We match by requestId so a stale event for a
        // long-replaced request never wipes a fresh modal.
        case 'ask-user-question:expired': {
          const payload = data as {
            requestId: string;
            sessionId?: string | null;
            reason?: string;
          } | null;
          if (
            payload?.requestId &&
            shouldAcceptInteractiveEvent(payload.sessionId)
          ) {
            setPendingAskUserQuestion((prev) =>
              prev?.requestId === payload.requestId ? null : prev,
            );
          }
          break;
        }
        case 'exit-plan-mode:expired': {
          const payload = data as {
            requestId: string;
            sessionId?: string | null;
            reason?: string;
          } | null;
          if (
            payload?.requestId &&
            shouldAcceptInteractiveEvent(payload.sessionId)
          ) {
            setPendingExitPlanMode((prev) =>
              prev?.requestId === payload.requestId ? null : prev,
            );
          }
          break;
        }
        case 'enter-plan-mode:expired': {
          const payload = data as {
            requestId: string;
            sessionId?: string | null;
            reason?: string;
          } | null;
          if (
            payload?.requestId &&
            shouldAcceptInteractiveEvent(payload.sessionId)
          ) {
            setPendingEnterPlanMode((prev) =>
              prev?.requestId === payload.requestId ? null : prev,
            );
          }
          break;
        }

        // Background task lifecycle (SDK Task tool)
        case 'chat:task-started': {
          console.log(`[TabProvider ${tabId}] ${eventName}:`, data);
          const startPayload = data as {
            taskId?: string;
            runId?: string;
            toolUseId?: string;
            description?: string;
            taskType?: string;
            sessionId?: string | null;
          };
          if (!shouldAcceptInteractiveEvent(startPayload.sessionId)) break;
          const eventSessionId =
            startPayload.sessionId ??
            attachedSseSessionIdRef.current ??
            currentSessionIdRef.current;
          // Register the toolUseId↔taskId mapping so TaskTool components
          // (which only know their tool.id = toolUseId) can look up status
          // from task-notification events (which only carry taskId).
          if (startPayload.taskId) {
            registerBackgroundTask(
              startPayload.taskId,
              startPayload.toolUseId,
              {
                description: startPayload.description,
                taskType: startPayload.taskType,
                runId: startPayload.runId,
              },
              eventSessionId,
            );
          }
          break;
        }
        case 'chat:task-notification': {
          console.log(`[TabProvider ${tabId}] ${eventName}:`, data);
          const payload = data as {
            taskId?: string;
            runId?: string;
            toolUseId?: string;
            status?: string;
            summary?: string;
            sessionId?: string | null;
          };
          if (!shouldAcceptInteractiveEvent(payload.sessionId)) break;
          const eventSessionId =
            payload.sessionId ??
            attachedSseSessionIdRef.current ??
            currentSessionIdRef.current;
          if (payload.taskId && payload.status) {
            const accepted = setBackgroundTaskStatus(
              payload.taskId,
              payload.status,
              payload.toolUseId,
              eventSessionId,
              payload.runId,
            );
            if (!accepted) break;
            // Inject a visible notification message into the chat so the user
            // understands why AI continues responding (prevents "AI talking to itself" UX).
            // toolUseId 写进 JSON 是给 PRD 0.2.17 Agent Status Panel 用的「持久化完成证据」：
            // backgroundTaskStatus 模块是 renderer 进程级 Map，Cmd+R / LRU 驱逐后会丢；
            // 注入到消息历史里能扛住这些场景，让 useAgentStatusState 反查到「这条 BG 任务
            // 在历史里已经 notified-complete」。
            const description = getBackgroundTaskDescription(
              payload.taskId,
              eventSessionId,
            );
            const notificationData = JSON.stringify({
              taskId: payload.taskId,
              runId: payload.runId,
              toolUseId: payload.toolUseId,
              status: payload.status,
              summary: payload.summary ?? '',
              description: description ?? '',
            });
            const notificationMsg: Message = {
              id: `task-notification-${payload.taskId}${payload.runId ? `-run-${encodeURIComponent(payload.runId)}` : ''}`,
              role: 'user',
              content: `<task-notification>${notificationData}</task-notification>`,
              timestamp: new Date(),
            };
            // Upsert by id. The sidecar may broadcast a SECOND terminal
            // event for the same task to ENRICH the summary: the SDK's
            // task_updated channel often arrives first with an empty
            // summary, then task_notification delivers the real one
            // (#227). Replace the row in place so the bubble updates
            // rather than duplicating under the same id. This also makes
            // the renderer self-correct if sidecar dedup ever regresses.
            setHistoryMessages((prev) => {
              const idx = prev.findIndex((m) => m.id === notificationMsg.id);
              if (idx === -1) return [...prev, notificationMsg];
              const next = [...prev];
              // Keep the original position + timestamp; only the
              // enriched content/status changes.
              next[idx] = {
                ...notificationMsg,
                timestamp: prev[idx].timestamp,
              };
              return next;
            });
          }
          break;
        }

        // Queue events
        case 'queue:added': {
          // A message was queued — add to frontend queue state for UI rendering.
          // Deduplication: sendMessage's .then() may also add the same queueId,
          // and optimistic entries (opt-*) may already exist from sendMessage.
          // `isInFlight` indicates the backend has already yielded this item
          // to the SDK CLI. It remains conditionally cancellable via the
          // SDK control plane until replay/dequeue confirmation arrives.
          const payload = data as {
            queueId: string;
            clientRequestId?: string | null;
            messageText: string;
            sessionQuotes?: import('../../shared/sessionQuotes').SessionQuote[];
            agentMentions?: import('../../shared/agentMentions').AgentMentionSnapshot[];
            primaryContext?: import('../../shared/agentMentions').DesktopPrimaryContext;
            asyncQuestionReply?: AsyncQuestionReply;
            isInFlight?: boolean;
            deliveryMode?: 'realtime' | 'turn';
            canCancel?: boolean;
            canForceExecute?: boolean;
          } | null;
          if (payload?.queueId) {
            const visibleMessageText = queueDisplayText(payload.messageText);
            console.log(
              `[TabProvider] queue:added queueId=${payload.queueId} isInFlight=${!!payload.isInFlight}`,
            );
            setQueuedMessages(prev => {
              const exact = payload.clientRequestId !== undefined;
              const receiptId = payload.clientRequestId ?? undefined;
              const existing = prev.find(q => q.queueId === payload.queueId ||
                (receiptId !== undefined && q.clientRequestId === receiptId) ||
                (!exact && payload.asyncQuestionReply && q.queueId.startsWith('opt-') &&
                  sameAsyncQuestionReply(q.asyncQuestionReply, payload.asyncQuestionReply)));
              if (!exact && !existing && prev.some(q => q.queueId.startsWith('opt-'))) return prev;

              const entry: QueuedMessageInfo = {
                ...existing,
                queueId: payload.queueId,
                clientRequestId: receiptId ?? existing?.clientRequestId,
                text: exact || existing?.queueId.startsWith('opt-')
                  ? existing?.text ?? visibleMessageText
                  : visibleMessageText,
                timestamp: existing?.timestamp ?? Date.now(),
                asyncQuestionReply: payload.asyncQuestionReply ?? existing?.asyncQuestionReply,
                sessionQuotes:payload.sessionQuotes??existing?.sessionQuotes,
                agentMentions: payload.agentMentions ?? existing?.agentMentions,
                primaryContext: payload.primaryContext ?? existing?.primaryContext,
                isInFlight: !!payload.isInFlight,
                deliveryMode: payload.deliveryMode ?? existing?.deliveryMode,
                canCancel: payload.canCancel ?? existing?.canCancel,
                canForceExecute: payload.canForceExecute ?? existing?.canForceExecute,
              };
              return existing ? prev.map(q => q === existing ? entry : q) : [...prev, entry];
            });
          }
          break;
        }

        case 'queue:started': {
          // A queued message started executing:
          // 1. Add user message to chat
          // 2. Remove from frontend queue
          // For mid-turn breaks (midTurnBreak=true): split the streaming message at the
          // injection point so the user message appears at the correct chronological position.
          const payload = data as {
            queueId: string;
            clientRequestId?: string | null;
            sessionId?: string;
            midTurnBreak?: boolean;
            userMessage?: {
              id: string;
              role: 'user';
              asyncQuestionReply?: AsyncQuestionReply;
              desktopQuery?: Message['desktopQuery'];
              content: string;
              timestamp: string;
              attachments?: WireMessageAttachment[];
            };
          } | null;
          if (payload?.queueId) {
            const currentIdForQueueStart = currentSessionIdRef.current;
            const connectedIdForQueueStart = attachedSseSessionIdRef.current;
            const isCurrentSessionQueueStart =
              Boolean(payload.sessionId) &&
              shouldAcceptSessionScopedSseSnapshot({
                connectedSessionId: connectedIdForQueueStart,
                currentSessionId: currentIdForQueueStart,
                payloadSessionId: payload.sessionId,
                isConnectedSessionPending: connectedIdForQueueStart
                  ? isPendingSessionId(connectedIdForQueueStart)
                  : false,
                isCurrentSessionPending: currentIdForQueueStart
                  ? isPendingSessionId(currentIdForQueueStart)
                  : false,
              });
            if (
              !shouldAcceptLiveTurnEvent({
                isNewSession: isNewSessionRef.current,
                payloadSessionId: payload.sessionId ?? null,
                isCurrentSessionScope: isCurrentSessionQueueStart,
              })
            ) {
              break;
            }
            if (isNewSessionRef.current && isCurrentSessionQueueStart) {
              isNewSessionRef.current = false;
            }
            if (!payload.midTurnBreak && !startedQueueIdsRef.current.has(payload.queueId)) {
              resetQueryElapsedClock();
            }
            // Track started IDs to prevent sendMessage .then() from re-adding
            startedQueueIdsRef.current.add(payload.queueId);
            console.log(
              `[TabProvider] queue:started queueId=${payload.queueId} midTurnBreak=${!!payload.midTurnBreak} streaming=${isStreamingRef.current}`,
            );

            const matchesQueuedMessage = (q: QueuedMessageInfo) => q.queueId === payload.queueId ||
              (payload.clientRequestId !== undefined && q.clientRequestId === payload.clientRequestId);

            // Build the user message
            if (payload.userMessage) {
              const msgId = payload.userMessage.id;
              if (isV2 || !seenIdsRef.current.has(msgId)) {
                seenIdsRef.current.add(msgId);

                projectAcceptedFirstUserTitle({
                  content: payload.userMessage.content,
                  messageId: msgId,
                });

                let attachments = normalizeWireAttachments(
                  payload.userMessage.attachments,
                );
                // Look up queued message by real queueId first;
                // fall back to first opt-* entry when queue:started arrives
                // before .then() replaces the optimistic ID (known race).
                const queuedMsg =
                  queuedMessagesRef.current.find(matchesQueuedMessage) ??
                  (payload.clientRequestId === undefined ? queuedMessagesRef.current.find(
                    (q) => q.queueId.startsWith('opt-') && q.images?.length,
                  ) : undefined);
                if (attachments?.length && queuedMsg?.images?.length) {
                  // Merge: prefer frontend's local blob/data URL, fall back to
                  // the Tauri custom-protocol URL resolved from relativePath.
                  attachments = mergeAttachmentPreviews(
                    attachments,
                    queuedMsg.images.map((img) => ({
                      id: img.id,
                      name: img.name,
                      size: img.sizeBytes ?? 0,
                      mimeType: img.mimeType ?? 'image/png',
                      relativePath: img.relativePath,
                      previewUrl: img.preview,
                      isImage: true,
                    })),
                  );
                } else if (!attachments?.length && queuedMsg?.images?.length) {
                  // Fallback: server sent no attachments, use frontend snapshot
                  attachments = queuedMsg.images.map((img) => ({
                    id: img.id,
                    name: img.name,
                    size: img.sizeBytes ?? 0,
                    mimeType: img.mimeType ?? 'image/png',
                    relativePath: img.relativePath,
                    previewUrl: img.preview,
                    isImage: true,
                  }));
                }
                const userMsg: Message = {
                  id: msgId,
                  role: 'user' as const,
                  content: payload.userMessage!.content,
                  asyncQuestionReply: payload.userMessage!.asyncQuestionReply,
                  desktopQuery: payload.userMessage!.desktopQuery,
                  timestamp: new Date(payload.userMessage!.timestamp),
                  attachments:
                    attachments && attachments.length > 0
                      ? attachments
                      : undefined,
                };

                if (isV2) {
                  setHistoryMessages((rows) =>
                    rows.map((row) =>
                      row.id === msgId
                        ? { ...row, attachments: userMsg.attachments }
                        : row,
                    ),
                  );
                  if (payload.midTurnBreak) {
                    setSystemStatus(null);
                    clearRuntimePlanTodos();
                  }
                } else if (payload.midTurnBreak && isStreamingRef.current) {
                  // Mid-turn break: AI consumed the injected message and started new content.
                  // Split the streaming: snapshot current streaming → history, insert user message.
                  // New streaming events will create a fresh streaming message automatically.
                  //
                  // Drain un-revealed text into the current streaming message FIRST (gen=null,
                  // enqueued before the snapshot updater) so the message moved to history captures
                  // the full text — otherwise the un-revealed tail is lost or bleeds into the next
                  // assistant segment.
                  flushPendingTextNow();
                  setStreamingMessage((prev) => {
                    if (prev) {
                      const finalizedPrev = finalizeAssistantForHistory(
                        prev,
                        'stopped',
                      );
                      setHistoryMessages((prevHistory) => [
                        ...prevHistory,
                        finalizedPrev,
                        userMsg,
                      ]);
                    } else {
                      setHistoryMessages((prevHistory) => [
                        ...prevHistory,
                        userMsg,
                      ]);
                    }
                    streamingMessageRef.current = null;
                    return null;
                  });
                  // Fresh segment: clear the buffer and, crucially, drop isStreamingRef so the
                  // NEXT streaming event takes the create-fresh-message path (the comment above
                  // promises "a fresh streaming message automatically"). Without this the next
                  // chunk would hit the subsequent-chunk path and commitText would no-op against
                  // prev=null, silently dropping the new segment. Do NOT clearSessionActive — the
                  // session is still running. The reveal loop self-stops (its message id is gone).
                  pendingTextRef.current = '';
                  if (revealRafRef.current != null) {
                    cancelAnimationFrame(revealRafRef.current);
                    revealRafRef.current = null;
                  }
                  revealAccRef.current = 0;
                  revealLastRef.current = 0;
                  isStreamingRef.current = false;
                  adoptedStreamRef.current = false;
                  // force-surface suppresses message-stopped, so its renderer cleanup
                  // (setSystemStatus(null) + clearRuntimePlanTodos) is owned here — the
                  // old turn's transient status/todos must not leak into the new turn (V3c).
                  setSystemStatus(null);
                  clearRuntimePlanTodos();
                } else {
                  // Normal turn start: render immediately
                  setHistoryMessages((prev) => [...prev, userMsg]);
                }
              }
            }
            pendingAttachmentsRef.current = null;

            setQueuedMessages((prev) => {
              const filtered = prev.filter(q => !matchesQueuedMessage(q));
              // If exact match didn't remove anything, try first optimistic entry (FIFO).
              // This happens when queue:started fires before .then() replaces opt- with real queueId.
              if (payload.clientRequestId === undefined && filtered.length === prev.length) {
                const optIdx = filtered.findIndex((q) =>
                  q.queueId.startsWith('opt-'),
                );
                if (optIdx !== -1) {
                  return [
                    ...filtered.slice(0, optIdx),
                    ...filtered.slice(optIdx + 1),
                  ];
                }
              }
              return filtered;
            });

            // Eagerly clean up: if .then() already ran, the ref entry is stale.
            // If .then() hasn't run yet, it will find & delete the entry itself.
            // Either way, schedule removal to prevent unbounded growth.
            setTimeout(
              () => startedQueueIdsRef.current.delete(payload.queueId),
              5000,
            );
          }
          break;
        }

        case 'queue:cancelled': {
          // A queued message was cancelled — remove from frontend queue
          const payload = data as {
            queueId: string;
            clientRequestId?: string | null;
            sessionId?: string;
            failedUserMessage?: WireSessionMessage;
          } | null;
          if (payload?.queueId) {
            if (payload.sessionId && !shouldAcceptInteractiveEvent(payload.sessionId)) break;
            console.log(
              `[TabProvider] queue:cancelled queueId=${payload.queueId}`,
            );
            settleCancelledDesktopMessage(payload);
            if (payload.failedUserMessage) {
              startedQueueIdsRef.current.add(payload.queueId);
              setTimeout(() => startedQueueIdsRef.current.delete(payload.queueId), 5000);
            }
            setQueuedMessages((prev) =>
              prev.filter(q => q.queueId !== payload.queueId &&
                (!payload.clientRequestId || q.clientRequestId !== payload.clientRequestId)),
            );
            setIsLoading(isSessionActiveRef.current || isStreamingRef.current);
          }
          break;
        }

        case 'chat:session-config-changed': {
          const id = (data as { sessionId?: string })?.sessionId;
          if (!id || !shouldAcceptInteractiveEvent(id)) break;
          const request = ++configRefreshRef.current;
          const before = sessionMetaRef.current;
          // A reconnect alone does not replace this read. IM config changes
          // do not advance the transcript revision or replay on chat:init.
          const restoreToken = liveRevisionFenceRef.current.restoreToken;
          void apiGetJson<{ success: boolean; session?: SessionMetadata }>(
            `/sessions/${encodeURIComponent(id)}?limit=1`,
          ).then(({ success, session }) => {
            if (!success || session?.id !== id || currentSessionIdRef.current !== id ||
                request !== configRefreshRef.current ||
                restoreToken !== liveRevisionFenceRef.current.restoreToken) return;
            setSessionMeta(current => metadataAfterRead(current, before, session));
          }).catch(error => console.warn('[TabProvider] Session configuration refresh failed', error));
          break;
        }

        case 'config:changed': {
          // Admin CLI modified config — notify global ConfigProvider to refresh.
          // Routes through `notifyConfigChanged` so the event detail stays
          // payload-free (issue #303 review-by-codex follow-up: a window-
          // level CustomEvent observable by any renderer listener must not
          // carry providerApiKeys / mcpServerEnv).
          console.log('[TabProvider] config:changed via Admin CLI', data);
          notifyConfigChanged('sse:config:changed', { native: false });
          break;
        }

        // PRD 0.2.17 — plugin lifecycle. The Settings page's GlobalPluginsPanel
        // listens to the dispatched DOM events; we re-broadcast via window so
        // multiple Tab subscribers (renderer instances of the same panel)
        // converge on the same refresh trigger.
        case 'plugin:install-progress': {
          window.dispatchEvent(
            new CustomEvent('myagents:plugin-install-progress', {
              detail: data,
            }),
          );
          break;
        }
        case 'plugins:changed': {
          window.dispatchEvent(
            new CustomEvent('myagents:plugins-changed', { detail: data }),
          );
          // Plugins live on AppConfig.{plugins, enabledPlugins} —
          // also nudge ConfigProvider to re-read so consumers like
          // SimpleChatInput's plugins submenu and Agent settings
          // pick up the install/toggle without needing a manual
          // refresh. Without this the Chat tool menu shows "no
          // plugins" even after the user just enabled 13 of them.
          // Routes through `notifyConfigChanged` for the same secret-
          // leakage reason as the `config:changed` case above.
          notifyConfigChanged('sse:plugins:changed', { native: false });
          break;
        }

        // (Phase E PRD 0.2.7: `workspace:files-changed` SSE handler
        // removed. The Rust workspace_files watcher emits a Tauri event
        // — `workspace:files-changed:<eventKey>` — that DirectoryPanel
        // subscribes to directly.)

        default: {
          // Log unhandled events for debugging
          if (!eventName.startsWith('chat:')) {
            console.log(`[TabProvider] Unhandled SSE event: ${eventName}`);
          }
        }
      }
    },
    [
      apiGetJson,
      tabId,
      appendUnifiedLog,
      releasePredecessors,
      settleTurnActivity,
      resetQueryElapsedClock,
      moveStreamingToHistory,
      beginFreshStreamIfNeeded,
      recoverStreamingUi,
      setStreamingMessage,
      setAgentError,
      toast,
      postJson,
      loadBornSessionMetadata,
      beginPersistedRestore,
      clearInteractiveState,
      flushPendingTextNow,
      startRevealLoop,
      flushAllPendingToolDeltas,
      flushPendingToolInputDelta,
      flushPendingToolResultDelta,
      flushPendingSubagentToolInputDelta,
      flushPendingSubagentToolResultDelta,
      clearSessionActive,
      clearRuntimePlanTodos,
      resetPaginationState,
      trackTabEvent,
      trackSessionNewForBirth,
      shouldAcceptInteractiveEvent,
      isPersistedRestoreInFlight,
      restoredPersistedSessionId,
      projectAcceptedFirstUserTitle,
      consumeTranscriptSaveStatus,
      setHistoryMessages,
      updateDisplayedMessages,
      flushTranscriptToolEvents,
      settleCancelledDesktopMessage,
    ],
  );

  const handleSseEvent = useCallback(
    (eventName: string, data: unknown, metadata: SseEventMetadata) => {
      if (pausedRef.current) return;
      const eventSessionId = metadata.sessionId;
      const liveRevision = metadata.liveRevision;
      if (eventSessionId && liveRevision !== undefined) {
        const page = olderRequest.current?.page;
        page?.observe({
          eventName,
          data,
          sessionId: eventSessionId,
          liveRevision,
          connectionGeneration: metadata.connectionGeneration,
        });
        if (page?.isOverflowed && !olderRequest.current?.adopting) discardOlderRequest();
      }
      const restore = persistedRestoreLifecycleRef.current;
      if (restore.phase === 'failed') {
        const isGlobalControlEvent =
          eventName === 'config:changed' ||
          eventName === 'plugin:install-progress' ||
          eventName === 'plugins:changed';
        const payloadSessionId =
          eventSessionId ??
          (typeof data === 'object' &&
          data !== null &&
          'sessionId' in data &&
          typeof data.sessionId === 'string'
            ? data.sessionId
            : null);
        if (
          !isGlobalControlEvent &&
          (payloadSessionId === restore.sessionId ||
            currentSessionIdRef.current === restore.sessionId)
        ) {
          // Failed is terminal until the explicit retry action creates a
          // new lifecycle token. Legacy chat:init and external-runtime
          // cold-history carry no Session scope, so the Tab's current
          // Session is also authoritative for rejecting local events.
          return;
        }
      }
      if (eventName === 'chat:init' && data && typeof data === 'object') {
        const snapshot = data as { sessionId?: string; snapshotRevision?: number | null };
        const target = currentSessionIdRef.current;
        if (target && snapshot.sessionId === target && !isPendingSessionId(target)
          && Number.isSafeInteger(snapshot.snapshotRevision) && snapshot.snapshotRevision! >= 0
          // A locally minted identity can already have an IM/Task turn that
          // completed while disconnected. Only an empty newborn skips restore.
          && (!(isNewSessionRef.current || resetBirthPendingRef.current)
            || snapshot.snapshotRevision! > 0)) {
          const fence = liveRevisionFenceRef.current;
          const restoringThisTransport = restore.phase === 'restoring'
            && restore.sessionId === target
            && restore.connectionGeneration === metadata.connectionGeneration;
          // A transport can reconnect after the last turn finished: no later
          // delta will expose that gap. Compare the captured revision now.
          if (!restoringThisTransport && (fence.sessionId !== target
            || fence.lastAppliedRevision !== snapshot.snapshotRevision)) {
            const mode = resolvePersistedRestoreMode({
              phase: restore.phase,
              mode: restore.mode,
              hasProjectedHistory: historyMessagesRef.current.length > 0,
              isActiveSessionLiveProjected:
                restore.phase === 'inactive' && restore.sessionId === target,
            });
            const next = beginPersistedRestore(target, metadata.connectionGeneration, mode);
            requestLiveRestoreRef.current(target, next.restoreToken, mode);
          }
        }
      }
      if ((eventName === 'queue:added' || eventName === 'queue:started' || eventName === 'queue:cancelled') &&
        (!eventSessionId || shouldAcceptInteractiveEvent(eventSessionId))) {
        const receipt = data as { clientRequestId?: string } | null;
        if (receipt?.clientRequestId && queueReceiptsRef.current.has(receipt.clientRequestId))
          queueReceiptsRef.current.set(receipt.clientRequestId, true);
      }
      if (!eventSessionId || liveRevision === undefined) {
        applySseEvent(eventName, data);
        return;
      }

      const currentSessionId = currentSessionIdRef.current;
      if (
        currentSessionId &&
        !isPendingSessionId(currentSessionId) &&
        currentSessionId !== eventSessionId
      ) {
        return;
      }

      const fence = liveRevisionFenceRef.current;
      if (restore.phase === 'failed' && restore.sessionId === eventSessionId) {
        // Failed is terminal until the user explicitly retries. Live events
        // remain covered by the error shell; the retry snapshot catches up.
        return;
      }
      const isRestoredSession =
        restore.phase === 'ready' && restore.sessionId === eventSessionId;
      const isRestoreTarget =
        restore.sessionId === eventSessionId && restore.phase !== 'inactive';
      if (!isRestoredSession && !isRestoreTarget) {
        // Brand-new sessions are SSE-native until their first REST adoption.
        applySseEvent(eventName, data);
        return;
      }
      if (currentSessionIdRef.current !== eventSessionId) {
        return;
      }

      const decision = ingestLiveRevisionEvent(fence, {
        eventName,
        data,
        sessionId: eventSessionId,
        liveRevision,
        connectionGeneration: metadata.connectionGeneration,
      });
      liveRevisionFenceRef.current = decision.fence;
      if (eventName === 'queue:cancelled' && (decision.action === 'buffer' || decision.action === 'resync')) {
        // The snapshot covers queue membership. A delivered retry row is local
        // presentation and must survive even when the snapshot covers this revision.
        const cancellation = data as { clientRequestId?: string; failedUserMessage?: WireSessionMessage } | null;
        if (cancellation) settleCancelledDesktopMessage(cancellation);
      }
      if (decision.action === 'apply') {
        applySseEvent(eventName, data);
      } else if (decision.action === 'resync') {
        requestLiveRestoreRef.current(
          eventSessionId,
          decision.fence.restoreToken,
        );
      }
    },
    [applySseEvent, beginPersistedRestore, discardOlderRequest, settleCancelledDesktopMessage, shouldAcceptInteractiveEvent],
  );

  // Connect serializer: each caller's task chains onto the *previous*
  // task, so pending->real id upgrades and Session switches cannot create
  // two concurrent SseConnection instances for one tab.
  const connectSseTailRef = useRef<Promise<void> | null>(null);
  // Unmount guard for async attachment work.
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      releasePredecessors();
      abortActiveRestoreRequest();
    };
  }, [abortActiveRestoreRequest, releasePredecessors]);

  // Install one SSE subscription for the current Session. In Tauri mode
  // Rust owns transport lookup/retry; this layer owns only attachment and
  // projection convergence. Browser development mode retains EventSource.
  const connectSseImpl = useCallback(async () => {
    const connectingSessionId = currentSessionIdRef.current;
    if (!connectingSessionId || pausedRef.current) return;

    const previous = sseRef.current;
    const previousId = attachedSseSessionIdRef.current;
    if (previous?.isActive() && previousId === connectingSessionId) return;
    const published = previousId ? publishedHandoffsRef.current.get(previousId) : undefined;
    if (previous) {
      sseRef.current = null;
      attachedSseSessionIdRef.current = null;
      updateConnection(false);
      resetTabServerUrlCache(tabId);
      if (published) published.transport = previous;
      else await previous.disconnect();
    }

    if (pausedRef.current) return;
    // Replacement subscriptions overlap while the published target acquires its baseline.
    // The transport namespace can differ while both sockets still use the same exact logical Tab owner.
    const replacingPublished = [...publishedHandoffsRef.current.values()].some(handoff => handoff.target === connectingSessionId);
    const sse = replacingPublished
      ? createSseConnection(`${tabId}:${connectingSessionId}`, currentSessionIdRef, { type: 'tab', id: tabId })
      : createSseConnection(tabId, currentSessionIdRef);
    sse.setEventHandler((...args) => {
      if (sseRef.current !== sse) return;
      if (currentSessionIdRef.current !== connectingSessionId && publishedHandoffsRef.current.has(connectingSessionId)) return;
      handleSseEvent(...args);
    });
    sse.setStatusHandler((status) => {
      if (sseRef.current !== sse || pausedRef.current) return;
      if (status === 'failed' && wakingOwnerReady) onTabWakeSettled?.(tabId, connectingSessionId, false);
      if (
        status === 'disconnected' ||
        status === 'reconnecting' ||
        status === 'failed'
      ) {
        updateConnection(false);
        if (status !== 'reconnecting') {
          setIsLoading(false);
        }
      }
      if (status === 'reconnecting' || status === 'failed') {
        setSystemNotice({ kind: 'connection', level: 'warning', message: appText('tabProvider.reconnecting') });
      }
      if (status === 'connected') {
        setSystemNotice(previous => previous?.kind === 'connection' ? null : previous);
        const targetSessionId = currentSessionIdRef.current;
        const restore = persistedRestoreLifecycleRef.current;
        const connectionGeneration = sse.getConnectionGeneration();
        if (needsParkReconcile.current && targetSessionId) {
          setNeedsParkReconcile(false);
          const fence = beginPersistedRestore(targetSessionId, connectionGeneration, 'live-recovery');
          requestLiveRestoreRef.current(targetSessionId, fence.restoreToken, 'live-recovery');
          updateConnection(true);
          return;
        }
        if (olderRequest.current && olderRequest.current.generation !== connectionGeneration) {
          discardOlderRequest();
        }
        if (
          targetSessionId &&
          restore.phase === 'restoring' &&
          restore.sessionId === targetSessionId &&
          restore.connectionGeneration !== connectionGeneration
        ) {
          const fence = beginPersistedRestore(
            targetSessionId,
            connectionGeneration,
            restore.mode,
          );
          requestLiveRestoreRef.current(
            targetSessionId,
            fence.restoreToken,
            restore.mode,
          );
        }
        updateConnection(true);
      }
    });
    sseRef.current = sse;
    // The connect operation owns this attachment label. Status callbacks
    // report liveness only and must never rewrite it from business state.
    attachedSseSessionIdRef.current = connectingSessionId;

    try {
      await sse.connect();
      if (sseRef.current !== sse || !isMountedRef.current || !sse.isActive()) {
        await sse.disconnect();
        return;
      }
      // Command ack means attachment only. `isConnected` becomes true
      // after the first envelope from a real transport generation.
    } catch (error) {
      if (sseRef.current === sse) {
        sseRef.current = null;
        attachedSseSessionIdRef.current = null;
        updateConnection(false);
        if (wakingOwnerReady) onTabWakeSettled?.(tabId, connectingSessionId, false);
      }
      console.error(`[TabProvider ${tabId}] SSE connect failed:`, error);
      throw error;
    }
  }, [tabId, handleSseEvent, beginPersistedRestore, updateConnection, discardOlderRequest, setNeedsParkReconcile, wakingOwnerReady, onTabWakeSettled]);

  // Public connectSse — every caller chains its own task onto the
  // previous task's tail, giving true serial execution. Without chaining,
  // multiple callers awaiting the same in-flight promise would all race
  // past the post-await short-circuit and start concurrent connectSseImpls.
  const connectSse = useCallback(async () => {
    const previous = connectSseTailRef.current;
    const task = (async () => {
      if (previous) {
        try {
          await previous;
        } catch {
          /* ignore — chained task runs regardless */
        }
      }
      // After the chain ahead of us has settled, the prior task may
      // have already produced the connection we wanted; skip in that case.
      const sid = currentSessionIdRef.current;
      if (sseRef.current?.isActive() && attachedSseSessionIdRef.current === sid)
        return;
      await connectSseImpl();
    })();
    connectSseTailRef.current = task;
    try {
      await task;
    } finally {
      if (connectSseTailRef.current === task) {
        connectSseTailRef.current = null;
      }
    }
  }, [connectSseImpl]);
  // App.tsx switches Session Sidecars without remounting TabProvider. Keep the
  // event stream attached to the current session, otherwise /chat/send can
  // persist successfully while the visible tab waits on an old/dead SSE stream.
  //
  // Load-bearing invariant: this effect drives SSE connect on initial mount
  // and on session switch. App.tsx assigns a
  // sessionId (real or `pending-...`) on every chat-view transition, so
  // `sessionId` truthy here covers initial mount as well. If a future code
  // path opens a chat tab without setting sessionId, SSE will silently
  // never connect — keep that invariant intact.
  useEffect(() => {
    if (sseTransportPaused) {
      setNeedsParkReconcile(true);
      abortActiveRestoreRequest();
      discardOlderRequest();
      resetTabServerUrlCache(tabId);
      const old = sseRef.current;
      sseRef.current = null;
      attachedSseSessionIdRef.current = null;
      updateConnection(false);
      if (old) {
        const stopping = old.disconnect();
        const previous = connectSseTailRef.current;
        connectSseTailRef.current = Promise.allSettled([previous, stopping]).then(() => {});
      }
      return;
    }
    // Rust must finish Session birth/owner reconciliation before attachment.
    // A managed-provider discussion may still await its real metadata row.
    if (!agentDir || !sessionId || (isPendingSessionId(sessionId) && sidecarConfigDisposition === 'pending')) return;

    const connectedSessionId = attachedSseSessionIdRef.current;
    const hasActiveSubscription = sseRef.current?.isActive() ?? false;

    if (hasActiveSubscription && connectedSessionId === sessionId) return;

    // The stable frontend owner keeps the same Sidecar for pending births and
    // explicit reset/migration births. Replacing the subscription here creates
    // a zero-client window that can lose the sole live user echo (#491).
    if (
      hasActiveSubscription &&
      !(connectedSessionId && publishedHandoffsRef.current.has(connectedSessionId)) &&
      shouldReuseSseSubscriptionForSessionChange({
        attachedSessionId: connectedSessionId,
        nextSessionId: sessionId,
        isAttachedSessionPending: connectedSessionId
          ? isPendingSessionId(connectedSessionId)
          : false,
        isNextSessionPending: isPendingSessionId(sessionId),
      })
    ) {
      attachedSseSessionIdRef.current = sessionId;
      return;
    }

    const generation = ++sseReconnectGenerationRef.current;
    let cancelled = false;

    void (async () => {
      if (hasActiveSubscription && !(connectedSessionId && publishedHandoffsRef.current.has(connectedSessionId))) {
        console.log(
          `[TabProvider ${tabId}] SessionId changed from ${connectedSessionId ?? 'none'} to ${sessionId}, reconnecting SSE`,
        );
        attachedSseSessionIdRef.current = null;
        updateConnection(false);
        resetTabServerUrlCache(tabId);
        const oldSse = sseRef.current;
        sseRef.current = null;
        if (oldSse) {
          await oldSse.disconnect();
        }
      }

      if (
        cancelled ||
        !isMountedRef.current ||
        sseReconnectGenerationRef.current !== generation
      )
        return;
      await connectSse();
    })().catch((error) => {
      if (!cancelled) {
        console.error(
          `[TabProvider ${tabId}] SSE reconnect for session ${sessionId} failed:`,
          error,
        );
      }
    });

    return () => {
      cancelled = true;
    };
  }, [agentDir, sessionId, tabId, connectSse, sidecarConfigDisposition, updateConnection, sseTransportPaused, setNeedsParkReconcile, abortActiveRestoreRequest, discardOlderRequest]);

  // Cleanup on unmount - disconnect SSE and clear pending timers
  // NOTE: Sidecar lifecycle is now managed by App.tsx performCloseTab(),
  // which checks for active cron tasks before stopping.
  // Do NOT call stopTabSidecar here - it would bypass cron task protection.
  useEffect(() => {
    return () => {
      if (sseRef.current) {
        void sseRef.current.disconnect();
        sseRef.current = null; // Allow garbage collection
      }
      attachedSseSessionIdRef.current = null;
      if (stopTimeoutRef.current) {
        clearTimeout(stopTimeoutRef.current);
        stopTimeoutRef.current = null;
      }
      // Sidecar stop is handled by App.tsx performCloseTab()
      // which properly checks for active cron tasks before stopping
    };
  }, [tabId]);

  // Other tab-scoped HTTP callers still use the URL cache. SSE follows the
  // owner to the new port inside Rust and needs no renderer reconnect.
  useEffect(() => {
    if (!isTauri()) return;
    const ac = new AbortController();
    void listenWithCleanup<{ sessionId: string; port: number }>(
      'session-sidecar:restarted',
      (event) => {
        const { sessionId: restartedSid, port } = event.payload;
        if (!pausedRef.current && restartedSid === currentSessionIdRef.current) {
          console.log(
            `[TabProvider ${tabId}] Session Sidecar restarted on port ${port}; invalidating tab URL cache`,
          );
          // The subscription survives a Rust-owned Sidecar replacement,
          // but the live transport does not. Reflect that process epoch
          // boundary until the first envelope from the replacement marks
          // the connection live again; Tab config hydration keys off it.
          updateConnection(false);
          setMcpEffectiveSnapshot(null);
          resetTabServerUrlCache(tabId);
          const restore = persistedRestoreLifecycleRef.current;
          if (isPendingSessionId(restartedSid)) return;
          // liveRevision is process-local. A replacement Sidecar starts a
          // new epoch, so an old numeric baseline cannot be compared with
          // its revisions even if the transport generation later looks
          // contiguous. Re-arm the existing lifecycle from REST now.
          const mode = resolvePersistedRestoreMode({
            phase: restore.phase,
            mode: restore.mode,
            hasProjectedHistory: historyMessagesRef.current.length > 0,
            isActiveSessionLiveProjected:
              restore.phase === 'inactive' && restore.sessionId === restartedSid,
          });
          const fence = beginPersistedRestore(
            restartedSid,
            sseRef.current?.getConnectionGeneration() ?? 0,
            mode,
          );
          requestLiveRestoreRef.current(restartedSid, fence.restoreToken, mode);
        }
      },
      ac.signal,
    );
    return () => ac.abort();
  }, [tabId, beginPersistedRestore, updateConnection]);

  // Send message with optional images, permission mode, and model
  // onSubmitted joins the composer handoff to the immediate local projection.
  // The returned promise remains the backend admission receipt for callers
  // such as startup recovery and async question replies.
  const sendMessage = useCallback(
    async (
      text: string,
      images?: ImageAttachment[],
      permissionMode?: PermissionMode,
      model?: string,
      providerEnv?: {
        providerId?: string;
        providerName?: string;
        baseUrl?: string;
        apiKey?: string;
        authType?:
          | 'auth_token'
          | 'api_key'
          | 'both'
          | 'auth_token_clear_api_key';
        apiProtocol?: 'anthropic' | 'openai';
        maxOutputTokens?: number;
        maxOutputTokensParamName?:
          | 'max_tokens'
          | 'max_completion_tokens'
          | 'max_output_tokens';
        upstreamFormat?: 'chat_completions' | 'responses';
        modelAliases?: {
          fable?: string;
          sonnet?: string;
          opus?: string;
          haiku?: string;
        };
      },
      isCron?: boolean,
      // #324 — reasoning effort setting ('default' | level); send-time safety
      // net mirroring `model` (the /api/reasoning-effort/set push is primary).
      reasoningEffort?: string,
      providerRoute?: ProviderRoute,
      requiredSystemSkill?: ProductSystemSkillRequirement,
      asyncQuestionReply?: AsyncQuestionReply,
      agentMentions?: import('../../shared/agentMentions').AgentMentionSnapshot[],
      primaryContext?: import('../../shared/agentMentions').DesktopPrimaryContext,
      retryFailedMessageId?: string,
      suppliedClientRequestId?: string,
      onSubmitted?: () => void,
      sessionQuotes?:import('../../shared/sessionQuotes').SessionQuote[],
    ): Promise<boolean> => {
      const trimmed = text.trim();
      if (sidecarConfigDisposition === 'pending' && (!currentSessionIdRef.current || isPendingSessionId(currentSessionIdRef.current))) return false;
      if (!trimmed && (!images || images.length === 0) && !sessionQuotes?.length) return false;
      if (isRestoreActionBlocked(persistedRestoreLifecycleRef.current.phase, parkingPausesMutationsRef.current || needsParkReconcile.current))
        return false;
      const visibleQueueText = queueDisplayText(trimmed);

      // Detect skill/slash command: /command at start of message (for analytics)
      const skillMatch = trimmed.match(/^\/([a-zA-Z][a-zA-Z0-9_-]*)/);
      const skill = skillMatch ? skillMatch[1] : null;
      const hasImages = !!(images && images.length > 0);
      const sessionIdForSend = currentSessionIdRef.current ?? sessionId;
      const releaseSendTransition = sessionIdForSend
        ? claimSessionOpeningTransition(sessionIdForSend)
        : null;
      if (sessionIdForSend && !releaseSendTransition) return false;
      const isSessionBirthSend =
        !sessionIdForSend ||
        isPendingSessionId(sessionIdForSend) ||
        isNewSessionRef.current;
      const birthOrigin = isSessionBirthSend
        ? originFromDesktopSurface(
            peekPendingSessionBirth(
              tabId,
              isNewSessionRef.current
                ? birthContextForSurface('new_chat_button')
                : birthContextForSurface('launcher_input'),
            ).surface,
          )
        : undefined;

      // Reset new session flag BEFORE sending - allow message replay to show user's message
      isNewSessionRef.current = false;

      // A successfully claimed send starts a new turn. Clear both terminal
      // projections here rather than on message-complete, where an error event
      // can race the completion envelope and be hidden.
      setAgentError(null);
      setLastTerminalReason(null);
      setSystemNotice(null);

      // The optimistic row and its SSE replay share one local preview.
      const attachments = images?.map(img => ({
        id: img.id,
        name: imageAttachmentName(img),
        size: imageAttachmentSize(img),
        mimeType: imageAttachmentMimeType(img),
        previewUrl: img.preview,
        relativePath: img.relativePath,
        isImage: true,
      }));
      if (attachments?.length) pendingAttachmentsRef.current = attachments;

      // Prepare image data for backend. Path-backed attachments carry refs;
      // only legacy no-path File/paste fallback carries base64.
      const imageData = images?.map(imagePayloadForSend);
      // A launcher upload can predate Session creation. /chat/send uses the body
      // sessionId as the copy source only. postJson still routes to the live Session.
      const pendingOwner = createPendingSessionId(tabId);
      const hasPendingImages = imageData?.some(image =>
        image.kind === 'attachment_ref' && image.relativePath.startsWith(`${pendingOwner}/`),
      );

      // Optimistic queue: immediately show badge when AI is streaming.
      // We don't know the real queueId yet (backend assigns it), so use a local ID.
      // .then() will reconcile: replace opt- with real queueId, or clean up if already started.
      const clientRequestId = suppliedClientRequestId ?? crypto.randomUUID();
      const localQueueId =
        isStreamingRef.current || isSessionActiveRef.current || asyncQuestionReply
        ? `opt-${clientRequestId}`
        : null;
      if (localQueueId) {
        setQueuedMessages((prev) => [
          ...prev,
          {
            queueId: localQueueId,
            clientRequestId,
            text: visibleQueueText,
            asyncQuestionReply,
            sessionQuotes,
            agentMentions,
            primaryContext,
            images: images?.map(queuedImageInfo),
            timestamp: Date.now(),
            canCancel: false,
            canForceExecute: false,
          },
        ]);
      }
      // A local failure has no native history anchor. Its explicit resend is
      // an ordinary send; replace only that failed presentation after admission.
      if (retryFailedMessageId) {
        setPendingDesktopMessages(rows => rows.filter(row =>
          row.id !== retryFailedMessageId || row.deliveryStatus !== 'failed',
        ));
      }
      const pendingMessage: Message = {
        id: `pending-send-${clientRequestId}`, role: 'user', content: trimmed,
        timestamp: new Date(), metadata: { source: 'desktop', clientRequestId },
        desktopQuery: { visibleText: trimmed, sessionQuotes, primaryContext, agentMentions, requiredSystemSkill },
        asyncQuestionReply,
        attachments,
        deliveryStatus: 'sending',
      };
      const hasCanonicalRow = () => historyMessagesRef.current.some(row => row.role === 'user' && row.metadata?.clientRequestId === clientRequestId && (row.content !== '' || trimmed === ''));
      const retainFailedSend = (deliveryUnconfirmed = false) => {
        if (hasCanonicalRow()) return;
        setPendingDesktopMessages(rows => {
          if (rows.some(row => row.id !== pendingMessage.id &&
              row.metadata?.clientRequestId === clientRequestId)) return rows;
          const failed = { ...pendingMessage, deliveryStatus: 'failed' as const, deliveryUnconfirmed };
          return rows.some(row => row.id === pendingMessage.id)
            ? rows.map(row => row.id === pendingMessage.id ? failed : row)
            : [...rows, failed];
        });
      };
      if (!localQueueId) {
        setIsLoading(true);
        setPendingDesktopMessages(previous => [...previous, pendingMessage]);
      }
      onSubmitted?.();

      // Local ownership does not prove backend admission, dispatch or persistence.
      // Desktop is the ONLY caller that should trigger provider switches per-message.
      // When no providerEnv is given (subscription mode), send 'subscription' explicitly
      // so enqueueUserMessage knows this is an intentional switch, not "I don't know".
      // IM/Task callers omit the field entirely (undefined = "keep current provider").
      const sendPayload = {
        clientRequestId,
        text: trimmed,
        sessionQuotes,
        agentMentions,
        primaryContext,
        images: imageData,
        sessionId: hasPendingImages ? pendingOwner : sessionIdForSend,
        permissionMode: permissionMode ?? 'auto',
        // #264 — echo the global background-agent permission policy so the
        // builtin PermissionRequest hook applies it to run_in_background sub-agents.
        // Read via ref (not the closure-captured appConfig) so a Settings change
        // takes effect immediately in already-mounted tabs.
        backgroundAgentPermissionMode:
          appConfigRef.current?.backgroundAgentPermissionMode ?? 'inherit',
        model,
        reasoningEffort,
        providerRoute,
        requiredSystemSkill,
        asyncQuestionReply,
        ...(birthOrigin ? { birthOrigin } : {}),
        ...(providerRoute
          ? {}
          : { providerEnv: providerEnv ?? 'subscription' }),
      };

      // Reconnecting can replace a history snapshot without replacing this send.
      // Only a conversation change retires its outstanding receipts.
      queueReceiptsRef.current.set(clientRequestId, false);
      const ownsReceipt = () => isMountedRef.current && queueReceiptsRef.current.has(clientRequestId);
      const confirmedBySession = () => {
        if (hasCanonicalRow()) return true;
        if (!queueReceiptsRef.current.get(clientRequestId)) return false;
        // An exact queue event proves admission even if HTTP failed. A
        // started or cancelled item must not reappear as a failed retry.
        setPendingDesktopMessages(rows => rows.filter(row => row.id !== pendingMessage.id));
        if (pendingAttachmentsRef.current === attachments) pendingAttachmentsRef.current = null;
        if (!localQueueId) setIsLoading(isSessionActiveRef.current || isStreamingRef.current);
        return true;
      };
      const admission = postJson<{
        success: boolean;
        agentMentionsNeedReselect?: boolean;
        error?: string;
        queued?: boolean;
        queueId?: string;
        queueRevision?: number;
        isInFlight?: boolean;
        deliveryMode?: 'realtime' | 'turn';
        canCancel?: boolean;
        canForceExecute?: boolean;
      }>('/chat/send', sendPayload)
        .then((response) => {
          if (!ownsReceipt()) return false;
          if (response.success) {
            if (response.agentMentionsNeedReselect) setSystemNotice({ kind: 'agent-mention', level: 'warning', message: appText('tabProvider.agentMentionsNeedReselect') });
            trackTabEvent('message_send', {
              runtime: analyticsMetaRef.current.runtime,
              runtime_source: analyticsMetaRef.current.runtimeSource,
              mode: permissionMode ?? 'auto',
              model: model ?? 'default',
              skill,
              has_image: hasImages,
              has_file: false,
              is_cron: isCron ?? false,
            });

            if (response.queued && response.queueId) {
              setPendingDesktopMessages(rows => rows.filter(row =>
                row.deliveryStatus === 'failed' || row.metadata?.clientRequestId !== clientRequestId));
              pendingAttachmentsRef.current = null;
              const realQueueId = response.queueId;
              if (!response.isInFlight) {
                // The queue pill now owns this request. Recompute the
                // root Composer from root Session/streaming truth so a
                // real prior turn remains active while an idle queued
                // receipt cannot preserve an optimistic loading latch.
                setIsLoading(
                  isSessionActiveRef.current || isStreamingRef.current,
                );
              }
              const receivedEntry: QueuedMessageInfo = {
                queueId: realQueueId, clientRequestId, text: visibleQueueText,
                images: images?.map(queuedImageInfo), sessionQuotes, agentMentions, primaryContext,
                asyncQuestionReply, timestamp: Date.now(), isInFlight: !!response.isInFlight,
                deliveryMode: response.deliveryMode,
                canCancel: response.canCancel, canForceExecute: response.canForceExecute,
              };
              if (response.queueRevision !== undefined || queueReceiptsRef.current.get(clientRequestId)) {
                const fence = liveRevisionFenceRef.current;
                const coveredBySnapshot = response.queueRevision !== undefined &&
                  fence.sessionId === currentSessionIdRef.current &&
                  (fence.lastAppliedRevision ?? -1) >= response.queueRevision;
                const queueEventSeen = queueReceiptsRef.current.get(clientRequestId);
                setQueuedMessages(prev => {
                  const existing = prev.find(q => q.queueId === realQueueId);
                  if (existing) {
                    return receivedEntry.images?.length
                      ? prev.map(q => q === existing ? { ...q, images: receivedEntry.images } : q)
                      : prev;
                  }
                  const remaining = prev.filter(q => q.queueId !== localQueueId);
                  return coveredBySnapshot || queueEventSeen ? remaining : [...remaining, receivedEntry];
                });
              } else if (startedQueueIdsRef.current.has(realQueueId)) {
                // Already started (mid-turn injection) — clean up optimistic entry
                startedQueueIdsRef.current.delete(realQueueId);
                if (localQueueId) {
                  setQueuedMessages((prev) =>
                    prev.filter((q) => q.queueId !== localQueueId),
                  );
                }
              } else if (localQueueId) {
                // Replace optimistic entry with real queueId + isInFlight + enrich with image data
                setQueuedMessages((prev) =>
                  prev.map((q) =>
                    q.queueId === localQueueId
                      ? {
                          ...q,
                          queueId: realQueueId,
                          isInFlight: !!response.isInFlight,
                          deliveryMode: response.deliveryMode,
                          canCancel: response.canCancel,
                          canForceExecute: response.canForceExecute,
                          images: images?.map(queuedImageInfo),
                          sessionQuotes,
                          agentMentions,
                          primaryContext,
                        }
                      : q,
                  ),
                );
              } else {
                // Non-optimistic path (wasn't streaming when sent)
                setQueuedMessages((prev) => {
                  if (prev.some((q) => q.queueId === realQueueId)) {
                    // SSE already added it — enrich with image data if available
                    return prev.map((q) =>
                      q.queueId === realQueueId
                        ? {
                            ...q,
                            deliveryMode:
                              response.deliveryMode ?? q.deliveryMode,
                            canCancel: response.canCancel ?? q.canCancel,
                            canForceExecute:
                              response.canForceExecute ?? q.canForceExecute,
                            images: images?.length
                              ? images.map(queuedImageInfo)
                              : q.images,
                            sessionQuotes,
                            agentMentions,
                            primaryContext,
                          }
                        : q,
                    );
                  }
                  return [...prev, receivedEntry];
                });
              }
            } else if (localQueueId) {
              // Message wasn't queued (went through immediately) — remove optimistic entry
              setQueuedMessages((prev) =>
                prev.filter((q) => q.queueId !== localQueueId),
              );
            }
          } else {
            if (localQueueId) setQueuedMessages(rows => rows.filter(row => row.queueId !== localQueueId));
            if (confirmedBySession()) return true;
            retainFailedSend();
            console.error(`[TabProvider ${tabId}] Send rejected:`, response.error);
            setAgentError(response.error ?? appText('tabProvider.sendFailed'));
            pendingAttachmentsRef.current = null;
            if (!isSessionActiveRef.current && !isStreamingRef.current) {
              setIsLoading(false);
            }
          }
          return response.success;
        })
        .catch((error) => {
          if (!ownsReceipt()) return false;
          if (localQueueId) setQueuedMessages(rows => rows.filter(row => row.queueId !== localQueueId));
          if (confirmedBySession()) return true;
          const rejectedBoundary = error instanceof Error && error.message === NATIVE_RESUME_BOUNDARY_MESSAGE;
          retainFailedSend(!rejectedBoundary);
          console.error(`[TabProvider ${tabId}] Send message failed:`, error);
          const msg =
            error instanceof Error
              ? error.message
              : appText('tabProvider.networkError');
          setAgentError(rejectedBoundary ? msg : `${appText('tabProvider.sendUnconfirmed')} ${msg === 'Failed to fetch' ? appText('tabProvider.networkDisconnected') : msg}`);
          pendingAttachmentsRef.current = null;
          if (!isSessionActiveRef.current && !isStreamingRef.current) {
            setIsLoading(false);
          }
          return false;
        })
        .finally(() => {
          queueReceiptsRef.current.delete(clientRequestId);
          releaseSendTransition?.();
        });

      // A question reply keeps the composer/card retryable if admission fails.
      // Only the accepted user-message replay, never this HTTP receipt, answers it.
      return admission;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- postJson is stable
    [tabId, sessionId, sidecarConfigDisposition, claimSessionOpeningTransition, setPendingDesktopMessages],
  );

    // Stop receipt/transport timing never decides the turn outcome.
    const stopResponse = useCallback(async (): Promise<{ success: boolean; alreadyStopped: boolean }> => {
        if (isRestoreActionBlocked(persistedRestoreLifecycleRef.current.phase, parkingPausesMutationsRef.current || needsParkReconcile.current)) {
            return { success: false, alreadyStopped: false };
        }
        if (stopTimeoutRef.current) clearTimeout(stopTimeoutRef.current);
        stopTimeoutRef.current = null;
        const targetId = currentSessionIdRef.current;
        // An SSE disconnect can hide the cancellation of a direct send.
        // Only reconcile already-acknowledged rows that existed at this click.
        const acknowledged = new Set(pendingDesktopMessagesRef.current.filter(row => {
            const id = row.metadata?.clientRequestId;
            return row.deliveryStatus === 'sending' && id && !queueReceiptsRef.current.has(id);
        }));
        const previousState = sessionState;
        setSessionState('stopping');
        const refreshState = async () => {
            const observation = executionObservationRef.current;
            const restoreToken = liveRevisionFenceRef.current.restoreToken;
            const connection = sseRef.current?.getConnectionGeneration();
            const isCurrent = () => currentSessionIdRef.current === targetId
                && executionObservationRef.current === observation
                && liveRevisionFenceRef.current.restoreToken === restoreToken
                && sseRef.current?.getConnectionGeneration() === connection;
            try {
                const state = await apiGetJson<{
                    sessionId?: string; sessionState: SessionState; isBusy: boolean;
                    completionTerminal?: { status: 'complete' | 'stopped' | 'error' } | null;
                }>('/api/session-state');
                if (!isCurrent() || state.sessionId !== targetId) return;
                setSessionState(state.sessionState);
                isSessionActiveRef.current = state.isBusy;
                setIsLoading(state.isBusy);
                if (state.isBusy === false && state.sessionState === 'idle' && acknowledged.size) {
                    setPendingDesktopMessages(rows => rows.map(row => acknowledged.has(row)
                        ? { ...row, deliveryStatus: 'failed', deliveryUnconfirmed: true }
                        : row));
                }
                if (!state.isBusy && state.completionTerminal) {
                    const status = state.completionTerminal.status;
                    moveStreamingToHistory(status === 'complete' ? 'completed' : status === 'error' ? 'failed' : 'stopped');
                    clearRuntimePlanTodos();
                }
            } catch (error) {
                if (!isCurrent()) return;
                // Keep the last execution projection, allow an explicit stop
                // retry, and expose uncertainty rather than declaring idle.
                setSessionState(prev => prev === 'stopping' ? previousState : prev);
                setAgentError(error instanceof Error ? error.message : String(error));
            }
        };
        try {
            const response = await postJson<{ success: boolean; alreadyStopped?: boolean; error?: string }>('/chat/stop');
            if (currentSessionIdRef.current !== targetId) return { success: false, alreadyStopped: false };
            if (!response.success) throw new Error(response.error ?? 'Stop was not confirmed');
            if (response.alreadyStopped) {
                await refreshState();
            } else {
                stopTimeoutRef.current = setTimeout(() => {
                    stopTimeoutRef.current = null;
                    void refreshState();
                }, 5000);
            }
            return { success: true, alreadyStopped: response.alreadyStopped === true };
        } catch (error) {
            console.error(`[TabProvider ${tabId}] Stop not confirmed:`, error);
            await refreshState();
            if (currentSessionIdRef.current === targetId) setAgentError(error instanceof Error ? error.message : String(error));
            return { success: false, alreadyStopped: false };
        }
    }, [apiGetJson, postJson, tabId, sessionState, moveStreamingToHistory, clearRuntimePlanTodos, setAgentError, setPendingDesktopMessages]);

  // Read and project the current Tab's persisted Session. This internal
  // function accepts an explicit target only so fence-driven recovery can
  // retain its captured identity; the public context exposes current-Session
  // reload without a target argument.
  const restorePersistedSession = useCallback(
    async (
      targetSessionId: string,
      options?: {
        restoreToken?: number;
        mode?: PersistedRestoreMode;
        gapRecoveryAttempted?: boolean;
      },
    ): Promise<boolean> => {
      if (currentSessionIdRef.current !== targetSessionId) return false;
      if (persistedRestoreLifecycleRef.current.phase === 'failed') return false;
      const connectionGeneration =
        sseRef.current?.getConnectionGeneration() ?? 0;
      const currentRestore = persistedRestoreLifecycleRef.current;
      const restoreMode = options?.mode ?? currentRestore.mode;
      let restoreToken: number;

      if (options?.restoreToken !== undefined) {
        restoreToken = options.restoreToken;
      } else {
        const currentFence = liveRevisionFenceRef.current;
        const canReuseRestore =
          currentRestore.phase === 'restoring' &&
          currentRestore.sessionId === targetSessionId &&
          currentRestore.restoreToken === currentFence.restoreToken &&
          currentFence.sessionId === targetSessionId &&
          currentFence.connectionGeneration === connectionGeneration &&
          currentFence.restoring;
        if (canReuseRestore) {
          restoreToken = currentFence.restoreToken;
        } else {
          const nextFence = beginPersistedRestore(
            targetSessionId,
            connectionGeneration,
            restoreMode,
          );
          restoreToken = nextFence.restoreToken;
        }
      }

      discardOlderRequest();
      abortActiveRestoreRequest();
      const controller = new AbortController();
      const restoreRequest = {
        sessionId: targetSessionId,
        restoreToken,
        connectionGeneration,
        controller,
      };
      activeRestoreRequestRef.current = restoreRequest;
      const metadataBeforeRead = sessionMetaRef.current;

      const ownsCurrentRestore = (): boolean => {
        const fence = liveRevisionFenceRef.current;
        return (
          isMountedRef.current &&
          activeRestoreRequestRef.current === restoreRequest &&
          currentSessionIdRef.current === targetSessionId &&
          fence.sessionId === targetSessionId &&
          fence.restoreToken === restoreToken &&
          fence.connectionGeneration === connectionGeneration &&
          (sseRef.current?.getConnectionGeneration() ?? 0) ===
            connectionGeneration &&
          fence.restoring
        );
      };

      const failOwnedRestore = (message: string) => {
        if (!ownsCurrentRestore()) return;
        const fence = liveRevisionFenceRef.current;
        liveRevisionFenceRef.current = {
          ...fence,
          restoring: false,
          lastAppliedRevision: null,
          buffered: [],
        };
        publishPersistedRestoreLifecycle({
          phase: 'failed',
          mode: restoreMode,
          sessionId: targetSessionId,
          restoreToken,
          connectionGeneration,
          error: message,
        });
      };

      try {
        const retainedAnchor =
          restoreMode === 'live-recovery' &&
          transcriptSessionIdRef.current === targetSessionId
            ? historyMessagesRef.current[0]?.id
            : undefined;
        const fromQuery = retainedAnchor
          ? `&from=${encodeURIComponent(retainedAnchor)}`
          : '';
        console.log(
          `[TabProvider ${tabId}] Restoring persisted session: ${targetSessionId}`,
        );
        const historyTrace = `${tabId}-${restoreToken}`;
        perfMark('history_page_requested', { tabId, sessionId: targetSessionId, requestId: historyTrace });
        const response = await apiGetJson<{
          success: boolean;
          session?: SessionMetadata & {
            transcriptSaveStatus?: TranscriptSaveStatus;
            transcriptRecovery?: 'incomplete' | 'unavailable';
            snapshotRevision?: number;
            liveSessionState?: SessionState;
            liveStreamingMessage?: WireSessionMessage | null;
            queuedMessages?: QueueSnapshotItem[];
            pendingInteractiveRequests?: Array<{ type: string; data: unknown }>;
            messages: WireSessionMessage[];
            totalCount?: number;
            hasMoreBefore?: boolean;
          };
        }>(
          `/sessions/${encodeURIComponent(targetSessionId)}?limit=${INITIAL_PAGE_SIZE}${fromQuery}&historyTrace=${encodeURIComponent(historyTrace)}`,
          { signal: controller.signal, historyTrace },
        );

        if (!ownsCurrentRestore()) return false;
        if (!response.success || !response.session) {
          failOwnedRestore(String(i18n.t('chat:shell.boot.restoreFailed')));
          return false;
        }

        const restoreCompletion = completeLiveRevisionRestore(
          liveRevisionFenceRef.current,
          restoreToken,
          response.session.snapshotRevision ?? 0,
        );
        if (restoreCompletion.stale) return false;
        if (restoreCompletion.needsResync) {
          if (options?.gapRecoveryAttempted) {
            failOwnedRestore(String(i18n.t('chat:shell.boot.restoreFailed')));
            return false;
          }
          liveRevisionFenceRef.current = restoreCompletion.fence;
          publishPersistedRestoreLifecycle({
            phase: 'restoring',
            mode: restoreMode,
            sessionId: targetSessionId,
            restoreToken: restoreCompletion.fence.restoreToken,
            connectionGeneration: restoreCompletion.fence.connectionGeneration,
            error: null,
          });
          requestLiveRestoreRef.current(
            targetSessionId,
            restoreCompletion.fence.restoreToken,
            restoreMode,
            true,
          );
          return false;
        }

        transcriptSessionIdRef.current =
          response.session.transcriptFormat === 2 ? targetSessionId : null;
        pendingTranscriptToolEventsRef.current = [];
        if (transcriptToolRafRef.current !== null)
          cancelAnimationFrame(transcriptToolRafRef.current);
        transcriptToolRafRef.current = null;
        pendingTextTargetRef.current = null;
        const loadedMessages = response.session.messages.map(
          wireSessionMessageToMessage,
        );
        consumeTranscriptSaveStatus(response.session.transcriptSaveStatus);
        const isLiveRecovery = restoreMode === 'live-recovery';
        const liveStreamingMessage = wireAssistantToStreamingMessage(
          response.session.liveStreamingMessage,
        );

        let projectedMessages = loadedMessages;
        if (isLiveRecovery && response.session.transcriptFormat === 2) {
          // V2 can update any old block. The snapshot covers the entire
          // retained range, so no unverified prefix survives a SSE gap.
          const previousFirst = historyMessagesRef.current[0]?.id;
          if (previousFirst !== loadedMessages[0]?.id)
            setFirstItemIndex(PAGINATION_START_INDEX);
          const hasMoreBefore = response.session.hasMoreBefore ?? false;
          setHasMoreBefore(hasMoreBefore);
          hasMoreBeforeRef.current = hasMoreBefore;
          discardOlderRequest();
        } else if (isLiveRecovery) {
          const reconciled = reconcileLiveRecoveryHistory(
            historyMessagesRef.current,
            loadedMessages,
          );
          projectedMessages = reconciled.messages;
          if (!reconciled.hasOverlap) {
            setFirstItemIndex(PAGINATION_START_INDEX);
            const hasMoreBefore = response.session.hasMoreBefore ?? false;
            setHasMoreBefore(hasMoreBefore);
            hasMoreBeforeRef.current = hasMoreBefore;
            discardOlderRequest();
          }
        } else {
          setAgentPlanTodos(null);
          isNewSessionRef.current = false;
          resetBirthPendingRef.current = false;
          resetBirthSessionIdRef.current = null;
          clearSessionActive();
          setFirstItemIndex(PAGINATION_START_INDEX);
          const hasMoreBefore = response.session.hasMoreBefore ?? false;
          setHasMoreBefore(hasMoreBefore);
          hasMoreBeforeRef.current = hasMoreBefore;
          discardOlderRequest();
        }

        seenIdsRef.current.clear();
        for (const message of projectedMessages) {
          seenIdsRef.current.add(message.id);
        }
        historyMessagesRef.current = projectedMessages;
        setHistoryMessages(projectedMessages);

        pendingTextRef.current = '';
        if (revealRafRef.current != null) {
          cancelAnimationFrame(revealRafRef.current);
          revealRafRef.current = null;
        }
        revealAccRef.current = 0;
        revealLastRef.current = 0;

        const liveSessionState = response.session.liveSessionState ?? 'idle';
        const isLiveActive =
          classifySessionActivity(liveSessionState) === 'active';
        isSessionActiveRef.current = isLiveActive;
        if (liveStreamingMessage && isLiveActive) {
          isStreamingRef.current = true;
          adoptedStreamRef.current = true;
          streamingMessageRef.current = liveStreamingMessage;
          setStreamingMessage(liveStreamingMessage);
        } else {
          isStreamingRef.current = false;
          adoptedStreamRef.current = false;
          streamingMessageRef.current = null;
          setStreamingMessage(null);
          if (isLiveRecovery) clearRuntimePlanTodos();
        }

        const loadedRuntime = response.session.runtime || 'builtin';
        setSessionRuntime(loadedRuntime);
        setSessionRuntimeSource(
          runtimeSourceForRuntimeType(
            normalizeRuntime(loadedRuntime),
            response.session.runtimeSource,
          ) ?? null,
        );
        setSessionRuntimeSessionId(targetSessionId);

        const { messages: _metaMessages, ...metaOnly } =
          response.session as SessionMetadata & { messages?: unknown };
        void _metaMessages;
        setSessionMeta(current => metadataAfterRead(current, metadataBeforeRead, metaOnly));
        firstUserTitleProjectionRef.current =
          response.session.titleSource === 'user' ||
          (response.session.title && response.session.title !== 'New Chat') ||
          projectedMessages.some(
            (message) =>
              message.role === 'user' &&
              typeof message.content === 'string' &&
              Boolean(deriveSessionTitle(message.content, 40)),
          )
            ? 'established'
            : null;
        const restoredTitle = getSessionDisplayText(response.session);
        currentSessionTitleRef.current = restoredTitle;
        onTitleChangeRef.current?.(restoredTitle);

        if (!isLiveRecovery) {
          const persistedUsage = response.session.lastContextUsage ?? null;
          const seedDecision = decidePersistedContextUsageSeed({
            snapshotSource: persistedUsage?.source,
            seedRuntime: loadedRuntime,
            targetSessionId,
            liveSessionId: liveContextUsageSessionIdRef.current,
          });
          if (seedDecision === 'seed') {
            setContextUsage(persistedUsage);
          } else if (seedDecision === 'clear') {
            liveContextUsageSessionIdRef.current = null;
            setContextUsage(null);
          }
          setSdkSlashCommands([]);
          setSystemStatus(null);
          setSystemNotice(null);
          setAgentError(null);
          setLastTerminalReason(null);
          setRuntimeDiagnostics(null);
          currentSessionIdRef.current = targetSessionId;
          setCurrentSessionId(targetSessionId);
        }

        setIsLoading(isLiveActive);
        const queueSnapshot = response.session.queuedMessages ?? [];
        setQueuedMessages(prev => restoreQueueSnapshot(prev, queueSnapshot));
        setSessionState(liveSessionState);

        clearInteractiveState();
        for (const pending of response.session.pendingInteractiveRequests ??
          []) {
          applySseEvent(pending.type, pending.data);
        }

        liveRevisionFenceRef.current = restoreCompletion.fence;
        publishPersistedRestoreLifecycle({
          phase: 'ready',
          transcriptRecovery: response.session.transcriptRecovery,
          mode: restoreMode,
          sessionId: targetSessionId,
          restoreToken,
          connectionGeneration,
          error: null,
        });
        for (const event of restoreCompletion.replay) {
          applySseEvent(event.eventName, event.data);
        }
        if (connectionGeneration > 0 && attachedSseSessionIdRef.current === targetSessionId &&
            sseRef.current?.getConnectionGeneration() === connectionGeneration) {
          releasePredecessors(targetSessionId);
        }

        console.log(
          `[TabProvider ${tabId}] Restored ${loadedMessages.length} persisted messages at revision ${response.session.snapshotRevision ?? 0}`,
        );
        return true;
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
          return false;
        }
        const message =
          (error instanceof Error ? error.message : String(error)).trim() ||
          String(i18n.t('chat:shell.boot.restoreFailed'));
        failOwnedRestore(message);
        console.error(
          `[TabProvider ${tabId}] Persisted session restore failed:`,
          error,
        );
        return false;
      } finally {
        if (activeRestoreRequestRef.current === restoreRequest) {
          activeRestoreRequestRef.current = null;
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- apiGetJson is stable
    [
      tabId,
      releasePredecessors,
      clearInteractiveState,
      applySseEvent,
      clearSessionActive,
      clearRuntimePlanTodos,
      abortActiveRestoreRequest,
      beginPersistedRestore,
      publishPersistedRestoreLifecycle,
      consumeTranscriptSaveStatus,
    ],
  );
  // The initial HTTP page can arrive before the SSE transport. Only V2
  // needs a live connection to reconcile changes while paging.
  const canLoadHistoryPage = useCallback(() => {
    const sid = currentSessionIdRef.current;
    return !!sid && !liveRevisionFenceRef.current.restoring &&
      (transcriptSessionIdRef.current !== sid || connectedRef.current);
  }, []);

  // Fetch the page of messages immediately older than the one currently at
  // the top of the history. Called by MessageList when Virtuoso's
  // viewport approaches or reaches the top. Safe to call repeatedly — the current request
  // coalesces concurrent triggers, and hasMoreBefore short-circuits once
  // the earliest message on disk is loaded.
  const loadOlderMessages = useCallback(
    async (options?: LoadOlderMessagesOptions): Promise<void> => {
      if (options?.action === 'cancel') {
        discardOlderRequest();
        return;
      }
      const sid = currentSessionIdRef.current;
      const oldest = historyMessagesRef.current[0];
      const target = options?.window;
      if (!sid || !oldest || (!target && !hasMoreBeforeRef.current) || !canLoadHistoryPage()) return;
      const speculative = options?.action === 'prefetch';
      const v2 = transcriptSessionIdRef.current === sid;
      if (speculative && !v2) return;
      const token = liveRevisionFenceRef.current.restoreToken;
      const generation = sseRef.current?.getConnectionGeneration() ?? 0;
      let request = olderRequest.current;
      if (request?.window && !target) return;
      if (request && (target || request.before !== oldest.id || request.sessionId !== sid ||
          request.token !== token || request.generation !== generation)) {
        discardOlderRequest();
        request = null;
      }
      if (request && speculative) return;
      if (!request) {
        const controller = new AbortController();
        const page = v2 ? new TranscriptPage(sid, token, generation) : null;
        const cursor = target?.cursor ?? 'before';
        request = { before: oldest.id, window: !!target, sessionId: sid, token, generation, controller, page, adopting: false,
          response: apiGetJson(`/sessions/${encodeURIComponent(sid)}?limit=${OLDER_PAGE_SIZE}&${cursor}=${encodeURIComponent(target?.id ?? oldest.id)}`,
            { signal: controller.signal }) };
        olderRequest.current = request;
      }
      const current = () => (!v2 || connectedRef.current) && olderRequest.current === request && currentSessionIdRef.current === sid &&
        historyMessagesRef.current[0]?.id === oldest.id && liveRevisionFenceRef.current.restoreToken === token &&
        !liveRevisionFenceRef.current.restoring && (sseRef.current?.getConnectionGeneration() ?? 0) === generation;
      if (speculative) {
        try {
          if (!(await request.response).success && !request.adopting && current()) discardOlderRequest();
        } catch {
          if (!request.adopting && current()) discardOlderRequest();
        }
        return;
      }
      if (request.adopting) return;
      request.adopting = true;
      setOlderPageFailed(false);
      try {
        const { page } = request;
        const resp = await request.response;
        if (!current()) return;
        if (!resp.success || !resp.session) throw new Error('Older page unavailable');
        const snapshotRows = resp.session.messages.map(
          wireSessionMessageToMessage,
        );
        const adopt = (older: Message[]) => {
          if (!current()) return;
          // A non-contiguous navigation page belongs only to the reader.
          // Never splice a gap into the live transcript or alter its cursor.
          if (target) {
            target.accept({
              sessionId: sid, rows: older,
              hasMoreBefore: !!resp.session?.hasMoreBefore,
              hasMoreAfter: target.cursor === 'before' || !!resp.session?.hasMoreAfter,
            });
            return;
          }
          if (older.length === 0 && resp.session?.hasMoreBefore) {
            // Every row in the candidate was removed during replay. Its cursor
            // cannot advance. A user retry obtains the new authoritative page.
            setOlderPageFailed(true);
            return;
          }

          const knownBeforeCommit = new Set(
            historyMessagesRef.current.map((m) => m.id),
          );
          const freshBeforeCommit = older.filter(
            (m) => !knownBeforeCommit.has(m.id),
          );
          if (freshBeforeCommit.length === 0) {
            const nextHasMore = resp.session?.hasMoreBefore ?? false;
            setHasMoreBefore(nextHasMore);
            hasMoreBeforeRef.current = nextHasMore;
            return;
          }
          options?.beforePrepend?.(
            countVisibleChatTimelineRows(freshBeforeCommit),
          );

          // Prepend raw history in a single React commit, but decrement
          // firstItemIndex only by rows that enter Virtuoso. Hidden persisted
          // task notifications do not occupy the visual index space.
          setHistoryMessages((prev) => {
            const known = new Set(prev.map((m) => m.id));
            const fresh = older.filter((m) => !known.has(m.id));
            if (fresh.length === 0) return prev;
            for (const m of fresh) seenIdsRef.current.add(m.id);
            setFirstItemIndex((idx) =>
              shiftFirstItemIndexForVisiblePrepend(idx, fresh),
            );
            return [...fresh, ...prev];
          });
          const nextHasMore = resp.session?.hasMoreBefore ?? false;
          setHasMoreBefore(nextHasMore);
          hasMoreBeforeRef.current = nextHasMore;
        };
        if (page) {
          const rows = await page.complete(snapshotRows, resp.session.snapshotRevision ?? 0, async ref => {
            const baseUrl = await getDataPlaneBaseUrl(tabId, sid);
            return fetchJsonLargeValueRef(baseUrl, ref);
          }, adopt);
          if (!rows && current() && !target) setOlderPageFailed(true);
        } else {
          adopt(snapshotRows);
        }
      } catch (err) {
        if (current() && !target) {
          setOlderPageFailed(true);
          console.warn(`[TabProvider ${tabId}] loadOlderMessages failed:`, err);
        }
      } finally {
        if (olderRequest.current === request) {
          olderRequest.current = null;
        }
      }
    }, [apiGetJson, canLoadHistoryPage, discardOlderRequest, setHistoryMessages, tabId],
  );

  // Auto-refresh session when a cron task completes and writes data to the session
  // we're currently viewing. This handles the case where a Tab opens a cron session
  // during/after execution on a different Sidecar — the Tab won't get SSE streaming,
  // so we reload from disk when cron:execution-complete fires.
  const restorePersistedSessionRef = useRef(restorePersistedSession);
  restorePersistedSessionRef.current = restorePersistedSession;
  requestLiveRestoreRef.current = (
    targetSessionId,
    restoreToken,
    requestedMode,
    gapRecoveryAttempted,
  ) => {
    const fence = liveRevisionFenceRef.current;
    if (
      currentSessionIdRef.current !== targetSessionId ||
      fence.sessionId !== targetSessionId ||
      fence.restoreToken !== restoreToken ||
      !fence.restoring
    ) {
      return;
    }
    const currentRestore = persistedRestoreLifecycleRef.current;
    const mode: PersistedRestoreMode =
      requestedMode ??
      (currentRestore.phase === 'ready' &&
      currentRestore.sessionId === targetSessionId
        ? 'live-recovery'
        : currentRestore.mode);
    publishPersistedRestoreLifecycle({
      phase: 'restoring',
      mode,
      sessionId: targetSessionId,
      restoreToken,
      connectionGeneration: fence.connectionGeneration,
      error: null,
    });
    void restorePersistedSessionRef.current(targetSessionId, {
      restoreToken,
      mode,
      gapRecoveryAttempted,
    });
  };

  useEffect(() => {
    if (!isTauri()) return;
    const ac = new AbortController();
    void listenWithCleanup<{
      taskId: string;
      success: boolean;
      executionCount: number;
      internalSessionId?: string;
    }>(
      'cron:execution-complete',
      async (event) => {
        if (pausedRef.current) return;
        const { internalSessionId } = event.payload;
        const currentSid = currentSessionIdRef.current;
        if (
          !internalSessionId ||
          !currentSid ||
          internalSessionId !== currentSid
        )
          return;
        if (persistedRestoreLifecycleRef.current.phase === 'failed') return;

        // Don't disturb an in-flight turn. If the user is still streaming
        // or actively loading this session, let the normal SSE path
        // deliver new messages — appending mid-turn would compete with
        // the streaming message's final move-to-history step.
        if (isStreamingRef.current || isPersistedRestoreInFlight()) {
          return;
        }

        // Task completion invalidates persisted history. The restore owner
        // fences late snapshots against Session replacement and rewind.
        void restorePersistedSessionRef.current(internalSessionId, {
          mode: 'live-recovery',
        });
      },
      ac.signal,
    );
    return () => ac.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- apiGetJson is stable via useMemo
  }, [tabId]);

  // Track the previous prop identity so pending/reset births stay on their
  // SSE-native path while persisted targets enter the REST restore lifecycle.
  const prevSessionIdRef = useRef<string | null | undefined>(null);

  // If SSE attachment never completes, persisted history can still load from
  // the target Sidecar over HTTP. This is an existing degraded transport path,
  // not an additional startup delay: the normal path starts as soon as SSE is ready.
  const sseAttachFallbackRef = useRef<{
    timer: ReturnType<typeof setTimeout>;
    sessionId: string;
  } | null>(null);
  const SSE_ATTACH_FALLBACK_MS = 8000;
  const clearSseAttachFallback = useCallback(() => {
    if (sseAttachFallbackRef.current) {
      clearTimeout(sseAttachFallbackRef.current.timer);
      sseAttachFallbackRef.current = null;
    }
  }, []);
  const armSseAttachFallback = useCallback(
    (target: string) => {
      if (sseAttachFallbackRef.current?.sessionId === target) return;
      clearSseAttachFallback();
      const timer = setTimeout(() => {
        sseAttachFallbackRef.current = null;
        const restore = persistedRestoreLifecycleRef.current;
        const request = activeRestoreRequestRef.current;
        const alreadySettled =
          restore.sessionId === target && restore.phase !== 'restoring';
        if (
          !shouldDegradedLoad({
            mounted: isMountedRef.current,
            currentSessionId: currentSessionIdRef.current,
            target,
            connectedSseSessionId: attachedSseSessionIdRef.current,
            alreadyLoaded: alreadySettled || request?.sessionId === target,
            prevSessionId: prevSessionIdRef.current,
            sessionActiveOrStreaming:
              isSessionActiveRef.current || isStreamingRef.current,
            allowWhileActive: true,
          })
        )
          return;
        console.warn(
          `[TabProvider ${tabId}] SSE attach timed out for ${target} after ${SSE_ATTACH_FALLBACK_MS}ms — restoring persisted history over HTTP`,
        );
        void restorePersistedSessionRef.current(target, { mode: 'initial' });
      }, SSE_ATTACH_FALLBACK_MS);
      sseAttachFallbackRef.current = { timer, sessionId: target };
    },
    [tabId, clearSseAttachFallback],
  );
  useEffect(() => clearSseAttachFallback, [clearSseAttachFallback]);

  useEffect(() => {
    if (sseTransportPaused) {
      clearSseAttachFallback();
      return;
    }
    const prevSessionId = prevSessionIdRef.current;
    const isPendingSession = isPendingSessionId(sessionId);
    const wasPendingSession = isPendingSessionId(prevSessionId);
    const sessionChanged = prevSessionId !== sessionId;

    if (
      sessionChanged &&
      resetBirthSessionIdRef.current &&
      resetBirthSessionIdRef.current !== sessionId
    ) {
      isNewSessionRef.current = false;
      resetBirthPendingRef.current = false;
      resetBirthSessionIdRef.current = null;
    }

    const resetSessionBirth = isResetSessionBirth({
      resetBirthSessionId: resetBirthSessionIdRef.current,
      sessionId,
    });
    prevSessionIdRef.current = sessionId;
    clearSseAttachFallback();

    if (!sessionId || isPendingSession) return;

    // Pending materialization and reset/migration birth already own their
    // live projection through SSE; persisted history restoration must not
    // compete with that path.
    const published = prevSessionId && publishedHandoffsRef.current.get(prevSessionId)?.target === sessionId;
    if ((wasPendingSession && !published) || resetSessionBirth) {
      console.log(
        `[TabProvider ${tabId}] Session ${sessionId} is an SSE-native birth; skipping persisted restore`,
      );
      return;
    }

    const restore = persistedRestoreLifecycleRef.current;
    if (
      restore.sessionId === sessionId &&
      (restore.phase === 'inactive' ||
        restore.phase === 'ready' ||
        restore.phase === 'failed')
    ) {
      return;
    }
    if (activeRestoreRequestRef.current?.sessionId === sessionId) return;

    if (!isConnected || attachedSseSessionIdRef.current !== sessionId) {
      armSseAttachFallback(sessionId);
      return;
    }

    if (isNewSessionRef.current) {
      isNewSessionRef.current = false;
      resetBirthPendingRef.current = false;
      resetBirthSessionIdRef.current = null;
    }

    void restorePersistedSession(sessionId, { mode: 'initial' });
  }, [
    sessionId,
    isConnected,
    tabId,
    restorePersistedSession,
    armSseAttachFallback,
    clearSseAttachFallback,
    sseTransportPaused,
  ]);

  useEffect(() => {
    if (!wakingOwnerReady || !isConnected || needsParkReconcile.current
      || !sessionId || persistedRestoreLifecycle.sessionId !== sessionId) return;
    if (persistedRestoreLifecycle.phase === 'ready' || persistedRestoreLifecycle.phase === 'failed') {
      onTabWakeSettled?.(tabId, sessionId, persistedRestoreLifecycle.phase === 'ready');
    }
  }, [wakingOwnerReady, isConnected, sessionId, persistedRestoreLifecycle, tabId, onTabWakeSettled]);

  const retryCurrentSessionRestore = useCallback(
    async (targetMessageId?: string): Promise<CurrentSessionRestoreResult> => {
      if (parkingPausesMutationsRef.current || needsParkReconcile.current) {
        return { restored: false, targetMessagePresent: null };
      }
      const targetSessionId = currentSessionIdRef.current;
      if (!targetSessionId || isPendingSessionId(targetSessionId)) {
        return { restored: false, targetMessagePresent: null };
      }
      const restore = persistedRestoreLifecycleRef.current;
      const mode = resolvePersistedRestoreMode({
        phase: restore.phase,
        mode: restore.mode,
        hasProjectedHistory: historyMessagesRef.current.length > 0,
        isActiveSessionLiveProjected:
          restore.phase === 'inactive' && restore.sessionId === targetSessionId,
      });
      const fence = beginPersistedRestore(
        targetSessionId,
        sseRef.current?.getConnectionGeneration() ?? 0,
        mode,
      );
      const restored = await restorePersistedSession(targetSessionId, {
        restoreToken: fence.restoreToken,
        mode,
      });
      if (!restored || !targetMessageId) {
        return { restored, targetMessagePresent: null };
      }
      if (
        historyMessagesRef.current.some(
          (message) => message.id === targetMessageId,
        )
      ) {
        return { restored: true, targetMessagePresent: true };
      }

      let before = historyMessagesRef.current[0]?.id;
      let hasOlder = hasMoreBeforeRef.current;
      try {
        while (hasOlder && before) {
          const response = await apiGetJson<{
            success: boolean;
            session?: {
              messages: WireSessionMessage[];
              hasMoreBefore?: boolean;
            };
          }>(
            `/sessions/${encodeURIComponent(targetSessionId)}?limit=${OLDER_PAGE_SIZE}&before=${encodeURIComponent(before)}`,
          );
          if (
            currentSessionIdRef.current !== targetSessionId ||
            !response.success ||
            !response.session
          ) {
            return { restored: true, targetMessagePresent: null };
          }
          if (
            response.session.messages.some(
              (message) => message.id === targetMessageId,
            )
          ) {
            return { restored: true, targetMessagePresent: true };
          }
          hasOlder = response.session.hasMoreBefore ?? false;
          before = response.session.messages[0]?.id;
        }
      } catch {
        return { restored: true, targetMessagePresent: null };
      }
      return {
        restored: true,
        targetMessagePresent: hasOlder ? null : false,
      };
    },
    [apiGetJson, beginPersistedRestore, restorePersistedSession],
  );

  // Cancel a queued message — returns the original text (for restoring to input)
  const cancelQueuedMessage = useCallback(
    async (queueId: string): Promise<string | null> => {
      if (isRestoreActionBlocked(persistedRestoreLifecycleRef.current.phase, parkingPausesMutationsRef.current || needsParkReconcile.current))
        return null;
      try {
        const response = await postJson<{
          success: boolean;
          stale?: boolean;
          cancelledText?: string;
        }>('/chat/queue/cancel', { queueId });
        if (response.success) {
          setQueuedMessages((prev) =>
            prev.filter((q) => q.queueId !== queueId),
          );
          setIsLoading(isSessionActiveRef.current || isStreamingRef.current);
          return response.cancelledText ?? null;
        }
        if (response.stale) {
          // The queue owner no longer has this ID (usually because a
          // terminal SSE event was lost or rejected during a session
          // transition). Reconcile the local replica; restoring text
          // here could duplicate an already-executed request.
          setQueuedMessages((prev) =>
            prev.filter((q) => q.queueId !== queueId),
          );
          setIsLoading(isSessionActiveRef.current || isStreamingRef.current);
        }
        return null;
      } catch (error) {
        console.error(
          `[TabProvider ${tabId}] Cancel queue item failed:`,
          error,
        );
        return null;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- postJson is stable
    [tabId],
  );

  // Force-execute a queued message (interrupt current + run immediately)
  // Does NOT optimistically remove from queue — queue:started SSE is the single source of truth
  const forceExecuteQueuedMessage = useCallback(
    async (queueId: string): Promise<boolean> => {
      if (isRestoreActionBlocked(persistedRestoreLifecycleRef.current.phase, parkingPausesMutationsRef.current || needsParkReconcile.current))
        return false;
      const sid = currentSessionIdRef.current ?? sessionId;
      const releaseSendTransition = sid
        ? claimSessionOpeningTransition(sid)
        : null;
      if (sid && !releaseSendTransition) return false;
      try {
        const response = await postJson<{ success: boolean; stale?: boolean }>(
          '/chat/queue/force',
          { queueId },
        );
        if (response.stale) {
          // A not-found authority response is terminal for this local
          // queue replica. Never retry as a new send: that risks running
          // a request twice if it was already consumed.
          setQueuedMessages((prev) =>
            prev.filter((q) => q.queueId !== queueId),
          );
        }
        return response.success;
      } catch (error) {
        console.error(
          `[TabProvider ${tabId}] Force execute queue item failed:`,
          error,
        );
        return false;
      } finally {
        releaseSendTransition?.();
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- postJson is stable
    [tabId, sessionId, claimSessionOpeningTransition],
  );

  // Respond to permission request
  const respondPermission = useCallback(
    async (
      decision: 'deny' | 'allow_once' | 'always_allow',
      requestIdOverride?: string,
      optionId?: string,
    ) => {
      if (isRestoreActionBlocked(persistedRestoreLifecycleRef.current.phase, parkingPausesMutationsRef.current || needsParkReconcile.current)) {
        throw new Error(
          'Permission response is unavailable while Session restore is unresolved',
        );
      }
      const permission = requestIdOverride
        ? pendingPermissions.find(
            (item) => item.requestId === requestIdOverride,
          )
        : pendingPermission;
      if (!permission)
        throw new Error('Permission request is no longer pending');

      const requestId = permission.requestId;
      const toolName = permission.toolName;
      const loggedTool = analyticsMetaRef.current.runtime === 'antigravity'
        ? antigravityToolTelemetryName(toolName)
        : toolName;
      console.log(`[TabProvider] Permission response: ${decision} for ${loggedTool}`);

      const permissionAnalytics = {
        session_id: currentSessionIdRef.current ?? null,
        runtime: analyticsMetaRef.current.runtime,
        runtime_source: analyticsMetaRef.current.runtimeSource,
        tool: toolName,
      };

      // Send response to backend
      try {
        const response = await postJson<{ success?: boolean; error?: string }>(
          '/api/permission/respond',
          { requestId, decision, ...(optionId === undefined ? {} : { optionId }) },
        );
        if (response.success !== true) {
          throw new Error(
            response.error || 'Permission response was not accepted by backend',
          );
        }
        trackTabEvent(decision === 'deny' ? 'permission_deny' : 'permission_grant', {
          ...permissionAnalytics,
          ...(decision === 'deny' ? {} : { type: decision }),
        });
        setPendingPermissions((prev) =>
          removePermissionRequest(prev, requestId),
        );
      } catch (error) {
        console.error(
          '[TabProvider] Failed to send permission response:',
          error,
        );
        throw error;
      }
    },
    [pendingPermission, pendingPermissions, postJson, trackTabEvent],
  );

  // Respond to AskUserQuestion request
  const respondAskUserQuestion = useCallback(
    async (requestId: string, answers: AskUserQuestionAnswers | null) => {
      if (isRestoreActionBlocked(persistedRestoreLifecycleRef.current.phase, parkingPausesMutationsRef.current || needsParkReconcile.current)) {
        throw new Error(
          'Question response is unavailable while Session restore is unresolved',
        );
      }
      if (pendingAskUserQuestion?.requestId !== requestId)
        throw new Error('Question request is no longer pending');
      console.log(
        `[TabProvider] AskUserQuestion response: ${answers ? 'submitted' : 'cancelled'}`,
      );

      try {
        const response = await postJson<{ success?: boolean; error?: string }>(
          '/api/ask-user-question/respond',
          { requestId, answers },
        );
        if (response.success !== true) {
          throw new Error(
            response.error || 'Question response was not accepted by backend',
          );
        }
        setPendingAskUserQuestion((prev) =>
          prev?.requestId === requestId ? null : prev,
        );
      } catch (error) {
        console.error(
          '[TabProvider] Failed to send AskUserQuestion response:',
          error,
        );
        throw error;
      }
    },
    [pendingAskUserQuestion, postJson],
  );

  // Respond to ExitPlanMode request (keep card visible with resolved status).
  // `feedback` (issue #182): user's 「修改意见」 — only meaningful on reject.
  //
  // Returns `true` on success and `false` on failure (network error or
  // `{success:false}` body). We do an optimistic state flip before the POST
  // for UI responsiveness, then roll back on failure so the user can retry
  // their feedback — review-by-codex caught that without the rollback the
  // card would lock into "已拒绝" while the SDK's pendingExitPlanMode entry
  // hung waiting for a response that never arrives.
  const respondExitPlanMode = useCallback(
    async (approved: boolean, feedback?: string): Promise<boolean> => {
      if (isRestoreActionBlocked(persistedRestoreLifecycleRef.current.phase, parkingPausesMutationsRef.current || needsParkReconcile.current))
        return false;
      if (!pendingExitPlanMode) return false;
      const snapshot = pendingExitPlanMode;
      const requestId = pendingExitPlanMode.requestId;
      setPendingExitPlanMode((prev) =>
        prev ? { ...prev, resolved: approved ? 'approved' : 'rejected' } : null,
      );
      try {
        const res = await postJson<{ success?: boolean }>(
          '/api/exit-plan-mode/respond',
          { requestId, approved, feedback },
        );
        if (res && res.success === false) {
          console.error(
            '[TabProvider] ExitPlanMode response rejected by backend',
          );
          setPendingExitPlanMode((prev) =>
            prev && prev.requestId === requestId ? { ...snapshot } : prev,
          );
          return false;
        }
        return true;
      } catch (error) {
        console.error(
          '[TabProvider] Failed to send ExitPlanMode response:',
          error,
        );
        setPendingExitPlanMode((prev) =>
          prev && prev.requestId === requestId ? { ...snapshot } : prev,
        );
        return false;
      }
    },
    [pendingExitPlanMode, postJson],
  );

  // Context value - use currentSessionId (which tracks the actually loaded session)
  const contextValue: TabContextValue = useMemo(
    () => ({
      tabId,
      agentDir,
      sessionId: currentSessionId,
      messages,
      historyMessages: displayedHistoryMessages,
      streamingMessage,
      firstItemIndex,
      historyTrace,
      olderPageFailed,
      hasMoreBefore,
      isLoading,
      getQueryElapsedSeconds,
      isSessionLoading,
      sessionRestoreError,
      transcriptRecovery: persistedRestoreLifecycle.sessionId === currentSessionId
        ? persistedRestoreLifecycle.transcriptRecovery : undefined,
      sessionRestoreMode,
      transportPaused,
      parkingOwned,
      wakeFailed,
      sessionState,
      sessionRuntime,
      sessionRuntimeSource,
      sessionRuntimeSessionId,
      sessionMeta,
      systemInitInfo,
      mcpEffectiveSnapshot,
      sdkSlashCommands,
      runtimeDiagnostics,
      agentError,
      agentErrorUserMessageId,
      systemStatus,
      systemNotice,
      contextUsage,
      agentPlanTodos,
      lastTerminalReason,
      pendingPermission,
      pendingAskUserQuestion,
      pendingExitPlanMode,
      pendingEnterPlanMode,
      toolCompleteCount,
      queuedMessages,
      isConnected,
      setMessages,
      setIsLoading,
      setSessionState,
      setSystemInitInfo,
      setAgentError,
      setLastTerminalReason,
      setSystemNotice,
      setSessionMeta,
      sendMessage,
      stopResponse,
      retryCurrentSessionRestore,
      canLoadHistoryPage,
      loadOlderMessages,
      resetSession,
      adoptMigratedSession,
      // Tab-scoped API functions
      apiGet: apiGetJson,
      apiPost: postJson,
      apiPut: apiPutJson,
      apiDelete: apiDeleteJson,
      respondPermission,
      respondAskUserQuestion,
      respondExitPlanMode,
      cancelQueuedMessage,
      forceExecuteQueuedMessage,
    }),
    [
      tabId,
      agentDir,
      currentSessionId,
      messages,
      displayedHistoryMessages,
      streamingMessage,
      firstItemIndex,
      historyTrace,
      olderPageFailed,
      hasMoreBefore,
      isLoading,
      isSessionLoading,
      sessionRestoreError,
      persistedRestoreLifecycle.sessionId,
      persistedRestoreLifecycle.transcriptRecovery,
      sessionRestoreMode,
      transportPaused,
      parkingOwned,
      wakeFailed,
      sessionState,
      sessionRuntime,
      sessionRuntimeSource,
      sessionRuntimeSessionId,
      sessionMeta,
      systemInitInfo,
      mcpEffectiveSnapshot,
      sdkSlashCommands,
      runtimeDiagnostics,
      agentError,
      agentErrorUserMessageId,
      systemStatus,
      systemNotice,
      contextUsage,
      agentPlanTodos,
      lastTerminalReason,
      pendingPermission,
      pendingAskUserQuestion,
      pendingExitPlanMode,
      pendingEnterPlanMode,
      toolCompleteCount,
      queuedMessages,
      isConnected,
      getQueryElapsedSeconds,
      setMessages,
      setAgentError,
      sendMessage,
      stopResponse,
      retryCurrentSessionRestore,
      canLoadHistoryPage,
      loadOlderMessages,
      resetSession,
      adoptMigratedSession,
      apiGetJson,
      postJson,
      apiPutJson,
      apiDeleteJson,
      respondPermission,
      respondAskUserQuestion,
      respondExitPlanMode,
      cancelQueuedMessage,
      forceExecuteQueuedMessage,
    ],
  );

  // Lightweight API-only context value — deps are all stable (created once per tabId),
  // so this never rebuilds during streaming, protecting 11+ consumer components.
  const apiContextValue: TabApiContextValue = useMemo(
    () => ({
      tabId,
      transportPaused,
      agentDir,
      apiGet: apiGetJson,
      apiPost: postJson,
      apiPut: apiPutJson,
      apiDelete: apiDeleteJson,
    }),
    [tabId, agentDir, transportPaused, apiGetJson, postJson, apiPutJson, apiDeleteJson],
  );

  const isActiveValue = isActive ?? false;

  return (
    <TabActiveContext.Provider value={isActiveValue}>
      <TabApiContext.Provider value={apiContextValue}>
        <TabContext.Provider value={contextValue}>
          {children}
        </TabContext.Provider>
      </TabApiContext.Provider>
    </TabActiveContext.Provider>
  );
}
