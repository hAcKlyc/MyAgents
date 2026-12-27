// Provider and permission configuration types

import { TOKENDANCE_MODELS, TOKENDANCE_MODEL_LIST_URL, TOKENDANCE_PROVIDER_ID, type ModelProtocol } from './tokendance';
import { OPENCODE_GO_BASE_URL, OPENCODE_GO_MODEL_LIST_URL, OPENCODE_GO_MODELS, OPENCODE_GO_PROVIDER_ID } from './opencode-go';

import type {
  HeartbeatConfig,
  MemoryAutoUpdateConfig,
  MemoryEvolutionConfig,
} from './types/im';
import type {
  RuntimeModelInfo,
  RuntimeSource,
  RuntimeType,
} from './types/runtime';
import type { UiLanguage } from './i18n';
import type { OfficialToolId, OfficialToolSettings } from './official-tools';
import type { SubscriptionVerifyFailureKind } from './subscription';
import managedCodexRuntimeLock from './managed-codex-runtime.json';
import {
  MANAGED_BROWSER_MCP_ID,
  STANDARD_PLAYWRIGHT_MCP_ID,
} from './browserTools';
import { PLAYWRIGHT_MCP_PACKAGE_SPEC } from './mcpPackages';
import {
  DEFAULT_APPEARANCE_MODE,
  DEFAULT_THEME_ID,
  type AppearanceMode,
  type ThemeId,
} from './theme';

/**
 * Permission mode for agent behavior
 */
export type PermissionMode = 'auto' | 'plan' | 'fullAgency'
  | 'approval-required' | 'workspace-autonomous' | 'full-autonomous';

/**
 * Background-agent permission policy (issue #264).
 * - 'inherit'    — background (run_in_background) sub-agents inherit only the
 *                  user's session "always allow" grants; ungranted tools denied.
 * - 'fullAgency' — background lane fully autonomous (non-interaction tools allowed).
 * See src/server/utils/background-agent-permission.ts for the decision core.
 */
export type BackgroundAgentPermissionMode = 'inherit' | 'fullAgency';

export type MarkdownReadingSize = 'large' | 'standard';

export function normalizeMarkdownReadingSize(value: unknown): MarkdownReadingSize {
  return value === 'large' ? 'large' : 'standard';
}

/**
 * Permission mode display configuration
 * Based on PRD 0.0.17 mode definitions
 */
export const PERMISSION_MODES: {
  value: PermissionMode;
  label: string;
  icon: string;
  description: string;
  sdkValue: string;
}[] = [
  {
    value: 'auto',
    label: '行动',
    icon: '⚡',
    description: 'Agent 在工作区内行动，使用工具需确认',
    sdkValue: 'acceptEdits',
  },
  {
    value: 'plan',
    label: '规划',
    icon: '📋',
    description: 'Agent 仅研究信息并与您讨论规划',
    sdkValue: 'plan',
  },
  {
    value: 'fullAgency',
    label: '自主行动',
    icon: '🚀',
    description: 'Agent 拥有完全自主权限，无需人工确认',
    sdkValue: 'bypassPermissions',
  },
];

/** Explicit model/transport declarations; omission never enables conversation updates. */
export interface ModelConversationUpdates {
  'anthropic:messages'?: { systemPrompt?: 'in-history'; tools?: 'in-history' };
  'openai:chat-completions'?: { systemPrompt?: 'in-history'; tools?: 'addition-only' };
  'openai:responses'?: { systemPrompt?: 'in-history'; tools?: 'additional-tools' | 'tool-search' };
}

/**
 * Model entity representing a single model configuration
 */
export interface ModelEntity extends Pick<RuntimeModelInfo, 'supportedReasoningEfforts' | 'defaultReasoningEffort' | 'serviceTiers' | 'defaultServiceTier'> {
  // === 核心字段（必填）===
  model: string; // API 代码，如 "claude-sonnet-4-6"
  modelName: string; // 显示名称，如 "Claude Sonnet 4.6"
  modelSeries: string; // 品牌系列，如 "claude" | "deepseek" | "zhipu"

  // === 元数据字段（可选，API 发现时填充）===
  contextLength?: number; // 上下文窗口（token 数）
  maxOutputTokens?: number; // 最大输出 token 数
  inputModalities?: string[]; // 输入模态 ["text", "image", "video"]
  outputModalities?: string[]; // 输出模态 ["text"]
  /** Catalog-owned transport capabilities for managed aggregate providers. */
  supportedProtocols?: ModelProtocol[];
  /** User-selected route when the supplier does not identify a unique one. */
  executionProtocol?: ModelProtocol;
  /** Exact model capabilities for each transport; not inferred from its brand. */
  conversationUpdates?: ModelConversationUpdates;

  // === 来源标记 ===
  source?: 'preset' | 'discovered' | 'manual';
}

/** A bundled model needs only its ID and the fields the user actually edited.
 * Existing manually added and discovered entries retain their catalog metadata. */
export type PresetModelSettings = Partial<Pick<ModelEntity, 'modelName' | 'contextLength' | 'inputModalities'>>;
export type PresetModelEntry = Omit<ModelEntity, 'modelName' | 'modelSeries'>
  & Partial<Pick<ModelEntity, 'modelName' | 'modelSeries'>>
  & { presetSettings?: PresetModelSettings };

/**
 * Merge a persisted preset-provider custom entry into a bundled preset model.
 *
 * User-authored entries (`source: manual`, plus legacy entries with no source)
 * are explicit overrides: if the user typed a bundled model id and filled
 * context/modalities/name, the UI must show what the runtime will use.
 *
 * Discovered entries are API metadata and lower-trust for bundled models, so
 * they only fill fields the curated preset left empty. This keeps automatic
 * discovery from poisoning hand-maintained presets while still preserving
 * useful gaps.
 */
export function mergePresetModelWithCustomEntry(
  preset: ModelEntity,
  custom: PresetModelEntry | undefined,
): ModelEntity {
  if (!custom) return preset;

  if (custom.source === 'discovered') {
    return {
      ...preset,
      contextLength: preset.contextLength ?? custom.contextLength,
      maxOutputTokens: preset.maxOutputTokens ?? custom.maxOutputTokens,
      inputModalities: preset.inputModalities ?? custom.inputModalities,
      outputModalities: preset.outputModalities ?? custom.outputModalities,
      supportedProtocols: custom.supportedProtocols ?? preset.supportedProtocols,
      executionProtocol: custom.executionProtocol ?? preset.executionProtocol,
      conversationUpdates: preset.conversationUpdates ?? custom.conversationUpdates,
      ...custom.presetSettings,
    };
  }

  return {
    ...preset,
    modelName: custom.modelName ?? preset.modelName,
    modelSeries: custom.modelSeries ?? preset.modelSeries,
    contextLength: custom.contextLength ?? preset.contextLength,
    maxOutputTokens: custom.maxOutputTokens ?? preset.maxOutputTokens,
    inputModalities: custom.inputModalities ?? preset.inputModalities,
    outputModalities: custom.outputModalities ?? preset.outputModalities,
    supportedProtocols: custom.supportedProtocols ?? preset.supportedProtocols,
    executionProtocol: custom.executionProtocol ?? preset.executionProtocol,
    conversationUpdates: custom.conversationUpdates ?? preset.conversationUpdates,
    ...custom.presetSettings,
  };
}

const PROVIDER_MODEL_LIST_SEPARATOR_RE = /[,，]/;

