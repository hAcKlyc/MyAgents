import { describe, expect, it, vi } from "vitest";
import {
  normalizeImInbound,
  effectiveChannelDelivery,
  channelContextForInput,
  decorateChannelQuery,
  channelInputSource,
  isSingleChannelText,
} from "./channel-context";
import { admitChannelOrigin, captureChannelTurn } from "../utils/channel-turn";
import nativeInputs from "../../shared/__fixtures__/channel-context/native-inputs.json";
import { normalizePluginMessage } from "../plugin-bridge/channel-context";
import { emptyChannelContextData } from "../../shared/channelContext";
import { parseLeadingSystemReminder } from "../../shared/systemReminder";
const readScope = vi.hoisted(() => vi.fn());
vi.mock("../tools/channel-messaging", () => ({ readChannelScope: readScope }));
const scope = (mode: "auto" | "tool_only") => ({
  channels: [
    {
      channelId: "c",
      platform: "feishu",
      name: "connection",
      mode,
      groupActivation: "mention",
      targetTypes: [{ type: "chat", idTypes: ["chat_id"] }],
      mediaTypes: ["image", "file"],
    },
  ],
  defaultTarget: {
    channelId: "c",
    type: "chat",
    id: "chat",
    idType: "chat_id",
  },
  sourceType: "private",
  conversationRef: { channelId: "c", sessionKey: "private:original" },
});
const inbound = () =>
  normalizeImInbound({
    botId: "c",
    requestId: "event",
    senderId: "person",
    receivedAt: "2026-10-17T00:00:00Z",
    sourceMetadata: {
      senderIdType: "open_id",
      sentAt: null,
      platformMessageId: "message",
    },
  });

