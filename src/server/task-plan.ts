import type { RuntimeType } from '../shared/types/runtime';
import { canonicalPermissionModeForTier, permissionTierForMode } from '../shared/sessionPermissionCeiling';
import { createHash } from 'node:crypto';

type Row = Record<string, unknown>;
const digest = (value: unknown) =>
  createHash('sha256')
    .update(
      JSON.stringify(value, (_, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, v[k]]),
            )
          : v,
      ),
    )
    .digest('hex');

export function taskKey(workspace: unknown, principal: unknown, key: unknown) {
  if (typeof key !== 'string' || !key.trim() || !principal || !workspace)
    throw new Error('A key requires a verified caller and workspace.');
  return digest([workspace, principal, key]);
}

export function relativeInstant(now: number, minutes: unknown) {
  if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes <= 0 || minutes > 0xffffffff) {
    throw new Error('Use a positive duration in minutes, hours or days.');
  }
  return now + minutes * 60000;
}

export function prepareTaskPlan(
  input: Row,
  action: 'wake' | 'create' | 'create-direct' | 'update',
  now = Date.now(),
) {
  const {
    afterMinutes,
    forMinutes,
    enable,
    dryRun,
    bindCurrent: _bind,
    idempotencyKey,
    principal,
    firstAfterInterval,
    options: _options,
    ...plan
  } = input;
  const editing = action === 'update';
  const wake = action === 'wake';
  const fixedSession = plan.runMode === 'single-session' && action !== 'create-direct';
  if (
    wake &&
    (!fixedSession || !plan.preselectedSessionId || plan.trigger || plan.executionMode !== 'scheduled')
  ) {
    throw new Error('wake requires one scheduled action in the current session.');
  }
  if (
    fixedSession &&
    ['runtime', 'runtimeConfig', 'model', 'providerId', 'mcpEnabledServers'].some(
      (k) => plan[k] !== undefined,
    )
  ) {
    throw new Error(
      'A bound session uses its own runtime, provider, model and MCP settings. Use --session new for overrides.',
    );
  }
  if (afterMinutes !== undefined) {
    if (plan.dispatchAt != null || plan.executionMode !== 'scheduled')
      throw new Error('Use either --at or --after.');
    plan.dispatchAt = relativeInstant(now, afterMinutes);
  }
  const field = editing ? 'budgetPatch' : 'endConditions';
  if (forMinutes !== undefined || plan[field] != null) {
    const budget = { ...(plan[field] as Row) };
    if (forMinutes !== undefined) {
      if (budget.deadline != null || budget.clearDeadline) throw new Error('Use either --deadline or --for.');
      budget.deadline = relativeInstant(now, forMinutes);
    }
    if (!editing) budget.aiCanExit ??= false;
    if (!editing && plan.executionMode === 'once') throw new Error('--now has no timed end conditions.');
    plan[field] = budget;
  }
  if (editing) return { ...plan, firstAfterInterval };
  const quietFollowUp = wake && (plan.notification as Row | undefined)?.events === undefined;
  const options: Row = {
    enable: wake || enable === true,
    dryRun: dryRun === true,
    firstAfterInterval: firstAfterInterval === true,
    fixedSession,
    quietFollowUp,
  };
  if (idempotencyKey !== undefined) {
    const normalized: Row = { ...plan, afterMinutes, forMinutes, ...options };
    // Fingerprint the requested events, not the shortcut used to select them.
    const notice = { ...(plan.notification as Row) };
    if (quietFollowUp) notice.events = ['done', 'blocked', 'endCondition'];
    if (Array.isArray(notice.events)) notice.events = [...new Set(notice.events)].sort();
    if (Object.keys(notice).length) normalized.notification = notice;
    delete normalized.quietFollowUp;
    for (const k of [
      'actor',
      'source',
      'workspacePath',
      'taskMdFile',
      'notificationContext',
      'currentSessionId',
      'localSessionId',
      'dryRun',
    ])
      delete (normalized as Row)[k];
    if (afterMinutes !== undefined) delete (normalized as Row).dispatchAt;
    if (forMinutes !== undefined)
      (normalized as Row).endConditions = { ...(plan.endConditions as Row), deadline: undefined };
    options.creation = {
      keyDigest: taskKey(plan.workspaceId, principal, idempotencyKey),
      requestDigest: digest(normalized),
      targetAt: plan.dispatchAt ?? null,
    };
  }
  return { ...plan, options };
}