export function splitProviderModelInput(value: string): string[] {
  const trimmed = value.trim();
  if (!trimmed) return [];
  if (!PROVIDER_MODEL_LIST_SEPARATOR_RE.test(trimmed)) return [trimmed];
  return trimmed
    .split(PROVIDER_MODEL_LIST_SEPARATOR_RE)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Model type for model selection (API code)
 */
export type ModelId = string;

/**
 * Model alias mapping for non-Anthropic providers.
 * Maps SDK model aliases (fable/opus/sonnet/haiku) to provider-specific model IDs.
 * When Claude Agent SDK sub-agents use hardcoded model aliases like "fable",
 * the bridge translates them to the actual provider model via this mapping.
 */
export interface ModelAliases {
  fable?: string; // e.g., 'deepseek-reasoner'
  sonnet?: string; // e.g., 'deepseek-chat'
  opus?: string; // e.g., 'deepseek-reasoner'
  haiku?: string; // e.g., 'deepseek-chat'
}

export function completeModelAliases(
  aliases: ModelAliases | undefined,
  fallbackModel?: string,
): ModelAliases | undefined {
  const fable =
    aliases?.fable ??
    aliases?.opus ??
    aliases?.sonnet ??
    aliases?.haiku ??
    fallbackModel;
  const opus =
    aliases?.opus ??
    aliases?.fable ??
    aliases?.sonnet ??
    aliases?.haiku ??
    fallbackModel;
  const sonnet =
    aliases?.sonnet ??
    aliases?.opus ??
    aliases?.fable ??
    aliases?.haiku ??
    fallbackModel;
  const haiku =
    aliases?.haiku ??
    aliases?.sonnet ??
    aliases?.opus ??
    aliases?.fable ??
    fallbackModel;
  const completed: ModelAliases = {};
  if (fable) completed.fable = fable;
  if (opus) completed.opus = opus;
  if (sonnet) completed.sonnet = sonnet;
  if (haiku) completed.haiku = haiku;
  return Object.keys(completed).length > 0 ? completed : undefined;
}

export interface ProviderOrderSettings {
  providerOrder?: string[];
  disabledProviderIds?: string[];
}

/** Subscription provider ID for verification caching */
export const SUBSCRIPTION_PROVIDER_ID = 'anthropic-sub';

/** Runtime-backed Codex subscription provider ID. */
export const CODEX_SUBSCRIPTION_PROVIDER_ID = 'codex-sub';

/** Host-managed Grok subscription provider ID. */
export const XAI_SUBSCRIPTION_PROVIDER_ID = 'xai-sub';
export const XAI_SUBSCRIPTION_API_BASE_URL = 'https://api.x.ai/v1';
export const XAI_SUBSCRIPTION_PRIMARY_MODEL = 'grok-4.6';

/** Reserved for reading old routes and protecting saved settings. Never offer it for execution. */
export const RETIRED_ANTIGRAVITY_SUBSCRIPTION_ID = 'antigravity-sub';

export function isRetiredProviderId(providerId: string | null | undefined): boolean {
  return providerId === RETIRED_ANTIGRAVITY_SUBSCRIPTION_ID;
}

// Persisted subscription routes must still decode even when their provider is retired.
export type BuiltinSubscriptionProviderId =
  | typeof SUBSCRIPTION_PROVIDER_ID
  | typeof XAI_SUBSCRIPTION_PROVIDER_ID
  | typeof RETIRED_ANTIGRAVITY_SUBSCRIPTION_ID;

export function isBuiltinSubscriptionProviderId(
  providerId: string | null | undefined,
): providerId is BuiltinSubscriptionProviderId {
  return (
    providerId === SUBSCRIPTION_PROVIDER_ID ||
    providerId === XAI_SUBSCRIPTION_PROVIDER_ID ||
    providerId === RETIRED_ANTIGRAVITY_SUBSCRIPTION_ID
  );
}

type ProviderOrderable = {
  id: string;
  enabled?: unknown;
};

const MISSING_PROVIDER_INSERT_AFTER: Record<string, string> = {
  [CODEX_SUBSCRIPTION_PROVIDER_ID]: SUBSCRIPTION_PROVIDER_ID,
  [XAI_SUBSCRIPTION_PROVIDER_ID]: CODEX_SUBSCRIPTION_PROVIDER_ID,
};

export function normalizeProviderOrder(
  providerIds: string[],
  providerOrder?: string[],
): string[] {
  const known = new Set(providerIds);
  // Token Dance has a fixed display position; user order starts after it.
  const ordered: string[] = known.has(TOKENDANCE_PROVIDER_ID) ? [TOKENDANCE_PROVIDER_ID] : [];
  const seen = new Set(ordered);

  for (const id of providerOrder ?? []) {
    if (!known.has(id) || seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }

  for (const id of providerIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const insertBeforeIndex = id === OPENCODE_GO_PROVIDER_ID
      ? ordered.indexOf('anthropic-api') : -1;
    const insertAfter =
      id === XAI_SUBSCRIPTION_PROVIDER_ID
        ? ordered.includes(CODEX_SUBSCRIPTION_PROVIDER_ID)
          ? CODEX_SUBSCRIPTION_PROVIDER_ID
          : SUBSCRIPTION_PROVIDER_ID
        : MISSING_PROVIDER_INSERT_AFTER[id];
    const insertAfterIndex = insertAfter ? ordered.indexOf(insertAfter) : -1;
    if (insertBeforeIndex >= 0) {
      ordered.splice(insertBeforeIndex, 0, id);
    } else if (insertAfterIndex >= 0) {
      ordered.splice(insertAfterIndex + 1, 0, id);
    } else {
      ordered.push(id);
    }
  }

  return ordered;
}

export function normalizeDisabledProviderIds(
  providerIds: string[],
  disabledProviderIds?: string[],
): string[] {
  const known = new Set(providerIds);
  const seen = new Set<string>();
  const disabled: string[] = [];

  for (const id of disabledProviderIds ?? []) {
    if (!known.has(id) || seen.has(id)) continue;
    seen.add(id);
    disabled.push(id);
  }

  return disabled;
}

export function applyProviderEnablementAndOrder<T extends ProviderOrderable>(
  providers: T[],
  settings?: ProviderOrderSettings,
): T[] {
  const byId = new Map(
    providers.map((provider) => [provider.id, provider] as const),
  );
  const orderedIds = normalizeProviderOrder(
    providers.map((provider) => provider.id),
    settings?.providerOrder,
  );
  const disabled = new Set(
    normalizeDisabledProviderIds(orderedIds, settings?.disabledProviderIds),
  );

  return orderedIds
    .map((id) => {
      const provider = byId.get(id);
      if (!provider) return undefined;
      const nextEnabled = !disabled.has(id);
      if (
        provider.enabled === nextEnabled ||
        (nextEnabled && provider.enabled === undefined)
      ) {
        return provider;
      }
      return { ...provider, enabled: nextEnabled };
    })
    .filter((provider): provider is T => Boolean(provider));
}

export function isProviderEnabled(
  provider: { id?: string; enabled?: unknown } | null | undefined,
): boolean {
  return !isRetiredProviderId(provider?.id) && provider?.enabled !== false;
}

/**
 * Get the display name for a model
 */
export function getModelDisplayName(
  provider: Provider,
  modelId: string,
): string {
  const model = provider.models?.find((m) => m.model === modelId);
  return model?.modelName ?? modelId;
}

/**
 * Get available models for a provider
 */
export function getProviderModels(provider: Provider): ModelEntity[] {
  return provider.models ?? [];
}

/**
 * Get effective primary model (user override > preset default)
 */
export function getEffectivePrimaryModel(
  provider: Provider,
  providerPrimaryModels?: Record<string, string>,
): string {
  const userOverride = providerPrimaryModels?.[provider.id];
  if (userOverride && (provider.execution?.kind === "runtime-backed" || provider.models?.some((m) => m.model === userOverride))) {
    return userOverride;
  }
  return provider.primaryModel;
}

/** Apply user primary choices after merging the model catalog, on every surface. */
export function applyProviderPrimaryModels(providers: Provider[], overrides?: Record<string, string>): Provider[] {
  if (!overrides) return providers;
  return providers.map(provider => {
    const primaryModel = getEffectivePrimaryModel(provider, overrides);
    return primaryModel === provider.primaryModel ? provider : { ...provider, primaryModel };
  });
}

export function applyProviderModelOverrides(
  providers: Provider[],
  config: Pick<AppConfig, 'presetCustomModels' | 'presetRemovedModels' | 'providerPrimaryModels'>,
): Provider[] {
  return applyProviderPrimaryModels(
    mergePresetCustomModels(providers, config.presetCustomModels, config.presetRemovedModels),
    config.providerPrimaryModels,
  );
}

/**
 * Get display string for provider models (for compact UI display)
 * @param maxLength Maximum length before truncation (default 35)
 */
export function getModelsDisplay(provider: Provider, maxLength = 35): string {
  const models = provider.models?.map((m) => m.model) ?? [];
  const display = models.join(', ');
  return display.length > maxLength
    ? display.slice(0, maxLength - 3) + '...'
    : display;
}

/**
 * Authentication type for API providers
 * - 'auth_token': Only set ANTHROPIC_AUTH_TOKEN
 * - 'api_key': Only set ANTHROPIC_API_KEY
 * - 'both': Set both ANTHROPIC_AUTH_TOKEN and ANTHROPIC_API_KEY (default for backward compatibility)
 * - 'auth_token_clear_api_key': Set AUTH_TOKEN and explicitly clear API_KEY (required by OpenRouter)
 */
export type ProviderAuthType =
  | 'auth_token'
  | 'api_key'
  | 'both'
  | 'auth_token_clear_api_key';

/**
 * API protocol type for provider communication
 * - 'anthropic': Native Anthropic Messages API (default)
 * - 'openai': OpenAI Chat Completions API (translated via built-in bridge)
 */
export type ApiProtocol = 'anthropic' | 'openai';

export type ProviderExecution =
  | { kind: 'builtin' }
  | {
      kind: 'runtime-backed';
      runtime: Exclude<RuntimeType, 'builtin'>;
      source: Extract<RuntimeSource, 'managed-provider'>;
    };

/**
 * Credential owner for subscription-shaped Providers.
 *
 * This is deliberately independent from `Provider.type`: subscription is a
 * product/billing identity, while this policy states who owns the credential
 * lifecycle and therefore how builtin execution materializes it.
 */
export type SubscriptionAuthPolicy =
  | { kind: 'sdk-native' }
  | { kind: 'host-managed-oauth' }
  | { kind: 'runtime-managed' };

/** Non-secret reference carried by builtin ProviderEnv for host-owned OAuth. */
export type ManagedProviderCredential = {
  kind: 'managed-oauth';
  providerId: typeof XAI_SUBSCRIPTION_PROVIDER_ID;
};

/**
 * Service provider configuration
 */
export interface Provider {
  id: string;
  name: string;
  subtitle?: string;
  vendor: string; // 厂商名: 'Anthropic', 'DeepSeek', etc.
  cloudProvider: string; // 云服务商: '模型官方', '云服务商', etc.
  type: 'subscription' | 'api';
  execution?: ProviderExecution; // undefined == { kind: 'builtin' }
  subscriptionAuth?: SubscriptionAuthPolicy;
  primaryModel: string; // 默认模型 API 代码
  isBuiltin: boolean;
  /** Undefined means the existing fixed provider-wide protocol. */
  modelRouting?: 'per-model';
  /** Explicit upstream base for each executable conversation protocol. */
  modelProtocolBaseUrls?: Partial<Record<ModelProtocol, string>>;
  enabled?: boolean; // Runtime-derived: false when globally disabled by the user
  runtimeReady?: boolean; // Runtime-backed providers only: true when their managed runtime/auth preconditions are ready

  // API 配置
  config: {
    baseUrl?: string; // ANTHROPIC_BASE_URL
    timeout?: number; // API_TIMEOUT_MS
    disableNonessential?: boolean; // CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
  };

  // 认证方式 (默认 'both' 以保持向后兼容)
  authType?: ProviderAuthType;

  // API 协议 (默认 'anthropic')
  apiProtocol?: ApiProtocol;

  // 上游 API 格式（仅 apiProtocol === 'openai' 时生效）
  // 'chat_completions' (默认): OpenAI Chat Completions API
  // 'responses': OpenAI Responses API
  upstreamFormat?: 'chat_completions' | 'responses';

  // 最大输出 token 数限制（仅 apiProtocol === 'openai' 时生效）
  // 有值时 Bridge 向上游注入此 token limit；空/undefined = 不发送
  maxOutputTokens?: number;
  // 上游 API 的 token limit 参数名（仅 apiProtocol === 'openai' 时生效）
  // 'max_tokens' (默认，兼容大多数 provider)
  // 'max_completion_tokens' (OpenAI o1/o3/GPT-5、vLLM、OpenRouter)
  // 'max_output_tokens' (OpenAI Responses API)
  maxOutputTokensParamName?:
    | 'max_tokens'
    | 'max_completion_tokens'
    | 'max_output_tokens';

  // 官网链接 (用于"去官网"入口)
  websiteUrl?: string;

  // 模型发现端点 URL（可选覆盖）
  // 默认行为：GET {config.baseUrl}/v1/models
  // 当供应商的 Anthropic 路径不支持 /v1/models 时，指向其 OpenAI 路径
  modelListUrl?: string;

  // 模型列表 - 使用新的 ModelEntity 结构
  models: ModelEntity[];

  // SDK 模型别名映射（非 Anthropic provider 的子 Agent 模型重定向）
  // SDK 内置子 Agent (如 Explore) 会硬编码 model: "haiku"，通过此映射转为实际模型
  modelAliases?: ModelAliases;

  // 用户输入的 API Key (运行时填充，不持久化到 provider 定义)
  apiKey?: string;
}

/**
 * Project/workspace configuration
 */
export type WorkspaceType = 'user' | 'system-preset';
export type SystemPresetWorkspaceId = 'mino';

export interface Project {
  /** Product usage; independent from user/system lifecycle and template provenance. */
  purpose?: 'team-ai';
  id: string;
  name: string;
  path: string;
  /** Additional canonical directories available to new Sessions of this Project. */
  relatedWorkspacePaths?: string[];
  lastOpened?: string;
  /** Launcher right rail pin time. Pinned workspaces sort newest-first. */
  pinnedAt?: string | undefined;
  // Project-specific settings (null means use default)
  providerId: string | null;
  permissionMode: PermissionMode | null;
  model?: string | null;
  // Custom permission rules for 'custom' mode
  customPermissions?: {
    allow: string[];
    deny: string[];
  };
  // Workspace-level MCP enabled servers (IDs of globally enabled MCPs that are turned on for this workspace)
  // null/undefined = none enabled, array of IDs = those MCPs are enabled for this workspace
  mcpEnabledServers?: string[];
  /** PRD 0.2.17 — Claude plugins enabled for this workspace (subset of globally
   *  visible plugins). Mirrors mcpEnabledServers semantics exactly. */
  enabledPluginIds?: string[];
  /** MyAgents official CLI tools enabled for this workspace. Separate from MCP ids. */
  enabledOfficialToolIds?: OfficialToolId[];
  /** Internal projects (e.g. ~/.myagents diagnostic workspace) hidden from Launcher */
  internal?: boolean;
  /** Custom emoji icon for display, defaults to FolderOpen if absent */
  icon?: string;
  /** Custom display name, defaults to folder name extracted from path */
  displayName?: string;
  /** Legacy mirror indicating this workspace has its required Agent identity. */
  isAgent?: boolean;
  /** Associated stable Agent ID. Optional only for reading legacy disk state. */
  agentId?: string;
  /** Source template ID used when this workspace was created from a template. */
  templateId?: string;
  /** Template source. Built-in templates can carry product-level Agent defaults. */
  templateSource?: WorkspaceTemplateSource;
  /** Lifecycle owner. Missing means ordinary user workspace for backward compatibility. */
  workspaceType?: WorkspaceType;
  /** Stable ID for a system-preset workspace instance. Current preset set: mino. */
  systemPresetId?: SystemPresetWorkspaceId;
  /** Soft-delete flag. Hidden projects remain persisted but are excluded from user-facing lists. */
  hidden?: boolean;
  /** ISO timestamp for soft deletion. Diagnostic/future restore metadata only. */
  hiddenAt?: string;
  /** ISO timestamp for user-facing archive. Archived workspaces stay restorable. */
  archivedAt?: string;
  /** Durable reset generation: archive invalidates network exposure even while offline. */
  agentNetworkExposureRevision?: number;
  /** Whether proactive Agent mode was enabled when the workspace was archived. */
  archivedAgentEnabledBeforeArchive?: boolean;
}

export type ProjectPatch = Partial<Omit<Project, 'id'>>;

// ===== Workspace Template Types =====

export type WorkspaceTemplateSource = 'builtin' | 'user';

export interface WorkspaceTemplateAgentDefaults {
  /** Whether the created workspace's Agent starts in proactive mode. */
  enabled?: boolean;
  /** Agent-level heartbeat defaults; channels remain user-created/credential-gated. */
  heartbeat?: HeartbeatConfig;
  /** Agent-level memory maintenance defaults. */
  memoryAutoUpdate?: MemoryAutoUpdateConfig;
  /** Agent-level long-term memory evolution defaults. */
  memoryEvolution?: MemoryEvolutionConfig;
}

/**
 * Workspace template definition
 */
export interface WorkspaceTemplate {
  id: string; // kebab-case unique ID
  name: string; // Display name
  description: string; // Description (can be empty)
  icon?: string; // Phosphor icon ID (e.g. "sparkle") or emoji fallback; defaults to cube icon if absent
  isBuiltin: boolean; // true = preset template bundled with app
  path?: string; // User template: absolute path under ~/.myagents/templates/
  /** Product-level Agent defaults applied when creating a workspace from this template. */
  agentDefaults?: WorkspaceTemplateAgentDefaults;
}

export const DEFAULT_BUNDLED_WORKSPACE_TEMPLATE_ID = 'mino';
export const TEAM_BUNDLED_WORKSPACE_TEMPLATE_ID = 'timo';
export const DEFAULT_SYSTEM_PRESET_WORKSPACE_ID: SystemPresetWorkspaceId =
  'mino';

/** Template provenance determines the initial mode only. The user can later leave Team AI. */
export function workspacePurposeOnCreation(
  input: Pick<Project, 'purpose' | 'templateId' | 'templateSource'>,
): Project['purpose'] {
  return input.templateSource === 'builtin' && input.templateId === TEAM_BUNDLED_WORKSPACE_TEMPLATE_ID
    ? 'team-ai'
    : input.purpose;
}

export function isSystemPresetProject(
  project: Pick<Project, 'workspaceType' | 'systemPresetId'> | null | undefined,
): boolean {
  return project?.workspaceType === 'system-preset' && !!project.systemPresetId;
}

export function isProjectVisibleToUser(
  project: Pick<Project, 'internal' | 'hidden'> | null | undefined,
): boolean {
  return !!project && project.internal !== true && project.hidden !== true;
}

/** Archive invalidates exposure at the durable Project owner, including offline intervals. */
export function nextAgentNetworkExposureRevision(project: {agentNetworkExposureRevision?: number}, alreadyArchived: boolean): number {
  const current = project.agentNetworkExposureRevision ?? 0;
  if (alreadyArchived) return current;
  if (!Number.isSafeInteger(current) || current < 0 || current === Number.MAX_SAFE_INTEGER) throw new Error('PROJECT_NETWORK_REVISION_INVALID');
  return current + 1;
}

export function isProjectArchived(
  project: Pick<Project, 'archivedAt'> | null | undefined,
): boolean {
  return (
    typeof project?.archivedAt === 'string' && project.archivedAt.length > 0
  );
}

export function isProjectActiveForUser(
  project:
    | Pick<Project, 'internal' | 'hidden' | 'archivedAt'>
    | null
    | undefined,
): boolean {
  return isProjectVisibleToUser(project) && !isProjectArchived(project);
}

export function getSystemPresetProjectMetadata(
  presetId: SystemPresetWorkspaceId,
): ProjectPatch {
  switch (presetId) {
    case 'mino':
      return {
        workspaceType: 'system-preset',
        systemPresetId: 'mino',
        icon: 'lightning',
        displayName: 'Mino',
        templateId: DEFAULT_BUNDLED_WORKSPACE_TEMPLATE_ID,
        templateSource: 'builtin',
      };
  }
}

export function getSystemPresetProjectMetadataPatch(
  project: Project,
  presetId: SystemPresetWorkspaceId,
): ProjectPatch {
  const metadata = getSystemPresetProjectMetadata(presetId);
  const patch: ProjectPatch = {};

  if (
    metadata.workspaceType &&
    project.workspaceType !== metadata.workspaceType
  )
    patch.workspaceType = metadata.workspaceType;
  if (
    metadata.systemPresetId &&
    project.systemPresetId !== metadata.systemPresetId
  )
    patch.systemPresetId = metadata.systemPresetId;
  if (metadata.templateId && project.templateId !== metadata.templateId)
    patch.templateId = metadata.templateId;
  if (
    metadata.templateSource &&
    project.templateSource !== metadata.templateSource
  )
    patch.templateSource = metadata.templateSource;
  if (!project.icon && metadata.icon) patch.icon = metadata.icon;
  if (!project.displayName && metadata.displayName)
    patch.displayName = metadata.displayName;

  return patch;
}

/**
 * Preset workspace templates bundled with the app
 */
export const PRESET_TEMPLATES: WorkspaceTemplate[] = [
  {
    id: DEFAULT_BUNDLED_WORKSPACE_TEMPLATE_ID,
    name: 'Mino',
    description:
      '能记忆、会进化的 AI Agent。从 minimal 开始，长成你想要的样子。',
    icon: 'lightning',
    isBuiltin: true,
    agentDefaults: {
      enabled: true,
      heartbeat: {
        enabled: true,
        intervalMinutes: 240,
        ackMaxChars: 300,
        activeHours: {
          start: '09:00',
          end: '21:00',
          timezone: 'Asia/Shanghai',
        },
      },
      memoryAutoUpdate: {
        enabled: true,
        intervalHours: 24,
        queryThreshold: 3,
        updateWindowStart: '21:00',
        updateWindowEnd: '09:00',
        updateWindowTimezone: undefined,
      },
      memoryEvolution: {
        enabled: true,
      },
    },
  },
  {
    id: TEAM_BUNDLED_WORKSPACE_TEMPLATE_ID,
    name: 'Timo',
    description:
      '面向团队协作、可持续演进的 AI 伙伴。用 6 份正交设定起步，在真实业务中越用越懂你们。',
    icon: 'compass',
    isBuiltin: true,
    agentDefaults: {
      // Team AI owns the primary and maintenance jobs via Project.purpose.
      // Leaving a newly created team must not activate a personal assistant.
      enabled: false,
      heartbeat: {
        enabled: true,
        intervalMinutes: 240,
        ackMaxChars: 300,
        activeHours: {
          start: '09:00',
          end: '21:00',
          timezone: 'Asia/Shanghai',
        },
      },
      memoryAutoUpdate: {
        enabled: true,
        intervalHours: 24,
        queryThreshold: 3,
        updateWindowStart: '21:00',
        updateWindowEnd: '09:00',
        updateWindowTimezone: undefined,
      },
      memoryEvolution: {
        enabled: true,
      },
    },
  },
];

/**
 * Provider verification status (with expiry support)
 */
export interface ProviderVerifyStatus {
  status: 'valid' | 'invalid';
  verifiedAt: string; // ISO timestamp
  accountEmail?: string; // For subscription: detect account change
  invalidReason?:
    | SubscriptionVerifyFailureKind
    | 'provider_verify_failed'
    | 'network_error';
  error?: string;
}

/** Verification expiry in days */
export const VERIFY_EXPIRY_DAYS = 30;

export type ManagedCodexInstallStatus =
  | 'not-installed'
  | 'checking'
  | 'downloading'
  | 'installed'
  | 'update-required'
  | 'error';

export interface ManagedCodexRuntimeInstallState {
  status: ManagedCodexInstallStatus;
  /** A previously verified runtime is available for new Sidecars, even while an update is pending. */
  usable?: boolean;
  requiredVersion?: string;
  installedVersion?: string;
  platform?: string;
  installedAt?: string;
  lastCheckedAt?: string;
  downloadedBytes?: number;
  totalBytes?: number;
  progressPercent?: number;
  error?: string;
}

export interface ManagedCodexAuthState {
  status:
    | 'unknown'
    | 'valid'
    | 'invalid'
    | 'logging-in'
    | 'logged-out'
    | 'error';
  authMethod?: 'chatgpt' | 'api-key' | 'access-token';
  accountEmail?: string;
  verifiedAt?: string;
  error?: string;
}

const MANAGED_CODEX_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
export function isCanonicalManagedCodexRuntimeVersion(
  value: unknown,
): value is string {
  return (
    typeof value === 'string' &&
    value.trim() === value &&
    MANAGED_CODEX_VERSION_RE.test(value)
  );
}
const managedCodexVersion = managedCodexRuntimeLock.version;
if (!isCanonicalManagedCodexRuntimeVersion(managedCodexVersion)) {
  throw new Error(
    'managed-codex-runtime.json requires a canonical semver version',
  );
}
const managedCodexRuntimeSet = `codex-${managedCodexVersion}` as const;

export const MANAGED_CODEX_REQUIRED_RUNTIME = {
  component: 'codex',
  version: managedCodexVersion,
  runtimeSet: managedCodexRuntimeSet,
  manifestBaseUrl: `https://download.myagents.io/runtimes/codex/sets/${managedCodexRuntimeSet}`,
  manifestPublicKeyId: 'myagents-runtime-manifest-ed25519-2026-06',
} as const;

/** Check if verification has expired */
export function isVerifyExpired(verifiedAt: string): boolean {
  const verifiedDate = new Date(verifiedAt);
  // Invalid date string returns NaN, treat as expired to trigger re-verification
  if (isNaN(verifiedDate.getTime())) {
    return true;
  }
  const now = new Date();
  const daysDiff =
    (now.getTime() - verifiedDate.getTime()) / (1000 * 60 * 60 * 24);
  return daysDiff > VERIFY_EXPIRY_DAYS;
}

/**
 * Network proxy protocol type
 */
export type ProxyProtocol = 'http' | 'https' | 'socks5';

/**
 * Network proxy default values
 */
export const PROXY_DEFAULTS = {
  protocol: 'http' as ProxyProtocol,
  host: '127.0.0.1',
  port: 7897,
} as const;

/**
 * Validate proxy host (localhost, IP address, or hostname)
 */
export function isValidProxyHost(host: string): boolean {
  if (!host || host.length > 253) return false;
  // localhost, IPv4, or valid hostname
  return /^(localhost|(\d{1,3}\.){3}\d{1,3}|[a-zA-Z0-9][-a-zA-Z0-9]*(\.[a-zA-Z0-9][-a-zA-Z0-9]*)*)$/.test(
    host,
  );
}

/**
 * Network proxy settings (General settings)
 */
export type ProxyScopeMode = 'all' | 'custom';

export interface ProxyScopeSettings {
  mode: ProxyScopeMode;
  /**
   * Whether general network requests use the MyAgents app proxy.
   * Missing on legacy custom scopes means `true` for backward compatibility.
   */
  generalRequests?: boolean;
  providerIds?: string[];
  /** Absent on legacy custom scopes, where system CLIs followed generalRequests. */
  runtimeIds?: string[];
}

export interface ProxySettings {
  enabled: boolean;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  scope?: ProxyScopeSettings;
}

/**
 * App-level configuration
 */
export const DEFAULT_CLAUDE_TRANSCRIPT_CLEANUP_PERIOD_DAYS = 365;

export type ChatQueueResponseMode = 'realtime' | 'turn';
export type SpaceEnvironment = 'production' | 'dev';

export function normalizeChatQueueResponseMode(
  value: unknown,
): ChatQueueResponseMode {
  return value === 'turn' ? 'turn' : 'realtime';
}

export function normalizeClaudeTranscriptCleanupPeriodDays(
  value: unknown,
): number {
  const numericValue =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(numericValue)) {
    return DEFAULT_CLAUDE_TRANSCRIPT_CLEANUP_PERIOD_DAYS;
  }
  return Math.max(1, Math.floor(numericValue));
}

export interface DshCollaborationModelRef { providerId: string; modelId: string; }
export interface DshCollaborationSettings {
  maxDepth?: number;
  maxActiveChildren?: number;
  maxRetainedChildren?: number;
  messageDelivery?: 'realtime' | 'turn';
  modelPolicy?: 'inherit' | 'fixed' | 'agent';
  fixedModel?: DshCollaborationModelRef;
  roleModels?: (DshCollaborationModelRef & { role: string })[];
  allowedModels?: DshCollaborationModelRef[];
}

export interface AppConfig {
  // Default settings for new projects
  defaultProviderId?: string;
  defaultPermissionMode: PermissionMode;
  // Background-agent permission policy (issue #264). Controls what a
  // `run_in_background` sub-agent may do when it hits a tool the SDK can't
  // auto-resolve. 'inherit' (default) = background agents inherit only the
  // user's session "always allow" grants, ungranted tools are denied with a
  // clear message; 'fullAgency' = background lane is fully autonomous (every
  // non-interaction tool allowed). Omitted/undefined ⇒ treated as 'inherit'.
  backgroundAgentPermissionMode?: BackgroundAgentPermissionMode;
  // UI preferences
  /** Complete visual language selected for the whole application. */
  themeId: ThemeId;
  /** False means themeId tracks the product DEFAULT_THEME_ID. */
  themeSelectionExplicit?: boolean;
  /** User preference for resolving the selected Theme's light/dark scheme. */
  appearanceMode: AppearanceMode;
  /** Reading typography for rendered Markdown; compact UI and the source editor are independent. */
  markdownReadingSize?: MarkdownReadingSize;
  /** Product UI language. Existing pre-i18n configs missing this field migrate
   *  to `zh-CN`; new installs default to `system`. */
  uiLanguage?: UiLanguage;
  minimizeToTray: boolean;
  /** 全局「始终阻止电脑睡眠」开关（PRD 0.2.35）。
   *  默认 `false` ⇒ 沿用「智能模式」：AI 跑中由 sidecar.rs / cron_task.rs 各自持锁。
   *  `true` ⇒ 进程启动起就持一把常开 wake-lock，直到关闭开关 / 进程结束。
   *  写盘 + acquire/drop OS 锁 + emit + 托盘 set_checked 由 Rust 的
   *  `cmd_set_force_wake_lock` 原子完成；ConfigProvider.updateConfig 识别到该
   *  字段时**特化分支**，不走默认 atomicModifyConfig（避免 disk/锁中间态打架，
   *  PRD §3.3 / D2）。 */
  forceWakeLock?: boolean;
  /** Desired sources for the next recording. Missing means first-use
   * confirmation is still required; actual sources remain Rust preflight truth. */
  recordingSourceSelection?: {
    microphone: boolean;
    system: boolean;
  };
  /** 对话输入框发送键偏好。缺省视同 'enter'（Enter 发送，Shift+Enter 换行）。
   *  'modEnter' 则 ⌘/Ctrl+Enter 发送、Enter 换行。统一作用于全部"和 AI 对话"的
   *  输入：主对话框 / AI 小助理 / 问题反馈（见 utils/chatSendKey.ts）。 */
  chatSendShortcut?: 'enter' | 'modEnter';
  /** 桌面 Chat 与 IM 手动连续发送 query 时的队列投递策略。
   *  'realtime'（默认）= busy 时尽快交给可实时响应的 runtime
   *  （builtin SDK async queue；DSH turn/followUp；Codex app-server turn/steer；Antigravity ACP concurrent session/prompt）；
   *  'turn' = busy 时留在 turn-boundary queue，上一轮结束后再作为下一轮发送。
   *  不支持实时 steering 的 external runtime 自动 fallback 到 'turn' 行为。
   *  仅用户手动 query 读取；Session Inbox 固定实时投递；其它来源保持既有语义。 */
  chatQueueResponseMode?: ChatQueueResponseMode;
  /** Host model catalog and tree limits for Integrated DSH; applied at a safe configuration boundary. */
  dshCollaboration?: DshCollaborationSettings;
  showDevTools: boolean; // 显示开发者工具 (Logs/System Info)
  /** 开发者开关：在 AI 对话页顶栏显示旧的工作区历史入口。默认关闭。 */
  showChatHistoryEntry?: boolean;
  /** Only ordinary HTTP(S) links inside Chat follow this preference. */
  openChatLinksInSystemBrowser?: boolean;
  /** 仅供 v3 迁移前的兼容读取。迁移将旧偏好固化到 Agent 后删除此字段。 */
  defaultIntegratedRuntime?: 'claude-agent-sdk' | 'dsh';
  /** 开发者选项，仅初始化新工作区的 Agent，隐藏开发者入口不改变此值。 */
  newAgentIntegratedRuntime?: 'claude-agent-sdk' | 'dsh';
  experimentalSplitView?: boolean; // 实验性：文件预览在右侧分屏而非弹窗
  /** 实验室：显示 Team AI 面板入口。默认关闭；只控制导航，不停用 Agent 或 Channel。 */
  teamAiPanelEnabled?: boolean;
  /** 隐藏开发者开关：桌面宠物功能门控。默认开；普通用户不可见。 */
  floatingBallDevGate?: boolean;
  /** 隐藏开发者开关：协作空间（MyAgents Space / Cloud Space）。默认开。
   *  关闭时隐藏入口/普通 Space tab 并暂停 Connector；旧 teamSpaceEnabled 不再生效。 */
  teamSpaceDevGate?: boolean;
  /** 开发者：AgentNet 多网络/自部署。默认关闭；关闭保留配置与凭据并暂停自部署连接。 */
  agentNetworkSelfhostDevGate?: boolean;
  /** 开发者：Cloud Space 服务环境。release 构建没有 Dev origin 时会被 Rust 忽略。 */
  spaceEnvironment?: SpaceEnvironment;
  /** 悬浮球本体显隐开关；由桌面宠物设置页顶部开关控制。默认关。 */
  floatingBallEnabled?: boolean;
  /** 悬浮球本体外观。缺省视同 'pet'（PRD 0.2.34 floating_ball_pet_mode Phase 1）。 */
  floatingBallAppearance?: 'pet' | 'orb';
  /** 当前选中的桌宠资源包。缺省视同内置 Mino。 */
  floatingBallPetId?: string;
  /** 桌面渠道持久 session id（伴侣窗自铸 UUID v4；轮换见下两个字段，PRD §6.2）。 */
  floatingBallSessionId?: string;
  /** 上述 session 的铸造日期（本地 YYYY-MM-DD）。与今天不同时轮换新 session。 */
  floatingBallSessionDate?: string;
  /** 上述 session 绑定的工作区路径。session 身份是 (id, workspace, date) 三元组——
   *  SDK 的对话树按工作区落盘，跨工作区 resume 必然 "No conversation found"；
   *  默认工作区变更时必须轮换新 session（验收实战教训）。 */
  floatingBallSessionWorkspace?: string;
  floatingBallSessionProjectId?: string;
  /** 悬浮球工作区绑定覆盖（PRD 0.2.34 §14 D17）。null / 缺省 = 跟随主端默认
   *  工作区（config.defaultWorkspacePath）；设为具体工作区路径 = 钉死在该工作区
   *  （不再跟随默认）。切换它触发 session 轮换（铸新 owned session）。 */
  floatingBallWorkspaceOverride?: string | null;
  floatingBallWorkspaceOverrideProjectId?: string;
  /** 鼠标悬停悬浮球时自动展开半透明伴侣窗。缺省视同 true；关闭后点击
   *  悬浮球仍会打开 pin 态窗口。 */
  floatingBallHoverPeekEnabled?: boolean;
  /** 开发者：定期从 LiteLLM (GitHub) 拉取 model_prices_and_context_window.json，
   *  作为模型 contextLength/maxOutputTokens 的最低优先级兜底数据源。缺省视同 true。
   *  抓取在 Rust 侧（启动条件检查 + 24h interval，ETag/If-None-Match 增量）。 */
  liteLLMModelDataRefresh?: boolean;
  /** 开发者：传给 Claude Agent SDK `settings.cleanupPeriodDays` 的本地 transcript 保留天数。
   *  缺省视同 365，最小 1。 */
  claudeTranscriptCleanupPeriodDays?: number;
  // General settings
  autoStart: boolean; // 开机启动
  /** PRD 0.2.16 全局唤起快捷键。缺省视同 enabled=true + 默认键。
   *  accelerator 形如 'CmdOrCtrl+Shift+M'（Tauri accelerator 语法）。 */
  globalSummonShortcut?: {
    enabled: boolean;
    accelerator: string;
  };
  // OS-level desktop notifications. When false, ALL notification trigger
  // points are suppressed at the Rust entry point (cron complete, task
  // complete, AI turn complete, permission request, ask-user-question,
  // plan-mode review). Renamed from `cronNotifications` in 0.2.14 — the
  // legacy name was misleading because only one of the six triggers is
  // cron-related; the toggle was decorative until 0.2.14 wired it up.
  osNotifications: boolean;
  notificationSound: boolean; // 通知提醒声音（OS 通知是否播放声音）
  /** 通知数字提示：在 Dock / taskbar / tray app icon 上展示未读数字。缺省视同 false。 */
  notificationBadge?: boolean;
  // API Keys for providers (stored separately for security)
  providerApiKeys?: Record<string, string>;
  // Provider verification status (persisted after API key validation)
  // Key is provider ID (e.g., 'anthropic-sub', 'deepseek')
  providerVerifyStatus?: Record<string, ProviderVerifyStatus>;

  // ===== Provider Custom Models =====
  // User-added custom models for preset providers (key = provider ID)
  // These are merged with preset models at runtime, allowing users to add models
  // while keeping preset definitions unchanged (updated with app releases)
  presetCustomModels?: Record<string, PresetModelEntry[]>;
  // Preset models explicitly removed by user (key = provider ID, value = model IDs)
  // App upgrades won't re-add these; new models NOT in this list appear automatically
  presetRemovedModels?: Record<string, string[]>;

  // ===== Provider Primary Model (user overrides) =====
  // Maps provider ID → user's preferred primary model (overrides preset primaryModel)
  providerPrimaryModels?: Record<string, string>;

  // ===== Provider Model Aliases (user overrides) =====
  // Maps provider ID → user-configured model alias overrides (merged with preset defaults)
  providerModelAliases?: Record<string, ModelAliases>;

  // ===== Provider Enablement / Ordering =====
  // Provider IDs in user-defined display/fallback order.
  providerOrder?: string[];
  // Provider IDs hidden from selectors and runtime resolution without deleting their settings.
  disabledProviderIds?: string[];

  // ===== Managed Codex Provider (PRD 0.2.43) =====
  // Developer gate controls visibility only; release-grade security remains required.
  // Only explicit true enables the provider; release defaults persist true.
  managedCodexProviderDevGate?: boolean;
  /** @deprecated Use disabledProviderIds / providerOrder like every other provider. */
  managedCodexProviderEnabled?: boolean;
  managedCodexRuntimeInstall?: ManagedCodexRuntimeInstallState;
  managedCodexAuth?: ManagedCodexAuthState;

  // ===== MCP Configuration =====
  // Custom MCP servers added by user (merged with presets)
  mcpServers?: McpServerDefinition[];
  // IDs of globally enabled MCP servers (both presets and custom)
  mcpEnabledServers?: string[];
  // Environment variables for MCP servers that require config (e.g., API keys)
  mcpServerEnv?: Record<string, Record<string, string>>;
  // Extra args for MCP servers (appended to preset args)
  // undefined = never customized, [] = user explicitly cleared
  mcpServerArgs?: Record<string, string[]>;

  // ===== Official CLI Tools =====
  // Global visibility gate for MyAgents-owned CLI tools.
  enabledOfficialToolIds?: OfficialToolId[];
  officialToolSettings?: OfficialToolSettings;

  // ===== Network Proxy (General) =====
  // HTTP/SOCKS5 proxy settings for external network requests
  proxySettings?: ProxySettings;

  // ===== Default Workspace =====
  // Path to the default workspace shown on Launcher
  defaultWorkspacePath?: string;
  defaultWorkspaceProjectId?: string;
  /** Set only for a positively identified new desktop profile. Missing on upgrades. */
  firstRunGuidePending?: boolean;

  // ===== Launcher Last-Used Settings =====
  // Persisted on send from Launcher, restored on next app launch
  // Note: workspace is NOT included — always uses defaultWorkspacePath
  launcherLastUsed?: {
    providerId?: string;
    model?: string;
    permissionMode?: PermissionMode;
    mcpEnabledServers?: string[];
    /** PRD 0.2.17 — last-selected plugin set in Launcher, restored on next open. */
    enabledPluginIds?: string[];
    enabledOfficialToolIds?: OfficialToolId[];
  };

  // ===== Agent Configuration (v0.1.41) =====
  agents?: import('./types/agent').AgentConfig[];
  /** One-shot config migration completed before Agent Channels became
   * independent from the Proactive Agent master switch. */
  agentChannelIndependenceMigrationV1?: boolean;

  // ===== Claude Plugin Configuration (PRD 0.2.17) =====
  /** Installed Claude plugins. Each entry's installPath points at a directory
   *  under ~/.myagents/plugins/<name>/ containing .claude-plugin/plugin.json.
   *  Disk is the source of truth; this is the index. */
  plugins?: import('./types/plugin').PluginEntry[];
  /** Global VISIBILITY gate keyed by PluginEntry.id ("<name>@local").
   *  - `true`  → plugin appears in workspace/Agent plugin selectors as a candidate.
   *  - missing / `false` → plugin is hidden from every workspace (effectively
   *    "installed but quarantined"). Toggle lives in Settings → Plugins.
   *
   *  This is the OUTER layer of the two-layer model (mirrors MCP):
   *  - Layer 1 (this field): "globally visible / quarantined"
   *  - Layer 2 (Agent.enabledPluginIds / Project.enabledPluginIds / Tab session
   *    state): "actually enabled for this specific context"
   *
   *  Format matches Claude Code's settings.json::enabledPlugins so future
   *  marketplace support / cross-import doesn't drift. */
  enabledPlugins?: Record<string, boolean>;
  /** Reserved for future plugin.json::userConfig values (v0.2.18+). v0.2.17
   *  does not collect these via UI but the field is persisted so power users
   *  can hand-edit and survive upgrades. */
  pluginConfigs?: Record<string, { options?: Record<string, unknown> }>;

  // ===== IM Bot Configuration (legacy) =====
  /** @deprecated Migrated to imBotConfigs[]. Only used for migration. */
  imBotConfig?: import('./types/im').ImBotConfig;
  /** @deprecated Migrated to agents[]. Retained for migration detection + Phase 2 Rust shim. */
  imBotConfigs?: import('./types/im').ImBotConfig[];

  // ===== Global Provider Cache (v0.1.26) =====
  /** Pre-built available providers JSON for IM Bot /provider and /model commands.
   *  Written by rebuildAndPersistAvailableProviders() whenever provider config changes.
   *  Read lazily by Rust IM command handlers. */
  availableProvidersJson?: string;
}

/**
 * Project-level settings (synced to .claude/settings.json)
 * Based on PRD 0.0.4 data persistence spec
 */
export interface ProjectSettings {
  // Permission configuration
  permissions?: {
    mode: string; // SDK permission mode value
    allow?: string[]; // Custom allowed tools
    deny?: string[]; // Custom denied tools
  };
  // Provider environment variables
  env?: Record<string, string>;
}

// Preset providers with ModelEntity structure
/** Anthropic 官方预设模型（订阅和 API 共用）
 *  contextLength / maxOutputTokens：来源 https://platform.claude.com/docs/en/models/overview (2026-09-29)
 *  inputModalities：Anthropic current Claude models all support text+image input.
 *  contextLength > 200K 由 applyContextWindowSuffix 自动加 [1m] 走 SDK 1M 上下文路径。 */
const ANTHROPIC_MODELS: ModelEntity[] = [
  {
    model: 'claude-fable-5-1',
    modelName: 'Claude Fable 5.1',
    modelSeries: 'claude',
    contextLength: 1_000_000,
    maxOutputTokens: 128_000,
    inputModalities: ['text', 'image'],
  },
  {
    model: 'claude-opus-5-5',
    modelName: 'Claude Opus 5.5',
    modelSeries: 'claude',
    contextLength: 1_000_000,
    maxOutputTokens: 128_000,
    inputModalities: ['text', 'image'],
  },
  {
    model: 'claude-sonnet-5-5',
    modelName: 'Claude Sonnet 5.5',
    modelSeries: 'claude',
    contextLength: 1_000_000,
    maxOutputTokens: 128_000,
    inputModalities: ['text', 'image'],
  },
  {
    model: 'claude-haiku-4-5',
    modelName: 'Claude Haiku 4.5',
    modelSeries: 'claude',
    contextLength: 200_000,
    maxOutputTokens: 64_000,
    inputModalities: ['text', 'image'],
  },
  // Legacy options kept selectable for users/accounts that have not moved yet.
  {
    model: 'claude-fable-5',
    modelName: 'Claude Fable 5',
    modelSeries: 'claude',
    contextLength: 1_000_000,
    maxOutputTokens: 128_000,
    inputModalities: ['text', 'image'],
  },
  {
    model: 'claude-opus-5',
    modelName: 'Claude Opus 5',
    modelSeries: 'claude',
    contextLength: 1_000_000,
    maxOutputTokens: 128_000,
    inputModalities: ['text', 'image'],
  },
  {
    model: 'claude-opus-4-8',
    modelName: 'Claude Opus 4.8',
    modelSeries: 'claude',
    contextLength: 1_000_000,
    maxOutputTokens: 128_000,
    inputModalities: ['text', 'image'],
  },
  {
    model: 'claude-sonnet-5',
    modelName: 'Claude Sonnet 5',
    modelSeries: 'claude',
    contextLength: 1_000_000,
    maxOutputTokens: 128_000,
    inputModalities: ['text', 'image'],
  },
  // contextLength: Anthropic Sonnet 4.6 / Opus 4.6 wire-default is 200K. The 1M
  // tier requires the `context-1m-2025-08-07` beta header AND either Tier-4 API
  // spend or a paid "extra usage" toggle on subscription plans. Defaulting to 1M
  // here forced the SDK's `[1m]` 1M code path for everyone, and subscription users hit
  // `Extra usage is required for 1M context · enable extra usage at
  // claude.ai/settings/usage, or use --model to switch to standard context`
  // on every turn (reproduced 2026-05-07 / #392). Opus 4.7+ stays at 1M because
  // Anthropic enables those newer Opus variants on the 1M path by default.
  {
    model: 'claude-sonnet-4-6',
    modelName: 'Claude Sonnet 4.6',
    modelSeries: 'claude',
    contextLength: 200_000,
    maxOutputTokens: 64_000,
    inputModalities: ['text', 'image'],
  },
  {
    model: 'claude-opus-4-7',
    modelName: 'Claude Opus 4.7',
    modelSeries: 'claude',
    contextLength: 1_000_000,
    maxOutputTokens: 128_000,
    inputModalities: ['text', 'image'],
  },
  {
    model: 'claude-opus-4-6',
    modelName: 'Claude Opus 4.6',
    modelSeries: 'claude',
    contextLength: 200_000,
    maxOutputTokens: 128_000,
    inputModalities: ['text', 'image'],
  },
];

/** Anthropic 默认别名显式 pin，避免未来 SDK 模型名录更新时悄悄改变默认模型。 */
const ANTHROPIC_ALIASES = {
  fable: 'claude-fable-5',
  opus: 'claude-opus-4-8',
  sonnet: 'claude-sonnet-5-5',
  haiku: 'claude-haiku-4-5',
} as const;

/** 小米 MiMo 开放平台模型目录（按量付费与 Token Plan 订阅共用，仅端点 / 计费不同）。
 *  规格来源：platform.xiaomimimo.com 模型卡 + Kilo Code 模型页一致（1,048,576 上下文 / 131,072 输出，2026-06）。
 *  contextLength > 200K（SDK 默认窗口）→ applyContextWindowSuffix 自动加 [1m] 走 SDK 1M 上下文路径（#335 起含 200K–1M 中间档）
 *  （MiMo 的 Claude Code 接入文档让手动用户手填 mimo-v2.5-pro[1m]，本产品自动完成；
 *   SDK normalizeModelStringForAPI 在 wire 上再把 [1m] 剥掉，上游收到的是 mimo-v2.5-pro）。 */
const MIMO_MODELS: ModelEntity[] = [
  // mimo-v2.5-pro：旗舰推理 / Agent 模型，官方模型卡 input modality = 纯文本。
  {
    model: 'mimo-v2.5-pro',
    modelName: 'MiMo V2.5 Pro',
    modelSeries: 'xiaomi',
    contextLength: 1_048_576,
    maxOutputTokens: 131_072,
    inputModalities: ['text'],
  },
  // mimo-v2.5：为 Agent 场景而生的原生全模态模型，可同时看 / 听 / 读（图像 / 音频 / 视频）。
  {
    model: 'mimo-v2.5',
    modelName: 'MiMo V2.5',
    modelSeries: 'xiaomi',
    contextLength: 1_048_576,
    maxOutputTokens: 131_072,
    inputModalities: ['text', 'image', 'video', 'audio'],
  },
];

const MIMO_ALIASES = {
  sonnet: 'mimo-v2.5-pro',
  opus: 'mimo-v2.5-pro',
  haiku: 'mimo-v2.5',
} as const;

export const MANAGED_CODEX_MODELS: ModelEntity[] = [];

export function managedCodexModelsFromRuntime(
  runtimeModels: readonly RuntimeModelInfo[] | undefined,
): ModelEntity[] {
  const seen = new Set<string>();
  const models: ModelEntity[] = [];
  for (const runtimeModel of runtimeModels ?? []) {
    const model = runtimeModel.value.trim();
    if (!model || seen.has(model)) continue;
    seen.add(model);
    models.push({
      model,
      modelName: runtimeModel.displayName?.trim() || model,
      modelSeries: 'codex',
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      source: 'discovered',
      supportedReasoningEfforts: runtimeModel.supportedReasoningEfforts,
      defaultReasoningEffort: runtimeModel.defaultReasoningEffort,
      serviceTiers: runtimeModel.serviceTiers,
      defaultServiceTier: runtimeModel.defaultServiceTier,
    });
  }
  return models;
}

export function withManagedCodexRuntimeModels(
  provider: Provider,
  runtimeModels: readonly RuntimeModelInfo[] | undefined,
): Provider {
  const models = managedCodexModelsFromRuntime(runtimeModels);
  const defaultModel = runtimeModels
    ?.find((model) => model.isDefault && model.value.trim())
    ?.value.trim();
  const primaryModel =
    defaultModel && models.some((model) => model.model === defaultModel)
      ? defaultModel
      : (models[0]?.model ?? '');
  return {
    ...provider,
    primaryModel,
    models,
  };
}

export const MANAGED_CODEX_PROVIDER: Provider = {
  id: CODEX_SUBSCRIPTION_PROVIDER_ID,
  name: 'Codex (订阅)',
  subtitle: '使用 ChatGPT Codex 订阅账户',
  vendor: 'OpenAI',
  cloudProvider: 'ChatGPT Subscription',
  type: 'subscription',
  subscriptionAuth: { kind: 'runtime-managed' },
  execution: {
    kind: 'runtime-backed',
    runtime: 'codex',
    source: 'managed-provider',
  },
  primaryModel: '',
  isBuiltin: true,
  config: {},
  models: MANAGED_CODEX_MODELS,
};

export type ManagedCodexProviderReadinessReason =
  | 'developer-gate-off'
  | 'runtime-not-installed'
  | 'runtime-downloading'
  | 'runtime-update-required'
  | 'runtime-error'
  | 'auth-missing'
  | 'auth-logging-in'
  | 'auth-invalid'
  | 'auth-error'
  | 'provider-disabled'
  | 'ready';

export interface ManagedCodexProviderReadiness {
  visible: boolean;
  selectable: boolean;
  reason: ManagedCodexProviderReadinessReason;
  requiredVersion: string;
}

type ManagedCodexConfigLike = Pick<
  AppConfig,
  | 'managedCodexProviderDevGate'
  | 'disabledProviderIds'
  | 'managedCodexRuntimeInstall'
  | 'managedCodexAuth'
>;

export function isManagedCodexProviderGateEnabled(
  config: Pick<AppConfig, 'managedCodexProviderDevGate'>,
): boolean {
  return config.managedCodexProviderDevGate === true;
}

export function shouldAutoUpdateManagedCodexRuntime(
  config: Pick<
    AppConfig,
    'managedCodexProviderDevGate' | 'managedCodexRuntimeInstall'
  >,
): boolean {
  if (!isManagedCodexProviderGateEnabled(config)) return false;
  const install = config.managedCodexRuntimeInstall;
  if (!install?.installedVersion) return false;
  if (
    install.status === 'downloading' ||
    install.status === 'checking' ||
    install.status === 'update-required' ||
    install.status === 'error'
  ) {
    return true;
  }
  if (install.status === 'installed') {
    return install.installedVersion !== MANAGED_CODEX_REQUIRED_RUNTIME.version;
  }
  return false;
}

export function isManagedCodexRuntimeUsable(
  state: ManagedCodexRuntimeInstallState | undefined,
): boolean {
  return state?.usable === true;
}

export function isManagedCodexRequiredRuntimeInstalled(
  state: ManagedCodexRuntimeInstallState | undefined,
): boolean {
  if (!state || state.status !== 'installed') return false;
  const requiredVersion =
    state.requiredVersion ?? MANAGED_CODEX_REQUIRED_RUNTIME.version;
  return (
    requiredVersion === MANAGED_CODEX_REQUIRED_RUNTIME.version &&
    state.installedVersion === MANAGED_CODEX_REQUIRED_RUNTIME.version
  );
}

export function isManagedCodexSubscriptionAuthValid(
  state: ManagedCodexAuthState | undefined,
): boolean {
  return (
    state?.status === 'valid' &&
    (state.authMethod === 'chatgpt' || state.authMethod === 'access-token')
  );
}

export function getManagedCodexProviderReadiness(
  config: ManagedCodexConfigLike,
): ManagedCodexProviderReadiness {
  const requiredVersion = MANAGED_CODEX_REQUIRED_RUNTIME.version;
  if (!isManagedCodexProviderGateEnabled(config)) {
    return {
      visible: false,
      selectable: false,
      reason: 'developer-gate-off',
      requiredVersion,
    };
  }

  const install = config.managedCodexRuntimeInstall;
  if (!isManagedCodexRuntimeUsable(install)) {
    let reason: ManagedCodexProviderReadinessReason = 'runtime-not-installed';
    if (install?.status === 'downloading' || install?.status === 'checking') {
      reason = 'runtime-downloading';
    } else if (
      install?.status === 'update-required' ||
      (install?.installedVersion &&
        install.installedVersion !== requiredVersion)
    ) {
      reason = 'runtime-update-required';
    } else if (install?.status === 'error') {
      reason = 'runtime-error';
    }
    return { visible: true, selectable: false, reason, requiredVersion };
  }

  const auth = config.managedCodexAuth;
  if (!isManagedCodexSubscriptionAuthValid(auth)) {
    let reason: ManagedCodexProviderReadinessReason = 'auth-missing';
    if (auth?.status === 'logging-in') {
      reason = 'auth-logging-in';
    } else if (auth?.status === 'invalid' || auth?.status === 'logged-out') {
      reason = 'auth-invalid';
    } else if (auth?.status === 'error') {
      reason = 'auth-error';
    }
    return { visible: true, selectable: false, reason, requiredVersion };
  }

  if (config.disabledProviderIds?.includes(CODEX_SUBSCRIPTION_PROVIDER_ID)) {
    return {
      visible: true,
      selectable: false,
      reason: 'provider-disabled',
      requiredVersion,
    };
  }

  return { visible: true, selectable: true, reason: 'ready', requiredVersion };
}

export function withManagedCodexProviderCatalog(
  providers: readonly Provider[],
  config: Pick<AppConfig, 'managedCodexProviderDevGate'>,
  runtimeModels?: readonly RuntimeModelInfo[],
): Provider[] {
  const withoutManagedCodex = providers.filter(
    (provider) => provider.id !== CODEX_SUBSCRIPTION_PROVIDER_ID,
  );
  if (!isManagedCodexProviderGateEnabled(config)) return withoutManagedCodex;
  const managedCodexProvider = withManagedCodexRuntimeModels(
    MANAGED_CODEX_PROVIDER,
    runtimeModels,
  );
  const insertAfterIndex = withoutManagedCodex.findIndex(
    (provider) => provider.id === SUBSCRIPTION_PROVIDER_ID,
  );
  if (insertAfterIndex < 0)
    return [...withoutManagedCodex, managedCodexProvider];
  return [
    ...withoutManagedCodex.slice(0, insertAfterIndex + 1),
    managedCodexProvider,
    ...withoutManagedCodex.slice(insertAfterIndex + 1),
  ];
}

/**
 * Apply user additions/removals to bundled provider model catalogs.
 * Kept in shared because provider selection and Admin/CLI validation must
 * consume the same effective model set.
 */
export function mergePresetCustomModels(
  providers: Provider[],
  presetCustomModels: Record<string, PresetModelEntry[]> | undefined,
  presetRemovedModels?: Record<string, string[]>,
): Provider[] {
  const hasCustom =
    presetCustomModels && Object.keys(presetCustomModels).length > 0;
  const hasRemoved =
    presetRemovedModels && Object.keys(presetRemovedModels).length > 0;
  if (!hasCustom && !hasRemoved) return providers;

  return providers.map((provider) => {
    if (!provider.isBuiltin) return provider;
    const customModels = presetCustomModels?.[provider.id];
    const removedIds = presetRemovedModels?.[provider.id];
    if (!customModels?.length && !removedIds?.length) return provider;

    const removedSet = new Set(removedIds ?? []);
    const presetIds = new Set(provider.models.map((model) => model.model));
    const enrichedPresets = provider.models
      .filter((model) => !removedSet.has(model.model))
      .map((preset) =>
        mergePresetModelWithCustomEntry(
          preset,
          customModels?.find((candidate) => candidate.model === preset.model),
        ),
      );
    const newModels = (customModels ?? []).flatMap(entry => {
      // A settings-only row follows its bundled model out of the catalog.
      if (presetIds.has(entry.model) || (entry.source === 'preset' && entry.modelName === undefined)) return [];
      const { presetSettings, ...model } = entry;
      return [{
        ...model,
        modelName: model.modelName ?? model.model,
        modelSeries: model.modelSeries ?? provider.vendor.toLowerCase(),
        ...presetSettings,
      }];
    });
    return { ...provider, models: [...enrichedPresets, ...newModels] };
  });
}

export function applyManagedCodexProviderReadiness(
  providers: readonly Provider[],
  config: ManagedCodexConfigLike,
): Provider[] {
  const readiness = getManagedCodexProviderReadiness(config);
  const runtimeReady =
    readiness.reason === 'ready' || readiness.reason === 'provider-disabled';
  return providers.map((provider) => {
    if (provider.id !== CODEX_SUBSCRIPTION_PROVIDER_ID) return provider;
    return {
      ...provider,
      runtimeReady,
    };
  });
}

export const PRESET_PROVIDERS: Provider[] = [
  {
    id: TOKENDANCE_PROVIDER_ID,
    name: '词元跳动 Token Dance',
    subtitle: '一键注册使用各类模型，最低折扣至50%',
    vendor: 'TokenDance',
    cloudProvider: '官方',
    type: 'api',
    primaryModel: 'deepseek-v4-pro-0813',
    isBuiltin: true,
    modelRouting: 'per-model',
    modelProtocolBaseUrls: {
      'anthropic:messages': 'https://tokendance.space/gateway',
      'openai:responses': 'https://tokendance.space/gateway/v1',
      'openai:chat-completions': 'https://tokendance.space/gateway/v1',
    },
    config: { baseUrl: 'https://tokendance.space/gateway' },
    authType: 'api_key',
    websiteUrl: 'https://tokendance.space',
    modelListUrl: TOKENDANCE_MODEL_LIST_URL,
    models: TOKENDANCE_MODELS,
  },
  {
    id: 'anthropic-sub',
    name: 'Anthropic (订阅)',
    vendor: 'Anthropic',
    cloudProvider: '官方',
    type: 'subscription',
    subscriptionAuth: { kind: 'sdk-native' },
    primaryModel: 'claude-sonnet-5-5',
    isBuiltin: true,
    config: {},
    modelAliases: { ...ANTHROPIC_ALIASES },
    models: ANTHROPIC_MODELS,
  },
  {
    id: XAI_SUBSCRIPTION_PROVIDER_ID,
    name: 'Grok（订阅）',
    subtitle: '使用 Grok 订阅账户额度',
    vendor: 'xAI',
    cloudProvider: '官方',
    type: 'subscription',
    subscriptionAuth: { kind: 'host-managed-oauth' },
    execution: { kind: 'builtin' },
    primaryModel: XAI_SUBSCRIPTION_PRIMARY_MODEL,
    isBuiltin: true,
    apiProtocol: 'openai',
    upstreamFormat: 'responses',
    modelListUrl: `${XAI_SUBSCRIPTION_API_BASE_URL}/models`,
    config: {
      baseUrl: XAI_SUBSCRIPTION_API_BASE_URL,
    },
    modelAliases: {
      fable: XAI_SUBSCRIPTION_PRIMARY_MODEL,
      sonnet: XAI_SUBSCRIPTION_PRIMARY_MODEL,
      opus: XAI_SUBSCRIPTION_PRIMARY_MODEL,
      haiku: 'grok-composer-2.5-fast',
    },
    models: [
      {
        model: XAI_SUBSCRIPTION_PRIMARY_MODEL,
        modelName: 'Grok 4.6',
        modelSeries: 'grok',
        contextLength: 500_000,
        inputModalities: ['text', 'image'],
        outputModalities: ['text'],
        source: 'preset',
      },
      {
        model: 'grok-4.5',
        modelName: 'Grok 4.5',
        modelSeries: 'grok',
        contextLength: 500_000,
        inputModalities: ['text', 'image'],
        outputModalities: ['text'],
        source: 'preset',
      },
      {
        model: 'grok-composer-2.5-fast',
        modelName: 'Grok Composer 2.5 Fast',
        modelSeries: 'grok',
        contextLength: 200_000,
        inputModalities: ['text'],
        outputModalities: ['text'],
        source: 'preset',
      },
    ],
  },
  {
    id: OPENCODE_GO_PROVIDER_ID,
    name: 'OpenCode Go',
    subtitle: '使用 OpenCode Go 订阅的 coding agent 模型额度',
    vendor: 'OpenCode',
    cloudProvider: '官方',
    type: 'api',
    primaryModel: 'minimax-m3',
    isBuiltin: true,
    modelRouting: 'per-model',
    modelProtocolBaseUrls: {
      'anthropic:messages': OPENCODE_GO_BASE_URL,
      'openai:responses': `${OPENCODE_GO_BASE_URL}/v1`,
      'openai:chat-completions': `${OPENCODE_GO_BASE_URL}/v1`,
    },
    config: { baseUrl: OPENCODE_GO_BASE_URL },
    authType: 'api_key',
    websiteUrl: 'https://opencode.ai/docs/go/',
    modelListUrl: OPENCODE_GO_MODEL_LIST_URL,
    models: OPENCODE_GO_MODELS,
  },
  {
    id: 'anthropic-api',
    name: 'Anthropic (API)',
    vendor: 'Anthropic',
    cloudProvider: '官方',
    type: 'api',
    primaryModel: 'claude-sonnet-5-5',
    isBuiltin: true,
    authType: 'both',
    config: {
      baseUrl: 'https://api.anthropic.com',
    },
    modelAliases: { ...ANTHROPIC_ALIASES },
    models: ANTHROPIC_MODELS,
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    vendor: 'DeepSeek',
    cloudProvider: '模型官方',
    type: 'api',
    primaryModel: 'deepseek-flash',
    isBuiltin: true,
    authType: 'auth_token',
    websiteUrl: 'https://platform.deepseek.com',
    modelListUrl: 'https://api.deepseek.com/v1/models',
    config: {
      baseUrl: 'https://api.deepseek.com/anthropic',
      timeout: 600000,
      disableNonessential: true,
    },
    modelAliases: {
      sonnet: 'deepseek-flash',
      opus: 'deepseek-v4-pro',
      haiku: 'deepseek-flash',
    },
    models: [
      // V4.1 Flash 原生支持图像；旧 V4 Flash / Vision Exp 已退役，不再列出兼容别名。
      // https://api-docs.deepseek.com/quick_start/pricing/ (2026-09-16)
      {
        model: 'deepseek-flash',
        modelName: 'DeepSeek V4.1 Flash',
        modelSeries: 'deepseek',
        contextLength: 1_000_000,
        maxOutputTokens: 384_000,
        inputModalities: ['text', 'image'],
      },
      {
        model: 'deepseek-v4-pro',
        modelName: 'DeepSeek V4 Pro',
        modelSeries: 'deepseek',
        contextLength: 1_000_000,
        maxOutputTokens: 384_000,
        inputModalities: ['text'],
      },
    ],
  },
  {
    id: 'moonshot',
    name: 'Moonshot AI',
    vendor: 'Moonshot',
    cloudProvider: '模型官方',
    type: 'api',
    primaryModel: 'kimi-k3',
    isBuiltin: true,
    authType: 'auth_token',
    websiteUrl: 'https://platform.moonshot.cn/console',
    modelListUrl: 'https://api.moonshot.cn/v1/models',
    config: {
      baseUrl: 'https://api.moonshot.cn/anthropic',
    },
    modelAliases: { sonnet: 'kimi-k3', opus: 'kimi-k3', haiku: 'kimi-k3' },
    models: [
      {
        model: 'kimi-k3',
        modelName: 'Kimi K3',
        modelSeries: 'moonshot',
        contextLength: 1_048_576,
        inputModalities: ['text', 'image', 'video'],
      },
      {
        model: 'kimi-k2.6',
        modelName: 'Kimi K2.6',
        modelSeries: 'moonshot',
        contextLength: 262_144,
        maxOutputTokens: 262_144,
        inputModalities: ['text', 'image', 'video'],
      },
      {
        model: 'kimi-k2.7-code',
        modelName: 'Kimi K2.7 Code',
        modelSeries: 'moonshot',
        contextLength: 262_144,
        inputModalities: ['text'],
      },
    ],
  },
  {
    id: 'moonshot-coding',
    name: 'Kimi Code',
    vendor: 'Moonshot',
    cloudProvider: '模型官方',
    type: 'api',
    primaryModel: 'kimi-for-coding',
    isBuiltin: true,
    authType: 'api_key',
    websiteUrl: 'https://www.kimi.com/code',
    config: {
      baseUrl: 'https://api.kimi.com/coding/',
    },
    modelAliases: {
      sonnet: 'kimi-for-coding',
      opus: 'kimi-for-coding',
      haiku: 'kimi-for-coding',
    },
    models: [
      // Kimi Code 由 K2.5 驱动，256K 上下文，支持 screenshot-to-code 等视觉工作流
      // (https://www.kimi.com/resources/kimi-code-introduction)
      {
        model: 'kimi-for-coding',
        modelName: 'Kimi for Coding',
        modelSeries: 'moonshot',
        contextLength: 262_144,
        maxOutputTokens: 65_536,
        inputModalities: ['text', 'image'],
      },
      {
        model: 'k3',
        modelName: 'Kimi K3',
        modelSeries: 'moonshot',
        contextLength: 1_048_576,
        inputModalities: ['text', 'image', 'video'],
      },
      {
        model: 'k3-256k',
        modelName: 'Kimi K3 256K',
        modelSeries: 'moonshot',
        contextLength: 262_144,
        inputModalities: ['text', 'image'],
      },
    ],
  },
  {
    id: 'zhipu',
    name: '智谱 Coding Plan',
    vendor: 'Zhipu',
    cloudProvider: '模型官方',
    type: 'api',
    primaryModel: 'glm-5.3',
    isBuiltin: true,
    authType: 'auth_token',
    websiteUrl: 'https://bigmodel.cn/console/overview',
    modelListUrl: 'https://open.bigmodel.cn/api/paas/v4/models',
    config: {
      baseUrl: 'https://open.bigmodel.cn/api/anthropic',
      timeout: 600000,
      disableNonessential: true,
    },
    modelAliases: { sonnet: 'glm-5.3', opus: 'glm-5.3', haiku: 'glm-5-turbo' },
    models: [
      // GLM-5.3 / 5 Turbo 为纯文本；5.3 Flash 为原生多模态。
      {
        model: 'glm-5.3',
        modelName: 'GLM 5.3',
        modelSeries: 'zhipu',
        contextLength: 1_000_000,
        maxOutputTokens: 131_072,
        inputModalities: ['text'],
      },
      // https://docs.bigmodel.cn/cn/guide/models/vlm/glm-5.3-flash (2026-09-05)
      {
        model: 'glm-5.3-flash',
        modelName: 'GLM 5.3 Flash',
        modelSeries: 'zhipu',
        contextLength: 1_000_000,
        maxOutputTokens: 131_072,
        inputModalities: ['text', 'image', 'video'],
      },
      {
        model: 'glm-5-turbo',
        modelName: 'GLM 5 Turbo',
        modelSeries: 'zhipu',
        contextLength: 202_752,
        maxOutputTokens: 131_072,
        inputModalities: ['text'],
      },
    ],
  },
  {
    // Open BigModel API (OpenAI-protocol chat-completions path). Shares the
    // "Zhipu" vendor + model catalog with the Coding Plan provider above;
    // the distinction is protocol: Coding Plan uses the `/api/anthropic`
    // path (Anthropic-native), this one uses `/api/paas/v4/chat/completions`.
    // Claude Agent SDK execution reaches it through the legacy Bridge; DSH
    // preserves this declared OpenAI Chat protocol and calls it through pi-ai.
    id: 'zhipu-ai',
    name: '智谱 AI',
    vendor: 'Zhipu',
    cloudProvider: '模型官方',
    type: 'api',
    primaryModel: 'glm-5.3',
    isBuiltin: true,
    authType: 'api_key',
    apiProtocol: 'openai',
    websiteUrl: 'https://bigmodel.cn/console/overview',
    modelListUrl: 'https://open.bigmodel.cn/api/paas/v4/models',
    config: {
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      timeout: 600000,
    },
    modelAliases: { sonnet: 'glm-5.3', opus: 'glm-5.3', haiku: 'glm-5-turbo' },
    models: [
      // GLM-5.3 / 5 Turbo 为纯文本；5.3 Flash 为原生多模态。
      {
        model: 'glm-5.3',
        modelName: 'GLM 5.3',
        modelSeries: 'zhipu',
        contextLength: 1_000_000,
        maxOutputTokens: 131_072,
        inputModalities: ['text'],
      },
      // https://docs.bigmodel.cn/cn/guide/models/vlm/glm-5.3-flash (2026-09-05)
      {
        model: 'glm-5.3-flash',
        modelName: 'GLM 5.3 Flash',
        modelSeries: 'zhipu',
        contextLength: 1_000_000,
        maxOutputTokens: 131_072,
        inputModalities: ['text', 'image', 'video'],
      },
      {
        model: 'glm-5-turbo',
        modelName: 'GLM 5 Turbo',
        modelSeries: 'zhipu',
        contextLength: 202_752,
        maxOutputTokens: 131_072,
        inputModalities: ['text'],
      },
    ],
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    vendor: 'MiniMax',
    cloudProvider: '模型官方',
    type: 'api',
    primaryModel: 'MiniMax-M3',
    isBuiltin: true,
    authType: 'auth_token',
    websiteUrl: 'https://platform.minimaxi.com/docs/guides/models-intro',
    config: {
      baseUrl: 'https://api.minimaxi.com/anthropic',
    },
    modelAliases: {
      sonnet: 'MiniMax-M3',
      opus: 'MiniMax-M3',
      haiku: 'MiniMax-M2.7-highspeed',
    },
    models: [
      // MiniMax-M3（2026-06-01 发布）为新旗舰，原生多模态，官方上下文 1M（≥阈值 → 自动 [1m]）。
      // M2.x 全系上下文 = 204,800（200K，官方 api-overview；旧 196,608 与 LiteLLM 的 1M 均为错误值）。
      // 变体 API id 用 -highspeed（"Lightning" 仅营销名，API 不接受）。
      // max output 官方未逐一公布：M3 暂按 M2 系列 128K（待核）。
      {
        model: 'MiniMax-M3',
        modelName: 'MiniMax M3',
        modelSeries: 'minimax',
        contextLength: 1_000_000,
        maxOutputTokens: 131_072,
        inputModalities: ['text', 'image'],
      },
      {
        model: 'MiniMax-M2.7',
        modelName: 'MiniMax M2.7',
        modelSeries: 'minimax',
        contextLength: 204_800,
        maxOutputTokens: 131_072,
        inputModalities: ['text'],
      },
      {
        model: 'MiniMax-M2.7-highspeed',
        modelName: 'MiniMax M2.7 Highspeed',
        modelSeries: 'minimax',
        contextLength: 204_800,
        maxOutputTokens: 131_072,
        inputModalities: ['text'],
      },
    ],
  },
  {
    // 小米 MiMo —— 按量付费（pay-as-you-go）。sk- 形式的 ANTHROPIC_AUTH_TOKEN，按 token 计费走账户余额。
    // 与下方 Token Plan 订阅版拆成两个供应商：端点 / key 前缀 / 计费口径都不同，用户需明确区分。
    id: 'xiaomi-mimo',
    name: '小米 MiMo API',
    vendor: 'Xiaomi',
    cloudProvider: '模型官方',
    type: 'api',
    primaryModel: 'mimo-v2.5-pro',
    isBuiltin: true,
    authType: 'auth_token',
    websiteUrl: 'https://platform.xiaomimimo.com/console/api-keys',
    // Anthropic 兼容路径不暴露 /v1/models，模型发现走 OpenAI 兼容路径（同 deepseek/moonshot）
    modelListUrl: 'https://api.xiaomimimo.com/v1/models',
    config: {
      baseUrl: 'https://api.xiaomimimo.com/anthropic',
      timeout: 600000,
      disableNonessential: true,
    },
    modelAliases: { ...MIMO_ALIASES },
    models: MIMO_MODELS,
  },
  {
    // 小米 MiMo —— Token Plan 订阅套餐。tp- 形式的专属 key，消耗套餐额度而非账户余额。
    // 默认中国区端点；海外用户把 Base URL 改成 token-plan-sgp（新加坡）/ token-plan-ams（欧洲）。
    id: 'xiaomi-mimo-token-plan',
    name: '小米 MiMo Token Plan (CN)',
    vendor: 'Xiaomi',
    cloudProvider: '模型官方',
    type: 'api',
    primaryModel: 'mimo-v2.5-pro',
    isBuiltin: true,
    authType: 'auth_token',
    websiteUrl: 'https://platform.xiaomimimo.com/console',
    modelListUrl: 'https://token-plan-cn.xiaomimimo.com/v1/models',
    config: {
      baseUrl: 'https://token-plan-cn.xiaomimimo.com/anthropic',
      timeout: 600000,
      disableNonessential: true,
    },
    modelAliases: { ...MIMO_ALIASES },
    models: MIMO_MODELS,
  },
  {
    id: 'google-gemini',
    name: 'Google Gemini',
    vendor: 'Google',
    cloudProvider: '模型官方',
    type: 'api',
    primaryModel: 'gemini-3.6-flash',
    isBuiltin: true,
    authType: 'api_key',
    apiProtocol: 'openai',
    maxOutputTokens: 8192,
    websiteUrl: 'https://aistudio.google.com/apikey',
    config: {
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    },
    modelAliases: {
      sonnet: 'gemini-3-pro-preview',
      opus: 'gemini-3-pro-preview',
      haiku: 'gemini-3.6-flash',
    },
    models: [
      // Gemini 全系原生多模态：text + image + video + audio
      {
        model: 'gemini-3.6-flash',
        modelName: 'Gemini 3.6 Flash',
        modelSeries: 'google',
        contextLength: 1_048_576,
        maxOutputTokens: 65_536,
        inputModalities: ['text', 'image', 'video', 'audio'],
      },
      {
        model: 'gemini-3.5-flash-lite',
        modelName: 'Gemini 3.5 Flash-Lite',
        modelSeries: 'google',
        contextLength: 1_048_576,
        maxOutputTokens: 65_536,
        inputModalities: ['text', 'image', 'video', 'audio'],
      },
      {
        model: 'gemini-3-pro-preview',
        modelName: 'Gemini 3 Pro Preview',
        modelSeries: 'google',
        contextLength: 1_048_576,
        maxOutputTokens: 65_536,
        inputModalities: ['text', 'image', 'video', 'audio'],
      },
    ],
  },
  {
    id: 'volcengine',
    name: '火山方舟 Coding Plan',
    vendor: '字节跳动',
    cloudProvider: '云服务商',
    type: 'api',
    primaryModel: 'doubao-seed-2.0-code',
    isBuiltin: true,
    authType: 'auth_token',
    websiteUrl: 'https://console.volcengine.com/',
    config: {
      baseUrl: 'https://ark.cn-beijing.volces.com/api/coding',
      disableNonessential: true,
    },
    modelAliases: {
      sonnet: 'doubao-seed-2.0-code',
      opus: 'doubao-seed-2.0-code',
      haiku: 'doubao-seed-2.0-code',
    },
    models: [
      // doubao-seed-2.0-code: 256K (seed.bytedance.com); Doubao Seed 2.0 全系多模态(text/image/video)
      // 其余 Volcengine 转发上游模型，inputModalities 跟随上游原生能力
      {
        model: 'doubao-seed-2.0-code',
        modelName: 'Doubao Seed 2.0 Code',
        modelSeries: 'volcengine',
        contextLength: 262_144,
        maxOutputTokens: 128_000,
        inputModalities: ['text', 'image', 'video'],
      },
      {
        model: 'glm-4.7',
        modelName: 'GLM 4.7',
        modelSeries: 'volcengine',
        contextLength: 200_000,
        maxOutputTokens: 128_000,
        inputModalities: ['text'],
      },
      {
        model: 'deepseek-v3.2',
        modelName: 'DeepSeek V3.2',
        modelSeries: 'volcengine',
        contextLength: 163_840,
        maxOutputTokens: 163_840,
        inputModalities: ['text'],
      },
      {
        model: 'kimi-k2.5',
        modelName: 'Kimi K2.5',
        modelSeries: 'volcengine',
        contextLength: 262_144,
        maxOutputTokens: 262_144,
        inputModalities: ['text', 'image'],
      },
    ],
  },
  {
    id: 'volcengine-api',
    name: '火山方舟 API调用',
    vendor: '字节跳动',
    cloudProvider: '云服务商',
    type: 'api',
    primaryModel: 'doubao-seed-2-0-pro-260215',
    isBuiltin: true,
    authType: 'auth_token',
    websiteUrl: 'https://console.volcengine.com/',
    config: {
      baseUrl: 'https://ark.cn-beijing.volces.com/api/compatible',
      disableNonessential: true,
    },
    modelAliases: {
      sonnet: 'doubao-seed-2-0-pro-260215',
      opus: 'doubao-seed-2-0-pro-260215',
      haiku: 'doubao-seed-2-0-lite-260428',
    },
    models: [
      // Doubao Seed 2.0 全系多模态：text + image + video（ByteDance Seed 2.0 公告）
      {
        model: 'doubao-seed-2-0-pro-260215',
        modelName: 'Doubao Seed 2.0 Pro',
        modelSeries: 'volcengine',
        contextLength: 256_000,
        maxOutputTokens: 128_000,
        inputModalities: ['text', 'image', 'video'],
      },
      {
        model: 'doubao-seed-2-0-code-preview-260215',
        modelName: 'Doubao Seed 2.0 Code Preview',
        modelSeries: 'volcengine',
        contextLength: 256_000,
        maxOutputTokens: 128_000,
        inputModalities: ['text', 'image', 'video'],
      },
      // Lite 升级到 0428（omni-modal 升级版，取代 -260215）
      {
        model: 'doubao-seed-2-0-lite-260428',
        modelName: 'Doubao Seed 2.0 Lite',
        modelSeries: 'volcengine',
        contextLength: 256_000,
        maxOutputTokens: 128_000,
        inputModalities: ['text', 'image', 'video'],
      },
    ],
  },
  {
    id: 'siliconflow',
    name: '硅基流动SiliconFlow',
    vendor: 'SiliconFlow',
    cloudProvider: '云服务商',
    type: 'api',
    primaryModel: 'Pro/zai-org/GLM-5.1',
    isBuiltin: true,
    authType: 'api_key',
    // SiliconFlow 的 Anthropic 兼容层（baseUrl '/'）对 Kimi K2.5 等模型返回非规范的
    // `thinking` content block，SDK 解析失败抛 'Content block is not a text block'
    // (issue #216, 报告者一日撞 43 次)。OpenAI 兼容层（baseUrl '/v1'）是
    // SiliconFlow 的主营路径，质量稳定，reasoning_content / tool_calls 都标准。
    // 走 OpenAI 协议 → 经 OpenAI Bridge 翻译 → SDK 拿到合法 Anthropic 响应，
    // 顺带复用 translate/messages.ts:33 已有的 Kimi K2.5 reasoning_content 适配。
    apiProtocol: 'openai',
    // 32K 是横跨所有 6 个模型的安全上限（MiniMax M2.5 实际 cap 8K，会被上游
    // 静默截到 8K；Kimi K2.5/K2.6 用足）。SDK 默认会发 Claude-级 max_tokens
    // (≥128K)，Bridge 在 handler.ts:218 用这个值覆盖后再发上游——不配会导致
    // 上游用其默认（≈4K），长输出被截。
    maxOutputTokens: 32768,
    websiteUrl: 'https://cloud.siliconflow.cn/me/models',
    config: {
      baseUrl: 'https://api.siliconflow.cn/v1',
      disableNonessential: true,
    },
    modelAliases: {
      sonnet: 'Pro/zai-org/GLM-5.1',
      opus: 'Pro/moonshotai/Kimi-K2.6',
      haiku: 'stepfun-ai/Step-3.5-Flash',
    },
    models: [
      // SiliconFlow 转发上游，上下文 + 模态都跟随上游原生
      // (Step-3.5-Flash 纯文本，Step3 才是多模态，stepfun.ai/research/step3)
      // 注：`Pro/` 是 SiliconFlow 计费分层前缀，仅部分模型有；上线前最好带 key GET /v1/models 核对 V4/M3 实际 id。
      {
        model: 'Pro/moonshotai/Kimi-K2.6',
        modelName: 'Kimi K2.6',
        modelSeries: 'siliconflow',
        contextLength: 262_144,
        maxOutputTokens: 262_144,
        inputModalities: ['text', 'image', 'video'],
      },
      {
        model: 'Pro/moonshotai/Kimi-K2.5',
        modelName: 'Kimi K2.5',
        modelSeries: 'siliconflow',
        contextLength: 262_144,
        maxOutputTokens: 262_144,
        inputModalities: ['text', 'image'],
      },
      {
        model: 'Pro/zai-org/GLM-5.1',
        modelName: 'GLM 5.1',
        modelSeries: 'siliconflow',
        contextLength: 204_800,
        maxOutputTokens: 131_072,
        inputModalities: ['text'],
      },
      {
        model: 'Pro/deepseek-ai/DeepSeek-V4-Pro',
        modelName: 'DeepSeek V4 Pro',
        modelSeries: 'siliconflow',
        contextLength: 1_000_000,
        maxOutputTokens: 384_000,
        inputModalities: ['text'],
      },
      {
        model: 'Pro/deepseek-ai/DeepSeek-V4-Flash',
        modelName: 'DeepSeek V4 Flash',
        modelSeries: 'siliconflow',
        contextLength: 1_000_000,
        maxOutputTokens: 384_000,
        inputModalities: ['text'],
      },
      {
        model: 'Pro/deepseek-ai/DeepSeek-V3.2',
        modelName: 'DeepSeek V3.2',
        modelSeries: 'siliconflow',
        contextLength: 163_840,
        maxOutputTokens: 163_840,
        inputModalities: ['text'],
      },
      {
        model: 'Pro/MiniMaxAI/MiniMax-M3',
        modelName: 'MiniMax M3',
        modelSeries: 'siliconflow',
        contextLength: 1_000_000,
        maxOutputTokens: 131_072,
        inputModalities: ['text', 'image'],
      },
      {
        model: 'Pro/MiniMaxAI/MiniMax-M2.5',
        modelName: 'MiniMax M2.5',
        modelSeries: 'siliconflow',
        contextLength: 196_608,
        maxOutputTokens: 8_192,
        inputModalities: ['text'],
      },
      {
        model: 'stepfun-ai/Step-3.5-Flash',
        modelName: 'Step 3.5 Flash',
        modelSeries: 'siliconflow',
        contextLength: 262_144,
        maxOutputTokens: 65_536,
        inputModalities: ['text'],
      },
    ],
  },
  {
    id: 'zenmux',
    name: 'ZenMux',
    vendor: 'ZenMux',
    cloudProvider: '云服务商',
    type: 'api',
    primaryModel: 'anthropic/claude-sonnet-4.6',
    isBuiltin: true,
    authType: 'auth_token',
    websiteUrl: 'https://zenmux.ai',
    config: {
      baseUrl: 'https://zenmux.ai/api/anthropic',
      disableNonessential: true,
    },
    modelAliases: {
      sonnet: 'anthropic/claude-sonnet-4.6',
      opus: 'anthropic/claude-opus-4.8',
      haiku: 'bytedance/doubao-seed-2.0-lite',
    },
    models: [
      // ZenMux 聚合路由，上下文 + 模态跟随上游原生；id 已对齐 zenmux.ai/api/v1/models 实测
      // （Doubao 在 ZenMux 的 vendor 前缀是 bytedance，不是 volcengine）。
      {
        model: 'google/gemini-3.1-pro-preview',
        modelName: 'Gemini 3.1 Pro',
        modelSeries: 'google',
        contextLength: 1_048_576,
        maxOutputTokens: 65_536,
        inputModalities: ['text', 'image', 'video', 'audio'],
      },
      {
        model: 'anthropic/claude-sonnet-4.6',
        modelName: 'Claude Sonnet 4.6',
        modelSeries: 'claude',
        contextLength: 1_000_000,
        maxOutputTokens: 64_000,
        inputModalities: ['text', 'image'],
      },
      {
        model: 'anthropic/claude-opus-4.8',
        modelName: 'Claude Opus 4.8',
        modelSeries: 'claude',
        contextLength: 1_000_000,
        maxOutputTokens: 128_000,
        inputModalities: ['text', 'image'],
      },
      {
        model: 'openai/gpt-5.4',
        modelName: 'GPT-5.4',
        modelSeries: 'openai',
        contextLength: 1_050_000,
        maxOutputTokens: 128_000,
        inputModalities: ['text', 'image'],
      },
      {
        model: 'deepseek/deepseek-v4-pro',
        modelName: 'DeepSeek V4 Pro',
        modelSeries: 'deepseek',
        contextLength: 1_000_000,
        maxOutputTokens: 384_000,
        inputModalities: ['text'],
      },
      {
        model: 'bytedance/doubao-seed-2.0-pro',
        modelName: 'Doubao Seed 2.0 Pro',
        modelSeries: 'volcengine',
        contextLength: 256_000,
        maxOutputTokens: 128_000,
        inputModalities: ['text', 'image', 'video'],
      },
      {
        model: 'bytedance/doubao-seed-2.0-lite',
        modelName: 'Doubao Seed 2.0 Lite',
        modelSeries: 'volcengine',
        contextLength: 256_000,
        maxOutputTokens: 128_000,
        inputModalities: ['text', 'image', 'video'],
      },
      {
        model: 'minimax/minimax-m3',
        modelName: 'MiniMax M3',
        modelSeries: 'minimax',
        contextLength: 512_000,
        maxOutputTokens: 131_072,
        inputModalities: ['text', 'image'],
      },
      {
        model: 'moonshotai/kimi-k2.6',
        modelName: 'Kimi K2.6',
        modelSeries: 'moonshot',
        contextLength: 262_144,
        maxOutputTokens: 262_144,
        inputModalities: ['text', 'image', 'video'],
      },
      {
        model: 'z-ai/glm-5.1',
        modelName: 'GLM 5.1',
        modelSeries: 'zhipu',
        contextLength: 204_800,
        maxOutputTokens: 131_072,
        inputModalities: ['text'],
      },
    ],
  },
  {
    id: 'aliyun-bailian-coding',
    name: '阿里云百炼 Coding Plan',
    vendor: '阿里云',
    cloudProvider: '云服务商',
    type: 'api',
    primaryModel: 'qwen3.7-plus',
    isBuiltin: true,
    authType: 'auth_token',
    websiteUrl: 'https://bailian.console.aliyun.com/',
    config: {
      baseUrl: 'https://coding.dashscope.aliyuncs.com/apps/anthropic',
    },
    modelAliases: {
      sonnet: 'qwen3.7-plus',
      opus: 'qwen3.7-plus',
      haiku: 'qwen3.7-plus',
    },
    models: [
      // qwen3.7-plus 为当前官方推荐旗舰（1M 上下文，原生多模态）；3.5-plus 落后两代但仍在白名单保留。
      // qwen3-coder-plus 为编码专用（1M）。其余为 Coding Plan 转发的三方模型，跟随上游原生模态。
      {
        model: 'qwen3.7-plus',
        modelName: 'Qwen 3.7 Plus',
        modelSeries: 'aliyun',
        contextLength: 1_048_576,
        maxOutputTokens: 65_536,
        inputModalities: ['text', 'image', 'video'],
      },
      {
        model: 'qwen3-coder-plus',
        modelName: 'Qwen3 Coder Plus',
        modelSeries: 'aliyun',
        contextLength: 1_048_576,
        maxOutputTokens: 65_536,
        inputModalities: ['text'],
      },
      {
        model: 'qwen3.5-plus',
        modelName: 'Qwen 3.5 Plus',
        modelSeries: 'aliyun',
        contextLength: 991_808,
        maxOutputTokens: 65_536,
        inputModalities: ['text', 'image', 'video'],
      },
      {
        model: 'kimi-k2.5',
        modelName: 'Kimi K2.5',
        modelSeries: 'aliyun',
        contextLength: 262_144,
        maxOutputTokens: 262_144,
        inputModalities: ['text', 'image'],
      },
      {
        model: 'glm-5',
        modelName: 'GLM 5',
        modelSeries: 'aliyun',
        contextLength: 200_000,
        maxOutputTokens: 128_000,
        inputModalities: ['text'],
      },
      {
        model: 'MiniMax-M2.5',
        modelName: 'MiniMax M2.5',
        modelSeries: 'aliyun',
        contextLength: 196_608,
        maxOutputTokens: 8_192,
        inputModalities: ['text'],
      },
    ],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    vendor: 'OpenRouter',
    cloudProvider: '云服务商',
    type: 'api',
    primaryModel: 'google/gemini-3.1-pro-preview',
    isBuiltin: true,
    authType: 'auth_token_clear_api_key',
    websiteUrl: 'https://openrouter.ai/',
    config: {
      baseUrl: 'https://openrouter.ai/api',
    },
    modelAliases: {
      sonnet: 'google/gemini-3.1-pro-preview',
      opus: 'google/gemini-3.1-pro-preview',
      haiku: 'google/gemini-3-flash-preview',
    },
    models: [
      // OpenRouter 自身路由，模态直接来自 OpenRouter `architecture.input_modalities`
      {
        model: 'google/gemini-3.1-flash-lite-preview',
        modelName: 'Gemini 3.1 Flash Lite',
        modelSeries: 'google',
        contextLength: 1_048_576,
        maxOutputTokens: 65_536,
        inputModalities: ['text', 'image', 'video', 'audio'],
      },
      {
        model: 'google/gemini-3-flash-preview',
        modelName: 'Gemini 3 Flash',
        modelSeries: 'google',
        contextLength: 1_048_576,
        maxOutputTokens: 65_535,
        inputModalities: ['text', 'image', 'video', 'audio'],
      },
      {
        model: 'google/gemini-3.1-pro-preview',
        modelName: 'Gemini 3.1 Pro',
        modelSeries: 'google',
        contextLength: 1_048_576,
        maxOutputTokens: 65_536,
        inputModalities: ['text', 'image', 'video', 'audio'],
      },
      {
        model: 'anthropic/claude-sonnet-4.6',
        modelName: 'Claude Sonnet 4.6',
        modelSeries: 'claude',
        contextLength: 1_000_000,
        maxOutputTokens: 64_000,
        inputModalities: ['text', 'image'],
      },
      // claude-opus-4.6 已落后两代 → 升级到当前旗舰 4.8
      {
        model: 'anthropic/claude-opus-4.8',
        modelName: 'Claude Opus 4.8',
        modelSeries: 'claude',
        contextLength: 1_000_000,
        maxOutputTokens: 128_000,
        inputModalities: ['text', 'image'],
      },
      {
        model: 'anthropic/claude-haiku-4.5',
        modelName: 'Claude Haiku 4.5',
        modelSeries: 'claude',
        contextLength: 200_000,
        maxOutputTokens: 64_000,
        inputModalities: ['text', 'image'],
      },
      {
        model: 'openai/gpt-5.4',
        modelName: 'GPT-5.4',
        modelSeries: 'openai',
        contextLength: 1_050_000,
        maxOutputTokens: 128_000,
        inputModalities: ['text', 'image'],
      },
      {
        model: 'openai/gpt-5.4-pro',
        modelName: 'GPT-5.4 Pro',
        modelSeries: 'openai',
        contextLength: 1_050_000,
        maxOutputTokens: 128_000,
        inputModalities: ['text', 'image'],
      },
      {
        model: 'openai/gpt-5.3-codex',
        modelName: 'GPT-5.3 Codex',
        modelSeries: 'openai',
        contextLength: 272_000,
        maxOutputTokens: 128_000,
        inputModalities: ['text', 'image'],
      },
      {
        model: 'openai/gpt-5.3-chat',
        modelName: 'GPT-5.3 Chat',
        modelSeries: 'openai',
        contextLength: 128_000,
        maxOutputTokens: 16_384,
        inputModalities: ['text', 'image'],
      },
      {
        model: 'deepseek/deepseek-v4-pro',
        modelName: 'DeepSeek V4 Pro',
        modelSeries: 'deepseek',
        contextLength: 1_000_000,
        maxOutputTokens: 384_000,
        inputModalities: ['text'],
      },
      {
        model: 'moonshotai/kimi-k2.6',
        modelName: 'Kimi K2.6',
        modelSeries: 'moonshot',
        contextLength: 262_144,
        maxOutputTokens: 262_144,
        inputModalities: ['text', 'image', 'video'],
      },
    ],
  },
];

// ===== MCP Server Configuration Types =====

/**
 * MCP Server type
 */
export type McpServerType = 'stdio' | 'sse' | 'http';

/**
 * MCP Server definition - unified configuration for all MCP server types
 */
export interface McpServerDefinition {
  id: string;
  name: string; // Display name
  description?: string; // Feature description
  type: McpServerType;

  /**
   * Opaque, non-secret revision of product-owned runtime settings that are not
   * represented as MCP argv/env. It participates in Runtime generation
   * fingerprints but is never executed or persisted as user-authored config.
   */
  runtimeConfigRevision?: string;

  // stdio configuration
  command?: string; // Command to run (e.g., 'npx')
  args?: string[]; // Command arguments
  env?: Record<string, string>; // Environment variables

  // sse/http configuration
  url?: string;
  headers?: Record<string, string>;

  // Metadata
  isBuiltin: boolean; // Is a preset MCP
  isFree?: boolean; // No API key / paid service required
  requiresConfig?: string[]; // Required config fields (e.g., API keys)
  websiteUrl?: string; // Website for API key registration
  configHint?: string; // Help text shown in settings dialog (e.g., "去官网注册获取 API Key")
  /**
   * Platforms this preset supports. Undefined = all platforms.
   * Values match `process.platform` / `NodeJS.Platform`
   * (`'darwin' | 'win32' | 'linux'`). Presets with a set platforms list are
   * filtered out of the catalogue on non-matching hosts — both in the
   * renderer `mcpService.ts` and the sidecar `admin-config.ts` so the UI
   * and the effective server list stay in sync.
   */
  platforms?: NodeJS.Platform[];
}

/**
 * MCP Server status (runtime)
 */
export type McpServerStatus =
  | 'connected'
  | 'failed'
  | 'needs-auth'
  | 'pending'
  | 'disabled';

/**
 * MCP enable error type (returned by /api/mcp/enable)
 */
export type McpEnableErrorType =
  | 'command_not_found'
  | 'warmup_failed'
  | 'package_not_found'
  | 'runtime_error'
  | 'connection_failed'
  | 'unknown';

/**
 * MCP enable error response
 */
export interface McpEnableError {
  type: McpEnableErrorType;
  message: string;
  command?: string;
  runtimeName?: string;
  downloadUrl?: string;
}

/**
 * Preset MCP servers that come bundled with the app
 */
export const PRESET_MCP_SERVERS: McpServerDefinition[] = [
  {
    id: STANDARD_PLAYWRIGHT_MCP_ID,
    name: 'Playwright 浏览器',
    description: '标准 Playwright MCP，支持自定义浏览器与运行参数',
    type: 'stdio',
    command: 'npx',
    args: [PLAYWRIGHT_MCP_PACKAGE_SPEC],
    isBuiltin: true,
    isFree: true,
  },
  {
    id: MANAGED_BROWSER_MCP_ID,
    name: '浏览器',
    description: 'MyAgents 托管的 Chromium，支持多对话隔离与登录状态复用',
    type: 'stdio',
    // Product-owned sentinel. Runtime adapters project only this preset to the
    // authenticated application Browser Host; it is never spawned as stdio.
    command: '__browser_host__',
    args: [],
    isBuiltin: true,
    isFree: true,
  },
  {
    id: 'ddg-search',
    name: 'DuckDuckGo 搜索引擎',
    description:
      '无需 API Key。受 DuckDuckGo 频率限制（≤1次/秒，≤15000次/月），高频使用可能返回 400 错误',
    type: 'stdio',
    command: 'uvx',
    args: ['duckduckgo-mcp-server'],
    isBuiltin: true,
    isFree: true,
  },
  {
    id: 'tavily-search',
    name: 'Tavily 搜索引擎',
    description:
      '专为 AI 优化的全网搜索，返回结构化结果。免费 1000 次/月，无需信用卡',
    type: 'http',
    url: 'https://mcp.tavily.com/mcp/',
    headers: { Authorization: 'Bearer {{TAVILY_API_KEY}}' },
    isBuiltin: true,
    requiresConfig: ['TAVILY_API_KEY'],
    websiteUrl: 'https://app.tavily.com/home',
    configHint: '免费注册即可获取 API Key（1000 次/月，无需信用卡）',
  },
  {
    id: 'gemini-image',
    name: 'Nano Banana 图片生成',
    description: '支持图片生成与多轮编辑（基于 Gemini Nano Banana）',
    type: 'stdio',
    command: '__builtin__',
    args: [],
    isBuiltin: true,
    requiresConfig: ['GEMINI_API_KEY'],
    websiteUrl: 'https://aistudio.google.com/apikey',
    configHint: '在 Google AI Studio 一键创建 API Key',
  },
  {
    id: 'edge-tts',
    name: 'Edge TTS 语音合成',
    description:
      '免费文字转语音，支持 400+ 语音（基于 Microsoft Edge TTS，无需 API Key）',
    type: 'stdio',
    command: '__builtin__',
    args: [],
    isBuiltin: true,
    isFree: true,
  },
];

// ===== MCP OAuth 2.0 Types =====

/**
 * OAuth 2.0 configuration — see ManualOAuthConfig for manual mode,
 * McpOAuthState (mcp-oauth/types.ts) for backend state.
 */

/** OAuth status for display in the UI */
export type McpOAuthStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'expired'
  | 'error';

/** Result of probing an MCP server for OAuth requirements */
export type OAuthProbeResult =
  | { required: false }
  | { required: true; supportsDynamicRegistration: boolean; scopes?: string[] };

/** Manual OAuth config (advanced fallback when dynamic registration unavailable) */
export interface ManualOAuthConfig {
  clientId: string;
  clientSecret?: string;
  callbackPort?: number;
  scopes?: string[];
  authorizationUrl?: string;
  tokenUrl?: string;
}

/**
 * MCP discovery links
 */
export const MCP_DISCOVERY_LINKS = [
  { name: 'MCP.SO', url: 'https://mcp.so/' },
  { name: '智谱MCP', url: 'https://bigmodel.cn/marketplace/index/mcp' },
];

/**
 * Get preset MCP server by ID
 */
export function getPresetMcpServer(
  id: string,
): McpServerDefinition | undefined {
  return PRESET_MCP_SERVERS.find((s) => s.id === id);
}

/**
 * Get effective model aliases for a provider (preset defaults merged with user overrides).
 * Anthropic providers don't need aliases (SDK natively supports their models).
 */
export function getEffectiveModelAliases(
  provider: Provider,
  userOverrides?: Record<string, ModelAliases>,
): ModelAliases | undefined {
  // Anthropic providers don't need alias mapping
  if (provider.id === 'anthropic-sub' || provider.id === 'anthropic-api')
    return undefined;
  const defaults = provider.modelAliases ?? {};
  const overrides = userOverrides?.[provider.id];
  if (overrides) {
    // User has explicit overrides — merge with defaults (overrides win, including empty strings)
    return completeModelAliases({ ...defaults, ...overrides });
  }
  // No user overrides — return preset defaults if any
  const completedDefaults = completeModelAliases(defaults);
  if (completedDefaults) return completedDefaults;
  // Fallback: no preset aliases and no user overrides — use provider's first model or primaryModel
  // so sub-agents (model: "fable"/"sonnet"/"opus"/"haiku") don't send raw claude-* to the third-party API.
  const fallbackModel = provider.primaryModel || provider.models?.[0]?.model;
  return completeModelAliases(undefined, fallbackModel);
}

export const DEFAULT_CONFIG: AppConfig = {
  defaultProviderId: undefined, // No default — resolved at runtime from first available provider
  defaultPermissionMode: 'auto',
  backgroundAgentPermissionMode: 'inherit', // background agents inherit granted perms; nothing wider (#264)
  themeId: DEFAULT_THEME_ID,
  themeSelectionExplicit: false,
  appearanceMode: DEFAULT_APPEARANCE_MODE,
  markdownReadingSize: normalizeMarkdownReadingSize(undefined),
  uiLanguage: 'system',
  minimizeToTray: true, // 默认开启最小化到托盘
  forceWakeLock: false, // 默认关闭常开阻睡（智能模式仍在跑，覆盖 AI 工作期间）
  chatQueueResponseMode: 'realtime',
  showDevTools: false,
  showChatHistoryEntry: false,
  openChatLinksInSystemBrowser: false,
  teamAiPanelEnabled: false,
  teamSpaceDevGate: true, // 默认开放协作空间；开发者可关闭
  agentNetworkSelfhostDevGate: false,
  spaceEnvironment: 'production',
  managedCodexProviderDevGate: true, // 默认开放 Codex 订阅 Provider；只有显式 true 才启用
  floatingBallDevGate: true,
  floatingBallEnabled: false,
  floatingBallHoverPeekEnabled: true,
  liteLLMModelDataRefresh: true, // 默认开启 LiteLLM 模型数据兜底刷新（开发者可关）
  claudeTranscriptCleanupPeriodDays:
    DEFAULT_CLAUDE_TRANSCRIPT_CLEANUP_PERIOD_DAYS,
  autoStart: false, // 默认不开启开机启动
  osNotifications: true, // 默认开启系统通知
  notificationSound: true, // 默认开启通知声音
  notificationBadge: false, // 默认关闭通知数字提示（待验证稳定后再恢复默认开启）
  globalSummonShortcut: {
    enabled: true,
    accelerator: 'CmdOrCtrl+Shift+M',
  },
};

/** Default accelerator string for the global summon shortcut (PRD 0.2.16).
 *  Mirrors the Rust constant `global_shortcut::DEFAULT_ACCELERATOR`. */
export const DEFAULT_SUMMON_ACCELERATOR = 'CmdOrCtrl+Shift+M';
