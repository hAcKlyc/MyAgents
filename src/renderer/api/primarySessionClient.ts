import type { PrimaryImBinding } from '../../shared/types/agent';
import type { RuntimeSource, RuntimeType } from '../../shared/types/runtime';

export interface PrimaryImCandidate extends PrimaryImBinding {
  displayName: string;
  channelName: string;
  platform: string;
}

export interface PrimaryRuntimeSelection {
  runtime: RuntimeType;
  runtimeSource?: RuntimeSource;
  providerId?: string;
  model?: string;
}

export async function ensurePrimarySession(agentId: string) {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<{ sessionId: string }>('cmd_ensure_primary_session', { agentId });
}

export async function listPrimaryImCandidates(agentId: string) {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<PrimaryImCandidate[]>('cmd_list_agent_private_im_candidates', { agentId });
}

export async function updatePrimaryImBinding(
  agentId: string, { channelId, sessionKey }: PrimaryImBinding, bind: boolean,
) {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<void>('cmd_update_primary_im_binding', { agentId, channelId, sessionKey, bind });
}