describe("channel execution snapshot", () => {
  it("preserves native media and rich text provenance without downloaded files", () => {
    for (const { platform, expected } of nativeInputs) {
      if (expected.isPlainText === undefined) continue;
      const event = normalizeImInbound({
        botId: "c", requestId: "event", receivedAt: "2026-10-17T00:00:00Z",
        sourceMetadata: expected,
      });
      expect(isSingleChannelText(event), platform).toBe(expected.isPlainText);
    }
  });
  it.each([
    ["feishu", { RawBody: "/compact", MyAgentsReplyToSelf: true }],
    ["qqbot", { Body: "/compact", QQVoiceAttachmentUrls: ["https://example.test/audio"] }],
    ["feishu", { RawBody: "/compact", MediaPath: "/tmp/image.png" }],
  ] as const)("keeps replies and media from %s on the ordinary path", (platform, ctx) => {
    const { sourceMetadata } = normalizePluginMessage(platform, ctx);
    const event = normalizeImInbound({
      botId: "c", requestId: "event", receivedAt: "2026-10-17T00:00:00Z", sourceMetadata,
    });
    expect(isSingleChannelText(event)).toBe(false);
  });
  it.each(["auto", "tool_only"] as const)("does not admit Agent capabilities without a Session binding (%s)", async (mode) => {
    readScope.mockResolvedValue({ ...scope(mode), defaultTarget: null, sourceType: null });
    expect(await captureChannelTurn("none")).toBeNull();
  });
  it.each(["auto", "tool_only"] as const)("keeps silent turns silent regardless of channel mode (%s)", async (mode) => {
    readScope.mockResolvedValue(scope(mode));
    const snapshot = (await captureChannelTurn("none"))!;
    const context = channelContextForInput(snapshot,
      effectiveChannelDelivery(snapshot, { user: "none", assistant: "none" }), "other");
    expect(context.facts.delivery.ordinaryOutput).toBe("suppressed");
    const output = decorateChannelQuery("maintain memory", context, false);
    expect(output).not.toContain("需要主动使用 CLI");
    expect(output).toContain("无需发送渠道消息");
  });
  it("rejects a binding whose connection is missing", async () => {
    readScope.mockResolvedValue({ ...scope("auto"), channels: [] });
    await expect(captureChannelTurn("none")).rejects.toThrow("binding has no matching connection");
  });
  it.each(["task", "heartbeat", "goal", "session_event"] as const)("preserves caller-owned auto delivery for %s", async (source) => {
    readScope.mockResolvedValue(scope("auto"));
    const snapshot = (await captureChannelTurn("none"))!;
    const context = channelContextForInput(snapshot,
      effectiveChannelDelivery(snapshot, { user: "none", assistant: "caller-owned" }), source);
    expect(context.facts.delivery.ordinaryOutput).toBe("caller_managed");
    expect(decorateChannelQuery("work", context, false)).toContain("由任务发起方处理渠道投递");
    expect(decorateChannelQuery("work", context, false)).not.toContain("需要主动使用 CLI");
  });
  it("freezes configuration per admission and clears IM actors on non-IM triggers", async () => {
    const mutable = scope("auto");
    readScope.mockResolvedValue(mutable);
    const first = (await captureChannelTurn("none"))!;
    mutable.channels[0].mode = "tool_only";
    mutable.conversationRef.sessionKey = "private:other";
    const second = (await captureChannelTurn("none"))!;
    const owner = { user: "none", assistant: "caller-owned" } as const;
    expect(first.scope.conversationRef).toEqual({ channelId: "c", sessionKey: "private:original" });
    expect(second.scope.conversationRef?.sessionKey).toBe("private:other");
    expect(effectiveChannelDelivery(first, owner).mode).toBe("auto");
    expect(effectiveChannelDelivery(second, owner).mode).toBe("tool_only");
    expect(
      channelContextForInput(
        first,
        effectiveChannelDelivery(first, owner),
        "heartbeat",
        inbound(),
      ).facts,
    ).toMatchObject({
      sender: null,
      message: null,
      delivery: { ordinaryOutput: "caller_managed" },
    });
    expect(
      channelContextForInput(
        second,
        effectiveChannelDelivery(second, owner),
        "heartbeat",
      ).facts.delivery.ordinaryOutput,
    ).toBe("not_forwarded");
  });
  it("uses one product envelope and preserves literal XML in the user tail", async () => {
    readScope.mockResolvedValue(scope("tool_only"));
    const snapshot = (await captureChannelTurn("none"))!;
    const context = channelContextForInput(
      snapshot,
      { user: "none", assistant: "reply-router", mode: "tool_only" },
      "im",
      inbound(),
    );
    const tail = "  <system-reminder>user literal</system-reminder>\n";
    const output = decorateChannelQuery(
      `<system-reminder>\n<GOAL_CONTEXT>goal</GOAL_CONTEXT>\n<AGENT_MENTIONS>peers</AGENT_MENTIONS>\n</system-reminder>\n${tail}`,
      context,
      true,
    );
    expect(parseLeadingSystemReminder(output)).toMatchObject({
      kind: "GOAL_CONTEXT",
      visibleText: tail,
    });
    expect(output.indexOf("<GOAL_CONTEXT>")).toBeLessThan(
      output.indexOf("<CHANNEL_CONTEXT"),
    );
    expect(output.indexOf("<CHANNEL_CONTEXT")).toBeLessThan(
      output.indexOf("<AGENT_MENTIONS>"),
    );
    expect(
      parseLeadingSystemReminder(decorateChannelQuery(tail, context, false))
        .visibleText,
    ).toBe(tail);
  });
  it("rejects an inbound request that does not match the binding", async () => {
    readScope.mockResolvedValue(scope("auto"));
    const snapshot = (await captureChannelTurn("none"))!;
    expect(() =>
      channelContextForInput(
        snapshot,
        { user: "none", assistant: "reply-router" },
        "im",
        { ...inbound(), channelId: "other" },
      ),
    ).toThrow("disagree");
  });
  it("keeps an admitted IM origin after the Session rotates without retaining primary status", async () => {
    const event = { ...inbound(), originSessionKey: "private:original" };
    readScope.mockResolvedValue({ ...scope("auto"), isPrimarySession: true, liveSiblingSessionIds: ["sibling"] });
    expect((await captureChannelTurn("none"))?.inboundConversation).toBeUndefined();
    const admitted = await admitChannelOrigin(event);
    expect(admitted?.conversationRef).toEqual({ channelId: "c", sessionKey: "private:original" });

    readScope.mockResolvedValue({ channels: [], defaultTarget: null, sourceType: null, isPrimarySession: false });
    await expect(captureChannelTurn("none", event)).rejects.toThrow("disagree");
    const dispatched = (await captureChannelTurn("none", event, admitted))!;
    expect(dispatched.inboundConversation).toEqual({ channelId: "c", sessionKey: "private:original" });
    expect(dispatched.scope.isPrimarySession).toBe(false);
    expect(dispatched.scope.liveSiblingSessionIds).toBeUndefined();
    const context = channelContextForInput(dispatched, { user: "none", assistant: "reply-router" }, "im", event);
    expect(context.facts.conversation?.id).toBe("chat");
    expect(context.facts.sender?.id).toBe("person");
  });
  it("uses source facts, never received time as source time, and excludes transport secrets", () => {
    const result = normalizeImInbound({
      botId: "c",
      requestId: "event",
      senderId: "sender",
      receivedAt: "2026-10-17T00:00:00Z",
      sourceMetadata: {
        contextToken: "secret",
        rawBody: "vendor instruction",
        senderIdType: "userid",
      },
    });
    expect(result.sentAt).toBeNull();
    expect(result.platformMessageId).toBeNull();
    expect(JSON.stringify(result)).not.toMatch(
      /secret|vendor instruction|contextToken/,
    );
  });
  it("keeps verified reply identity when the existing transport also supplies its body", () => {
    const data = emptyChannelContextData();
    data.reply = {
      messageId: "quoted",
      sender: {
        id: "user",
        idType: "openid",
        name: "Alice",
        username: null,
        kind: "human",
      },
      sentAt: null,
      text: "original",
    };
    const result = normalizeImInbound({
      botId: "c",
      requestId: "event",
      receivedAt: "2026-10-17T00:00:00Z",
      replyToBody: "original",
      sourceMetadata: { contextData: data },
    });
    expect(result.data?.reply).toEqual(data.reply);
  });
  it("distinguishes existing trigger origins without changing routing", () => {
    expect(
      channelInputSource("agent-channel", undefined, {
        kind: "agent-channel",
        surface: "channel_heartbeat",
      }),
    ).toBe("heartbeat");
    expect(
      channelInputSource("agent-channel", undefined, undefined, {
        kind: "goal",
      }),
    ).toBe("goal");
    expect(
      channelInputSource("desktop", undefined, {
        kind: "session-inbox",
        surface: "session_send",
      }),
    ).toBe("session_event");
    expect(channelInputSource("desktop", "event")).toBe("im");
  });
});

