import { managedCodexSessionIdentity } from '../../shared/providerExecution';
import { createConcreteProviderRoute } from '../../shared/providerRoute';
import type { SessionOrigin } from '../../shared/session-origin';
import { resolveDshTaskModel } from '../../shared/types/task';
import { boundTaskMode } from '../task-plan';
import type { RuntimeConfig, RuntimeType } from '../../shared/types/runtime';
import type { RequiredSystemSkill } from '../../shared/systemSkills';
import type { AgentConfig } from '../../shared/types/agent';
import {
  createSession,
  getSessionMetadata,
  updateSessionMetadata,
} from '../SessionStore';
import type { SessionMetadata } from '../types/session';
import type { DispatchGuard } from '../session-core/turn-queue';
import {
  clearCronTaskContext,
  setCronTaskContext,
} from '../tools/cron-tools';
import { findProjectAgentByWorkspacePath, loadConfig } from '../utils/admin-config';
import { isManagedCodexProviderReady } from '../utils/managed-codex-readiness';
import { managementApi } from '../utils/management-api-client';
import {
  buildCronTaskReminder,
  type CronScheduleKind,
  type TaskActivationPayload,
} from '../utils/cron-reminder';
import { bindOwnedSnapshotToRuntimeIdentity } from '../utils/session-materialization';
import { snapshotForOwnedSession } from '../utils/session-snapshot';
import { normalizeSystemMaintenanceKind } from '../../shared/managedScheduledJob';
import {
  beginTaskSessionBirth,
  runTaskSessionBirthAdmission,
} from './task-session-birth';
import { runtimeConfigModel } from './scheduled-turn-preparation';
import { withScheduledTurnDispatchLock } from './scheduled-turn-lock';
import type { SessionEngine } from './types';

export type TaskExecutePayload = {
  taskId: string;
  queueId: string;
  budget?: { deadline?: number; maxExecutions?: number };
  scheduled?: boolean;
  fixedSession?: boolean;
  progress?: string;
  prompt: string;
  managedKind?: string;
  initializeSession?: boolean;
  workspaceSnapshot?: { agentDir: string; projectId: string | null; relatedWorkspacePaths: string[] };
  sessionId: string;
  aiCanExit?: boolean;
  permissionMode?: string;
  runtime?: RuntimeType;
  runtimeConfig?: RuntimeConfig;
  model?: string;
  providerId?: string;
  mcpEnabledServers?: string[];
  runMode?: 'single_session' | 'new_session';
  intervalMinutes?: number;
  executionNumber?: number;
  scheduleKind?: CronScheduleKind;
  activationEvent?: TaskActivationPayload;
};

export type TaskScheduledTurnResult = {
  startupFailure?: import('../runtimes/types').RuntimeStartupFailure;
  success: boolean;
  /** True only after the Runtime adapter accepted this exact queue id. */
  turnDispatched?: boolean;
  aiRequestedExit?: boolean;
  exitReason?: string;
  outputText?: string;
  sessionId?: string;
  terminationUnconfirmed?: boolean;
  error?: string;
  code?: string;
  status?: number;
};

export function createTaskDispatchGuard(
  taskId: string,
  queueId: string,
  sessionId: string,
  checkTarget?: 'memory-update' | ((scope: string) => Promise<boolean>),
): DispatchGuard {
  let canceled = false;
  const check = async (atAdmission: boolean): ReturnType<DispatchGuard> => {
    if (canceled) {
      return { accepted: false, code: 'task_dispatch_canceled', error: 'Task execution was canceled before dispatch' };
    }
    const response = await managementApi('/api/task/turn/authorize', 'POST', {
      taskId,
      queueId,
      sessionId,
      ...(atAdmission ? { atAdmission } : {}),
    });
    if (canceled) {
      return { accepted: false, code: 'task_dispatch_canceled', error: 'Task execution was canceled before dispatch' };
    }
    if (response.ok === true) {
      if ((response.memoryUpdate === true) !== (checkTarget === 'memory-update')) {
        return { accepted: false, code: 'task_permission_changed', error: 'Task maintenance identity changed' };
      }
      // A host-verified maintenance turn contributes no other chat's content.
      // Restrict this turn's history access without reclassifying its Session.
      if (checkTarget === 'memory-update') return { accepted: true, historyScope: 'deny' };
      const scope = typeof response.historyScope === 'string' ? response.historyScope : 'deny';
      if (checkTarget && !(await checkTarget(scope))) {
        return { accepted:false, code:'task_permission_changed', error:'The bound session or its permissions changed. Review this Task.' };
      }
      const { guardHistoryMix } = await import('../session-history');
      await guardHistoryMix(sessionId, scope);
      if (canceled) return { accepted: false, code: 'task_dispatch_canceled', error: 'Task canceled before dispatch' };
      return { accepted: true, historyScope: scope };
    }
    return {
      accepted: false,
      code: typeof response.code === 'string' ? response.code : 'task_dispatch_rejected',
      error: String(response.error ?? 'Task execution is no longer authorized'),
    };
  };
  const guard: DispatchGuard = () => check(false);
  guard.recheckBeforeAdmission = () => check(true);
  guard.cancel = () => {
    canceled = true;
  };
  return guard;
}

