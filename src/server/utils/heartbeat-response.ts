import type { InteractionScenario } from '../system-prompt';
import { normalizeHostInteractionCapability } from '../host-interaction';
import type { ChannelDeliveryMode } from '../../shared/channelContext';
import { stripHeartbeatAcknowledgement } from '../session-core/heartbeat-ack';
import type { SessionActivityTurnFacts } from '../session-core/session-activity-policy';
import { parseLeadingSystemReminder } from '../../shared/systemReminder';

export const DEFAULT_HEARTBEAT_ACK_MAX_CHARS = 300;

/** Keep the delivery limit with the hidden input so history can replay the same decision. */
export function heartbeatReminderOpen(ackMaxChars = DEFAULT_HEARTBEAT_ACK_MAX_CHARS, primary = false): string {
  return ackMaxChars === DEFAULT_HEARTBEAT_ACK_MAX_CHARS && !primary ? '<HEARTBEAT>'
    : `<HEARTBEAT>\n<heartbeat-delivery ackMaxChars="${Number(ackMaxChars)}"${primary ? ' primary="true"' : ''}/>`;
}

const heartbeatDeliveryHeader = /^<HEARTBEAT>\s*<heartbeat-delivery ackMaxChars="(\d+)"( primary="true")?\/>/u;

export function heartbeatReminderAckMaxChars(body: string): number {
  const limit = body.match(heartbeatDeliveryHeader);
  return limit ? Number(limit[1]) : DEFAULT_HEARTBEAT_ACK_MAX_CHARS;
}

export function isSilentPrimaryHeartbeat(facts: SessionActivityTurnFacts | null | undefined, text: string): boolean {
  if (facts?.origin?.surface !== 'channel_heartbeat') return false;
  const reminder = parseLeadingSystemReminder(facts.inputText);
  const delivery = reminder.body?.match(heartbeatDeliveryHeader);
  return Boolean(delivery?.[2] && stripHeartbeatToken(text, Number(delivery[1])).status === 'silent');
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

type HeartbeatSurface = 'primary-desktop' | 'primary-im';

export function heartbeatScenario(payload: { surface?: HeartbeatSurface; source: string; hostInteraction?: unknown }): InteractionScenario {
  if (payload.surface === 'primary-desktop') return { type: 'desktop' };
  return {
    type: 'agent-channel',
    platform: payload.source?.split('_')[0] ?? 'unknown',
    sourceType: payload.source?.includes('group') ? 'group' : 'private',
    hostInteraction: normalizeHostInteractionCapability(payload.hostInteraction),
  };
}

/** A primary turn returns its final text to Rust, which filters each bound destination. */
export function heartbeatDeliveryResult(
  text: string, ackMaxChars: number, surface: HeartbeatSurface | undefined,
  mode: ChannelDeliveryMode | undefined, noAssistantMessage: boolean,
) {
  if (surface !== 'primary-desktop' && surface !== 'primary-im' && mode === 'tool_only')
    return { status: 'suppressed', reason: 'tool_only' } as const;
  if (noAssistantMessage) return { status: 'silent', reason: 'no_response' } as const;
  if (!text.trim()) return { status: 'error', text: 'AI did not respond' } as const;
  return stripHeartbeatToken(text, ackMaxChars);
}
