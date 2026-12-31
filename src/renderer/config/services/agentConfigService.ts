import { MAX_WORKER_AGENTS, normalizeWorkerAgent, type WorkerAgentDraft } from '../../../shared/workerAgents';
import { initialAgentRuntime } from '../../../shared/integrated-runtimes/distribution-policy';
import { getDefaultRuntimePermissionMode, resolveEffectiveRuntime, runtimeSourceForRuntimeType } from '../../../shared/types/runtime';
import { resolveAgentConfigMutation, type AgentConfigMutation, type ReasoningEffortSource } from '../../../shared/agentConfigMutation';
import { applyBuiltinBrowserExecutionToolToggle, hasBrowserSelectionConflict, introducesBrowserSelectionConflict, projectBrowserSelection } from '../../../shared/browserTools';
// Agent config service — CRUD helpers, migration from ImBotConfigs
import type { AppConfig, McpServerDefinition, Project, WorkspaceTemplateAgentDefaults } from '../types';
import { applyProviderEnablementAndOrder, applyProviderModelOverrides, CODEX_SUBSCRIPTION_PROVIDER_ID, getEffectiveModelAliases, isProjectArchived, isProjectVisibleToUser } from '../types';
import {
  channelExecutionConfigChangeError,
  type AgentConfig,
  type ChannelConfig,
  type ChannelOverrides,
} from '../../../shared/types/agent';
import type { ImBotConfig } from '../../../shared/types/im';
import {
  agentUsesManagedCodexProvider,
  managedCodexAgentModel,
  managedCodexAgentPermission,
} from '../../../shared/providerExecution';
import type { NotificationConfig } from '../../../shared/types/task';
import { type RuntimeConfig, type RuntimeType } from '../../../shared/types/runtime';
import {
  atomicModifyConfig,
  loadAppConfig,
  notifyConfigChanged,
  type ConfigChangeNotification,
} from './appConfigService';
import {
  loadProjects,
  patchProjectInIntent,
  type ProjectAgentReconciliation,
  type ProjectPatch,
  reconcileProjectAgentMode,
  openProjectsForUpdate,
} from './projectService';
import { withAgentConfigIntentLock, withProjectsLock } from './configStore';
import { getAllMcpServersFromConfig } from './mcpService';
import { normalizeWorkspacePathIdentity, workspacePathsEqual } from '../../../shared/workspacePath';
import {
  buildAgentForProject,
  reconcileAgentWorkspaceIdentities,
  resolveAgentWorkspaceProjections,
  type AgentWorkspaceIdentityDiagnostic,
  type ResolvedAgentWorkspaceProjection,
} from '../../../shared/agentWorkspaceIdentity';
import { readLegacyImBotWorkspacePath } from '../../../shared/legacyAgentWorkspace';
import { buildProactiveAgentTogglePatch, freshPrimaryImAutoBindPatch, resolveAgentWorkspaceMode, teamMemorySettings } from '../../../shared/proactiveAgentPolicy';
import { apiPostJson } from '@/api/apiFetch';
import { recordCommittedAgentImDefaults } from '../agentImSyncChanges';
import { modelEffortChoices, normalizeReasoningEffort, reasoningEffortForProviderModel } from '../../../shared/reasoningEffort';
import { projectProvidersForRuntime } from '../../../shared/runtimeProviderProjection';

export {
  buildAgentForProject,
  resolveAgentDefaultsForProject,
  type BuildAgentForProjectOptions,
} from '../../../shared/agentWorkspaceIdentity';

// ============= Query Helpers =============

export async function removeAgentWorkspace(agentId: string, expectedProjectId: string | null): Promise<void> {
  await apiPostJson('/api/admin/agent/remove', { id: agentId, expectedProjectId, confirmed: true });
}

export function getAgentById(config: AppConfig, agentId: string): AgentConfig | undefined {
  return config.agents?.find(a => a.id === agentId);
}

export function getChannelById(agent: AgentConfig, channelId: string): ChannelConfig | undefined {
  return agent.channels?.find(c => c.id === channelId);
}

export type OpenClawPluginConfigMutation =
  | { type: 'set'; key: string; value: unknown }
  | { type: 'delete'; key: string };

export function applyOpenClawPluginConfigMutation(
  current: Record<string, unknown> | undefined,
  mutation: OpenClawPluginConfigMutation,
): Record<string, unknown> {
  const next = { ...(current ?? {}) };
  if (mutation.type === 'set') next[mutation.key] = mutation.value;
  else delete next[mutation.key];
  return next;
}

/**
 * Whether a channel has the credentials its runtime needs to start — mirrors the
 * per-type requirements ChannelWizard enforces at creation. Single source of truth
 * for "can this channel be enabled", shared by the detail-view toggle (specific
 * toast) and `startAndEnableAgentChannel` (hard guard). Refusing to enable a
 * credential-less channel prevents persisting `enabled=true` for something
 * `auto_start_all_enabled_agent_channels` would then fail to launch on every boot.
 */
export function channelHasCredentials(ch: ChannelConfig): boolean {
  if (ch.type === 'feishu') return Boolean(ch.feishuAppId && ch.feishuAppSecret);
  if (ch.type === 'dingtalk') return Boolean(ch.dingtalkClientId && ch.dingtalkClientSecret);
  if (ch.type.startsWith('openclaw:')) return Boolean(ch.openclawPluginId);
  return Boolean(ch.botToken);
}

export function getProjectAgent(
  config: AppConfig,
  projects: readonly Project[],
  workspacePath: string,
): AgentConfig | undefined {
  const matches = projects.filter(project => workspacePathsEqual(project.path, workspacePath));
  if (matches.length !== 1 || !matches[0].agentId) return undefined;
  return getAgentById(config, matches[0].agentId);
}

export function supportsPrimarySession(config: AppConfig, project: Project | undefined | null): boolean {
  const agent = project?.agentId ? getAgentById(config, project.agentId) : undefined;
  return !!agent && !!project && !project.archivedAt && resolveAgentWorkspaceMode({ purpose: project.purpose, enabled: agent.enabled }) !== 'standard';
}

/** Resolve the switch both for display and at form confirmation. A staged
 * schedule may be sent after the workspace has changed roles. */
export function primaryNotificationChecked(
  config: AppConfig, project: Project | undefined | null, value?: NotificationConfig, defaultOnPersonal = true,
): boolean {
  if (!project || !supportsPrimarySession(config, project)) return false;
  const recipient = project.purpose === 'team-ai' ? project.agentId : undefined;
  return value?.primarySession === undefined
    ? defaultOnPersonal && !recipient
    : value.primarySession && value.primaryTeamAgentId === recipient;
}

async function resolvePersistedAgentWorkspace(
  agentId: string,
): Promise<ResolvedAgentWorkspaceProjection<Project, AgentConfig>> {
  const [config, projects] = await Promise.all([loadAppConfig(), loadProjects()]);
  const result = resolveAgentWorkspaceProjections(projects, config.agents ?? []);
  const diagnostic = result.diagnostics.find(item => item.agentIds.includes(agentId));
  if (diagnostic) throw new Error(diagnostic.message);
  const projection = result.agentProjections.find(item => item.agentId === agentId);
  if (!projection) throw new Error(`Agent '${agentId}' has no resolvable workspace.`);
  return projection;
}

export async function assertAgentWorkspaceNotArchived(
  agentId: string,
): Promise<ResolvedAgentWorkspaceProjection<Project, AgentConfig>> {
  const projection = await resolvePersistedAgentWorkspace(agentId);
  const archivedProject = projection.project && isProjectArchived(projection.project)
    ? projection.project
    : undefined;
  if (!archivedProject) return projection;
  const name = archivedProject.displayName || archivedProject.name || archivedProject.path;
  throw new Error(`Agent workspace "${name}" is archived. Unarchive it before enabling proactive Agent channels.`);
}

