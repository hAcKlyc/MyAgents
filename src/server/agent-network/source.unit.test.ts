import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentReference,
  sessionReference,
  REMOTE_DEADLINES,
} from "@myagents/agent-network-protocol";
import { networkRequest, networkOutcome, routeNetworkRequest } from "./source";

const { management } = vi.hoisted(() => ({ management: vi.fn() }));
vi.mock("../utils/management-api-client", () => ({
  managementApi: management,
}));
const ref = {
  serviceId: "00000000-0000-0000-0000-000000000001",
  networkId: "00000000-0000-0000-0000-000000000002",
  mountId: "00000000-0000-0000-0000-000000000003",
};
const agent = agentReference(ref);
const session = sessionReference({ ...ref, localSessionId: "legacy-session" });
describe("unified source routing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("MYAGENTS_SIDECAR_ID", "source-process");
  });
  it("keeps the exact return scope at the source host and out of the remote request", async () => {
    const historyScope = 'peer:'+'a'.repeat(64);
    management.mockResolvedValueOnce({ok:false,code:'CONNECTOR_NOT_READY'});
    await routeNetworkRequest('session/watch',{targetSessionId:session},'internal-session',undefined,historyScope);
    const body=management.mock.calls[0][2];
    expect(body.historyScope).toBe(historyScope);
    expect(JSON.stringify(body.request)).not.toContain(historyScope);
  });
  it("leaves all local operations independent of the network", async () => {
    expect(
      await routeNetworkRequest(
        "session/start",
        { agentId: "local-agent", prompt: "work" },
        "internal-session",
      ),
    ).toBeNull();
    expect(management).not.toHaveBeenCalled();
    expect(networkRequest("agent/current", {}, "internal-session")).toBeNull();
  });
  it("rejects reserved malformed references, wrong target types and caller/config overrides before IO", async () => {
    for (const payload of [
      { agentId: "ma-agent:broken" },
      { agentId: session },
      { agentId: agent, runtime: "codex" },
      { agentId: agent, sourceSessionId: "impersonated" },
    ]) {
      expect(
        await routeNetworkRequest(
          "session/start",
          { prompt: "work", ...payload },
          "internal-session",
        ),
      ).toMatchObject({ success: false });
    }
    expect(management).not.toHaveBeenCalled();
  });
  it("keeps external CLI one way and defaults identical to the original read handlers", () => {
    expect(
      networkRequest(
        "session/start",
        { agentId: agent, prompt: "work", replyBack: true },
        "external-cli",
      )?.operation.params,
    ).toMatchObject({ replyBack: false });
    expect(() =>
      networkRequest(
        "session/watch",
        { targetSessionId: session },
        "external-cli",
      ),
    ).toThrow();
    expect(
      networkRequest("session/get", { sessionId: session }, "internal-session")
        ?.operation.params,
    ).toEqual({ limit: 5 });
  });
  it("projects actual receipts into reusable qualified references without inventing acceptance", () => {
    const req = networkRequest(
      "session/start",
      { agentId: agent, prompt: "work" },
      "internal-session",
    )!;
    const messageId = "00000000-0000-0000-0000-000000000004";
    expect(
      networkOutcome(req, {
        method: "session.start",
        result: {
          accepted: true,
          asynchronous: true,
          agentId: "target-local-agent",
          sessionId: "legacy-session",
          messageId,
        },
      }),
    ).toMatchObject({
      success: true,
      agentId: agent,
      sessionId: session,
      messageId,
    });
    expect(
      networkOutcome(req, {
        method: "session.start",
        result: { accepted: null, unconfirmed: true },
      }),
    ).toMatchObject({
      success: false,
      unconfirmed: true,
      code: "admission_unconfirmed",
    });
    expect(() =>
      networkOutcome(req, { method: "session.list", result: [] }),
    ).toThrow();
  });
  it("sends one Host-bound request with the shared budget and preserves transport uncertainty", async () => {
    management.mockResolvedValue({
      ok: false,
      code: "transport_outcome_unknown",
    });
    const result = await routeNetworkRequest(
      "session/send",
      { toSessionId: session, prompt: "continue" },
      "internal-session",
    );
    expect(result).toMatchObject({
      success: false,
      code: "admission_unconfirmed",
      unconfirmed: true,
      selector: session,
    });
    expect(management).toHaveBeenCalledTimes(1);
    expect(management.mock.calls[0]).toMatchObject([
      "/api/agent-network/invoke",
      "POST",
      { sidecarId: "source-process", sourceKind: "internal-session" },
      { timeoutMs: REMOTE_DEADLINES["session.send"].admin },
    ]);
  });
  it('read failures remain retryable query errors, never ambiguous execution admission', async () => {
    management.mockResolvedValue({ ok: false, code: 'ADMISSION_UNCONFIRMED' });
    expect(await routeNetworkRequest('session/state', { sessionId: session }, 'internal-session'))
      .toMatchObject({ success: false, code: 'NETWORK_QUERY_FAILED' });
    management.mockRejectedValue(new Error('connection lost'));
    const failed = await routeNetworkRequest('session/get', { sessionId: session }, 'internal-session');
    expect(failed).toMatchObject({ success: false, code: 'NETWORK_QUERY_FAILED' });
    expect(failed).not.toHaveProperty('unconfirmed');
    management.mockResolvedValue({ ok: true, outcome: { method: 'session.state', result: { sessionId: 'legacy-session', state: 'waiting_user_action' } } });
    expect(await routeNetworkRequest('session/state', { sessionId: session }, 'internal-session'))
      .toMatchObject({ success: true, session: { sessionId: session, state: 'waiting_user_action' } });
    management.mockResolvedValue({ ok: true, outcome: { method: 'session.get', result: {} } });
    expect(await routeNetworkRequest('session/get', { sessionId: session }, 'internal-session'))
      .toMatchObject({ success: false, code: 'NETWORK_RECEIPT_INVALID' });
  });

  it('restores public content from negotiated ordered blocks without changing old pages or CLI parameters', async () => {
    const user = { id: 'm1', role: 'user', timestamp: '2026-12-09', content: 'hi' };
    const tool = { id: 'm2', role: 'assistant', timestamp: '2026-12-09', blocks: [{ type: 'tool_call', name: 'Bash' }] };
    const answer = { ...tool, id: 'm3', blocks: [{ type: 'text', text: '先看' }, ...tool.blocks, { type: 'text', text: '完成' }] };
    const page = { id: 'legacy-session', messages: [user, tool, answer], hasMoreBefore: false,
      isLive: false, liveSessionState: null, snapshotRevision: 0 };
    management.mockResolvedValueOnce({ ok: true, outcome: { method: 'session.get', result: page } });
    expect(await routeNetworkRequest('session/get', { sessionId: session }, 'external-cli'))
      .toMatchObject({ success: true, session: { id: session, messages: [user,
        { ...tool, content: '' }, { ...answer, content: '先看\n\n完成' }] } });
    const legacy = { ...page, messages: [user] };
    management.mockResolvedValueOnce({ ok: true, outcome: { method: 'session.get', result: legacy } });
    expect(await routeNetworkRequest('session/get', { sessionId: session }, 'external-cli'))
      .toEqual({ success: true, session: { ...legacy, id: session } });
  });

});