export function taskPlanSummary(task: Row, current?: string) {
  const pending = (task.automation as { pending?: { targetAt?: number } } | undefined)?.pending;
  const end = task.endConditions as Row | undefined;
  const meta = task.automation as Row | undefined;
  const used = Number(task.executionCount ?? 0);
  // The scheduler can still own a queue while releasing the Session or
  // awaiting stop confirmation. TaskStore clears admittedTrigger atomically
  // with the debit, before the scheduler releases that queue.
  const unsettled = task.admission === 'admitted'
    ? Boolean(meta?.admittedTrigger)
    : task.admission === 'unknown' || (!task.admission && task.executionState && task.executionState !== 'checking');
  const inFlight = Number(task.inFlight ?? Boolean(unsettled));
  const remaining =
    typeof end?.maxExecutions === 'number' ? Math.max(0, end.maxExecutions - used - inFlight) : null;
  const trigger = (task.trigger as { detector?: { type?: string } })?.detector?.type ?? 'always';
  const bound = task.runMode === 'single-session' || task.dispatchOrigin === 'attached-session';
  const id = bound ? (task.preselectedSessionId ?? task.activeSessionId ?? null) : null;
  const iso = (ms: unknown) => (typeof ms === 'number' ? new Date(ms).toISOString() : null);
  const at = task.nextExecutionAt;
  const active = task.status === 'running';
  function rescheduleReason() {
    if (!active) return 'not_enabled';
    if (task.executionMode !== 'scheduled' || trigger !== 'always' ||
        task.managedKind || task.dispatchOrigin === 'attached-session') return 'not_single_ai_run';
    if (pending) return 'pending_settlement';
    if (end?.deadline == null && remaining == null) return 'finite_limit_required';
    if (typeof end?.deadline === 'number' && end.deadline <= Date.now()) return 'deadline_reached';
    if (remaining === 0) return 'execution_limit_reached';
    if (task.admission !== 'admitted' || meta?.admittedTrigger !== 'scheduled') return 'requires_scheduled_turn';
    return null;
  }
  const reason = rescheduleReason();
  const kind = !active ? 'none' : at == null ? 'unknown' : trigger === 'always' || task.nextExecutionKind === 'ai' ? 'ai' : 'check';
  return {
    next: {
      kind,
      targetAt: iso(task.targetAt ?? task.dispatchAt ?? at) ?? task.startAt ?? null,
      eligibleAt: iso(at),
      timezone: task.cronTimezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      reason:
        at == null
          ? !active
            ? task.status
            : (task.executionState ?? task.executionError ?? 'pending')
          : undefined,
    },
    plan: {
      mode: task.executionMode,
      intervalMinutes: task.intervalMinutes,
      cron: task.cronExpression,
      first:
        task.startAt ??
        (task.intervalMinutes ? (meta?.firstAfterInterval ? 'after-interval' : 'now') : undefined),
    },
    session: {
      mode: bound ? 'single-session' : 'new-session',
      id,
      matchesCurrent: !!id && id === current,
      mayRebind: bound && !meta?.fixedSession,
    },
    admission: task.admission ?? null,
    trigger,
    pendingReschedule: pending?.targetAt
      ? { targetAt: iso(pending.targetAt), state: 'pending_settlement' }
      : null,
    lastDecision: meta?.lastDecision ?? null,
    progress: meta?.progress ?? null,
    canReschedule: reason === null,
    rescheduleUnavailableReason: reason,
    budget: { used, inFlight, remaining, deadline: iso(end?.deadline), aiCanExit: end?.aiCanExit === true },
    configuration: {
      source: bound ? 'session' : 'workspace-and-overrides',
      permissionMode: task.permissionMode ?? null,
      model: bound ? null : (task.model ?? null),
      providerId: bound ? null : (task.providerId ?? null),
      runtime: bound ? null : (task.runtime ?? null),
      runtimeSource: bound ? 'session' : task.providerId ? 'provider' : task.runtime ? 'override' : 'workspace',
      mcpEnabledServers: bound ? null : (task.mcpEnabledServers ?? null),
    },
  };
}

export function boundTaskMode(
  runtime: RuntimeType,
  target: string | undefined | null,
  requested?: string,
  caller?: { runtime: RuntimeType; permissionMode: string | null },
  inheritedFrom?: RuntimeType,
) {
  // Mode names are runtime-specific. Even "auto" can name different tiers.
  if (requested && inheritedFrom && inheritedFrom !== runtime) {
    const tier = permissionTierForMode(inheritedFrom, requested);
    if (tier == null) return null;
    const mapped = canonicalPermissionModeForTier(runtime, tier);
    if (!mapped) return null;
    requested = mapped;
  }
  const limit = permissionTierForMode(runtime, target);
  const ceiling = caller ? permissionTierForMode(caller.runtime, caller.permissionMode) : limit;
  const explicit = requested ? permissionTierForMode(runtime, requested) : undefined;
  if (
    limit == null ||
    ceiling == null ||
    explicit === null ||
    (explicit !== undefined && caller && explicit > ceiling)
  )
    return null;
  const allowed = explicit ?? ceiling;
  if (limit <= allowed) return target;
  return requested ?? canonicalPermissionModeForTier(runtime, allowed);
}
