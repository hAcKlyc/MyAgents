import { isValidProductSessionId } from './transcriptFormat';

export const CLI_SESSION_HEADER = 'x-myagents-session-id';

export const isCliProductSessionId = isValidProductSessionId;

/** Desktop browsing can show sessions that an Agent cannot read, even with a quote. */
export function isAgentHistorySource(session: { id: string; origin?: { kind: string } | null }) {
  return isCliProductSessionId(session.id) && session.origin?.kind !== 'registered-agent';
}

export function cliSessionScopeError(requested: string | null, current: string | null | undefined) {
  if (requested === null) return undefined;
  if (isCliProductSessionId(requested) && requested === current) return undefined;
  return {
    success: false as const,
    code: 'CLI_SESSION_SCOPE_MISMATCH',
    error: 'The CLI request does not belong to this Sidecar Session.',
    recoveryHint: {
      message: 'Retry from the active Session so its current routing context is used.',
      recoveryCommand: 'myagents agent current --json',
    },
  };
}
