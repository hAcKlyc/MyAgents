import { createTestIndex, seedRows } from '../../test/session-index-fixture.mjs';
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  INTERNAL_CLI_TOKEN_ENV,
  INTERNAL_CLI_TOKEN_HEADER,
} from "../../shared/externalCliCapabilities";

const run = promisify(execFile);
const internalToken = "fixture-internal-capability";
const externalToken = "fixture-external-token";
const startupOrphan = "old-startup-agent";
const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
const processes: ChildProcess[] = [];
const hosts: Record<string, { port: number; home: string }> = {};
let management: Server;
let scratch: string;
let cliBundle: string;
let allowStartupNotification: () => void;
let chatBinding: string | undefined;

// Launch only with explicit fixture inputs; never inherit user credentials or
// connect these production processes to the user's App/data directories.
function fixtureEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"].flatMap(
        (key) => (process.env[key] ? [[key, process.env[key]]] : []),
      ),
    ),
    HOME: home,
    USERPROFILE: home,
  };
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolveListen) =>
    server.listen(0, "127.0.0.1", resolveListen),
  );
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("No fixture loopback port");
  return address.port;
}

async function startHost(
  role: "global" | "session",
  managementPort: number,
  bundle: string,
) {
  const home = join(scratch, role);
  createTestIndex(home);
  const workspace = join(home, "workspace");
  const configDir = join(home, ".myagents");
  await mkdir(workspace, { recursive: true });
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "config.json"),
    JSON.stringify({
      providerApiKeys: { deepseek: "synthetic-provider-key" },
      agents: [
        {
          id: 'target-agent', name: 'Target', enabled: false, permissionMode: 'auto',
          workerAgents: [{
            id: 'worker-fixture', name: '--research',
            runtimePreference: { family: 'integrated', id: 'claude-agent-sdk' },
            runtime: 'builtin', providerId: 'deepseek', permissionMode: 'fullAgency',
            createdAt: '2026-12-08', updatedAt: '2026-12-08',
          }],
        },
        ...(role === "global" ? [{ id: startupOrphan, name: "Old Agent", enabled: false }] : []),
      ],
    }),
  );
  await writeFile(
    join(configDir, "projects.json"),
    JSON.stringify([
      {
        id: "target-project",
        name: "Target",
        path: workspace,
        agentId: "target-agent",
      },
    ]),
  );
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise<void>((resolveClose) =>
    reservation.close(() => resolveClose()),
  );
  const child = spawn(
    process.execPath,
    [
      bundle,
      "--agent-dir",
      workspace,
      "--port",
      String(port),
      "--sidecar-role",
      role,
      "--no-pre-warm",
      ...(role === "session" ? ["--session-id", "source-session"] : []),
    ],
    {
      cwd: scratch,
      env: {
        ...fixtureEnv(home),
        MYAGENTS_SIDECAR_ID:
          role === "global" ? "__global__" : "source-session",
        MYAGENTS_MANAGEMENT_PORT: String(managementPort),
        ...(role === "global" ? { MYAGENTS_APP_VERSION: "0.5.19" } : {}),
        [INTERNAL_CLI_TOKEN_ENV]: internalToken,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  processes.push(child);
  let output = "";
  child.stdout?.on("data", (chunk) => {
    output = (output + String(chunk)).slice(-16_000);
  });
  child.stderr?.on("data", (chunk) => {
    output = (output + String(chunk)).slice(-16_000);
  });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error(`Fixture Sidecar exited: ${output}`);
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) {
        hosts[role] = { port, home };
        return;
      }
    } catch {
      /* Wait for the production listener. */
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  throw new Error(`Fixture Sidecar did not become healthy: ${output}`);
}

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "myagents-external-inbox-"));
  // Exercise the shipped composition/router, not a mocked routing adapter.
  for (const target of ["server", "cli"]) {
    await run(process.execPath, ["scripts/esbuild-bundle.mjs", target], {
      cwd: resolve("."),
      env: fixtureEnv(scratch),
      maxBuffer: 2 * 1024 * 1024,
    });
  }
  const serverBundle = join(scratch, "server.mjs");
  cliBundle = join(scratch, "myagents.cjs");
  await cp(resolve("src-tauri/resources/server-dist.js"), serverBundle);
  await cp(resolve("src-tauri/resources/pdfjs"), join(scratch, "pdfjs"), { recursive: true });
  await cp(resolve("src-tauri/resources/cli/myagents.cjs"), cliBundle);
  const startupNotification = new Promise<void>(resolveNotification => {
    allowStartupNotification = resolveNotification;
  });
  management = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += String(chunk);
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    response.setHeader("Content-Type", "application/json");
    if (
      request.headers[INTERNAL_CLI_TOKEN_HEADER.toLowerCase()] !== internalToken
    ) {
      response.writeHead(401).end(JSON.stringify({ ok: false }));
      return;
    }
    const path = request.url ?? "";
    calls.push({ path, body });
    if (path === "/api/app/config-changed") {
      await startupNotification;
      response.end(JSON.stringify({ ok: true }));
    } else if (path === "/api/external-cli/admit") {
      response.end(
        JSON.stringify({ ok: true, allowed: body.token === externalToken,
          ...(body.token === 'fixture-disabled' ? { code: 'external_cli_disabled' } : {}) }),
      );
    } else if (path === '/api/session/history-context' && chatBinding) {
      response.end(JSON.stringify({ok:true, sessionId:'source-session', binding: chatBinding,
        targetScope: body.targetTaskId === 'same-chat' ? chatBinding :
          body.targetTaskId === 'legacy' ? null : body.targetTaskId === 'denied' ? 'deny' : 'personal'}));
    } else if (path.startsWith('/api/task/list?')) {
      response.end(JSON.stringify({ ok: true, tasks: [
        { id: 'desktop', historyScope: 'personal' },
        { id: 'member', historyScope: 'peer:' + 'f'.repeat(64) },
        { id: 'team', historyScope: 'team:' + 'b'.repeat(64) },
      ] }));
    } else if (path === '/api/task/update') {
      // This fixture has no active turn. The host rechecks the queue before editing.
      response.end(JSON.stringify({ ok: false, code: 'TASK_SCOPE_DENIED', error: 'Task operation unavailable' }));
    } else if (path === '/api/agent-network/diagnose') {
      response.end(JSON.stringify({ ok: true, data: { complete: false, networks: [{
        connectionId: body.network, state: 'disconnected',
        data: { complete: false, error: { stage: 'upgrade', code: 'NETWORK_TRANSPORT_FAILED' } },
      }] } }));
    } else if (path === '/api/task/update-status') {
      response.end(JSON.stringify({ok:true,task:{id:body.id,status:body.status}}));
    } else if (path === '/api/session/text-page') {
      response.end(JSON.stringify({ ok: true, active: false }));
    } else if (path === "/api/im/send-message") {
      const input = body.request as Record<string, unknown>;
      const partial = input.text === "partial fixture";
      response.end(JSON.stringify({ ok: true, result: {
        status: partial ? "partial" : "sent",
        connection: { channelId: "fixture-channel", platform: "fixture" },
        target: { type: "user", id: "fixture-user", idType: "user_id" },
        items: [{ kind: "text", index: 0, status: "sent", messageIds: ["fixture-id"] },
          ...(partial ? [{ kind: "attachment", index: 0, status: "unknown" }] : [])],
      } }));
    } else if (path === "/api/inbox/deliver") {
      const message = body.message as Record<string, unknown>;
      response.end(
        JSON.stringify({
          ok: true,
          outcome: { status: "delivered", message_id: message.messageId },
        }),
      );
    } else if (path === "/api/inbox/start-session") {
      response.end(
        JSON.stringify({
          ok: true,
          outcome: {
            status: "accepted",
            agentId: body.agentId,
            sessionId: "fresh-session",
            messageId: "fresh-request",
            replyBack: body.replyBack,
          },
        }),
      );
    } else {
      response.end(JSON.stringify({ ok: true }));
    }
  });
  const managementPort = await listen(management);
  await startHost("global", managementPort, serverBundle);
  await startHost("session", managementPort, serverBundle);
});