// ============= Agent Creation Helpers =============

// ============= Migration: ImBotConfigs → Agents =============

/**
 * Migrate legacy imBotConfigs[] to agents[].
 * Only Project-backed groups migrate. Groups without a canonical Project stay
 * in imBotConfigs so credentials and legacy auto-start behavior remain intact.
 */
export function migrateImBotConfigsToAgents(config: AppConfig, projects: Project[]): AppConfig {
  const bots = config.imBotConfigs;
  if (!bots || bots.length === 0) return config;

  const groups = new Map<string, ImBotConfig[]>();
  for (const bot of bots) {
    const rawPath = readLegacyImBotWorkspacePath(bot) ?? config.defaultWorkspacePath;
    const key = normalizeWorkspacePathIdentity(rawPath ?? '');
    const group = groups.get(key) || [];
    group.push(bot);
    groups.set(key, group);
  }

  let agents = [...(config.agents ?? [])];
  const remainingBots: ImBotConfig[] = [];
  let migratedCount = 0;

  for (const [workspaceKey, groupBots] of groups) {
    const primary = groupBots[0];
    const matchingProjects = workspaceKey
      ? projects.filter(project => normalizeWorkspacePathIdentity(project.path || '') === workspaceKey)
      : [];
    if (matchingProjects.length !== 1) {
      remainingBots.push(...groupBots);
      continue;
    }
    const project = matchingProjects[0];
    const resolution = reconcileAgentWorkspaceIdentities(projects, agents, {
      projectIds: new Set([project.id]),
      buildAgent: (_source, requestedId): AgentConfig => ({
        id: requestedId || crypto.randomUUID(),
        name: primary.name || project.displayName || project.name,
        // Legacy standalone bots only supported the SDK.
        ...initialAgentRuntime(),
        enabled: groupBots.some(bot => bot.enabled),
        providerId: primary.providerId,
        model: primary.model,
        providerEnvJson: primary.providerEnvJson,
        permissionMode: primary.permissionMode,
        mcpEnabledServers: primary.mcpEnabledServers,
        heartbeat: primary.heartbeat,
        channels: [],
        setupCompleted: primary.setupCompleted,
      }),
    });
    const agent = resolution.identities.find(item => item.projectId === project.id)?.agent;
    const owners = (id: string) => agents.flatMap(candidate => (candidate.channels ?? [])
      .filter(channel => channel.id === id).map(channel => ({ agentId: candidate.id, channel })));
    const unsupported = !agent || new Set(groupBots.map(bot => bot.id)).size !== groupBots.length
      || groupBots.some(bot => {
        const existing = owners(bot.id);
        if (existing.length) {
          // ID alone is not proof that these credentials were migrated. Duplicate
          // IDs or changed credentials must remain available for explicit recovery.
          return existing.length !== 1 || existing[0].agentId !== agent.id
            || existing[0].channel.type !== bot.platform
            || (['botToken', 'feishuAppId', 'feishuAppSecret', 'dingtalkClientId',
              'dingtalkClientSecret', 'openclawPluginId', 'openclawPluginConfig'] as const)
              .some(key => JSON.stringify(existing[0].channel[key] || null) !== JSON.stringify(bot[key] || null));
        }
        // Legacy Bot cannot express external runtime or clear an inherited value.
        // Keep unsupported data rather than changing its behavior during migration.
        return (agent.runtime && agent.runtime !== 'builtin')
          || ['providerId', 'model', 'providerEnvJson'].some(key =>
            JSON.stringify(bot[key as keyof ImBotConfig]) !== JSON.stringify(agent[key as keyof AgentConfig]))
          || JSON.stringify(bot.mcpEnabledServers ?? []) !== JSON.stringify(agent.mcpEnabledServers ?? [])
          || JSON.stringify(bot.heartbeat ?? null) !== JSON.stringify(agent.heartbeat ?? null);
      });
    if (unsupported || !agent) {
      remainingBots.push(...groupBots);
      console.warn(`[agentConfigService] IM migration deferred for Project '${project.id}': identity or legacy configuration needs explicit resolution`);
      continue;
    }
    agents = resolution.agents;
    projects.splice(0, projects.length, ...resolution.projects);

    // Build channels from each bot
    const channels: ChannelConfig[] = groupBots.filter(bot => owners(bot.id).length === 0).map(bot => {
      // Compare against the actual target Agent, which may predate this migration.
      const overrides: ChannelOverrides = {};
      let hasOverrides = false;

      if (bot.groupToolsDeny && bot.groupToolsDeny.length > 0) {
        overrides.toolsDeny = bot.groupToolsDeny;
        hasOverrides = true;
      }

      return {
        id: bot.id, // Reuse bot ID as channel ID for continuity
        type: bot.platform,
        name: bot.name,
        enabled: bot.enabled,
        botToken: bot.botToken || undefined,
        telegramUseDraft: bot.telegramUseDraft,
        feishuAppId: bot.feishuAppId,
        feishuAppSecret: bot.feishuAppSecret,
        dingtalkClientId: bot.dingtalkClientId,
        dingtalkClientSecret: bot.dingtalkClientSecret,
        dingtalkUseAiCard: bot.dingtalkUseAiCard,
        dingtalkCardTemplateId: bot.dingtalkCardTemplateId,
        openclawPluginId: bot.openclawPluginId,
        openclawNpmSpec: bot.openclawNpmSpec,
        openclawPluginConfig: bot.openclawPluginConfig,
        openclawManifest: bot.openclawManifest,
        allowedUsers: bot.allowedUsers,
        userDisplayNames: bot.userDisplayNames,
        accessMode: bot.accessMode,
        blockedUserIds: bot.blockedUserIds,
        blockedGroupIds: bot.blockedGroupIds,
        groupPermissions: bot.groupPermissions,
        groupActivation: bot.groupActivation,
        overrides: hasOverrides ? overrides : undefined,
        setupCompleted: bot.setupCompleted,
      } satisfies ChannelConfig;
    });
    if (channels.length > 0) {
      const index = agents.findIndex(candidate => candidate.id === agent!.id);
      agents[index] = {
        ...agent,
        enabled: agent.enabled || groupBots.some(bot => bot.enabled),
        channels: [...(agent.channels ?? []), ...channels],
      };
    }
    migratedCount += groupBots.length;
  }

  config.agents = agents;
  config.imBotConfigs = remainingBots;

  if (migratedCount > 0) {
    console.log(`[agentConfigService] Migrated ${migratedCount} Project-backed ImBotConfig(s); preserved ${remainingBots.length} legacy config(s)`);
  }
  return config;
}

// ============= BasicAgent Auto-Creation (v0.1.49) =============

/**
 * Ensure every Project has a linked AgentConfig (basicAgent).
 * Runs at startup after migrateImBotConfigsToAgents().
 *
 * - Projects without agentId → create basicAgent with AI fields copied from Project
 * - Projects with agentId but orphaned (agent deleted) → recreate basicAgent
 * - Projects already linked to a valid agent → skip
 *
 * Returns { changed } so caller can decide whether to persist.
 */
export function ensureAllProjectsHaveAgent(
  config: AppConfig,
  projects: Project[],
  defaultPermissionMode?: string,
): { changed: boolean } {
  const result = reconcileAgentWorkspaceIdentities(projects, config.agents ?? [], {
    buildAgent: (project, requestedAgentId) => buildAgentForProject(project, {
      agentId: requestedAgentId,
      newAgentIntegratedRuntime: config.newAgentIntegratedRuntime,
      defaultPermissionMode,
    }),
  });
  if (!result.changed) return { changed: false };

  config.agents = result.agents;
  projects.splice(0, projects.length, ...result.projects);
  console.log(
    `[agentConfigService] ensureAllProjectsHaveAgent: created ${result.createdAgentIds.length} basicAgent(s), total agents: ${result.agents.length}`,
  );
  return { changed: true };
}

