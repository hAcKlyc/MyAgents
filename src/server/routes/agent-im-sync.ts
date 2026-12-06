import { createHash } from 'node:crypto';
import { AGENT_IM_SYNC_FIELDS, type AgentImSyncField } from '../../shared/agentImSync';
import { canManageSessionExtensions } from '../../shared/teamAi';
import { getSessionMetadata, updateSessionMetadata } from '../SessionStore';
import { getSessionEngine } from '../session-engine';
import { broadcast } from '../sse';
import type { SessionMetadata } from '../types/session';
import { resolveProviderEnv, resolveWorkspaceConfig } from '../utils/admin-config';
import { isManagedCodexProviderReady } from '../utils/managed-codex-readiness';
import { peerProfileFromSession } from '../utils/peer-profile';
import { snapshotForImSession } from '../utils/session-snapshot';
import { buildSessionSnapshotPatchUpdates, type SessionSnapshotPatchPayload } from '../utils/session-snapshot-patch';
import { sessionBelongsToWorkspace } from '../utils/session-workspace-directories';
import { agentContext, effortForModelSelection, imSnapshotObservation, modelContext, sessionEffortChoices } from './im-model-selection';

export const AGENT_IM_SYNC_PATH = '/api/im/agent-default-sync';

const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const provider = (s: Pick<SessionMetadata, 'providerId' | 'providerExecutionIdentity'>) =>
  s.providerExecutionIdentity?.providerId ?? s.providerId;
const sameRuntime = (a: SessionMetadata, b: ReturnType<typeof snapshotForImSession>) =>
  (a.runtime ?? 'builtin') === (b.runtime ?? 'builtin') && a.runtimeSource === b.runtimeSource;
const toolFields = {
  mcp: 'mcpEnabledServers',
  plugins: 'enabledPluginIds',
  official: 'enabledOfficialToolIds',
} as const;

interface SyncRequest {
  agentId: string;
  sessionId: string;
  fields: AgentImSyncField[];
  expected?: string;
}

