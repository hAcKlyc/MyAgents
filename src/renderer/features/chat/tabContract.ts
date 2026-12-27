import type { ImageAttachment } from '@/components/chat-input/types';
import type { TabBase } from '@/tab-workspace/contracts';
import type { CronDelivery, CronEndConditions, CronSchedule, ScheduledTaskKind } from '@/types/cronTask';
import type { OfficialToolId } from '@/../shared/official-tools';
import type { RuntimeBackedProviderIdentity } from '@/../shared/providerExecution';
import type { SessionOrigin } from '@/../shared/session-origin';
import type { ProductSystemSkillRequirement } from '@/../shared/systemSkills';

/** Cron settings drafted before Chat owns the first turn. */
export interface InitialMessageCron {
  notification?: import('@/../shared/types/task').NotificationConfig;
  taskKind: ScheduledTaskKind;
  schedule: CronSchedule;
  runMode: 'single_session' | 'new_session';
  endConditions: CronEndConditions;
  notifyEnabled: boolean;
  delivery?: CronDelivery;
  name?: string;
  intervalMinutes: number;
  executionTarget?: 'current_session' | 'new_task';
}

/** Launcher-to-Chat first-turn handoff. Security: provider ids only, no keys. */
export interface InitialMessage {
  clientRequestId?: string;
  /** A first query for a Session with an already committed execution snapshot. */
  targetSessionId?: string;
  discussionId?: string;
  primaryContext?: import("../../../shared/agentMentions").DesktopPrimaryContext;
  text: string;
  agentMentions?: import("../../../shared/agentMentions").AgentMentionSnapshot[];
  sessionQuotes?: import("../../../shared/sessionQuotes").SessionQuote[];
  images?: ImageAttachment[];
  permissionMode?: string;
  mcpEnabledServers?: string[];
  enabledPluginIds?: string[];
  enabledOfficialToolIds?: OfficialToolId[];
  builtinSelection?: { providerId: string; model: string };
  systemCliRuntime?: import('@/../shared/integrated-runtimes/identity').ExternalRuntimeId;
  managedCodex?: boolean;
  /** An explicit null selects the runtime default. Omit to inherit the Agent. */
  runtimeModel?: string | null;
  providerExecutionIdentity?: RuntimeBackedProviderIdentity;
  reasoningEffort?: string;
  codexServiceTier?: string;
  requiredSystemSkill?: ProductSystemSkillRequirement;
  cron?: InitialMessageCron;
}

/** Execution identity carried into Session birth even without a first message. */
export interface LaunchSessionBirthHint {
  permissionMode?: string;
  mcpEnabledServers?: string[];
  enabledPluginIds?: string[];
  enabledOfficialToolIds?: OfficialToolId[];
  builtinSelection?: { providerId: string; model: string };
  managedCodex?: boolean;
  /** An explicit null selects the runtime default. Omit to inherit the Agent. */
  runtimeModel?: string | null;
  providerExecutionIdentity?: RuntimeBackedProviderIdentity;
  reasoningEffort?: string;
  codexServiceTier?: string;
  origin?: SessionOrigin;
}

export type SidecarConfigDisposition = 'pending' | 'push' | 'adopt';

export interface FilePreviewIntent {
  id: string;
  path: string;
  initialLineNumber?: number;
}

export interface ChatTab extends TabBase<'chat'> {
  agentDir: string;
  sessionId: string | null;
  /** Workspace selected at desktop launch, used until the Session metadata arrives. */
  launchWorkspaceProjectId?: string;
  /** Transient Tab projection. The persistence codec omits these fields. */
  idleForParking?: boolean;
  parking?: { phase: 'parking' | 'parked' | 'waking'; ownerReady?: boolean; failed?: boolean };
  /** Undefined until the stream can confirm idle or local generation starts. */
  isGenerating?: boolean;
  waitingForUser?: boolean;
  hasUnread?: boolean;
  initialMessage?: InitialMessage;
  /** Locator only: original input belongs to the Rust discussion artifact. */
  discussionId?: string;
  sidecarConfigDisposition: SidecarConfigDisposition;
  pendingFilePreview?: FilePreviewIntent;
}