describe("remote history selectors", () => {
  it("binds the scope, qualifies every returned Session and forwards only query fields", () => {
    const req = networkRequest('session/search', { agentId: agent, sessionId: session, query: 'x', sort: 'recent' }, 'internal-session')!;
    expect(req.operation).toEqual({ method: 'session.search', params: { query: 'x', sort: 'recent' } });
    const page = { method: 'session.search', result: {
      scope: { agentId: 'local', workspaceId: 'p', sessionId: 'legacy-session' }, pageUnit: 'turn',
      coverage: 'indexed', warnings: [], nextCursor: null,
      hits: [{ sessionId: 'legacy-session', title: null, lastActiveAt: null, latestMatchAt: null, origin: 'desktop',
        titleMatched: false, hasMoreMatches: false, chunks: [{ role: 'user', messageId: 'm', matchId: 'm',
          text: 'x', timestamp: null, truncated: false }] }],
    } };
    expect(networkOutcome(req, page)).toMatchObject({ data: { scope: { sessionId: session, agentId: agent }, hits: [{ sessionId: session }] } });
    page.result.hits[0].sessionId = 'other';
    expect(() => networkOutcome(req, page)).toThrow();
    expect(() => networkRequest('session/search', { agentId: 'local', sessionId: session, query: 'x' }, 'external-cli')).toThrow();
    expect(networkRequest('session/search', { agentId: agent, cursor: 'opaque' }, 'external-cli')).toMatchObject({
      selector: agent, operation: { method: 'session.search', params: { cursor: 'opaque' } },
    });
    expect(networkRequest('session/get', { sessionId: session, around: 'm', offset: 128 }, 'external-cli')?.operation.params)
      .toEqual({ limit: 1, around: 'm', offset: 128 });
  });
});