function requiredMemorySystemSkill(managedKind: string | undefined): RequiredSystemSkill | undefined {
  switch (managedKind) {
    case 'memory_auto_update_batch': return 'myagents-memory-update';
    case 'memory_gardener': return 'myagents-memory-gardener';
    case 'memory_molt': return 'myagents-memory-molt';
    default: return undefined;
  }
}

async function initializeTaskSession(
  engine: SessionEngine,
  payload: TaskExecutePayload,
  workspacePath: string,
  origin: SessionOrigin,
  guard: DispatchGuard,
  lease: NonNullable<ReturnType<typeof beginTaskSessionBirth>>,
): Promise<{ accepted: true; sessionId: string } | { accepted: false; error: string; code?: string }> {
  const agent = findProjectAgentByWorkspacePath(workspacePath, payload.workspaceSnapshot?.projectId ?? undefined) as AgentConfig | undefined;
  const runtimeIdentity = engine.getRuntimeIdentity();
  const runtime = runtimeIdentity.runtime;
  const runtimeSource = runtime === 'builtin'
    ? undefined
    : (runtimeIdentity.runtimeSource ?? 'system-cli');
  let taskModel = payload.model;
  if (runtime === 'dsh') {
    const selection = resolveDshTaskModel(taskModel, payload.runtimeConfig?.model);
    if (selection.error) return { accepted: false, code: 'configuration_failed', error: selection.error };
    taskModel = selection.model;
  } else if (runtimeSource === 'system-cli') {
    // The task override must survive a failed startup before admission has
    // persisted any native config. Continuations read the owned snapshot.
    taskModel = runtimeConfigModel(payload.runtimeConfig, runtime) ?? taskModel;
  }
  const agentSnapshot: Partial<SessionMetadata> = agent
    ? snapshotForOwnedSession(agent, {
        runtimeOverride: runtime,
        ...(runtimeSource ? { runtimeSourceOverride: runtimeSource } : {}),
        managedCodexProviderReady: runtimeSource === 'managed-provider'
          ? true
          : isManagedCodexProviderReady(loadConfig()),
      })
    : {};
  const taskSnapshot = bindOwnedSnapshotToRuntimeIdentity(agentSnapshot, runtimeIdentity);
  // Agent speed is a desktop default, never a background task setting.
  delete taskSnapshot.codexServiceTier;
  taskSnapshot.id = payload.sessionId;
  taskSnapshot.origin = origin;
  taskSnapshot.cronTaskId = payload.taskId;
  if (payload.workspaceSnapshot) {
    taskSnapshot.projectId = payload.workspaceSnapshot.projectId ?? undefined;
    taskSnapshot.relatedWorkspacePaths = payload.workspaceSnapshot.relatedWorkspacePaths;
  }
  const maintenanceKind = normalizeSystemMaintenanceKind(payload.managedKind);
  if (maintenanceKind) taskSnapshot.systemMaintenanceKind = maintenanceKind;

  if (runtime === 'codex' && runtimeSource === 'managed-provider') {
    Object.assign(taskSnapshot, managedCodexSessionIdentity(payload.runtimeConfig?.model ?? taskSnapshot.model), {
      providerRoute: undefined,
      providerEnvJson: undefined,
    });
  } else if (payload.providerId) {
    taskSnapshot.providerId = payload.providerId;
    taskSnapshot.providerEnvJson = undefined;
    if (taskModel) {
      taskSnapshot.model = taskModel;
      taskSnapshot.providerRoute = createConcreteProviderRoute(payload.providerId, taskModel);
    } else {
      taskSnapshot.model = undefined;
      taskSnapshot.providerRoute = undefined;
    }
  } else if (taskModel) {
    taskSnapshot.model = taskModel;
    if (taskSnapshot.providerId) {
      taskSnapshot.providerRoute = createConcreteProviderRoute(taskSnapshot.providerId, taskModel);
    }
  }
  if (payload.mcpEnabledServers !== undefined) {
    taskSnapshot.mcpEnabledServers = payload.mcpEnabledServers;
  }

  const admission = await runTaskSessionBirthAdmission(
    lease,
    guard,
    ({ historyScope }) => createSession(workspacePath, { ...taskSnapshot, historyScope: historyScope ?? 'deny' }),
  );
  return admission.accepted
    ? { accepted: true, sessionId: admission.value.id }
    : { accepted: false, error: admission.error, code: admission.code };
}