async function planSync(body: SyncRequest) {
  const owner = agentContext(body.agentId);
  const current = getSessionMetadata(body.sessionId);
  if (!current || !sessionBelongsToWorkspace(current, owner.projectId, owner.workspacePath)) {
    throw new Error('Session workspace does not match Agent');
  }
  if (!current.configSnapshotAt) throw new Error('The historical Session has no verified configuration snapshot');
  const target = snapshotForImSession(owner.agent, {
    managedCodexProviderReady: isManagedCodexProviderReady(owner.config),
    runtimePolicy: { defaultIntegratedRuntime: owner.config.defaultIntegratedRuntime },
  });
  const fields = new Set(body.fields);
  const runtimeChanged = !sameRuntime(current, target) && (fields.has('runtime') || fields.has('model'));
  const modelChanged = fields.has('model') && (current.model !== target.model || provider(current) !== provider(target));
  const patch: SessionSnapshotPatchPayload = {};
  const integrated = current.runtime === 'builtin' || current.runtime === 'dsh' || !current.runtime;
  let replace = runtimeChanged || (modelChanged && !target.model && integrated);
  if (!replace && modelChanged && target.model) {
    const context = await modelContext(body.agentId, current.id);
    const option = context.options.find(o => o.selection.model === target.model
      && (o.selection.kind === 'external-cli' || o.selection.providerId === provider(target)));
    if (!option) throw new Error('The Agent model is unavailable for this Session');
    replace = option.requiresNewSession;
    patch.reasoningEffort = effortForModelSelection(
      fields.has('effort') ? target.reasoningEffort : current.reasoningEffort,
      current.runtime ?? 'builtin', option, owner.config,
    ) ?? 'default';
  }
  if (modelChanged) {
    patch.model = target.model ?? null;
    patch.providerRoute = target.providerRoute ?? null;
    patch.providerExecutionIdentity = target.providerExecutionIdentity ?? null;
    patch.providerId = target.providerId ?? null;
    patch.providerEnvJson = null;
  }
  if (fields.has('effort') && patch.reasoningEffort === undefined
      && (current.reasoningEffort ?? 'default') !== (target.reasoningEffort ?? 'default')) {
    if (!replace) {
      const choices = sessionEffortChoices(await modelContext(body.agentId, current.id));
      if (target.reasoningEffort && target.reasoningEffort !== 'default' && !choices?.includes(target.reasoningEffort)) {
        throw new Error('Reasoning effort is unavailable for this Session');
      }
    }
    patch.reasoningEffort = target.reasoningEffort ?? 'default';
  }
  for (const name of ['mcp', 'plugins', 'official'] as const) {
    if (!fields.has(name)) continue;
    const key = toolFields[name];
    const value = target[key] ?? [];
    if (equal([...(current[key] ?? [])].sort(), [...value].sort())) continue;
    if (!replace && name !== 'official' && !canManageSessionExtensions(current.runtime, current.runtimeSource)) {
      throw new Error('This Runtime manages tools in its own configuration');
    }
    Object.assign(patch, { [key]: value });
  }
  const changes = Object.keys(patch).length > 0 || runtimeChanged;
  const birthConfig = peerProfileFromSession(runtimeChanged ? target : current);
  if (runtimeChanged && !fields.has('runtime')
      && !canManageSessionExtensions(birthConfig.runtime, birthConfig.runtimeSource)
      && ((current.mcpEnabledServers?.length && !fields.has('mcp')) || (current.enabledPluginIds?.length && !fields.has('plugins')))) {
    throw new Error('The target Runtime cannot preserve this Session’s tool selection');
  }
  const manageBirthTools = canManageSessionExtensions(birthConfig.runtime, birthConfig.runtimeSource);
  const birth = replace && changes ? {
    agentDir: owner.workspacePath,
    projectId: owner.projectId,
    seedMaxPermission: true,
    validateRuntimeSelection: true,
    origin: { kind: 'agent-channel', surface: 'channel_message' },
    peerProfile: {
      ...birthConfig,
      ...(modelChanged ? {
        providerId: target.providerId,
        providerExecutionIdentity: target.providerExecutionIdentity,
        model: target.model,
      } : {}),
      ...(patch.reasoningEffort != null ? { reasoningEffort: patch.reasoningEffort } : {}),
      mcpEnabledServers: manageBirthTools ? (patch.mcpEnabledServers ?? current.mcpEnabledServers ?? []) : [],
      enabledPluginIds: manageBirthTools ? (patch.enabledPluginIds ?? current.enabledPluginIds ?? []) : [],
      enabledOfficialToolIds: patch.enabledOfficialToolIds ?? current.enabledOfficialToolIds ?? [],
    },
  } : undefined;
  const observation = imSnapshotObservation(current);
  const token = createHash('sha256').update(JSON.stringify({ observation, fields: [...fields].sort(), patch, birth })).digest('hex');
  return { current, config: owner.config, patch, birth, observation, token, changes };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** Rust holds the binding fence and chooses the Sidecar that owns this Session. */
export async function handleAgentImSync(request: Request, ownsActiveSession: boolean): Promise<Response> {
  try {
    const body = await request.json() as SyncRequest;
    if (typeof body.agentId !== 'string' || typeof body.sessionId !== 'string'
      || !Array.isArray(body.fields) || !body.fields.length
      || body.fields.some(field => !AGENT_IM_SYNC_FIELDS.includes(field))) {
      return json({ error: 'Invalid Agent settings sync request' }, 400);
    }
    const plan = await planSync(body);
    if (body.expected === undefined) return json({ token: plan.token, replace: !!plan.birth, changes: plan.changes });
    if (body.expected !== plan.token) return json({ error: 'Session or Agent settings changed' }, 409);
    if (plan.birth) return json({ birth: plan.birth });
    if (!plan.changes) return json({ status: 'saved' });
    const { current, patch } = plan;
    const engine = ownsActiveSession ? getSessionEngine() : null;
    const stillOwnsSession = () => !engine || engine.getCurrentSessionContext().sessionId === current.id;
    if (!stillOwnsSession()) return json({ error: 'Session binding changed' }, 409);
    const updated = await updateSessionMetadata(current.id,
      buildSessionSnapshotPatchUpdates({ existing: current, payload: patch, nowIso: new Date().toISOString() }),
      metadata => stillOwnsSession() && imSnapshotObservation(metadata) === plan.observation);
    if (!updated) return json({ error: 'Session configuration changed' }, 409);
    if (!engine) return json({ status: 'saved' });
    broadcast('chat:session-config-changed', { sessionId: updated.id });
    try {
      if (!stillOwnsSession()) return json({ status: 'runtime-pending' });
      const busy = engine.isBusy();
      type ApplyResult = { success: boolean; status?: string; extensionStatus?: { state: string } };
      const applications: ApplyResult[] = [];
      const apply = async (change: () => Promise<ApplyResult>) => {
        try {
          applications.push(stillOwnsSession() ? await change() : { success: false });
        } catch {
          applications.push({ success: false });
        }
      };
      if (patch.model !== undefined) {
        // Native runtimes use the same empty selection as their desktop picker
        // to clear the live override. The persisted snapshot omits the value.
        const model = patch.model ?? '';
        await apply(() => engine.applyModelSelection({
          model,
          providerEnv: updated.providerId ? resolveProviderEnv(updated.providerId, plan.config, updated.model) : undefined,
          reasoningEffort: updated.reasoningEffort,
        }));
      } else if (typeof patch.reasoningEffort === 'string') {
        const effort = patch.reasoningEffort;
        await apply(() => engine.updateReasoningEffort(effort));
      }
      const { mcpEnabledServers, enabledPluginIds, enabledOfficialToolIds } = patch;
      if (mcpEnabledServers) await apply(() => engine.updateMcpServers(resolveWorkspaceConfig(updated.agentDir, updated).mcpServers));
      if (enabledPluginIds) await apply(() => engine.updateEnabledPluginIds(enabledPluginIds));
      if (enabledOfficialToolIds) await apply(() => engine.updateOfficialToolIds(enabledOfficialToolIds));
      if (applications.some(result => !result.success || result.extensionStatus?.state === 'pending_next_start')) {
        return json({ status: 'runtime-pending' });
      }
      const deferred = busy
        || applications.some(result => (result.status !== undefined && result.status !== 'applied')
          || result.extensionStatus?.state === 'deferred_until_idle');
      return json({ status: deferred ? 'deferred' : 'saved' });
    } catch {
      // The snapshot has committed. Report the live outcome separately.
      return json({ status: 'runtime-pending' });
    }
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : 'Session sync failed' }, 409);
  }
}