export interface PersistedAgentWorkspaceIdentityResult {
  config: AppConfig;
  projects: Project[];
  changed: boolean;
  repairDeferred?: boolean;
  createdAgents: AgentConfig[];
  agentProjections: Array<ResolvedAgentWorkspaceProjection<Project, AgentConfig>>;
  diagnostics: AgentWorkspaceIdentityDiagnostic[];
}

interface PersistedAgentWorkspaceIdentityOptions {
  agentDefaultsByProjectId?: ReadonlyMap<string, WorkspaceTemplateAgentDefaults>;
}

/**
 * Renderer I/O adapter for the shared Project↔Agent resolver. The caller must
 * already hold agent-config-intent.lock so Project birth/repair shares the
 * same persistence boundary as Agent-facing discovery.
 */
export async function reconcilePersistedAgentWorkspaceIdentitiesLocked(
  options: PersistedAgentWorkspaceIdentityOptions = {},
): Promise<PersistedAgentWorkspaceIdentityResult> {
  return withProjectsLock(async () => {
    const { projects, saveProjects } = await openProjectsForUpdate();
    // Lock order: agent intent → projects → config. Use the same authoritative
    // config for legacy path matching and Agent creation, even for link-only repairs.
    let result!: PersistedAgentWorkspaceIdentityResult;
    await atomicModifyConfig(async current => {
      const resolution = reconcileAgentWorkspaceIdentities(projects, current.agents ?? [], {
        buildAgent: (project, requestedAgentId) => buildAgentForProject(project, {
          agentId: requestedAgentId,
          newAgentIntegratedRuntime: current.newAgentIntegratedRuntime,
          defaultPermissionMode: current.defaultPermissionMode,
          agentDefaults: options.agentDefaultsByProjectId?.get(project.id),
        }),
      });
      const created = new Set(resolution.createdAgentIds);
      let repairDeferred = false;
      if (resolution.relinkedProjectIds.length > 0) {
        try {
          // Persist Project.agentId first so a failed Agent write can retry the same id.
          await saveProjects(resolution.projects, { notification: 'deferred' });
        } catch (error) {
          if (created.size > 0) throw error;
          console.warn('[agentConfigService] Project identity repair deferred; using resolved in-memory links:', error);
          repairDeferred = true;
        }
      }
      result = {
        config: created.size > 0 ? { ...current, agents: resolution.agents } : current,
        projects: resolution.projects,
        changed: resolution.changed && !repairDeferred,
        repairDeferred,
        createdAgents: resolution.agents.filter(agent => created.has(agent.id)),
        agentProjections: resolution.agentProjections,
        diagnostics: resolution.diagnostics,
      };
      return result.config;
    }, { notification: 'deferred' });
    if (result.changed) notifyConfigChanged('reconcilePersistedAgentWorkspaceIdentities');
    return result;
  });
}

export async function reconcilePersistedAgentWorkspaceIdentities(
  options: PersistedAgentWorkspaceIdentityOptions = {},
): Promise<PersistedAgentWorkspaceIdentityResult> {
  const result = await withAgentConfigIntentLock(() => reconcilePersistedAgentWorkspaceIdentitiesLocked(options));
  for (const agent of result.createdAgents) {
    if (agent.enabled || result.projects.some(p => p.agentId === agent.id && p.purpose === 'team-ai')) {
      await reconcileProjectAgentMode(agent.id);
    }
  }
  return result;
}

// ============= Persistence Helpers =============

function parseAgentMcpServersJson(raw: string | undefined): McpServerDefinition[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isPromotableRemoteMcpDefinition);
  } catch {
    return [];
  }
}

function isPromotableRemoteMcpDefinition(server: unknown): server is McpServerDefinition {
  if (!server || typeof server !== 'object' || Array.isArray(server)) return false;
  const candidate = server as { id?: unknown; name?: unknown; type?: unknown; url?: unknown };
  return typeof candidate.id === 'string'
    && typeof candidate.name === 'string'
    && (candidate.type === 'http' || candidate.type === 'sse')
    && typeof candidate.url === 'string'
    && candidate.url.length > 0;
}

/**
 * Agent MCP selection has two layers:
 * - AppConfig.mcpServers / mcpEnabledServers are the global catalogue + safety gate.
 * - AgentConfig.mcpEnabledServers is the per-Agent subset.
 *
 * Older UI flows could leave HTTP/SSE definitions only in agent.mcpServersJson.
 * When the Agent subset is saved again, heal that legacy shape by promoting
 * selected custom definitions into the global catalogue and global enabled list
 * before rebuilding the runtime mcpServersJson payload. Known-but-globally
 * disabled servers stay disabled; the global enabled list remains the safety
 * gate outside the legacy-heal path.
 */
export function resolveAgentMcpSelectionForConfig(
  config: AppConfig,
  agent: AgentConfig | undefined,
  enabledServerIds: readonly string[],
): { config: AppConfig; mcpServersJson?: string } {
  const requestedIds = [...new Set(enabledServerIds.filter(Boolean))];
  if (requestedIds.length === 0) {
    return { config, mcpServersJson: undefined };
  }

  const requested = new Set(requestedIds);
  let nextConfig = config;
  let knownIds = new Set(getAllMcpServersFromConfig(nextConfig).map(server => server.id));
  const legacyDefinitions = parseAgentMcpServersJson(agent?.mcpServersJson)
    .filter(server => requested.has(server.id) && !server.isBuiltin && !knownIds.has(server.id));

  if (legacyDefinitions.length > 0) {
    const customServers = [...(Array.isArray(nextConfig.mcpServers) ? nextConfig.mcpServers : [])];
    for (const server of legacyDefinitions) {
      const normalized: McpServerDefinition = { ...server, isBuiltin: false };
      const existingIndex = customServers.findIndex(s => s.id === normalized.id);
      if (existingIndex >= 0) {
        customServers[existingIndex] = normalized;
      } else {
        customServers.push(normalized);
      }
    }
    nextConfig = { ...nextConfig, mcpServers: customServers };
    knownIds = new Set(getAllMcpServersFromConfig(nextConfig).map(server => server.id));
  }

  const globalEnabled = new Set(Array.isArray(nextConfig.mcpEnabledServers) ? nextConfig.mcpEnabledServers : []);
  let enabledChanged = false;
  for (const server of legacyDefinitions) {
    if (!globalEnabled.has(server.id)) {
      globalEnabled.add(server.id);
      enabledChanged = true;
    }
  }
  if (enabledChanged) {
    nextConfig = { ...nextConfig, mcpEnabledServers: Array.from(globalEnabled) };
  }

  return {
    config: nextConfig,
    mcpServersJson: resolveAgentRuntimeMcpServersJson(
      getAllMcpServersFromConfig(nextConfig), [...globalEnabled], requestedIds,
    ) ?? undefined,
  };
}

export function resolveAgentRuntimeMcpServersJson(
  allServers: readonly McpServerDefinition[],
  globalEnabledServerIds: readonly string[],
  agentEnabledServerIds: readonly string[] | undefined,
): string | null {
  const globalEnabled = new Set(globalEnabledServerIds);
  const agentEnabled = new Set(projectBrowserSelection(agentEnabledServerIds ?? []));
  const enabledMcpDefs = allServers.filter(
    server => globalEnabled.has(server.id) && agentEnabled.has(server.id),
  );
  return enabledMcpDefs.length > 0 ? JSON.stringify(enabledMcpDefs) : null;
}

const PROJECT_MIRRORED_AGENT_FIELDS = new Set<keyof Omit<AgentConfig, 'id'>>([
  'providerId',
  'model',
  'permissionMode',
  'mcpEnabledServers',
  'enabledPluginIds',
  'enabledOfficialToolIds',
]);

