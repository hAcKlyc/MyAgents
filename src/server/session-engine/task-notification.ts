import type { SessionEngine, InboxAdmissionResult } from "./types";
import type { DispatchGuard } from "../session-core/turn-queue";
import type { TaskResultEvent } from "../inbox/session-event";
import { managementApi } from "../utils/management-api-client";
import { bindingCommitEvidence } from "../utils/binding-commit";

let pendingReceipts = 0;
export const hasPendingTaskNotificationReceipt = (): boolean => pendingReceipts !== 0;

/** Task owns delivery into the target Session, not the model's response or IM
 * transport. Observe native dispatch acceptance without holding the Inbox lease. */
export async function admitTaskNotification(
  engine: SessionEngine,
  event: TaskResultEvent,
  prompt: string,
  workspacePath: string,
): Promise<InboxAdmissionResult> {
  const sidecarId = process.env.MYAGENTS_SIDECAR_ID;
  if (!sidecarId || engine.getCurrentSessionContext().sessionId !== event.targetSessionId)
    return { queued: false, error: "Notification target Session mismatch" };
  const identity = { sidecarId, taskId: event.taskId, deliveryId: event.deliveryId, attemptId: event.attemptId };
  let rejection: string | undefined;
  let historyScope: string | undefined;
  const authorize = async (checkCommit: boolean) => {
    const response = await managementApi("/api/task/notification/authorize", "POST",
      checkCommit ? { ...identity, includeBindingEvidence: true } : identity);
    if (response.accepted === true && response.ok === true) {
      if (!checkCommit && historyScope === undefined) {
        historyScope = typeof response.historyScope === 'string' ? response.historyScope : 'deny';
        return { accepted: true };
      }
      if (historyScope !== (response.historyScope ?? 'deny')) {
        rejection = 'binding_changed';
        return { accepted: false as const, error: 'Task history authority changed' };
      }
      if (!checkCommit) return { accepted: true };
      return bindingCommitEvidence(response.bindingEvidence, () => {
        rejection = "binding_changed";
        return { accepted: false, code: rejection, error: "Notification binding changed before dispatch" };
      });
    }
    rejection = typeof response.code === "string" ? response.code : "failed";
    return { accepted: false as const, code: rejection, error: String(response.error ?? "Notification no longer authorized") };
  };
  const guard: DispatchGuard = () => authorize(false);
  guard.recheckBeforeAdmission = () => authorize(true);
  const settle = async (outcome: string, error?: string) => {
    const response = await managementApi("/api/task/notification/terminal", "POST", { ...identity, outcome, error });
    if (response.ok !== true) throw new Error(String(response.error ?? "Notification receipt not committed"));
  };
  const accepted = await guard();
  if (!accepted.accepted) {
    await settle(rejection ?? "failed", accepted.error);
    return { queued: false, error: accepted.error };
  }
  // No self-directed second turn: the originating Session already has the result.
  if (event.sameSession) {
    if (event.statusOnly) await engine.recordNotificationEvent(`task-notification-${event.deliveryId}`, prompt);
    await settle("handed-off");
    return { queued: false };
  }
  let result: InboxAdmissionResult;
  try {
    const { historyDispatchGuard } = await import('../session-history');
    result = await engine.enqueueInboxMessage({
      text: prompt,
      sessionId: event.targetSessionId,
      workspacePath,
      queueId: event.attemptId,
      inboxMeta: { originalMessageId: event.attemptId, originalSnippet: '', replyBack: false,
        fromSessionId: event.sourceSessionId ?? event.targetSessionId, fromLabel: event.title, historyScope },
      analyticsOrigin: { kind: "automation", surface: "task_notification" },
      beforeDispatch: historyDispatchGuard(event.targetSessionId, historyScope, guard),
      ...(event.primaryOnly ? { sessionOnly: true } : {}),
    });
  } catch (error) {
    await settle("unknown", String(error));
    return { queued: false, error: String(error) };
  }
  if (result.error) {
    await settle(rejection ?? "failed", result.error);
    return result;
  }
  const acceptance = result.dispatchAcceptance;
  if (!acceptance) {
    await settle("unknown", "Session dispatch acceptance was not confirmed");
    return result;
  }
  // The ordinary Inbox/Runtime owns the input and any resulting reply. A later
  // provider error cannot retract an already accepted Task result.
  pendingReceipts++;
  void acceptance.then(async (dispatch) => {
    await settle(dispatch.admissionUnconfirmed ? "unknown" : dispatch.accepted ? "handed-off" : rejection ?? "failed", dispatch.error);
  }, async (error: unknown) => {
    await settle("unknown", String(error));
  }).catch(() => {
    // TaskStore's existing timeout/restart recovery marks unconfirmed receipts
    // unknown. Never retry an input whose admission may already have succeeded.
    console.warn("[task-notification] Session handoff receipt not committed");
  }).finally(() => { pendingReceipts--; });
  return result;
}

/** Only admission-owned context may select a default recipient. Never retain
 * caller-supplied provenance, including on an otherwise authorized public CLI. */
export function taskNotificationContext(
  engine: SessionEngine,
  payload: Record<string, unknown>,
  caller: { kind: string },
  historyScope?: string,
): Record<string, unknown> {
  const result = { ...payload };
  delete result.notificationContext;
  delete result.historyScope;
  const sidecarId = process.env.MYAGENTS_SIDECAR_ID;
  if (caller.kind === "external-cli" || !sidecarId) return result;
  const queueId = engine.getExecutionTurnId();
  if (!queueId && (!historyScope || historyScope === 'personal')) return result;
  const turn = engine.getCurrentTurnIdentity();
  result.notificationContext = {
    sidecarId,
    queueId: queueId ?? '',
    conversation: engine.getNotificationConversation(),
    ...(historyScope ? { historyScope } : {}),
    ...(historyScope?.startsWith('team:') && !turn && !engine.getHistoryRestrictions().length
      ? { directPrimary: true } : {}),
    ...(turn?.owner.kind === "task" ? { taskId: turn.owner.id } : {}),
  };
  return result;
}
