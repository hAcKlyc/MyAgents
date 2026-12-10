import { CODEX_SUBSCRIPTION_PROVIDER_ID } from './config-types';
import {
  agentRuntimePreferenceForRuntime,
  runtimeTypeForAgentRuntimePreference,
  type AgentRuntimePreference,
} from './integrated-runtimes/identity';
import {
  getRuntimePermissionModes,
  runtimeSourceForRuntimeType,
  type RuntimeSource,
  type RuntimeType,
} from './types/runtime';

export const MAX_WORKER_AGENTS = 20;
export const MAX_WORKER_NAME = 48;
export const MAX_WORKER_DESCRIPTION = 50;

export interface WorkerAgentDraft {
  name: string;
  description?: string;
  runtimePreference: AgentRuntimePreference;
  providerId?: string;
  model?: string;
  reasoningEffort?: string;
  permissionMode: string;
}

export interface WorkerAgentConfig extends WorkerAgentDraft {
  id: string;
  runtime: RuntimeType;
  runtimeSource?: RuntimeSource;
  createdAt: string;
  updatedAt: string;
}

export interface WorkerOrigin {
  workerId: string;
  workerName: string;
}

export interface WorkerBirth extends WorkerOrigin {
  configVersion: string;
}

export const WORKER_PERMISSION_MODES: Readonly<Record<RuntimeType, readonly string[]>> = {
  builtin: ['fullAgency'],
  dsh: ['workspace-autonomous', 'full-autonomous'],
  'claude-code': ['bypassPermissions', 'dontAsk'],
  codex: ['no-restrictions'],
  antigravity: ['dangerously-skip-permissions'],
};

export function getWorkerPermissionModes(runtime: RuntimeType) {
  return getRuntimePermissionModes(runtime).filter(mode => !mode.hidden && WORKER_PERMISSION_MODES[runtime].includes(mode.value));
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function limitWorkerDescription(value: string): string {
  let end = 0;
  let length = 0;
  for (const { index, segment } of graphemes.segment(value)) {
    if (length === MAX_WORKER_DESCRIPTION) break;
    end = index + segment.length;
    length++;
  }
  return value.slice(0, end);
}

export function workerNameKey(name: string): string {
  return name.normalize('NFC').trim().toLowerCase();
}

export function workerNameError(name: string, workers: readonly WorkerAgentConfig[], workerId?: string) {
  const trimmed = name.normalize('NFC').trim();
  if (!trimmed || Array.from(graphemes.segment(trimmed)).length > MAX_WORKER_NAME || /[<>"'\p{Cc}\p{Zl}\p{Zp}]/u.test(name)) {
    return 'invalidName';
  }
  return workers.some(worker => worker.id !== workerId && workerNameKey(worker.name) === workerNameKey(name))
    ? 'duplicateName'
    : undefined;
}

export function normalizeWorkerExecution(draft: WorkerAgentDraft) {
  const runtime = runtimeTypeForAgentRuntimePreference(draft.runtimePreference);
  const managed = draft.runtimePreference.family === 'managed-provider';
  const runtimeSource = runtime === 'builtin'
    ? undefined
    : runtimeSourceForRuntimeType(runtime, managed ? 'managed-provider' : undefined);
  const providerId = draft.providerId?.trim() || undefined;
  if (!getWorkerPermissionModes(runtime).some(mode => mode.value === draft.permissionMode)) {
    throw new Error('invalidPermission');
  }
  if (managed ? providerId !== CODEX_SUBSCRIPTION_PROVIDER_ID
    : draft.runtimePreference.family === 'integrated' ? !providerId || providerId === CODEX_SUBSCRIPTION_PROVIDER_ID
      : providerId !== undefined) {
    throw new Error('invalidProvider');
  }
  return {
    runtimePreference: agentRuntimePreferenceForRuntime(runtime, runtimeSource),
    runtime,
    runtimeSource,
    providerId,
    model: draft.model?.trim() || undefined,
    reasoningEffort: draft.reasoningEffort?.trim() || undefined,
    permissionMode: draft.permissionMode,
  };
}

export function normalizeWorkerAgent(
  draft: WorkerAgentDraft,
  workers: readonly WorkerAgentConfig[],
  identity: Pick<WorkerAgentConfig, 'id' | 'createdAt' | 'updatedAt'>,
): WorkerAgentConfig {
  const nameError = workerNameError(draft.name, workers, identity.id);
  if (nameError) throw new Error(nameError);
  const description = draft.description?.normalize('NFC').trim();
  if (draft.description && (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(draft.description)
    || (description && description !== limitWorkerDescription(description)))) {
    throw new Error('invalidDescription');
  }
  return {
    ...identity,
    name: draft.name.normalize('NFC').trim(),
    description: description || undefined,
    ...normalizeWorkerExecution(draft),
  };
}

export function orderWorkerAgents(workers: readonly WorkerAgentConfig[]): WorkerAgentConfig[] {
  return [...workers].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}