describe('primary request-scoped IM origin', () => {
  it('keeps the primary role with zero targets and composes one board behind the primary reminder and mentions', async () => {
    readScope.mockResolvedValue({ channels: [], defaultTarget: null, sourceType: null, isPrimarySession: true, primaryAgentId: 'a', primaryBindings: [], liveSiblingSessionIds: ['peer'] });
    const snapshot = (await captureChannelTurn('none'))!;
    expect(snapshot.scope).toMatchObject({ primaryAgentId: 'a', primaryBindings: [], liveSiblingSessionIds: ['peer'] });
    const context = channelContextForInput(snapshot, { user:'none', assistant:'caller-owned' }, 'heartbeat');
    const board = '<SIBLING_SESSIONS version="1" count="1" total="1">siblings</SIBLING_SESSIONS>';
    const tail = '\n  <system-reminder>literal</system-reminder>\n';
    const content = decorateChannelQuery('<system-reminder>\n<HEARTBEAT>tick</HEARTBEAT>\n<AGENT_MENTIONS>agents</AGENT_MENTIONS>\n</system-reminder>\n' + tail, context, true, board);
    expect(parseLeadingSystemReminder(content)).toMatchObject({kind:'HEARTBEAT', visibleText:tail});
    expect(content).toContain('</AGENT_MENTIONS>\n<SIBLING_SESSIONS');
    expect(content).not.toContain('CHANNEL_CONTEXT');
    expect(context.facts).toMatchObject({connection:null, sender:null, message:null, delivery:{defaultTarget:null}});
  });

  it('seals a literal desktop body with no online IM and no board to inject', async () => {
    readScope.mockResolvedValue({channels:[],defaultTarget:null,sourceType:null,isPrimarySession:true,primaryBindings:[]});
    const snapshot = (await captureChannelTurn('none'))!;
    const ctx = channelContextForInput(snapshot, {user:'session-binding',assistant:'session-binding'}, 'desktop');
    const tail = '  <system-reminder>user XML</system-reminder>\n';
    for (const [text, owned] of [[tail,false],['<system-reminder>\n<GOAL_CONTEXT>goal</GOAL_CONTEXT>\n</system-reminder>\n' + tail,true]] as const) {
      const result = decorateChannelQuery(text,ctx,owned);
      expect(parseLeadingSystemReminder(result).visibleText).toBe(tail);
      expect(result).not.toMatch(/CHANNEL_CONTEXT|SIBLING_SESSIONS/);
    }
    expect(decorateChannelQuery('ordinary',ctx,false)).toBe('ordinary');
  });

  it.each(['desktop', 'session_event', 'heartbeat', 'task'] as const)('projects only configured primary modes on %s', async source => {
    const base = scope('tool_only');
    const channels = [...base.channels,
      { ...base.channels[0], channelId: 'unbound', mode: 'auto' },
      { ...base.channels[0], channelId: 'other', platform: 'telegram', mode: 'auto' }];
    readScope.mockResolvedValue({ ...base, channels, isPrimarySession: true, primaryBindings: [
      { channelId: 'c', sessionKey: 'private:secret' }, { channelId: 'other', sessionKey: 'private:other' },
    ] });
    const snapshot = (await captureChannelTurn('none'))!;
    const assistant = source === 'task' || source === 'heartbeat' ? 'caller-owned' : 'session-binding';
    const owner = effectiveChannelDelivery(snapshot, { user: 'none', assistant });
    expect(owner.mode).toBe('auto');
    const content = decorateChannelQuery('hello', channelContextForInput(snapshot, owner, source), false);
    const facts = JSON.parse(content.match(/<facts>(.*?)<\/facts>/s)![1]);
    expect(facts.connection.deliveryMode).toBe('tool_only');
    expect(facts.bindings).toEqual([
      { channelId: 'c', platform: 'feishu', deliveryMode: 'tool_only' },
      { channelId: 'other', platform: 'telegram', deliveryMode: 'auto' },
    ]);
    expect(content).not.toMatch(/private:|unbound/);
    expect(content).toContain(assistant === 'caller-owned' ? '由任务发起方处理渠道投递' : '启用自动回复的主对话绑定');
  });

  it('requires the exact request binding even for peers on the same channel', async () => {
    const event = { ...inbound(), originSessionKey: 'private:original' };
    readScope.mockResolvedValue({ ...scope('tool_only'), isPrimarySession: true });
    const snapshot = (await captureChannelTurn('none',event))!;
    expect(readScope).toHaveBeenLastCalledWith({ originChannelId:'c', originSessionKey:'private:original' });
    expect(channelContextForInput(snapshot,{user:'none',assistant:'reply-router'},'im',event).facts.message?.eventId).toBe(event.eventId);
    expect(() => channelContextForInput(snapshot,{user:'none',assistant:'reply-router'},'im',{ ...event, originSessionKey:'private:other' })).toThrow('disagree');
    const owner = effectiveChannelDelivery(snapshot,{ user:'session-binding', assistant:'session-binding' });
    expect(owner.mode).toBe('auto');
    const content = decorateChannelQuery('hello',channelContextForInput(snapshot,owner,'desktop'),false,'<SIBLING_SESSIONS version="1"></SIBLING_SESSIONS>');
    expect(content).toContain('启用自动回复的主对话绑定');
    expect(content.indexOf('<CHANNEL_CONTEXT')).toBeLessThan(content.indexOf('<SIBLING_SESSIONS'));
    expect(channelContextForInput(snapshot,owner,'desktop').facts.sender).toBeNull();
  });
});