function touchesProjectMirroredAgentField(patch: AgentConfigMutation): boolean {
  if (patch.runtimeBackedProviderSelection) return true;
  return Object.keys(patch).some(key => PROJECT_MIRRORED_AGENT_FIELDS.has(key as keyof Omit<AgentConfig, 'id'>));
}

function projectMirrorPatchFromAgentPatch(
  patch: Partial<Omit<AgentConfig, 'id'>>,
): Partial<Omit<Project, 'id'>> {
  const projectPatch: Partial<Omit<Project, 'id'>> = {};
  const source = patch as Partial<Record<keyof Omit<AgentConfig, 'id'>, unknown>>;
  const target = projectPatch as Partial<Record<keyof Omit<Project, 'id'>, unknown>>;
  for (const key of PROJECT_MIRRORED_AGENT_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      target[key as keyof Omit<Project, 'id'>] = source[key];
    }
  }
  return projectPatch;
}

interface AgentConfigDiskPatchResult {
  previous?: AgentConfig;
  updated?: AgentConfig;
  configChanged: boolean;
  defaultIntegratedRuntime?: AppConfig['defaultIntegratedRuntime'];
  effectivePatch: Partial<Omit<AgentConfig, 'id'>>;
  resolvedMcpJson?: string;
}

function agentExecution(agent: AgentConfig, config: AppConfig): ReasoningEffortSource {
  const managed = agentUsesManagedCodexProvider(agent);
  const runtime = resolveEffectiveRuntime(agent.runtime, agent.runtimePreference, agent.runtimeConfig?.source,
    agent.providerId, undefined, config.defaultIntegratedRuntime);
  const productProvider = runtime === 'builtin' || runtime === 'dsh';
  return {
    runtime,
    runtimeSource: runtimeSourceForRuntimeType(runtime, managed ? 'managed-provider' : agent.runtimeConfig?.source),
    providerId: managed ? CODEX_SUBSCRIPTION_PROVIDER_ID : productProvider ? (agent.providerId || config.defaultProviderId) : undefined,
    model: (managed ? managedCodexAgentModel(agent) : productProvider ? agent.model : agent.runtimeConfig?.model) || undefined,
  };
}

async function effectiveProviderCatalog(config: AppConfig) {
  const { getAllProviders } = await import('./providerService');
  const catalog = await getAllProviders(config, { persistRepairs: false });
  return applyProviderEnablementAndOrder(applyProviderModelOverrides(catalog, config), config);
}

async function matchesReasoningEffortSource(agent: AgentConfig, config: AppConfig, source: ReasoningEffortSource) {
  const current = agentExecution(agent, config);
  if (current.runtime !== source.runtime || current.runtimeSource !== source.runtimeSource) return false;
  if (current.runtime !== 'builtin' && current.runtime !== 'dsh') {
    return current.providerId === source.providerId && current.model === source.model;
  }
  const { resolveBuiltinSelection } = await import('./providerService');
  const providers = projectProvidersForRuntime(await effectiveProviderCatalog(config), current.runtime, agent.providerId);
  const workspace = (await loadProjects()).find(project => project.agentId === agent.id);
  const selection = resolveBuiltinSelection({ agent, workspace }, config, providers,
    config.providerApiKeys ?? {}, config.providerVerifyStatus ?? {});
  return !!selection && selection.provider.id === source.providerId && selection.model === source.model;
}

interface AgentPatchOptions {
  memoryAutoUpdateReconcileFailure?: 'defer' | 'throw';
  matchesTarget?: (config: AppConfig, projects: Project[]) => boolean;
}

async function persistAgentConfigPatch(
  agentId: string,
  patch: AgentConfigMutation,
  notification: ConfigChangeNotification = 'immediate',
  modeIntent: 'edit' | 'restore' = 'edit',
  mcpServerToggle?: ProjectPatch['mcpServerToggle'],
  matchesTarget?: AgentPatchOptions['matchesTarget'],
): Promise<AgentConfigDiskPatchResult> {
  if (patch.enabled === true) {
    const currentConfig = await loadAppConfig();
    const currentAgent = getAgentById(currentConfig, agentId);
    if (currentAgent) {
      await assertAgentWorkspaceNotArchived(currentAgent.id);
    }
  }

  let previous: AgentConfig | undefined;
  let updated: AgentConfig | undefined;
  let configChanged = false;

  // If mcpEnabledServers changed, resolve mcpServersJson inside the config
  // transaction so the Agent subset, global MCP registry, and runtime payload
  // are all derived from the same disk-latest config.
  let resolvedMcpJson: string | undefined;

  // If providerId changed but providerEnvJson was NOT explicitly provided,
  // auto-resolve from provider registry + stored API keys.
  // This is the "pit of success" pattern: callers only need to set providerId,
  // credentials are resolved centrally so IM Bot / CronTask always get correct provider env.
  let resolvedProviderEnvJson: string | undefined | null;
  let shouldUpdateProviderEnv = false;
  if ('providerId' in patch && !('providerEnvJson' in patch)) {
    shouldUpdateProviderEnv = true;
    try {
      const { getAllProviders, loadApiKeys } = await import('./providerService');
      const [allProviders, apiKeys] = await Promise.all([getAllProviders(), loadApiKeys()]);
      const provider = allProviders.find(p => p.id === patch.providerId);
      if (provider && provider.type !== 'subscription') {
        // Load config to get user's providerModelAliases overrides
        const latestConfig = await loadAppConfig();
        const aliases = getEffectiveModelAliases(provider, latestConfig.providerModelAliases);
        resolvedProviderEnvJson = JSON.stringify({
          providerId: provider.id,
          baseUrl: provider.config.baseUrl,
          apiKey: apiKeys[provider.id],
          authType: provider.authType,
          apiProtocol: provider.apiProtocol,
          maxOutputTokens: provider.maxOutputTokens,
          maxOutputTokensParamName: provider.maxOutputTokensParamName,
          upstreamFormat: provider.upstreamFormat,
          ...(aliases ? { modelAliases: aliases } : {}),
        });
      } else {
        // Subscription provider (e.g. Anthropic) or unknown — clear providerEnvJson
        resolvedProviderEnvJson = undefined;
      }
    } catch (e) {
      console.warn('[agentConfigService] Failed to resolve provider env:', e);
      shouldUpdateProviderEnv = false;
    }
  }

  const committedConfig = await atomicModifyConfig(async config => {
    let nextConfig = config;
    let agents = [...(nextConfig.agents || [])];
    const idx = agents.findIndex(a => a.id === agentId);
    if (idx < 0) return nextConfig;
    if (matchesTarget && !matchesTarget(config, await loadProjects())) return config;
    const source = patch.reasoningEffortSource;
    const changesProductModel = 'model' in patch || 'providerId' in patch;
    if (source && !await matchesReasoningEffortSource(agents[idx], config, source)) return config;
    if (mcpServerToggle && (!patch.mcpEnabledServers || hasBrowserSelectionConflict(agents[idx].mcpEnabledServers ?? []))) {
      const { serverId, enabled } = mcpServerToggle;
      patch = {
        ...patch,
        mcpEnabledServers: applyBuiltinBrowserExecutionToolToggle(agents[idx].mcpEnabledServers ?? [], serverId, enabled, true),
      };
    }
    if ('mcpEnabledServers' in patch) {
      if (introducesBrowserSelectionConflict(agents[idx].mcpEnabledServers, patch.mcpEnabledServers ?? [])) {
        throw new Error('Select either playwright or myagents-browser for this Agent.');
      }
      const mcpResolution = resolveAgentMcpSelectionForConfig(
        nextConfig,
        agents[idx],
        patch.mcpEnabledServers ?? [],
      );
      nextConfig = mcpResolution.config;
      resolvedMcpJson = mcpResolution.mcpServersJson;
      agents = [...(nextConfig.agents || [])];
    }
    previous = agents[idx];
    patch = resolveAgentConfigMutation(previous, patch);
    agents[idx] = {
      ...agents[idx],
      ...patch,
      ...(modeIntent === 'edit' && patch.enabled === true && !previous.enabled ? freshPrimaryImAutoBindPatch(previous) : {}),
      id: agentId,
      // Persist resolved MCP JSON alongside mcpEnabledServers
      ...(resolvedMcpJson !== undefined || 'mcpEnabledServers' in patch
        ? { mcpServersJson: resolvedMcpJson }
        : {}),
      // Persist resolved provider env alongside providerId
      ...(shouldUpdateProviderEnv
        ? { providerEnvJson: resolvedProviderEnvJson ?? undefined }
        : {}),
    };
    if (changesProductModel && patch.reasoningEffort === undefined && previous.reasoningEffort && previous.reasoningEffort !== 'default') {
      const target = agentExecution(agents[idx], nextConfig);
      if (target.providerId && (target.runtime === 'builtin' || target.runtime === 'dsh')) {
        const provider = (await effectiveProviderCatalog(nextConfig)).find(item => item.id === target.providerId);
        const model = target.model ?? provider?.primaryModel;
        if (provider && model) {
          const effort = reasoningEffortForProviderModel(previous.reasoningEffort, target.runtime, provider, model);
          if (effort !== previous.reasoningEffort) {
            patch.reasoningEffort = effort;
            agents[idx].reasoningEffort = effort;
          }
        }
      }
    }
    updated = agents[idx];
    const next = {
      ...nextConfig,
      agents,
    };
    configChanged = JSON.stringify(next) !== JSON.stringify(config);
    return next;
  }, { notification });

  const effectivePatch = shouldUpdateProviderEnv
    ? { ...patch, providerEnvJson: resolvedProviderEnvJson ?? undefined }
    : patch;
  return {
    previous, updated, configChanged, effectivePatch, resolvedMcpJson,
    defaultIntegratedRuntime: committedConfig.defaultIntegratedRuntime,
  };
}