export function createTaskTurnOrchestrator() {
  // withScheduledTurnDispatchLock admits one request at a time. Stop may own
  // Rust Task control while the admission callback is waiting on that lock.
  let current: { taskId: string; queueId: string; admitted: boolean } | undefined;
  return {
    admissionFor(taskId: string, queueId: string): Readonly<{ admitted: boolean }> | undefined {
      return current?.taskId === taskId && current.queueId === queueId ? current : undefined;
    },
    async runScheduledTurn(
      engine: SessionEngine,
      payload: TaskExecutePayload,
      workspacePath: string,
    ): Promise<TaskScheduledTurnResult> {
      const origin: SessionOrigin = { kind: 'automation', surface: 'task_run' };
      const targetMode = () => {
        const metadata = getSessionMetadata(payload.sessionId);
        if (!metadata || payload.initializeSession) return null;
        const config = engine.getSessionConfigSnapshot();
        const pinned = boundTaskMode(config.runtime, metadata.permissionMode ?? config.permissionMode, payload.permissionMode);
        return pinned && boundTaskMode(config.runtime, config.permissionMode ?? pinned, pinned);
      };
      const permissionMode = payload.fixedSession ? targetMode() : payload.permissionMode;
      if (payload.fixedSession && !permissionMode) {
        return {success:false, code:'task_permission_changed',error:'Cannot verify the bound session permission.',status:403};
      }
      const dispatchGuard = createTaskDispatchGuard(payload.taskId, payload.queueId, payload.sessionId,
        payload.fixedSession ? async scope => {
          const { taskTargetStillVisible } = await import('../session-history');
          return await taskTargetStillVisible(payload.sessionId, payload.taskId, payload.queueId, scope)
            && targetMode() === permissionMode;
        } : undefined);
      const birthLease = payload.initializeSession
        ? beginTaskSessionBirth(
            payload.taskId,
            payload.queueId,
            () => { void dispatchGuard.cancel?.(); },
          )
        : null;
      if (payload.initializeSession && !birthLease) {
        return {
          success: false,
          error: `Task Session creation is already registered for queue ${payload.queueId}`,
          status: 409,
        };
      }

      try {
        return await withScheduledTurnDispatchLock(async () => {
          clearCronTaskContext();
          let effectiveSessionId = payload.sessionId;
          if (payload.initializeSession) {
            const initialized = await initializeTaskSession(
              engine,
              payload,
              workspacePath,
              origin,
              dispatchGuard,
              birthLease!,
            );
            if (!initialized.accepted) {
              return {
                success: false,
                error: initialized.error,
                ...(initialized.code ? { code: initialized.code } : {}),
                status: initialized.code === 'configuration_failed' ? 400 : 409,
              };
            }
            effectiveSessionId = initialized.sessionId;
          } else {
            const existing = getSessionMetadata(effectiveSessionId);
            await updateSessionMetadata(effectiveSessionId, {
              ...(existing?.origin ? {} : { origin }),
              cronTaskId: payload.taskId,
            });
          }

          const scenario = {
            type: 'cron' as const,
            taskId: payload.taskId,
            aiCanExit: payload.aiCanExit ?? false,
          };
          const prepared = await engine.prepareScheduledTurn({
            sessionId: effectiveSessionId,
            workspacePath,
            scenario,
            operation: {
              kind: 'task',
              initializeSession: payload.initializeSession === true,
              model: payload.model,
              providerId: payload.providerId,
              permissionMode: permissionMode ?? undefined,
              runtimeConfig: payload.runtimeConfig,
              mcpEnabledServers: payload.mcpEnabledServers,
              requiredSystemSkill: requiredMemorySystemSkill(payload.managedKind),
              beforeDispatch: dispatchGuard,
            },
          });
          if (!prepared.success) {
            clearCronTaskContext(effectiveSessionId);
            if (prepared.code === 'session_bind_failed') {
              return payload.initializeSession
                ? {
                    success: false,
                    error: 'Failed to create new session for execution.',
                    code: prepared.code,
                    status: 500,
                  }
                : {
                    success: false,
                    error: `Failed to switch to required Task session ${effectiveSessionId}`,
                    code: prepared.code,
                    status: 409,
                  };
            }
            return {
              success: false,
              error: prepared.error ?? 'Failed to prepare Task session',
              code: prepared.code,
              status: prepared.status ?? 500,
            };
          }

          setCronTaskContext(payload.taskId, payload.aiCanExit ?? false, effectiveSessionId);
          let admissionAttempted = false;
          const turn = { taskId: payload.taskId, queueId: payload.queueId, admitted: false };
          current = turn;
          try {
            const wrappedPrompt = buildCronTaskReminder({
              prompt: payload.prompt,
              taskId: payload.taskId,
              turn: payload.scheduled ? payload.queueId : undefined,
              budget: payload.budget,
              progress: payload.progress,
              aiCanExit: payload.aiCanExit ?? false,
              scheduleKind: payload.scheduleKind,
              runMode: payload.runMode,
              intervalMinutes: payload.intervalMinutes,
              executionNumber: payload.executionNumber,
              activationEvent: payload.activationEvent,
              includeTaskCollaboration: payload.managedKind === undefined,
            });
            admissionAttempted = true;
            const turnResult = await engine.runInjectedTurn({
              prompt: wrappedPrompt,
              sessionId: prepared.sessionId ?? effectiveSessionId,
              workspacePath,
              scenario,
              permissionMode: prepared.permissionMode,
              model: prepared.model,
              providerRoute: prepared.providerRoute,
              providerEnv: prepared.providerEnv,
              providerRoutingRecovery: prepared.providerRoutingRecovery,
              runtimeConfig: prepared.runtimeConfig ?? null,
              analyticsOrigin: origin,
              assistantChannelDelivery: 'caller-owned',
              // Ordinary Tasks are bounded by their owner cancellation and Runtime
              // liveness, not elapsed productive work. Maintenance keeps its budget.
              timeoutMs: payload.managedKind ? 3_600_000 : null,
              pollMs: 1_000,
              queueId: payload.queueId,
              turnOwner: { kind: 'task', id: payload.taskId },
              beforeDispatch: prepared.beforeDispatch ?? dispatchGuard,
              requiredSystemSkill: prepared.requiredSystemSkill,
              onDispatched: async (acceptedQueueId, acceptedSessionId) => {
                turn.admitted = acceptedQueueId === payload.queueId && acceptedSessionId === effectiveSessionId;
                const receipt = await managementApi('/api/task/turn/admitted', 'POST', {
                  taskId: payload.taskId,
                  queueId: acceptedQueueId,
                  sessionId: acceptedSessionId,
                });
                if (receipt.ok !== true) {
                  throw new Error(String(receipt.error ?? 'Task admission receipt was rejected'));
                }
              },
            });
            if (!turnResult.success) {
              return {
                success: false,
                turnDispatched: turn.admitted || (!turnResult.terminationUnconfirmed && turnResult.enqueued === true),
                error: turnResult.error ?? 'Execution failed',
                ...(turnResult.code ? { code: turnResult.code } : {}),
                ...(!turn.admitted && turnResult.enqueued === false && !turnResult.terminationUnconfirmed && turnResult.startupFailure
                  ? { startupFailure: turnResult.startupFailure } : {}),
                ...(turnResult.terminationUnconfirmed ? { terminationUnconfirmed: true } : {}),
                status: turnResult.status ?? 503,
              };
            }

            const text = turnResult.text ?? '';
            // Text and legacy completion markers cannot authorize a control operation.
            return {
              success: true,
              turnDispatched: true,
              aiRequestedExit: false,
              outputText: text || undefined,
              sessionId: effectiveSessionId,
            };
          } catch (error) {
            return {
              success: false,
              turnDispatched: turn.admitted,
              ...(admissionAttempted ? { terminationUnconfirmed: true } : {}),
              error: error instanceof Error ? error.message : 'Unknown error',
              status: 500,
            };
          } finally {
            current = undefined;
            clearCronTaskContext(effectiveSessionId);
            await prepared.release?.();
          }
        });
      } finally {
        birthLease?.settle();
      }
    },
  };
}

export const taskTurnOrchestrator = createTaskTurnOrchestrator();
