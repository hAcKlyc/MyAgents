import type { AgentConfig } from './types/agent';
import {
  DEFAULT_HEARTBEAT_CONFIG,
  DEFAULT_HEARTBEAT_ACTIVE_HOURS,
  DEFAULT_MEMORY_AUTO_UPDATE_CONFIG,
  DEFAULT_MEMORY_EVOLUTION_CONFIG,
  type HeartbeatConfig,
  type MemoryAutoUpdateConfig,
  type MemoryEvolutionConfig,
} from './types/im';

export type AgentWorkspaceMode = 'standard' | 'personal-proactive' | 'team-ai';

export function resolveAgentWorkspaceMode(input: { purpose?: 'team-ai'; enabled?: boolean }): AgentWorkspaceMode {
  if (input.purpose === 'team-ai') return 'team-ai';
  return input.enabled === true ? 'personal-proactive' : 'standard';
}

export function currentPrimaryId(agent: AgentConfig, purpose?: 'team-ai'): string | undefined {
  const mode = resolveAgentWorkspaceMode({ purpose, enabled: agent.enabled });
  return mode !== 'standard' && !!agent.teamPrimary === (mode === 'team-ai')
    ? agent.primarySessionId ?? undefined : undefined;
}

export function heartbeatOnTeamEntry(agent: Pick<AgentConfig, 'enabled' | 'heartbeat'>): HeartbeatConfig {
  return {
    ...(agent.heartbeat ?? DEFAULT_HEARTBEAT_CONFIG),
    enabled: agent.enabled && (agent.heartbeat?.enabled ?? true),
  };
}

/** New and existing Team AI workspaces share the same defaults. An explicit
 * opt-out, custom cadence and run history survive a change of workspace mode. */
export function teamMemorySettings(
  agent: Pick<AgentConfig, 'memoryAutoUpdate' | 'memoryEvolution'> = {},
): { memoryAutoUpdate: MemoryAutoUpdateConfig; memoryEvolution: MemoryEvolutionConfig } {
  return {
    memoryAutoUpdate: { ...DEFAULT_MEMORY_AUTO_UPDATE_CONFIG, ...agent.memoryAutoUpdate },
    memoryEvolution: { ...DEFAULT_MEMORY_EVOLUTION_CONFIG, ...agent.memoryEvolution },
  };
}

export interface ProactiveAgentConfigSource {
  enabled: boolean;
  primaryImAutoBindState?: AgentConfig['primaryImAutoBindState'];
  heartbeat?: HeartbeatConfig;
  memoryAutoUpdate?: MemoryAutoUpdateConfig;
  memoryEvolution?: MemoryEvolutionConfig;
}

export type ProactiveAgentTogglePatch = Pick<
  AgentConfig,
  'enabled' | 'heartbeat' | 'memoryAutoUpdate' | 'memoryEvolution' | 'primaryImAutoBindState'
>;

/** Persist a fresh entry before Rust observes the new mode. Missing state on an
 * already enabled personal Agent remains the one-time upgrade signal. */
export function freshPrimaryImAutoBindPatch(
  agent: Pick<ProactiveAgentConfigSource, 'primaryImAutoBindState'>,
): Pick<AgentConfig, 'primaryImAutoBindState'> {
  return agent.primaryImAutoBindState === 'consumed' || agent.primaryImAutoBindState === 'armed'
    ? {}
    : { primaryImAutoBindState: 'armed' };
}

/**
 * Build the durable intent for an explicit user toggle of Proactive Agent mode.
 *
 * A master toggle deliberately resets every child switch to the same value,
 * while preserving cadence, active hours, and execution history. Lifecycle
 * transitions such as archive/unarchive must not call this policy.
 */
export function buildProactiveAgentTogglePatch(
  agent: ProactiveAgentConfigSource,
  enabled: boolean,
): ProactiveAgentTogglePatch {
  return {
    enabled,
    ...(enabled && !agent.enabled ? freshPrimaryImAutoBindPatch(agent) : {}),
    heartbeat: {
      ...DEFAULT_HEARTBEAT_CONFIG,
      ...agent.heartbeat,
      activeHours: {
        ...DEFAULT_HEARTBEAT_ACTIVE_HOURS,
        ...agent.heartbeat?.activeHours,
      },
      enabled,
    },
    memoryAutoUpdate: {
      ...DEFAULT_MEMORY_AUTO_UPDATE_CONFIG,
      ...agent.memoryAutoUpdate,
      enabled,
    },
    memoryEvolution: {
      ...DEFAULT_MEMORY_EVOLUTION_CONFIG,
      ...agent.memoryEvolution,
      enabled,
    },
  };
}