function restoreAgentFieldsIfUnchanged(
  current: AgentConfig,
  previous: AgentConfig,
  committed: AgentConfig,
): { agent: AgentConfig; complete: boolean } {
  const restored = { ...current } as Record<string, unknown>;
  let complete = true;
  const keys = new Set([...Object.keys(previous), ...Object.keys(committed)]);
  for (const key of keys) {
    const previousValue = (previous as unknown as Record<string, unknown>)[key];
    const committedValue = (committed as unknown as Record<string, unknown>)[key];
    if (JSON.stringify(previousValue) === JSON.stringify(committedValue)) continue;
    if (JSON.stringify(restored[key]) !== JSON.stringify(committedValue)) {
      complete = false;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(previous, key)) restored[key] = previousValue;
    else delete restored[key];
  }
  return { agent: restored as unknown as AgentConfig, complete };
}

async function projectLiveAgentConfigPatch(
  agentId: string,
  _patch: Partial<Omit<AgentConfig, 'id'>>,
  result: AgentConfigDiskPatchResult,
  options: { memoryAutoUpdateReconcileFailure?: 'defer' | 'throw' },
): Promise<void> {
  if (result.updated) {
    // Live projection deliberately happens after every disk-intent lock has
    // been released. Rust owns both hot runtime projection and managed Memory
    // task reconciliation so GUI and Admin/CLI share one completion result.
    await syncAgentRuntime(
      agentId,
      result.effectivePatch,
      result.resolvedMcpJson,
      options.memoryAutoUpdateReconcileFailure ?? 'defer',
    );
  }
}

interface AgentProjectIntentTarget {
  agentId: string;
  mirror?: { projectId: string; projectPatch: ProjectPatch };
}

async function persistAgentProjectIntent(
  agentPatch: AgentConfigMutation,
  resolveTarget: () => Promise<AgentProjectIntentTarget | undefined>,
  options: AgentPatchOptions,
  notificationSource: 'patchAgentConfig' | 'patchAgentProjectConfig',
): Promise<AgentConfig | undefined> {
  let result: AgentConfigDiskPatchResult | undefined;
  let projectCommitted = false;
  let reconcileMode: ProjectAgentReconciliation | undefined;
  try {
    await withAgentConfigIntentLock(async () => {
      const target = await resolveTarget();
      if (!target) return;
      const { agentId, mirror } = target;
      const { mcpServerToggle, ...projectPatch } = mirror?.projectPatch ?? {};
      result = await persistAgentConfigPatch(
        agentId,
        agentPatch,
        mirror ? 'deferred' : 'immediate',
        'edit',
        mcpServerToggle,
        options.matchesTarget,
      );
      const { previous, updated, defaultIntegratedRuntime } = result;
      if (!updated) return;
      if (!mirror) {
        if (previous) recordCommittedAgentImDefaults(previous, updated, defaultIntegratedRuntime);
        return;
      }
      try {
        const change = await patchProjectInIntent(mirror.projectId, { ...projectPatch, ...projectMirrorPatchFromAgentPatch(result.effectivePatch) }, { notification: 'deferred' });
        if (!change.project) throw new Error(`Project '${mirror.projectId}' not found`);
        projectCommitted = true;
        reconcileMode = change.reconcileMode;
      } catch (error) {
        let rolledBack = false;
        if (result.previous) {
          try {
            await atomicModifyConfig(config => {
              const agents = [...(config.agents ?? [])];
              const index = agents.findIndex(agent => agent.id === agentId);
              if (index < 0) return config;
              const restored = restoreAgentFieldsIfUnchanged(
                agents[index],
                result!.previous!,
                result!.updated!,
              );
              agents[index] = restored.agent;
              rolledBack = restored.complete;
              return { ...config, agents };
            }, { notification: 'deferred' });
          } catch (rollbackError) {
            const reason = error instanceof Error ? error.message : String(error);
            const rollbackReason = rollbackError instanceof Error
              ? rollbackError.message
              : String(rollbackError);
            throw new Error(
              `Project mirror save failed (${reason}) and Agent rollback also failed (${rollbackReason})`,
            );
          }
        }
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(rolledBack
          ? `Agent configuration was not changed because its Project mirror could not be saved: ${reason}`
          : `Project mirror save failed after Agent configuration changed: ${reason}`);
      }
      if (previous) recordCommittedAgentImDefaults(previous, updated, defaultIntegratedRuntime);
    });
  } catch (error) {
    if (result?.configChanged) notifyConfigChanged(notificationSource);
    throw error;
  }

  if (!result?.updated) return undefined;
  if (projectCommitted) {
    // Project has no renderer notification of its own. Publish only after
    // both disk authorities have reached their final state.
    notifyConfigChanged(notificationSource);
  }
  if (reconcileMode && result.effectivePatch.enabled === undefined) {
    await reconcileProjectAgentMode(result.updated.id, reconcileMode);
  }
  await projectLiveAgentConfigPatch(result.updated.id, agentPatch, result, options);
  return result.updated;
}

/**
 * Patch a single Agent record. Fields mirrored by Project compatibility state
 * automatically participate in the shared intent lock, so direct renderer
 * callers cannot interleave with a CLI Agent+Project commit. Live runtime
 * projection always runs after the disk lock is released.
 */
export async function patchAgentConfig(
  agentId: string,
  patch: AgentConfigMutation,
  options: AgentPatchOptions = {},
): Promise<AgentConfig | undefined> {
  if (!touchesProjectMirroredAgentField(patch)) {
    return persistAgentProjectIntent(patch, async () => ({ agentId }), options, 'patchAgentConfig');
  }

  return persistAgentProjectIntent(
    patch,
    async () => {
      // Resolve the association only after joining the cross-process intent
      // lock. Caller-held React state is a replica and may already be stale.
      const [config, projects] = await Promise.all([loadAppConfig(), loadProjects()]);
      const agent = getAgentById(config, agentId);
      if (!agent) return { agentId };
      const project = projects.find(candidate => candidate.agentId === agentId);
      if (!project) return { agentId };
      return { agentId, mirror: { projectId: project.id, projectPatch: projectMirrorPatchFromAgentPatch(patch) } };
    },
    options,
    'patchAgentConfig',
  );
}

