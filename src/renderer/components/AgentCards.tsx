import type { AgentItem } from '../../shared/agentTypes';
import { CapabilityRow } from './CapabilityList';

export function AgentCard({ agent, onClick }: { agent: AgentItem; onClick: () => void }) {
    return <CapabilityRow name={agent.name} description={agent.description} onOpen={onClick}
        meta={agent.synced ? 'Claude Code' : undefined} />;
}
