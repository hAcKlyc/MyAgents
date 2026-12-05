import { stripHeartbeatAcknowledgement } from '../session-core/heartbeat-ack';

export const DEFAULT_HEARTBEAT_ACK_MAX_CHARS = 300;

/** Keep the delivery limit with the hidden input so history can replay the same decision. */
export function heartbeatReminderOpen(ackMaxChars = DEFAULT_HEARTBEAT_ACK_MAX_CHARS): string {
  return ackMaxChars === DEFAULT_HEARTBEAT_ACK_MAX_CHARS ? '<HEARTBEAT>'
    : `<HEARTBEAT>\n<heartbeat-delivery ackMaxChars="${Number(ackMaxChars)}"/>`;
}

export function heartbeatReminderAckMaxChars(body: string): number {
  const limit = body.match(/^<HEARTBEAT>\s*<heartbeat-delivery ackMaxChars="(\d+)"\/>/u);
  return limit ? Number(limit[1]) : DEFAULT_HEARTBEAT_ACK_MAX_CHARS;
}

/**
 * Strip HEARTBEAT_OK from a heartbeat response and decide whether anything
 * user-visible remains for channel delivery. `ackMaxChars` is a delivery
 * policy and must not be reused to decide Session activity.
 */
export function stripHeartbeatToken(
  text: string,
  ackMaxChars = DEFAULT_HEARTBEAT_ACK_MAX_CHARS,
): { status: 'silent'; reason: 'empty' | 'heartbeat_ok' } | { status: 'content'; text: string } {
  if (!text || !text.trim()) {
    return { status: 'silent', reason: 'empty' };
  }

  const acknowledgement = stripHeartbeatAcknowledgement(text);
  if (!acknowledgement.hadAcknowledgement) {
    return { status: 'content', text };
  }

  if (acknowledgement.remainder.length <= ackMaxChars) {
    return { status: 'silent', reason: 'heartbeat_ok' };
  }

  return { status: 'content', text: acknowledgement.remainder };
}