/** Revalidate the ordinary source when committing the admitted Runtime default. */
export async function saveOrdinarySessionRuntimeDefault(
  sourceSessionId: string,
  projectId: string | undefined,
  expectedAgentId: string | undefined,
  patch: AgentConfigMutation,
): Promise<void> {
  await persistAgentProjectIntent(patch, async () => {
    const [config, projects] = await Promise.all([loadAppConfig(), loadProjects()]);
    const primary = config.agents?.find(agent => agent.primarySessionId === sourceSessionId);
    const project = projectId ? projects.find(candidate => candidate.id === projectId)
      : primary && projects.find(candidate => candidate.agentId === primary.id);
    if ((projectId && !project) || (project && isProjectArchived(project)) || (expectedAgentId && project?.agentId !== expectedAgentId)) {
      throw new Error('The source workspace changed.');
    }
    if (primary && project?.agentId === primary.id &&
      resolveAgentWorkspaceMode({ purpose: project.purpose, enabled: primary.enabled }) === 'personal-proactive') {
      throw new Error('The primary Session changed.');
    }
    if (!project?.agentId || project.purpose === 'team-ai' || !getAgentById(config, project.agentId)) return undefined;
    const mirror = touchesProjectMirroredAgentField(patch)
      ? { projectId: project.id, projectPatch: projectMirrorPatchFromAgentPatch(patch) } : undefined;
    return { agentId: project.agentId, mirror };
  }, {}, 'patchAgentConfig');
}

/**
 * Explicit user intent for the Proactive Agent master switch. The policy is
 * derived inside the disk-latest config transaction so a concurrent child
 * edit cannot be overwritten by a stale React snapshot.
 */
export async function setProactiveAgentEnabled(
  agentId: string,
  enabled: boolean,
): Promise<AgentConfig | undefined> {
  let result: AgentConfigDiskPatchResult = {
    configChanged: false,
    effectivePatch: {},
  };
  await withAgentConfigIntentLock(async () => {
    if (enabled) await assertAgentWorkspaceNotArchived(agentId);
    await atomicModifyConfig(config => {
      const agents = [...(config.agents ?? [])];
      const index = agents.findIndex(agent => agent.id === agentId);
      if (index < 0) return config;
      const previous = agents[index];
      const patch = buildProactiveAgentTogglePatch(previous, enabled);
      const updated = { ...previous, ...patch };
      agents[index] = updated;
      result = {
        previous,
        updated,
        configChanged: JSON.stringify(updated) !== JSON.stringify(previous),
        effectivePatch: patch,
      };
      return { ...config, agents };
    });
  });

  await projectLiveAgentConfigPatch(agentId, result.effectivePatch, result, {
    memoryAutoUpdateReconcileFailure: 'throw',
  });
  return result.updated;
}

/**
 * Commit one renderer-owned Agent default together with its Project mirror.
 * Both disk writes finish under the shared intent lock; hot reload happens
 * only after release. A failed Project write conditionally restores the exact
 * Agent record this intent replaced.
 */
export async function patchAgentProjectConfig(
  agentId: string,
  agentPatch: AgentConfigMutation,
  projectId: string,
  projectPatch: ProjectPatch,
  options: { memoryAutoUpdateReconcileFailure?: 'defer' | 'throw' } = {},
): Promise<AgentConfig | undefined> {
  return persistAgentProjectIntent(
    agentPatch,
    async () => ({ agentId, mirror: { projectId, projectPatch } }),
    options,
    'patchAgentProjectConfig',
  );
}

export async function saveWorkspaceWorker(projectId: string, agentId: string, workerId: string | undefined, draft: WorkerAgentDraft | null): Promise<void> {
  await withAgentConfigIntentLock(async () => {
    const project = (await loadProjects()).find(candidate => candidate.id === projectId && candidate.agentId === agentId);
    if (!project || !isProjectVisibleToUser(project) || isProjectArchived(project)) throw new Error('workspaceUnavailable');
    await atomicModifyConfig(async config => {
      const agent = config.agents?.find(candidate => candidate.id === agentId);
      if (!agent) throw new Error('workspaceUnavailable');
      const workers = agent.workerAgents ?? [];
      const previous = workers.find(worker => worker.id === workerId);
      if (workerId && !previous) throw new Error('workerUnavailable');
      if (draft && !previous && workers.length >= MAX_WORKER_AGENTS) throw new Error('workerLimit');

      const now = new Date().toISOString();
      const updated = draft && normalizeWorkerAgent(draft, workers, {
        id: previous?.id ?? crypto.randomUUID(),
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
      });
      const effort = normalizeReasoningEffort(updated?.reasoningEffort);
      if (updated?.runtime === 'dsh' && effort) {
        const provider = (await effectiveProviderCatalog(config)).find(item => item.id === updated.providerId);
        if (!modelEffortChoices('dsh', provider, updated.model)?.includes(effort)) throw new Error('invalidEffort');
      }
      const workerAgents = previous
        ? workers.flatMap(worker => worker.id === previous.id ? (updated ? [updated] : []) : [worker])
        : updated ? [...workers, updated] : workers;
      return {
        ...config,
        agents: config.agents?.map(candidate => candidate === agent ? { ...agent, workerAgents } : candidate),
      };
    });
  });
  notifyConfigChanged('saveWorkspaceWorker');
}

export async function modifyAgentChannelConfig(
  agentId: string,
  channelId: string,
  modify: (channel: ChannelConfig) => ChannelConfig,
  initialChannel?: ChannelConfig,
  onPersisted?: () => void,
): Promise<ChannelConfig> {
  if (initialChannel && initialChannel.id !== channelId) {
    throw new Error(`Initial Channel id mismatch: expected=${channelId} actual=${initialChannel.id}`);
  }
  let updatedChannel: ChannelConfig | undefined;
  let authoritativeChannels: ChannelConfig[] | undefined;
  await withAgentConfigIntentLock(() => atomicModifyConfig(config => {
    const agents = [...(config.agents ?? [])];
    const agentIndex = agents.findIndex(agent => agent.id === agentId);
    if (agentIndex < 0) return config;

    const channels = [...(agents[agentIndex].channels ?? [])];
    const channelIndex = channels.findIndex(channel => channel.id === channelId);
    if (channelIndex < 0 && !initialChannel) return config;

    const currentChannel = channelIndex >= 0 ? channels[channelIndex] : initialChannel!;
    updatedChannel = modify(currentChannel);
    // Retain legacy values on unrelated edits; execution settings belong to the Agent/Session.
    const executionError = channelExecutionConfigChangeError(channelIndex >= 0 ? currentChannel : undefined, updatedChannel);
    if (executionError) throw new Error(executionError);
    if (channelIndex >= 0) channels[channelIndex] = updatedChannel;
    else channels.push(updatedChannel);
    authoritativeChannels = channels;
    agents[agentIndex] = { ...agents[agentIndex], channels };
    return { ...config, agents };
  }));

  if (!updatedChannel || !authoritativeChannels) {
    throw new Error(`Agent channel not found: agentId=${agentId} channelId=${channelId}`);
  }
  onPersisted?.();
  await syncAgentRuntime(agentId, { channels: authoritativeChannels });
  return updatedChannel;
}

/** Patch one channel against the disk-latest Agent instead of replacing a renderer snapshot of channels[]. */
export function patchAgentChannelConfig(
  agentId: string,
  channelId: string,
  patch: Partial<ChannelConfig>,
): Promise<ChannelConfig> {
  return modifyAgentChannelConfig(agentId, channelId, channel => ({ ...channel, ...patch }));
}

