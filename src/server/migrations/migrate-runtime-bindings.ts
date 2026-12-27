import {
  parseAgentRuntimePreference,
  resolveAgentRuntimePreference,
  type AgentRuntimePreference,
} from "../../shared/integrated-runtimes/identity";
import { resolveAgentWorkspaceProjections } from "../../shared/agentWorkspaceIdentity";
import { initialAgentRuntime } from "../../shared/integrated-runtimes/distribution-policy";
import { migrateManagedCodexAgentRuntimeConfig } from "../../shared/providerExecution";
import type { RuntimeConfig } from "../../shared/types/runtime";
import { atomicModifyConfig, atomicModifyProjects, type AdminAppConfig, type AgentConfigSlim } from "../utils/admin-config";

const MANAGED_CODEX_SCHEMA_VERSION = 2;
export const AGENT_RUNTIME_PREFERENCE_SCHEMA_VERSION = 3;

type RuntimePreferenceAgent = Partial<AgentConfigSlim> & {
  [key: string]: unknown;
  runtimePreference?: unknown;
  runtime?: unknown;
  runtimeConfig?: unknown;
  providerId?: unknown;
};

export type RuntimePreferenceMigrationResult = {
  migratedAgents: number;
  incompatibleAgentIds: string[];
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
    const next: RuntimePreferenceAgent & { runtimePreference: AgentRuntimePreference } = {
      ...agent, runtime: "codex", runtimePreference: preference,
      runtimeConfig: migrateManagedCodexAgentRuntimeConfig({
        runtime: typeof agent.runtime === "string" ? agent.runtime : undefined,
        providerId: typeof agent.providerId === "string" ? agent.providerId : undefined,
        runtimePreference: agent.runtimePreference,
        model: agent.model, permissionMode: agent.permissionMode, runtimeConfig: previousConfig,
      }),
    };
    delete next.providerId;
    delete next.model;
    delete next.providerEnvJson;
    return { status: "migrated", agent: next };
  }
  // Leave implicit choices for v3, after legacy managed identities have been normalized.
  if (preference.family === "external" || current || (agent.runtime == null && agent.runtimePreference === undefined)) return { status: "unchanged", agent };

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
  const incompatibleAgentIds: string[] = [];

  // Called under the config lock. Read the old default, pin all inherited
  // preferences, retire the old field and advance the version in ONE rename.
  // A developer choice made during startup uses a separate creation-only key.
  function pinInheritedRuntimes(config: AdminAppConfig): AdminAppConfig {
    if ((config.agentRuntimePreferenceSchemaVersion ?? 0) >= AGENT_RUNTIME_PREFERENCE_SCHEMA_VERSION) return config;
    const inherited = initialAgentRuntime(config.defaultIntegratedRuntime);
    const agents = config.agents?.map(agent => {
      if (agent.runtimePreference !== undefined || agent.runtime != null) return agent;
      const source = (agent.runtimeConfig as RuntimeConfig | undefined)?.source;
      const preference = resolveAgentRuntimePreference({
        defaultIntegratedRuntime: inherited.runtimePreference.id, runtimeSource: source, providerId: agent.providerId,
      });
      if (!preference) {
        if (!incompatibleAgentIds.includes(agent.id)) incompatibleAgentIds.push(agent.id);
        return agent;
      }
      if (preference.family !== "integrated") return agent;
      migratedAgents += 1;
      return { ...agent, ...inherited };
    });
    const next: AdminAppConfig = {
      ...config,
      agents,
      newAgentIntegratedRuntime: config.newAgentIntegratedRuntime ?? "claude-agent-sdk",
      agentRuntimePreferenceSchemaVersion: AGENT_RUNTIME_PREFERENCE_SCHEMA_VERSION,
    };
    delete next.defaultIntegratedRuntime;
    return next;
  }

  const migratedConfig = await atomicModifyConfig((config) => {
    if ((config.agentRuntimePreferenceSchemaVersion ?? 0) >= MANAGED_CODEX_SCHEMA_VERSION) return pinInheritedRuntimes(config);
    const agents = (config.agents ?? []) as RuntimePreferenceAgent[];
    let changed = false;
    const nextAgents = agents.map((agent) => {
      const result = migrateAgentRuntimePreferenceRecord(agent);
      if (result.status === "migrated") {
        changed = true;
        migratedAgents += 1;
      } else if (result.status === "incompatible") {
        incompatibleAgentIds.push(String(agent.id ?? "<unknown>"));
      }
      return result.agent;
    });
    if (config.defaultProviderId === "codex-sub") changed = true;
    return changed ? { ...config, agents: nextAgents as AgentConfigSlim[],
      defaultProviderId: config.defaultProviderId === "codex-sub" ? undefined : config.defaultProviderId,
    } : config;
  });
  if ((migratedConfig.agentRuntimePreferenceSchemaVersion ?? 0) < MANAGED_CODEX_SCHEMA_VERSION) {
    const agents = migratedConfig.agents ?? [];
    await atomicModifyProjects(projects => {
      const { agentProjections } = resolveAgentWorkspaceProjections(projects, agents);
      const managedProjects = new Set(agentProjections.filter(entry =>
        entry.association === "project-linked" && parseAgentRuntimePreference(entry.agent.runtimePreference)?.family === "managed-provider",
      ).map(entry => entry.projectId));
      return projects.map(project => project.providerId === "codex-sub" && managedProjects.has(project.id)
        ? { ...project, providerId: undefined, model: undefined } : project);
    });
    await atomicModifyConfig(pinInheritedRuntimes);
  }

  return {
    migratedAgents,
    incompatibleAgentIds,
  };
}
