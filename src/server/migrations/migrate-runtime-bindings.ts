import {
  parseAgentRuntimePreference,
  resolveAgentRuntimePreference,
  type AgentRuntimePreference,
} from "../../shared/integrated-runtimes/identity";
import { resolveAgentWorkspaceProjections } from "../../shared/agentWorkspaceIdentity";
import { projectManagedCodexPermissionToRuntime } from "../../shared/providerExecution";
import type { RuntimeConfig } from "../../shared/types/runtime";
import { atomicModifyConfig, atomicModifyProjects, type AgentConfigSlim } from "../utils/admin-config";

export const AGENT_RUNTIME_PREFERENCE_SCHEMA_VERSION = 2;

type RuntimePreferenceAgent = Partial<AgentConfigSlim> & {
  [key: string]: unknown;
  runtimePreference?: unknown;
  runtime?: unknown;
  runtimeConfig?: unknown;
  providerId?: unknown;
  channels?: unknown;
};

type RuntimePreferenceChannel = {
  [key: string]: unknown;
  id?: unknown;
  overrides?: unknown;
};

export type RuntimePreferenceMigrationResult = {
  migratedAgents: number;
  migratedChannels: number;
  incompatibleAgentIds: string[];
  incompatibleChannelIds: string[];
};

export function migrateAgentRuntimePreferenceRecord(
  agent: RuntimePreferenceAgent,
):
  | { status: "unchanged"; agent: RuntimePreferenceAgent }
  | {
      status: "migrated";
      agent: RuntimePreferenceAgent & {
        runtimePreference: AgentRuntimePreference;
      };
    }
  | { status: "incompatible"; agent: RuntimePreferenceAgent } {
  const current = parseAgentRuntimePreference(agent.runtimePreference);
  if (agent.runtimePreference !== undefined && !current) return { status: "incompatible", agent };
  const previousConfig = agent.runtimeConfig as RuntimeConfig | undefined;
  const preference = resolveAgentRuntimePreference({
    runtimePreference: agent.runtimePreference, runtime: agent.runtime,
    runtimeSource: previousConfig?.source, providerId: agent.providerId,
  });
  if (!preference) return { status: "incompatible", agent };
  if (preference.family === "managed-provider" && current?.family !== "managed-provider") {
    const historical = agent.runtime === "codex" && previousConfig?.source === "managed-provider";
    const model = historical ? previousConfig.model ?? agent.model : agent.model;
    const permissionMode = projectManagedCodexPermissionToRuntime(
      (historical && previousConfig.permissionMode) || (typeof agent.permissionMode === "string" ? agent.permissionMode : undefined),
    );
    const next: RuntimePreferenceAgent & { runtimePreference: AgentRuntimePreference } = { ...agent, runtime: "codex", runtimePreference: preference, runtimeConfig: {
      source: "managed-provider",
      ...(model ? { model } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(previousConfig?.reasoningEffort ? { reasoningEffort: previousConfig.reasoningEffort } : {}),
      ...(previousConfig?.envPolicy ? { envPolicy: previousConfig.envPolicy } : {}),
    } };
    delete next.providerId;
    delete next.model;
    delete next.providerEnvJson;
    return { status: "migrated", agent: next };
  }
  // Unconfigured Agents follow the global Integrated default instead of freezing today's value.
  if (preference.family === "external" || current || (agent.runtime === undefined && agent.runtimePreference === undefined)) return { status: "unchanged", agent };

  return {
    status: "migrated",
    agent: {
      ...agent,
      runtimePreference: preference,
    },
  };
}

export async function migrateAgentRuntimePreferences(): Promise<RuntimePreferenceMigrationResult> {
  let migratedAgents = 0;
  let migratedChannels = 0;
  const incompatibleAgentIds: string[] = [];
  const incompatibleChannelIds: string[] = [];

  const migratedConfig = await atomicModifyConfig((config) => {
    if ((config.agentRuntimePreferenceSchemaVersion ?? 0) >= AGENT_RUNTIME_PREFERENCE_SCHEMA_VERSION) return config;
    const agents = (config.agents ?? []) as RuntimePreferenceAgent[];
    let changed = false;
    const nextAgents = agents.map((agent) => {
      const result = migrateAgentRuntimePreferenceRecord(agent);
      let nextAgent = result.agent;
      if (result.status === "migrated") {
        changed = true;
        migratedAgents += 1;
      } else if (result.status === "incompatible") {
        incompatibleAgentIds.push(String(agent.id ?? "<unknown>"));
      }
      const channels = Array.isArray(nextAgent.channels)
        ? (nextAgent.channels as RuntimePreferenceChannel[])
        : undefined;
      if (channels) {
        const nextChannels = channels.map((channel) => {
          if (
            !channel.overrides ||
            typeof channel.overrides !== "object" ||
            Array.isArray(channel.overrides)
          ) {
            return channel;
          }
          const overrides = channel.overrides as RuntimePreferenceAgent;
          if (
            overrides.runtime === undefined &&
            overrides.runtimePreference === undefined && overrides.providerId !== "codex-sub"
          ) {
            return channel;
          }
          const channelResult = migrateAgentRuntimePreferenceRecord({
            ...(overrides.runtime === undefined && overrides.runtimePreference === undefined ? {
              runtimePreference: agent.runtimePreference, runtime: agent.runtime,
              runtimeConfig: agent.runtimeConfig,
            } : {}),
            ...overrides,
            providerId: overrides.providerId ?? agent.providerId,
          });
          if (channelResult.status === "migrated") {
            changed = true;
            migratedChannels += 1;
          } else if (channelResult.status === "incompatible") {
            incompatibleChannelIds.push(
              `${String(nextAgent.id ?? "<unknown>")}/${String(channel.id ?? "<unknown>")}`,
            );
          }
          if (channelResult.status !== "migrated") return channel;
          const nextOverrides = { ...channelResult.agent };
          if (overrides.providerId === undefined) delete nextOverrides.providerId;
          return { ...channel, overrides: nextOverrides };
        });
        if (nextChannels.some((channel, index) => channel !== channels[index])) {
          nextAgent = {
            ...nextAgent,
            channels: nextChannels as AgentConfigSlim["channels"],
          };
        }
      }
      return nextAgent;
    });
    if (config.defaultProviderId === "codex-sub") changed = true;
    return changed ? { ...config, agents: nextAgents as AgentConfigSlim[],
      defaultProviderId: config.defaultProviderId === "codex-sub" ? undefined : config.defaultProviderId,
    } : config;
  });
  if ((migratedConfig.agentRuntimePreferenceSchemaVersion ?? 0) < AGENT_RUNTIME_PREFERENCE_SCHEMA_VERSION) {
    const agents = migratedConfig.agents ?? [];
    await atomicModifyProjects(projects => {
      const { agentProjections } = resolveAgentWorkspaceProjections(projects, agents);
      const managedProjects = new Set(agentProjections.filter(entry =>
        entry.association === "project-linked" && parseAgentRuntimePreference(entry.agent.runtimePreference)?.family === "managed-provider",
      ).map(entry => entry.projectId));
      return projects.map(project => project.providerId === "codex-sub" && managedProjects.has(project.id)
        ? { ...project, providerId: undefined, model: undefined } : project);
    });
    await atomicModifyConfig(config => ({
      ...config, agentRuntimePreferenceSchemaVersion: Math.max(config.agentRuntimePreferenceSchemaVersion ?? 0, AGENT_RUNTIME_PREFERENCE_SCHEMA_VERSION),
    }));
  }

  return {
    migratedAgents,
    migratedChannels,
    incompatibleAgentIds,
    incompatibleChannelIds,
  };
}