export async function removeAgentChannelConfig(agentId: string, channelId: string): Promise<void> {
  let authoritativeChannels: ChannelConfig[] | undefined;
  await atomicModifyConfig(config => {
    const agents = [...(config.agents ?? [])];
    const agentIndex = agents.findIndex(agent => agent.id === agentId);
    if (agentIndex < 0) throw new Error(`Agent not found: ${agentId}`);
    const channels = (agents[agentIndex].channels ?? []).filter(channel => channel.id !== channelId);
    authoritativeChannels = channels;
    if (channels.length === (agents[agentIndex].channels ?? []).length) return config;
    agents[agentIndex] = { ...agents[agentIndex], channels };
    return { ...config, agents };
  });
  // Durable intent must precede runtime shutdown: monitor/start re-read disk
  // after taking the exact Channel lifecycle lock and cannot resurrect it.
  const { isTauriEnvironment } = await import('@/utils/browserMock');
  if (isTauriEnvironment()) {
    const { invoke } = await import('@tauri-apps/api/core');
    try {
      await invoke('cmd_stop_agent_channel', { agentId, channelId });
    } catch (error) {
      throw new Error(`Channel ${channelId} was removed from config, but its runtime could not be stopped: ${String(error)}`);
    }
  }
  if (authoritativeChannels) await syncAgentRuntime(agentId, { channels: authoritativeChannels });
}

/**
 * Mutate one OpenClaw plugin config field against the disk-latest channel.
 * The field operation, rather than a renderer-owned full snapshot, is the
 * persistence contract so an editor remount cannot overwrite another pending
 * field save with stale config.
 */
export function patchAgentChannelOpenClawConfig(
  agentId: string,
  channelId: string,
  mutation: OpenClawPluginConfigMutation,
): Promise<ChannelConfig> {
  return modifyAgentChannelConfig(agentId, channelId, channel => ({
    ...channel,
    openclawPluginConfig: applyOpenClawPluginConfigMutation(
      channel.openclawPluginConfig,
      mutation,
    ),
  }));
}

/**
 * Commit one QR provisioning result against the disk-latest Channel.
 * Credentials and the scanning user's allowlist admission are one product
 * event, so they must not be persisted through separate renderer snapshots.
 */
export function applyAgentChannelCredentialProvisioning(
  agentId: string,
  channelId: string,
  configValues: Readonly<Record<string, string>>,
  allowedUserId?: string,
  initialChannel?: ChannelConfig,
  canApply?: () => boolean,
  onPersisted?: () => void,
): Promise<ChannelConfig> {
  return modifyAgentChannelConfig(agentId, channelId, channel => {
    if (canApply && !canApply()) throw new Error('Channel setup was cancelled');
    return {
      ...channel,
      openclawPluginConfig: {
        ...(channel.openclawPluginConfig ?? {}),
        ...configValues,
      },
      allowedUsers: allowedUserId
        ? [...new Set([...(channel.allowedUsers ?? []), allowedUserId])]
        : channel.allowedUsers,
    };
  }, initialChannel, onPersisted);
}