afterAll(async () => {
  allowStartupNotification?.();
  await Promise.all(
    processes.map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise<void>((resolveExit) => {
        const timeout = setTimeout(() => child.kill("SIGKILL"), 2_000);
        child.once("exit", () => {
          clearTimeout(timeout);
          resolveExit();
        });
        child.kill("SIGTERM");
      });
    }),
  );
  if (management)
    await new Promise<void>((resolveClose) =>
      management.close(() => resolveClose()),
    );
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

async function request(
  role: string,
  operation: string,
  internal: boolean,
  extra = {},
) {
  const response = await fetch(
    `http://127.0.0.1:${hosts[role].port}/api/admin/session/${operation}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(internal
          ? { [INTERNAL_CLI_TOKEN_HEADER]: internalToken }
          : { Authorization: `Bearer ${externalToken}` }),
      },
      body: JSON.stringify({
        ...(operation === "send"
          ? { toSessionId: "target-session" }
          : { agentId: "target-agent" }),
        prompt: "Fixture work",
        ...extra,
      }),
    },
  );
  return response.json() as Promise<Record<string, unknown>>;
}

describe("production external CLI Session collaboration routing", () => {
  it("serves Global readiness while the one-time Agent cleanup notification is still pending", async () => {
    const readConfig = async () => JSON.parse(await readFile(join(hosts.global.home, ".myagents", "config.json"), "utf8"));
    try {
      await expect.poll(() => calls.find(call => call.path === "/api/app/config-changed")).toBeDefined();
      await expect.poll(async () => (await fetch(`http://127.0.0.1:${hosts.global.port}/health/ready`)).status).toBe(200);
      expect(await readConfig()).toMatchObject({
        unlinkedAgentCleanup0519: true,
        agents: [expect.objectContaining({ id: "target-agent" })],
      });
    } finally {
      allowStartupNotification();
    }
  });

  it('passes the selected network and device cursor from helper diagnostics to the host', async () => {
    const { port, home } = hosts.session;
    const env = {
      ...fixtureEnv(home), MYAGENTS_PORT: String(port), MYAGENTS_SESSION_ID: 'source-session',
      [INTERNAL_CLI_TOKEN_ENV]: internalToken,
    };
    const { stdout } = await run(process.execPath, [cliBundle, 'agent', 'network-diagnose',
      '--network', 'office', '--cursor', 'next', '--limit', '3', '--json'], { env });
    expect(JSON.parse(stdout).data.networks[0]).toMatchObject({
      connectionId: 'office', state: 'disconnected',
      data: { complete: false, error: { stage: 'upgrade', code: 'NETWORK_TRANSPORT_FAILED' } },
    });
    expect(calls.findLast(call => call.path === '/api/agent-network/diagnose')?.body)
      .toMatchObject({ network: 'office', cursor: 'next', limit: 3 });
  });

  it.each(['internal', 'external'])('connects %s search help to the right scope and read commands', async caller => {
    const { port, home } = hosts.session;
    // Public help must work offline without a Session or a bearer token.
    const env = caller === 'internal' ? {
      ...fixtureEnv(home), MYAGENTS_PORT: String(port), MYAGENTS_SESSION_ID: 'source-session',
      [INTERNAL_CLI_TOKEN_ENV]: internalToken,
    } : fixtureEnv(home);
    const help = async (...path: string[]) =>
      (await run(process.execPath, [cliBundle, ...path, '--help'], { env })).stdout;
    expect(await help()).toContain('session search');
    expect(await help('session')).toContain('session search');
    expect(await help('session', 'list')).toContain('session search');
    const search = await help('session', 'search');
    expect(search).toContain(caller === 'internal' ? '--session current' : '(--agent <agentId> | --session <sessionId>)');
    if (caller === 'external') expect(search).not.toContain('--session current');
    for (const term of [
      '--cursor <nextCursor>', 'chunks[].messageId', 'hasMoreMatches', '--around', 'coverage',
      'pageUnit=session', 'pageUnit=turn', 'kind=collaboration_request',
    ]) {
      expect(search).toContain(term);
    }
    const get = await help('session', 'get');
    for (const term of ['--before', '--after', '--around', '--offset', 'without --limit', 'session.nextOffset']) {
      expect(get).toContain(term);
    }
  });

  it.each(['global', 'session'])('reads name-only tool history through the packaged CLI and %s production HTTP entry', async role => {
    const { port, home } = hosts[role];
    const data = join(home, '.myagents');
    const id = 'session-with-tool-history';
    const endpoint = `http://127.0.0.1:${port}/api/admin/session/get`;
    const timestamp = '2026-12-09T00:00:00.000Z';
    seedRows(home, [{ id, agentDir: join(home, 'workspace'),
      title: 'Fixture history', createdAt: timestamp, lastActiveAt: timestamp }]);
    await mkdir(join(data, 'sessions'), { recursive: true });
    await writeFile(join(data, 'sessions', `${id}.jsonl`), [
      { id: 'ask', role: 'user', timestamp, content: 'Check the files.' },
      { id: 'calls', role: 'assistant', timestamp, content: JSON.stringify([
        { type: 'tool_use', tool: { name: 'Bash', input: { command: 'private-arguments' }, result: 'private-result' } },
        { type: 'thinking', thinking: 'private-reasoning' },
        { type: 'tool_use', tool: { name: 'Bash' } },
      ]) },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    const cli = (flags: string[]) => run(process.execPath, [cliBundle, 'session', 'get', id, '--limit', '1', ...flags], {
      env: { ...fixtureEnv(home), MYAGENTS_PORT: String(port), MYAGENTS_API_TOKEN: externalToken },
    });
    const { stdout } = await cli(['--json']);
    const result = JSON.parse(stdout);
    expect(result).toMatchObject({ success: true, session: { id, messages: [{ id: 'calls', role: 'assistant',
      timestamp, content: '', blocks: [{ type: 'tool_call', name: 'Bash' }, { type: 'tool_call', name: 'Bash' }] }],
      hasMoreBefore: true } });
    expect(stdout).not.toContain('private-');
    expect((await cli([])).stdout).toBe(`assistant  calls\ntoolCalls[Bash, Bash]\n\nEarlier: myagents session get ${id} --before calls\n`);

    const direct = (token?: string) => fetch(endpoint, { method: 'POST', headers: {
      'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}),
    }, body: JSON.stringify({ sessionId: id, limit: 1 }) });
    expect(await (await direct(externalToken)).json()).toEqual(result);
    for (const [token, status, code] of [
      [undefined, 401, 'EXTERNAL_CLI_TOKEN_REQUIRED'],
      ['fixture-wrong', 401, 'EXTERNAL_CLI_TOKEN_INVALID'],
      ['fixture-disabled', 403, 'EXTERNAL_CLI_DISABLED'],
    ] as const) {
      const response = await direct(token);
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ success: false, code });
    }
  });

  it('lists and starts a saved Worker through the published external CLI', async () => {
    const { port, home } = hosts.global;
    const cli = (args: string[]) => run(process.execPath, [cliBundle, ...args, '--json'], {
      env: { ...fixtureEnv(home), MYAGENTS_PORT: String(port), MYAGENTS_API_TOKEN: externalToken },
    });
    const list = await cli(['session', 'workers', '--agent', 'target-agent']);
    expect(JSON.parse(list.stdout)).toMatchObject({
      success: true, agentId: 'target-agent', workers: [{ id: 'worker-fixture', name: '--research', permissionMode: 'fullAgency' }],
    });
    const start = await cli(['session', 'start', '--agent', 'target-agent', '--worker=--research', '-p', 'Fixture work']);
    expect(JSON.parse(start.stdout)).toMatchObject({
      success: true, worker: { id: 'worker-fixture', name: '--research' }, replyBack: false,
      effectiveConfig: { runtime: 'builtin', providerId: 'deepseek', permissionMode: 'fullAgency' },
    });
    expect(calls.findLast(call => call.path === '/api/inbox/start-session')?.body.birthOverrides).toMatchObject({
      permissionMode: 'fullAgency', workerOrigin: { workerId: 'worker-fixture', configVersion: expect.any(String) },
    });
    await expect(cli(['session', 'workers'])).rejects.toMatchObject({ code: 3, stdout: expect.stringContaining('ARGUMENT_INVALID') });
  });

  it.each([
    ["global", "send"],
    ["global", "start"],
    ["session", "send"],
    ["session", "start"],
  ])(
    "%s preserves authenticated external provenance for local %s",
    async (role, operation) => {
      const before = calls.filter((call) =>
        call.path.startsWith("/api/inbox/"),
      ).length;
      const result = await request(role, operation, false, {
        replyBack: true,
        sourceKind: "internal-session",
        fromSessionId: "forged-source",
      });
      expect(result).toMatchObject({ success: true, replyBack: false });
      expect(
        calls.filter((call) => call.path.startsWith("/api/inbox/")).length,
      ).toBe(before + 1);
      const last = calls.findLast(
        (call) =>
          call.path ===
          (operation === "send"
            ? "/api/inbox/deliver"
            : "/api/inbox/start-session"),
      )!;
      const envelope =
        operation === "send"
          ? (last.body.message as Record<string, unknown>)
          : last.body;
      expect(envelope).toMatchObject({
        sourceKind: "external-cli",
        fromLabel: "External CLI",
        replyBack: false,
      });
      expect(envelope).not.toHaveProperty("fromSessionId");
      if (operation === "send") {
        expect(envelope.sessionEvent).toMatchObject({
          sourceKind: "external-cli",
          sourceNotification: "none",
        });
        expect(envelope.sessionEvent).not.toHaveProperty("sourceSessionId");
      }
    },
  );

  it.each([false, true])(
    "the shipped CLI sends from an ordinary terminal (no-reply=%s)",
    async (noReply) => {
      const before = calls.filter(
        (call) => call.path === "/api/inbox/deliver",
      ).length;
      const { stdout } = await run(
        process.execPath,
        [
          cliBundle,
          "session",
          "send",
          "target-session",
          "-p",
          "CLI fixture work",
          "--json",
          ...(noReply ? ["--no-reply"] : []),
        ],
        {
          env: {
            ...fixtureEnv(hosts.global.home),
            MYAGENTS_PORT: String(hosts.global.port),
            MYAGENTS_API_TOKEN: externalToken,
          },
        },
      );
      expect(JSON.parse(stdout)).toMatchObject({
        success: true,
        delivered: true,
        replyBack: false,
      });
      expect(
        calls.filter((call) => call.path === "/api/inbox/deliver").length,
      ).toBe(before + 1);
    },
  );

  it.each(["global", "session"])(
    "%s still requires external authorization before mutation",
    async (role) => {
      const before = calls.filter((call) =>
        call.path.startsWith("/api/inbox/"),
      ).length;
      for (const operation of ["send", "start"]) {
        const response = await fetch(
          `http://127.0.0.1:${hosts[role].port}/api/admin/session/${operation}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              toSessionId: "target-session",
              agentId: "target-agent",
              prompt: "Unauthenticated fixture",
            }),
          },
        );
        expect(response.status).toBe(401);
        expect(await response.json()).toMatchObject({
          success: false,
          code: "EXTERNAL_CLI_TOKEN_REQUIRED",
        });
      }
      expect(
        calls.filter((call) => call.path.startsWith("/api/inbox/")).length,
      ).toBe(before);
    },
  );

  it("keeps real internal Session source identity and default return delivery", async () => {
    for (const operation of ["send", "start"]) {
      expect(await request("session", operation, true)).toMatchObject({
        success: true,
        replyBack: true,
      });
      const last = calls.findLast(
        (call) =>
          call.path ===
          (operation === "send"
            ? "/api/inbox/deliver"
            : "/api/inbox/start-session"),
      )!;
      const envelope =
        operation === "send"
          ? (last.body.message as Record<string, unknown>)
          : last.body;
      expect(envelope).toMatchObject({
        sourceKind: "internal-session",
        fromSessionId: "source-session",
        replyBack: true,
      });
    }
  });

  it("still rejects internal Global mutations and internal self-send before delivery", async () => {
    const before = calls.filter((call) =>
      call.path.startsWith("/api/inbox/"),
    ).length;
    expect(await request("global", "send", true)).toMatchObject({
      success: false,
      code: "delivery_failed",
    });
    expect(await request("global", "start", true)).toMatchObject({
      success: false,
      code: "caller_session_required",
    });
    expect(
      await request("session", "send", true, { toSessionId: "source-session" }),
    ).toMatchObject({ success: false, code: "invalid_args" });
    expect(
      calls.filter((call) => call.path.startsWith("/api/inbox/")).length,
    ).toBe(before);
  });
});


describe("retired CLI tool registry", () => {
  it("removes every tool route even for an authenticated internal caller", async () => {
    for (const action of ["list", "info", "add", "remove", "enable", "disable", "readme", "env"]) {
      const path = `/api/admin/tool/${action}`;
      const response = await fetch(`http://127.0.0.1:${hosts.global.port}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", [INTERNAL_CLI_TOKEN_HEADER]: internalToken },
        body: "{}",
      });
      expect(await response.json()).toMatchObject({ success: false, error: `Unknown admin route: ${path}` });
    }
  });
});

