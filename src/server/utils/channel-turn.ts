import type { AskUserQuestionHostCapability } from "../../shared/types/hostInteraction";
import {
  channelScopeSchema,
  type AdmittedChannelOrigin,
  type ChannelInbound,
  type ChannelTurnSnapshot,
} from "../session-core/channel-context";
import { readChannelScope } from "../tools/channel-messaging";

export async function captureChannelTurn(
  askUserQuestion: AskUserQuestionHostCapability,
  inbound?: ChannelInbound,
  admitted?: AdmittedChannelOrigin,
): Promise<ChannelTurnSnapshot | null> {
  const scope = await readChannelScope(inbound?.originSessionKey
    ? { originChannelId: inbound.channelId, originSessionKey: inbound.originSessionKey }
    : undefined);
  if (!scope) return null;
  const parsed = channelScopeSchema.parse(scope);
  // A rotation can remove the live route while a previously accepted input
  // still owns its exact origin. Resolve the current primary role separately.
  if (inbound?.originSessionKey && (!parsed.defaultTarget || parsed.conversationRef?.channelId !== inbound.channelId
    || parsed.conversationRef?.sessionKey !== inbound.originSessionKey)) {
    if (!admitted) throw new Error("channel_context_invalid: IM event and Session binding disagree");
    const { channel, defaultTarget, conversationRef, sourceType, bindingName } = admitted;
    if (!parsed.channels.some(candidate => candidate.channelId === channel.channelId)) {
      parsed.channels.push(channel);
    }
    Object.assign(parsed, { defaultTarget, conversationRef, sourceType, bindingName });
  }
  if (!parsed.defaultTarget && !parsed.isPrimarySession) return null;
  if (parsed.defaultTarget && !parsed.channels.some((channel) => channel.channelId === parsed.defaultTarget!.channelId))
    throw new Error("channel_context_invalid: binding has no matching connection");
  return {
    scope: parsed,
    ...(inbound?.originSessionKey ? { inboundConversation: {
      channelId: inbound.channelId, sessionKey: inbound.originSessionKey,
    } } : {}),
    startedAt: new Date().toISOString(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    askUserQuestion,
  };
}

export async function admitChannelOrigin(inbound: ChannelInbound): Promise<AdmittedChannelOrigin | undefined> {
  if (!inbound.originSessionKey) return undefined;
  const snapshot = await captureChannelTurn("none", inbound);
  if (!snapshot) return undefined;
  const { channels, defaultTarget, conversationRef, sourceType, bindingName } = snapshot.scope;
  const channel = channels.find(candidate => candidate.channelId === inbound.channelId);
  if (!channel) throw new Error("channel_context_invalid: binding has no matching connection");
  return { channel, defaultTarget, conversationRef, sourceType, bindingName };
}
