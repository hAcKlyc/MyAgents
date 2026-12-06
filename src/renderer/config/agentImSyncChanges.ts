import type { AgentImSyncField } from '@/../shared/agentImSync';
import { AGENT_IM_SYNC_FIELDS } from '@/../shared/agentImSync';
import { agentUsesManagedCodexProvider, managedCodexAgentModel } from '@/../shared/providerExecution';
import { resolveEffectiveRuntime } from '@/../shared/types/runtime';
import type { AgentConfig } from '@/../shared/types/agent';
import type { AppConfig } from '@/config/types';

type Defaults = Record<AgentImSyncField, string>;
type Offer = { baseline: Defaults; fields: AgentImSyncField[]; attempted: Set<AgentImSyncField> };

let observed = new Map<string, Defaults>();
const offers = new Map<string, Offer>();
const listeners = new Set<() => void>();

function projection(agent: AgentConfig, config: AppConfig): Defaults {
    const managed = agentUsesManagedCodexProvider(agent);
    const runtime = resolveEffectiveRuntime(agent.runtime, agent.runtimePreference, agent.runtimeConfig?.source,
        agent.providerId, undefined, config.defaultIntegratedRuntime);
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

/** The ConfigProvider already reconciles committed settings from all local writers. */
export function observeAgentImDefaults(config: AppConfig) {
    const next = new Map((config.agents ?? []).map(agent => [agent.id, projection(agent, config)]));
    let changed = false;
    for (const [id, defaults] of next) {
        const previous = observed.get(id);
        if (!previous || AGENT_IM_SYNC_FIELDS.every(key => previous[key] === defaults[key])) continue;
        const pending = offers.get(id);
        const baseline = pending?.baseline ?? previous;
        const attempted = pending?.attempted ?? new Set<AgentImSyncField>();
        const fields = AGENT_IM_SYNC_FIELDS.filter(key => baseline[key] !== defaults[key] || attempted.has(key));
        if (fields.length) offers.set(id, { baseline, fields, attempted });
        else offers.delete(id);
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

export function markAgentImSyncAttempt(offer: Offer) {
    offer.fields.forEach(field => offer.attempted.add(field));
}

export function refreshNewerAgentImSyncOffer(agentId: string, previous: Offer) {
    const current = offers.get(agentId);
    if (current && current !== previous) {
        offers.set(agentId, { ...current });
        publish();
    }
}

export function subscribeAgentImSync(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
