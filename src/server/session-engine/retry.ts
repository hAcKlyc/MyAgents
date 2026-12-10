import {
  assertKnownProductSystemSkillRequirement,
  TASK_ALIGNMENT_SKILL_REQUIREMENT,
} from "../../shared/systemSkills";
import { hasLiteralReminderTail, parseLeadingSystemReminder } from "../../shared/systemReminder";
import { desktopContextOf } from "../../shared/agentMentions";
import type {
  CapabilityOperationResult,
  DesktopMessageRequest,
  DesktopRetryOptions,
  SessionEngineCurrentContext,
} from "./types";

/** Replay the stored user input through ordinary desktop admission. */
export function retryDesktopRequest(
  context: SessionEngineCurrentContext,
  rewind: CapabilityOperationResult,
  options: DesktopRetryOptions = {},
): DesktopMessageRequest {
  if (!context.sessionId || !context.workspacePath)
    throw new Error("Retry session is unavailable");
  const requiredSystemSkill =
    rewind.desktopQuery?.requiredSystemSkill ??
    (desktopContextOf(rewind.desktopQuery?.primaryContext)?.kind ===
    "task-discussion"
      ? TASK_ALIGNMENT_SKILL_REQUIREMENT
      : undefined);
  if (requiredSystemSkill)
    assertKnownProductSystemSkillRequirement(requiredSystemSkill);
  const stored = rewind.content ?? "";
  const reminder = parseLeadingSystemReminder(stored);
  const visible = reminder.hasReminder && hasLiteralReminderTail(reminder.body) ? reminder.visibleText : stored;
  return {
    requiredSystemSkill,
    sessionId: context.sessionId,
    workspacePath: context.workspacePath,
    scenario: { type: "desktop" },
    text: rewind.desktopQuery?.visibleText ?? visible,
    agentMentions: rewind.desktopQuery?.agentMentions,
    queryPrimaryContext: rewind.desktopQuery?.primaryContext,
    model: options.model,
    reasoningEffort: options.reasoningEffort,
    images: rewind.attachments
      ?.filter(
        (attachment) =>
          attachment.isImage || attachment.mimeType?.startsWith("image/"),
      )
      .map((attachment) => {
        const relativePath = attachment.relativePath || attachment.savedPath;
        if (!relativePath)
          throw new Error("The original image is unavailable for retry");
        return {
          kind: "attachment_ref" as const,
          id: attachment.id,
          name: attachment.name,
          mimeType: attachment.mimeType || "application/octet-stream",
          relativePath,
          sizeBytes: attachment.size,
        };
      }),
  };
}
