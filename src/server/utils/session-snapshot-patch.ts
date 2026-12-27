import type { SessionMetadata } from '../types/session';
import { getDefaultRuntimePermissionMode, type RuntimeType } from '../../shared/types/runtime';
import { isConcreteProviderRoute } from '../../shared/providerRoute';
import { hasLegacySystemCodexMcpSelection } from '../../shared/mcpSelection';
import { introducesBrowserSelectionConflict } from '../../shared/browserTools';

export class SessionMcpSelectionError extends Error {
  constructor(message: string, readonly status: 400 | 409) {
    super(message);
  }
}

type SessionSnapshotPatchKey =
  | 'model'
  | 'reasoningEffort'
  | 'codexServiceTier'
  | 'permissionMode'
  | 'mcpEnabledServers'
  | 'enabledPluginIds'
  | 'enabledOfficialToolIds'
  | 'providerId'
  | 'providerRoute'
  | 'providerExecutionIdentity'
  | 'providerEnvJson';

export type SessionSnapshotPatchPayload = {
  [K in SessionSnapshotPatchKey]?: SessionMetadata[K] | null;
};

const SNAPSHOT_KEYS = [
  'model',
  'reasoningEffort',
  'codexServiceTier',
  'permissionMode',
  'mcpEnabledServers',
  'enabledPluginIds',
  'enabledOfficialToolIds',
  'providerId',
  'providerRoute',
  'providerExecutionIdentity',
  'providerEnvJson',
] as const satisfies ReadonlyArray<keyof SessionSnapshotPatchPayload>;

const BASELINE_KEYS = [
  'runtime',
  ...SNAPSHOT_KEYS,
] as const satisfies ReadonlyArray<keyof SessionMetadata>;

type SnapshotUpdate = Partial<Pick<SessionMetadata, (typeof BASELINE_KEYS)[number] | 'configSnapshotAt' | 'systemCodexMcpSelectionVersion'>>;

function copyPresentSnapshotFields(source: Partial<SessionMetadata> | undefined): SnapshotUpdate {
  const copied: SnapshotUpdate = {};
  if (!source) return copied;
  for (const key of BASELINE_KEYS) {
    const value = source[key];
    if (value !== undefined) {
      (copied as Record<string, unknown>)[key] = Array.isArray(value) ? [...value] : value;
    }
  }
  return copied;
}

function hasOwnSnapshotPayloadKey<K extends keyof SessionSnapshotPatchPayload>(
  payload: SessionSnapshotPatchPayload,
  key: K,
): boolean {
  return Object.prototype.hasOwnProperty.call(payload, key);
}

function normalizeProviderId(value: SessionMetadata['providerId'] | null | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function providerIdBeforePatch(args: {
  existing: SessionMetadata;
  baseSnapshot?: Partial<SessionMetadata>;
}): string | undefined {
  if (args.existing.providerId !== undefined) {
    return normalizeProviderId(args.existing.providerId);
  }
  return normalizeProviderId(args.baseSnapshot?.providerId);
}

/**
 * Build the metadata update for PATCH /sessions/:id config-snapshot fields.
 *
 * Important ownership rule: the first desktop config edit promotes a legacy
 * session into a self-owned session. That promotion must freeze a complete
 * baseline before applying the explicit patch; otherwise a model-only patch
 * creates `model + configSnapshotAt` and silently drops permission/provider.
 */
export function buildSessionSnapshotPatchUpdates(args: {
  existing: SessionMetadata;
  payload: SessionSnapshotPatchPayload;
  baseSnapshot?: Partial<SessionMetadata>;
  nowIso: string;
}): SnapshotUpdate {
  const selected = args.payload.mcpEnabledServers;
  if (selected != null) {
    if (!Array.isArray(selected) || !selected.every(id => typeof id === 'string')) {
      throw new SessionMcpSelectionError('mcpEnabledServers must be an array of server IDs or null.', 400);
    }
    // An unlocked Session inherits its baseline only until the first patch.
    // Compare with that same owner on each CAS attempt, even for explicit [].
    const previous = args.existing.mcpEnabledServers
      ?? (args.existing.configSnapshotAt ? undefined : args.baseSnapshot?.mcpEnabledServers);
    if (introducesBrowserSelectionConflict(previous, selected)) {
      throw new SessionMcpSelectionError('Select either playwright or myagents-browser for this Session.', 409);
    }
  }
  const explicit: SnapshotUpdate = {};
  let wroteSnapshotField = false;

  for (const key of SNAPSHOT_KEYS) {
    if (!hasOwnSnapshotPayloadKey(args.payload, key)) continue;
    const value = args.payload[key];
    (explicit as Record<string, unknown>)[key] = value === null ? undefined : value;
    wroteSnapshotField = true;
  }

  if (hasOwnSnapshotPayloadKey(args.payload, 'providerRoute')) {
    const route = args.payload.providerRoute;
    if (isConcreteProviderRoute(route)) {
      explicit.providerId = route.providerId;
      explicit.model = route.model;
      explicit.providerExecutionIdentity = undefined;
      explicit.providerEnvJson = undefined;
    } else if (route === null) {
      explicit.providerId = undefined;
      explicit.providerEnvJson = undefined;
    }
  }

  if (hasOwnSnapshotPayloadKey(args.payload, 'providerExecutionIdentity')) {
    const identity = args.payload.providerExecutionIdentity;
    if (identity) {
      explicit.providerId = identity.providerId;
      explicit.model = identity.model;
      explicit.providerRoute = undefined;
      explicit.providerEnvJson = undefined;
    }
  }

  if (
    hasOwnSnapshotPayloadKey(args.payload, 'providerId') &&
    !hasOwnSnapshotPayloadKey(args.payload, 'providerEnvJson') &&
    normalizeProviderId(args.payload.providerId) !== providerIdBeforePatch(args)
  ) {
    explicit.providerEnvJson = undefined;
    if (!hasOwnSnapshotPayloadKey(args.payload, 'providerRoute')) {
      explicit.providerRoute = undefined;
    }
    wroteSnapshotField = true;
  }

  if (!wroteSnapshotField) return {};
  if (hasOwnSnapshotPayloadKey(args.payload, 'mcpEnabledServers') && hasLegacySystemCodexMcpSelection({
    ...args.existing,
    runtimeSource: args.existing.runtimeSource ?? args.existing.providerExecutionIdentity?.runtimeSource,
  })) {
    explicit.systemCodexMcpSelectionVersion = 1;
  }

  if (args.existing.configSnapshotAt) {
    return {
      ...explicit,
      configSnapshotAt: args.nowIso,
    };
  }

  const baseline = {
    ...copyPresentSnapshotFields(args.baseSnapshot),
    ...copyPresentSnapshotFields(args.existing),
  };
  const runtime = (baseline.runtime ?? args.baseSnapshot?.runtime ?? args.existing.runtime ?? 'builtin') as RuntimeType;
  baseline.runtime ??= runtime;
  baseline.permissionMode ??= getDefaultRuntimePermissionMode(runtime);
  baseline.reasoningEffort ??= 'default';
  // Promoting a legacy Session never opts it into an Agent's paid tier.
  if (!args.existing.codexServiceTier) delete baseline.codexServiceTier;

  return {
    ...baseline,
    ...explicit,
    configSnapshotAt: args.nowIso,
  };
}