/** Stop Channel runtime for workspace archival without changing Channel intent. */
export async function stopAgentChannelsForLifecycle(agent: AgentConfig): Promise<number> {
  let stoppedCount = 0;
  const failures: string[] = [];
  const { isTauriEnvironment } = await import('@/utils/browserMock');
  if (isTauriEnvironment()) {
    const { invoke } = await import('@tauri-apps/api/core');
    for (const ch of (agent.channels ?? [])) {
      try {
        await invoke('cmd_stop_agent_channel', { agentId: agent.id, channelId: ch.id });
        stoppedCount++;
      } catch (error) {
        failures.push(`${ch.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  if (failures.length > 0) {
    throw new Error(`Failed to stop ${failures.length} Agent Channel(s): ${failures.join('; ')}`);
  }
  return stoppedCount;
}

/** Archive/unarchive projection; deliberately bypasses the user batch policy. */
export async function setAgentEnabledForLifecycle(
  agentId: string,
  enabled: boolean,
): Promise<AgentConfig | undefined> {
  const result = await withAgentConfigIntentLock(() => persistAgentConfigPatch(agentId, { enabled }, 'immediate', 'restore'));
  await projectLiveAgentConfigPatch(agentId, { enabled }, result, {});
  return result.updated;
}

/**
 * Sync runtime-sensitive fields to running agent instance via Tauri command.
 * Only sends fields that are present in the patch (i.e. actually changed).
 */
async function syncAgentRuntime(
  agentId: string,
  patch: Partial<Omit<AgentConfig, 'id'>>,
  preResolvedMcpJson?: string,
  failureMode: 'defer' | 'throw' = 'defer',
): Promise<void> {
  const { isTauriEnvironment } = await import('@/utils/browserMock');
  if (!isTauriEnvironment()) return;

  // Build a runtime patch with only the fields that changed
  const runtimePatch: Record<string, unknown> = {};
  let hasRuntimeChanges = false;

  if ('enabled' in patch) {
    runtimePatch.enabled = patch.enabled;
    hasRuntimeChanges = true;
  }

  if ('model' in patch) {
    runtimePatch.model = patch.model ?? null;
    hasRuntimeChanges = true;
  }
  if ('providerEnvJson' in patch) {
    runtimePatch.providerEnvJson = patch.providerEnvJson ?? null;
    hasRuntimeChanges = true;
  }
  if ('providerId' in patch) {
    runtimePatch.providerId = patch.providerId ?? null;
    hasRuntimeChanges = true;
  }
  if ('permissionMode' in patch) {
    runtimePatch.permissionMode = patch.permissionMode ?? null;
    hasRuntimeChanges = true;
  }
  if ('runtime' in patch) {
    runtimePatch.runtime = patch.runtime ?? null;
    hasRuntimeChanges = true;
  }
  if ('runtimePreference' in patch) {
    runtimePatch.runtimePreference = patch.runtimePreference ?? null;
    hasRuntimeChanges = true;
  }
  if ('runtimeConfig' in patch) {
    runtimePatch.runtimeConfig = patch.runtimeConfig ?? null;
    hasRuntimeChanges = true;
  }
  if ('heartbeat' in patch) {
    runtimePatch.heartbeatConfigJson = patch.heartbeat ? JSON.stringify(patch.heartbeat) : null;
    hasRuntimeChanges = true;
  }
  if ('memoryAutoUpdate' in patch) {
    runtimePatch.memoryAutoUpdateConfigJson = patch.memoryAutoUpdate ? JSON.stringify(patch.memoryAutoUpdate) : null;
    hasRuntimeChanges = true;
  }
  if ('memoryEvolution' in patch) {
    runtimePatch.memoryEvolutionConfigJson = patch.memoryEvolution ? JSON.stringify(patch.memoryEvolution) : null;
    hasRuntimeChanges = true;
  }

  // mcpEnabledServers changed → use pre-resolved JSON (already persisted to disk atomically)
  if ('mcpEnabledServers' in patch) {
    runtimePatch.mcpServersJson = preResolvedMcpJson ?? null;
    hasRuntimeChanges = true;
  }
  // channels changed → forward to Rust for per-channel hot-reload (groupActivation etc.)
  if ('channels' in patch && patch.channels) {
    runtimePatch.channels = patch.channels;
    hasRuntimeChanges = true;
  }

  if (!hasRuntimeChanges) return;

  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('cmd_update_agent_config', { agentId, patch: runtimePatch });
  } catch (e) {
    if (failureMode === 'throw') throw e;
    // Agent may not be running — that's fine, config is already persisted to disk
    console.debug('[agentConfigService] Runtime sync skipped (agent not running?):', e);
  }
}

type MemoryWorkspace = ResolvedAgentWorkspaceProjection<Project, AgentConfig>;

/** Startup also covers teams created before memory settings were persisted. */
function memoryForWorkspace({ agent, project }: MemoryWorkspace) {
  const mode = resolveAgentWorkspaceMode({ purpose: project?.purpose, enabled: agent.enabled });
  const active = mode !== 'standard' && !isProjectArchived(project);
  const { memoryAutoUpdate, memoryEvolution } = mode === 'team-ai' ? teamMemorySettings(agent) : agent;
  return {
    memoryAutoUpdate: memoryAutoUpdate && { ...memoryAutoUpdate, enabled: active && memoryAutoUpdate.enabled },
    evolutionEnabled: active && memoryEvolution?.enabled === true,
  };
}

export async function configureMemoryAutoUpdateTaskForAgent(workspace: MemoryWorkspace): Promise<void> {
  const { isTauriEnvironment } = await import('@/utils/browserMock');
  if (!isTauriEnvironment()) return;

  const { agent, workspacePath } = workspace;
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('cmd_configure_memory_auto_update_task', {
    request: {
      agentId: agent.id,
      workspacePath,
      memoryAutoUpdate: memoryForWorkspace(workspace).memoryAutoUpdate,
      heartbeat: agent.heartbeat,
    },
  });
}

export function projectMemoryEvolutionTaskRuntimeForAgent(
  agent: Pick<AgentConfig, 'providerId' | 'model' | 'permissionMode' | 'runtime' | 'runtimeConfig' | 'runtimePreference'>,
): { runtime?: RuntimeType; runtimeConfig?: RuntimeConfig } {
  if (agentUsesManagedCodexProvider(agent)) {
    return {
      runtime: 'codex',
      runtimeConfig: {
        ...agent.runtimeConfig,
        source: 'managed-provider',
        model: managedCodexAgentModel(agent),
        permissionMode: managedCodexAgentPermission(agent) ?? getDefaultRuntimePermissionMode('codex'),
      },
    };
  }
  return {
    runtime: agent.runtime,
    runtimeConfig: agent.runtimeConfig,
  };
}

export async function configureMemoryEvolutionTasksForAgent(workspace: MemoryWorkspace): Promise<void> {
  const { isTauriEnvironment } = await import('@/utils/browserMock');
  const { agent, project, workspacePath } = workspace;
  if (!isTauriEnvironment() || !project) return;

  const { invoke } = await import('@tauri-apps/api/core');
  const runtimeProjection = projectMemoryEvolutionTaskRuntimeForAgent(agent);
  const { memoryAutoUpdate, evolutionEnabled } = memoryForWorkspace(workspace);
  await invoke('cmd_configure_memory_evolution_tasks', {
    request: {
      agentId: agent.id,
      workspaceId: project.id,
      workspacePath,
      runtime: runtimeProjection.runtime,
      runtimeConfig: runtimeProjection.runtimeConfig,
      mcpEnabledServers: agent.mcpEnabledServers,
      memoryAutoUpdate,
      heartbeat: agent.heartbeat,
      enabled: evolutionEnabled,
    },
  });
}

// ============= Runtime Helpers =============

/**
 * Start an agent channel via Tauri command.
 * Resolves MCP server definitions and effective config (agent + channel overrides).
 */
export async function invokeStartAgentChannel(
  agent: AgentConfig,
  channel: ChannelConfig,
): Promise<void> {
  const projection = await assertAgentWorkspaceNotArchived(agent.id);

  const { isTauriEnvironment } = await import('@/utils/browserMock');
  if (!isTauriEnvironment()) return;

  const { invoke } = await import('@tauri-apps/api/core');
  const { getAllMcpServers, getEnabledMcpServerIds } = await import('@/config/configService');
  const { resolveEffectiveConfig } = await import('../../../shared/types/agent');

  // Resolve MCP server definitions
  const allServers = await getAllMcpServers();
  const globalEnabled = await getEnabledMcpServerIds();
  const agentMcpIds = agent.mcpEnabledServers ?? [];
  const mcpServersJson = resolveAgentRuntimeMcpServersJson(allServers, globalEnabled, agentMcpIds);

  // Resolve effective config (agent defaults + channel overrides)
  const effective = resolveEffectiveConfig(agent, channel);

  await invoke('cmd_start_agent_channel', {
    agentId: agent.id,
    channelId: channel.id,
    workspacePath: projection.workspacePath,
    agentConfig: {
      id: agent.id,
      name: agent.name,
      enabled: agent.enabled,
      providerId: effective.providerId,
      model: effective.model,
      providerEnvJson: effective.providerEnvJson,
      permissionMode: effective.permissionMode,
      runtime: effective.runtime,
      runtimeConfig: effective.runtimeConfig,
      mcpEnabledServers: agent.mcpEnabledServers,
      mcpServersJson,
      heartbeat: agent.heartbeat,
      memoryAutoUpdate: agent.memoryAutoUpdate,
      memoryEvolution: agent.memoryEvolution,
      channels: [],
      lastActiveChannel: agent.lastActiveChannel,
      lastActivePrivateTarget: agent.lastActivePrivateTarget,
    },
    channelConfig: {
      id: channel.id,
      type: channel.type,
      name: channel.name,
      enabled: channel.enabled,
      botToken: channel.botToken,
      telegramUseDraft: channel.telegramUseDraft,
      feishuAppId: channel.feishuAppId,
      feishuAppSecret: channel.feishuAppSecret,
      dingtalkClientId: channel.dingtalkClientId,
      dingtalkClientSecret: channel.dingtalkClientSecret,
      dingtalkUseAiCard: channel.dingtalkUseAiCard,
      dingtalkCardTemplateId: channel.dingtalkCardTemplateId,
      openclawPluginId: channel.openclawPluginId,
      openclawNpmSpec: channel.openclawNpmSpec,
      openclawPluginConfig: channel.openclawPluginConfig,
      openclawManifest: channel.openclawManifest,
      openclawEnabledToolGroups: channel.openclawEnabledToolGroups,
      allowedUsers: channel.allowedUsers || [],
      userDisplayNames: channel.userDisplayNames,
      accessMode: channel.accessMode,
      blockedUserIds: channel.blockedUserIds,
      blockedGroupIds: channel.blockedGroupIds,
      groupPermissions: channel.groupPermissions || [],
      groupActivation: channel.groupActivation,
      overrides: channel.overrides,
      setupCompleted: channel.setupCompleted,
    },
  });
}

/** One backend lifecycle operation owns both durable intent and runtime settlement. */
async function setAgentChannelEnabled(agentId: string, channelId: string, enabled: boolean): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core');
  try {
    await invoke('cmd_set_agent_channel_enabled', { agentId, channelId, enabled });
  } finally {
    // Intent may be saved even if connection settlement failed. Refresh from
    // authority without treating a rejected operation as a successful stop.
    notifyConfigChanged('setAgentChannelEnabled');
  }
}

export function stopAndDisableAgentChannel(agentId: string, channelId: string): Promise<void> {
  return setAgentChannelEnabled(agentId, channelId, false);
}

export function startAndEnableAgentChannel(agentId: string, channelId: string): Promise<void> {
  return setAgentChannelEnabled(agentId, channelId, true);
}


/** ID-level mutations preserve concurrent first-use registration and blacklists. */
export type ChannelAccessIntent =
  | { kind: 'setMode'; mode: 'review' | 'open' }
  | { kind: 'setUserBlocked'; userId: string; blocked: boolean }
  | { kind: 'setGroupBlocked'; groupId: string; blocked: boolean }
  | { kind: 'addUser' | 'removeUser'; userId: string };

export async function mutateChannelAccess(channelId: string, intent: ChannelAccessIntent): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('cmd_channel_access', { botId: channelId, intent });
}