describe("shipped channel CLI through the production Session router", () => {
  it("discovers only the CLI channel entrypoint in the shipped readme", async () => {
    const { stdout } = await run(process.execPath, [cliBundle, "im", "readme", "--json"], {
      env: { ...fixtureEnv(hosts.session.home),
        MYAGENTS_PORT: String(hosts.session.port), MYAGENTS_SESSION_ID: "source-session",
        [INTERNAL_CLI_TOKEN_ENV]: internalToken },
    });
    const output = JSON.parse(stdout);
    expect(output.success).toBe(true);
    expect(output.data.text).toContain("myagents im send-message --input-file");
    expect(output.data.text).not.toContain("native tool catalog");
    expect(output.data.text).not.toContain("send_channel_message");
  });

  it.each(["internal", "external"])("keeps %s Task discovery consistent across help and readme", async caller => {
    const internal = caller === "internal";
    const { port, home } = internal ? hosts.session : hosts.global;
    const env = { ...fixtureEnv(home), MYAGENTS_PORT: String(port),
      ...(internal ? { MYAGENTS_SESSION_ID: "source-session", [INTERNAL_CLI_TOKEN_ENV]: internalToken }
        : { MYAGENTS_API_TOKEN: externalToken }) };
    const cli = async (...args: string[]) => (await run(process.execPath, [cliBundle, ...args], {env})).stdout;
    const guides = [await cli("--help"), await cli("task","--help"), await cli("task","readme")];
    for (const guide of guides) {
      expect(guide).toContain("task create");
      if (internal) expect(guide).toContain("wake");
      else expect(guide).not.toMatch(/task (wake|reschedule|exit)\b|--session current/);
    }
    for (const action of ["create", "enable", "update", "stop", "list", "get", "rerun", "run", "start", "runs", "run-now", "check-now"]) {
      const help = await cli("task", action, "--help");
      expect(help).toContain("task " + action);
      if (!internal) expect(help).not.toMatch(/task (wake|reschedule|exit)\b|--session current/);
    }
  });

  it("serves automation help and rejects commands from another turn before management", async () => {
    const env = { ...fixtureEnv(hosts.session.home), MYAGENTS_PORT: String(hosts.session.port),
      MYAGENTS_SESSION_ID: "source-session", [INTERNAL_CLI_TOKEN_ENV]: internalToken };
    const before = calls.length;
    for (const action of ["wake","create","enable","get","list","update","rerun","stop","reschedule","exit"]) {
      const { stdout } = await run(process.execPath, [cliBundle, "task", action, "--help", "--json"], { env });
      expect(JSON.parse(stdout).data.text).toContain("task " + action);
    }
    for (const args of [["reschedule","--after","10m"], ["exit","--reason","finished"]]) {
      const receipt = await run(process.execPath, [cliBundle, "task", ...args, "--turn", "stale", "--json"], {env})
        .catch((error: { stdout:string }) => error);
      expect(JSON.parse(receipt.stdout)).toMatchObject({success:false,code:"TASK_TURN_INVALID"});
    }
    expect(calls).toHaveLength(before);
  });

  it("serves send-message leaf help without sending or requiring message input", async () => {
    const before = calls.length;
    const { stdout } = await run(process.execPath, [cliBundle, "im", "send-message", "--help", "--json"], {
      env: { ...fixtureEnv(hosts.session.home),
        MYAGENTS_PORT: String(hosts.session.port), MYAGENTS_SESSION_ID: "source-session",
        [INTERNAL_CLI_TOKEN_ENV]: internalToken },
    });
    const output = JSON.parse(stdout);
    expect(output.success).toBe(true);
    for (const text of ["--input-file", "--input-json", "stdin", "attachments", "channelId", "target", "idType", "myagents im channels", "partial", "unknown", "Exit 0", "not a status query", "receipt.json"]) {
      expect(output.data.text).toContain(text);
    }
    expect(calls).toHaveLength(before);
  });

  async function invoke(inputMode: "json" | "file" | "stdin", text: string) {
    const input = JSON.stringify({ text });
    const inputPath = join(scratch, "channel-input.json");
    if (inputMode === "file") await writeFile(inputPath, input);
    const args = [cliBundle, "im", "send-message", "--json",
      ...(inputMode === "json" ? ["--input-json", input]
        : ["--input-file", inputMode === "stdin" ? "-" : inputPath])];
    return new Promise<{ code: number | null; output: Record<string, unknown> }>((resolveRun, reject) => {
      const child = spawn(process.execPath, args, {
        env: { ...fixtureEnv(hosts.session.home),
          MYAGENTS_PORT: String(hosts.session.port),
          MYAGENTS_SESSION_ID: "source-session",
          [INTERNAL_CLI_TOKEN_ENV]: internalToken },
        stdio: ["pipe", "pipe", "pipe"],
      });
      processes.push(child);
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", chunk => { stdout += String(chunk); });
      child.stderr.on("data", chunk => { stderr += String(chunk); });
      child.on("error", reject);
      child.on("close", code => {
        try { resolveRun({ code, output: JSON.parse(stdout) }); }
        catch { reject(new Error(`Invalid CLI receipt: ${stdout} ${stderr}`)); }
      });
      child.stdin.end(inputMode === "stdin" ? input : undefined);
    });
  }

  it.each(["json", "file", "stdin"] as const)("preserves %s input and sends exactly once with the Session identity", async mode => {
    const before = calls.filter(call => call.path === "/api/im/send-message").length;
    const text = "Fixture 中文 \n literal `command` $(not-a-command) \\";
    const result = await invoke(mode, text);
    expect(result).toMatchObject({ code: 0, output: { success: true, data: { status: "sent" } } });
    const sends = calls.filter(call => call.path === "/api/im/send-message");
    expect(sends).toHaveLength(before + 1);
    expect(sends.at(-1)?.body).toEqual({ sidecarId: "source-session", request: { text } });
  });

  it("prints accepted and uncertain items on partial failure without retrying", async () => {
    const before = calls.filter(call => call.path === "/api/im/send-message").length;
    const result = await invoke("stdin", "partial fixture");
    expect(result.code).not.toBe(0);
    expect(result.output).toMatchObject({ success: false, data: { status: "partial", items: [
      { status: "sent", messageIds: ["fixture-id"] }, { status: "unknown" },
    ] } });
    expect(calls.filter(call => call.path === "/api/im/send-message")).toHaveLength(before + 1);
  });
  async function taskRequest(route: string, body: Record<string, unknown>) {
    const response = await fetch(`http://127.0.0.1:${hosts.session.port}/api/admin/${route}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', [INTERNAL_CLI_TOKEN_HEADER]: internalToken },
      body: JSON.stringify(body),
    });
    return response.json();
  }
  const denied = {
    success: false, code: 'TASK_SCOPE_DENIED',
    recoveryHint: { message: expect.stringContaining('Task Center') },
  };
  it('rejects unverified creation before forwarding even if the caller supplies a scope', async () => {
    const start = calls.length;
    for (const route of ['task/create-direct', 'task/create', 'task/wake', 'cron/add']) {
      expect(await taskRequest(route, { name: 'sample', historyScope: 'personal' })).toMatchObject(denied);
    }
    expect(calls.slice(start).filter(c => c.path.startsWith('/api/task/') || c.path.startsWith('/api/cron/'))).toEqual([]);
  });
  it('retains authorized app-wide Task access outside a model Session', async () => {
    const response = await fetch(`http://127.0.0.1:${hosts.global.port}/api/admin/task/list`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${externalToken}` },
      body: JSON.stringify({ workspaceId: 'target-project', visibilityScope: 'deny' }),
    });
    expect(await response.json()).toMatchObject({ success: true, data: [
      { id: 'desktop' }, { id: 'member' }, { id: 'team' },
    ] });
  });
  it('checks chat ownership before stopping, editing or revealing the state of a recurring Task', async ({ onTestFinished }) => {
    const {home} = hosts.session;
    chatBinding = 'peer:' + 'f'.repeat(64);
    onTestFinished(() => { chatBinding = undefined; });
    seedRows(home, [{
      id:'source-session', agentDir:join(home,'workspace'), historyScope:chatBinding,
      title:'Task trigger', createdAt:'t',lastActiveAt:'t',
    }]);
    const update = (id: string, status: unknown) => taskRequest('task/update-status', { id, status });
    const start = calls.length;
    for (const status of [undefined, null, 1, [], {}]) {
      expect(await update('personal', status)).toMatchObject({success:false, code:'INVALID_TASK_STATUS'});
    }
    for (const id of ['personal', 'denied', 'legacy']) {
      for (const route of ['task/stop', 'task/start', 'task/enable', 'cron/stop', 'cron/start', 'cron/update']) {
        expect(await taskRequest(route, { taskId: id })).toMatchObject(denied);
      }
      for (const route of ['task/run', 'task/rerun', 'task/update', 'task/get']) {
        expect(await taskRequest(route, { id })).toMatchObject(denied);
      }
    }
    expect(await taskRequest('task/update', { id: 'personal', taskId: '' })).toMatchObject({ code: 'TASK_ID_INVALID' });
    expect(await update('personal','running')).toMatchObject(denied);
    expect(await update('personal','stopped')).toMatchObject(denied);
    expect(calls.slice(start).filter(c => c.path.startsWith('/api/task/') || c.path.startsWith('/api/cron/'))).toEqual([]);
    expect(await taskRequest('task/update', { id: 'same-chat', name: 'renamed' })).toMatchObject(denied);
    expect(calls.findLast(c => c.path === '/api/task/update')?.body.notificationContext).toMatchObject({
      historyScope: chatBinding, queueId: '',
    });
    for (const route of ['cron/list', 'cron/status']) {
      await taskRequest(route, { visibilityScope: 'personal' });
      const url = calls.findLast(c => c.path.startsWith(`/api/${route}?`))!.path;
      expect(new URLSearchParams(url.split('?')[1]).get('visibilityScope')).toBe(chatBinding);
    }
    expect(await taskRequest('task/list', { workspaceId: 'target-project', visibilityScope: 'personal' }))
      .toMatchObject({ success: true, data: [{ id: 'member' }] });
    await taskRequest('task/get', { idempotencyKey: 'reminder', workspaceId: 'target-project', visibilityScope: 'personal' });
    const lookup = calls.findLast(c => c.path.startsWith('/api/task/get?'))!.path;
    const query = new URLSearchParams(lookup.split('?')[1]);
    expect(query.get('keyDigest')).toBeTruthy();
    expect(query.get('visibilityScope')).toBe(chatBinding);
    expect(await update('same-chat','running')).toMatchObject({success:true});
    expect(await update('same-chat','stopped')).toMatchObject({success:true});
    expect(calls.slice(start).filter(c => c.path === '/api/task/update-status').map(c => c.body.id))
      .toEqual(['same-chat','same-chat']);
  });
});
