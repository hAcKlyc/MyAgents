import type { AgentImSyncField } from '@/../shared/agentImSync';
import { AGENT_IM_SYNC_FIELDS } from '@/../shared/agentImSync';
import { agentUsesManagedCodexProvider, managedCodexAgentModel } from '@/../shared/providerExecution';
import { resolveEffectiveRuntime } from '@/../shared/types/runtime';
import type { AgentConfig } from '@/../shared/types/agent';
import type { AppConfig } from '@/config/types';

type Defaults = Record<AgentImSyncField, string>;
type Offer = { batch: symbol; fields: AgentImSyncField[] };

let observed = new Map<string, Defaults>();
const offers = new Map<string, Offer>();
const applying = new Set<string>();
const listeners = new Set<() => void>();

function projection(agent: AgentConfig, defaultRuntime: AppConfig['defaultIntegratedRuntime']): Defaults {
    const managed = agentUsesManagedCodexProvider(agent);
    const runtime = resolveEffectiveRuntime(agent.runtime, agent.runtimePreference, agent.runtimeConfig?.source,
        agent.providerId, undefined, defaultRuntime);
    const integrated = runtime === 'builtin' || runtime === 'dsh';
    const tools = (ids: readonly string[] | undefined) => JSON.stringify([...(ids ?? [])].sort());
    return {
        runtime: JSON.stringify([runtime, managed]),
        model: JSON.stringify(integrated ? [agent.providerId, agent.model]
            : [managed ? managedCodexAgentModel(agent) : agent.runtimeConfig?.model]),
        effort: (integrated ? agent.reasoningEffort : agent.runtimeConfig?.reasoningEffort) ?? 'default',
        mcp: tools(agent.mcpEnabledServers),
        plugins: tools(agent.enabledPluginIds),
        official: tools(agent.enabledOfficialToolIds),
    };
}

function publish() {
    listeners.forEach(listener => listener());
}

function mergeOffer(id: string, changedFields: AgentImSyncField[]) {
    const pending = offers.get(id);
    const fields = AGENT_IM_SYNC_FIELDS.filter(key => changedFields.includes(key) || pending?.fields.includes(key));
    offers.set(id, { batch: pending?.batch ?? Symbol(), fields });
}

/** Record successful local Agent edits even when the app observes only their final snapshot. */
export function recordCommittedAgentImDefaults(
    previous: AgentConfig, updated: AgentConfig, defaultRuntime: AppConfig['defaultIntegratedRuntime'],
) {
    const before = projection(previous, defaultRuntime);
    const after = projection(updated, defaultRuntime);
    const changes = AGENT_IM_SYNC_FIELDS.filter(key => before[key] !== after[key]);
    if (changes.length === 0) return;
    const lastSeen = observed.get(updated.id);
    const touched = lastSeen
        ? AGENT_IM_SYNC_FIELDS.filter(key => lastSeen[key] !== before[key] || before[key] !== after[key])
        : changes;
    observed.set(updated.id, after);
    mergeOffer(updated.id, touched);
    publish();
}

/** The ConfigProvider already reconciles committed settings from all local writers. */
export function observeAgentImDefaults(config: AppConfig) {
    const next = new Map((config.agents ?? []).map(agent => [agent.id, projection(agent, config.defaultIntegratedRuntime)]));
    let changed = false;
    for (const [id, defaults] of next) {
        const previous = observed.get(id);
        if (!previous) continue;
        const changedFields = AGENT_IM_SYNC_FIELDS.filter(key => previous[key] !== defaults[key]);
        if (changedFields.length === 0) continue;
        mergeOffer(id, changedFields);
        changed = true;
    }
    for (const id of offers.keys()) {
        if (!next.has(id)) changed = offers.delete(id) || changed;
    }
    observed = next;
    if (changed) publish();
}

export function agentImSyncOffer(agentId: string) {
    return offers.get(agentId);
}

export function dismissAgentImSyncOffer(agentId: string, expected: Offer) {
    if (offers.get(agentId) === expected && offers.delete(agentId)) publish();
}

export function isAgentImSyncApplying(agentId: string) {
    return applying.has(agentId);
}

export function beginAgentImSyncApply(agentId: string, offer: Offer): boolean {
    if (applying.has(agentId) || offers.get(agentId) !== offer) return false;
    applying.add(agentId);
    publish();
    return true;
}

export function finishAgentImSyncApply(agentId: string, previous: Offer) {
    applying.delete(agentId);
    const current = offers.get(agentId);
    if (current && current !== previous) {
        offers.set(agentId, { ...current });
    }
    publish();
}

export function subscribeAgentImSync(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
