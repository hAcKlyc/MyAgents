import { GENERATED_PROTOCOL_VERSION } from '../../../../contracts/myagents-dsh/public-contract.generated';
import { createServer, type RequestListener } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { execFileSync } from "node:child_process";
import { connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { DshAttachmentRegistry } from "./attachments";
import { INTERNAL_CLI_TOKEN_HEADER } from '../../../shared/externalCliCapabilities';
import type { PermissionReview } from "../../../shared/types/runtime";
import { buildDshChildEnvironment } from "./child-environment";
import type { MethodParams, DshRpcObject } from "./protocol-types";
import { createHash, randomUUID } from "node:crypto";
import {
  glob,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { PRESET_MCP_SERVERS, PRESET_PROVIDERS, type Provider } from "../../../shared/config-types";
import type { UnifiedEvent } from '../../runtimes/types';
import { PLAYWRIGHT_MCP_PACKAGE_SPEC } from '../../../shared/mcpPackages';
import { compileDshProductExtensionPlane } from "./extension-compiler";
import { resolveDshMcpCredential } from './extension-host';
import { createDshInitializeParams } from "./initialize";
import { resolveDshRuntimeInstallation } from "./installation";
import { compileDshModelExecutionProfile } from "./profile-compiler";
import { compileDshCollaboration } from "./collaboration-compiler";
import { DSH_CANONICAL_WEB_ADAPTER_ID } from "./canonical-web-provider";
import { DshRuntimeProcessHost, redactDshDiagnosticLine } from "./process-host";
import { DshMutationController } from './mutations';
import { buildDshQuestionAnswer } from './interaction-response';
import { buildDshTurnProjectionSnapshot } from '../../session-engine/dsh-turn-reconciliation';
import {
  DSH_REVERSE_METHOD_NAMES,
  type DshExecutionEnvironment,
  type DshHostRequestHandlers,
  type DshRuntimeNotificationHandlers,
} from "./protocol-types";

const nativeSmokeEnabled = process.env.MYAGENTS_DSH_NATIVE_SMOKE === "1";
const nativeSmokeResourceRoot =
  process.env.MYAGENTS_DSH_NATIVE_SMOKE_RESOURCE_ROOT;
const nativeSoakEnabled = process.env.MYAGENTS_DSH_NATIVE_SOAK === "1";

function requestedNativeSoakIterations(): number {
  const raw = process.env.MYAGENTS_DSH_NATIVE_SOAK_ITERATIONS ?? "12";
  if (!/^\d+$/.test(raw)) {
    throw new Error(
      "MYAGENTS_DSH_NATIVE_SOAK_ITERATIONS must be an integer from 1 to 50",
    );
  }
  const iterations = Number(raw);
  if (iterations < 1 || iterations > 50) {
    throw new Error(
      "MYAGENTS_DSH_NATIVE_SOAK_ITERATIONS must be an integer from 1 to 50",
    );
  }
  return iterations;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function currentOpenFileDescriptorCount(): Promise<number | undefined> {
  if (process.platform === "win32") return undefined;
  return (await readdir("/dev/fd")).length;
}

async function createNativeHostFixture(
  label: string,
  route?: { productSessionId: string; sidecarPort: number },
  proxyEnvironment?: Readonly<NodeJS.ProcessEnv>,
  testCertificateAuthority?: string,
  network: DshExecutionEnvironment["network"] = { mode: "deny" },
) {
  const temporaryRoot = await realpath(
    await mkdtemp(join(tmpdir(), `myagents-dsh-process-host-${label}-`)),
  );
  const workspace = join(temporaryRoot, "workspace");
  const runtimeHome = join(temporaryRoot, "runtime-home");
  const attachments = join(temporaryRoot, "attachments");
  await Promise.all([mkdir(workspace), mkdir(runtimeHome), mkdir(attachments)]);
  const resourceRoot = resolve(
    nativeSmokeResourceRoot ?? "src-tauri/resources",
  );
  const installation = await resolveDshRuntimeInstallation({
    resourceRoot,
    nodeExecutablePath: join(resourceRoot, process.platform === 'win32' ? 'nodejs/node.exe' : 'nodejs/bin/node'),
  });
  const launchEnvironment = buildDshChildEnvironment({
    nodeExecutablePath: installation.nodeExecutablePath,
    commandDirectories: process.platform === 'win32' ? [] : ["/bin", "/usr/bin"],
    inheritedEnvironment: { HOME: temporaryRoot, USERPROFILE: temporaryRoot, LANG: 'en_US.UTF-8',
      SystemRoot: process.env.SystemRoot, TEMP: temporaryRoot, TMP: temporaryRoot },
    proxyEnvironment,
    sessionCli: route === undefined ? null : { ...route, internalCliToken: 'fixture-capability' },
  });
  // A generated local test CA is trusted only by this synthetic child process.
  const childEnvironment = testCertificateAuthority === undefined ? launchEnvironment : {
    ...launchEnvironment,
    env: { ...launchEnvironment.env, NODE_EXTRA_CA_CERTS: testCertificateAuthority },
    allowedKeys: [...launchEnvironment.allowedKeys, 'NODE_EXTRA_CA_CERTS'],
  };
  const executionEnvironment: Omit<DshExecutionEnvironment, "digest"> = {
    revision: "native-smoke-execution-v1",
    workspace: {
      identity: `native-${label}-workspace`,
      canonicalRoot: workspace,
    },
    executables: {
      bundledNodeRef: "bundled-node",
      shellRef: "runtime-shell",
      ripgrepRef: "bundled-ripgrep",
      shellDialect: process.platform === 'win32' ? 'pwsh' : 'bash',
      allowedCommandRefs: ["runtime-shell", "bundled-node", "bundled-ripgrep"],
      pathPolicy: "sealed",
    },
    environment: {
      allowedKeys: childEnvironment.allowedKeys,
      inheritedKeys: [],
      secretValues: "reverse-port-only",
    },
    network,
    process: {
      backgroundRetention: "deny",
      maxChildren: 8,
      killTreeOnAbort: true,
    },
    checkpoint: {
      mode: "managed-file-tools",
      version: 1,
      policyRevision: "native-smoke-checkpoint-v1",
      trackedTools: ["Write", "Edit"],
      tracksShell: false,
      tracksChildAgents: false,
      tracksExternalChanges: false,
    },
    attachmentStagingRoot: attachments,
  };
  const hostHandlers = Object.fromEntries(
    DSH_REVERSE_METHOD_NAMES.map((method) => [
      method,
      async (params: Record<string, unknown>) => {
        if (method === "host/credential/resolve") {
          return {
            kind: "availability",
            available: true,
            authoritativeCredentialRevision: String(params.profileRevision),
          };
        }
        throw new Error("Native smoke does not admit reverse work");
      },
    ]),
  ) as unknown as DshHostRequestHandlers;
  const notificationHandlers: DshRuntimeNotificationHandlers = {
    "runtime/event": async () => undefined,
    "host/interaction/cancel": async () => undefined,
  };
  const stderr: string[] = [];
  const createHost = (requests = hostHandlers, notifications = notificationHandlers) =>
    new DshRuntimeProcessHost({
      installation,
      initialize: createDshInitializeParams({
        productSessionId: route?.productSessionId ?? `native-${label}-product-session`,
        productVersion: "0.4.11",
        runtimeHome,
        workspace: {
          path: workspace,
          identity: `native-${label}-workspace`,
        },
        executionEnvironment,
        interaction: "deterministic-headless",
        webSearchAdapters: [DSH_CANONICAL_WEB_ADAPTER_ID],
      }),
      hostHandlers: requests,
      notificationHandlers: notifications,
      childEnvironment,
      handshakeTimeoutMs: 60_000,
      shutdownGraceMs: 10_000,
      onStderrLine: (line) => stderr.push(line),
      redactStderrLine: redactDshDiagnosticLine,
    });
  const host = createHost();
  return {
    createHost,
    hostHandlers,
    executionEnvironment,
    host,
    runtimeHome,
    stderr,
    temporaryRoot,
    workspace,
  };
}

describe.runIf(nativeSmokeEnabled)(
  "DSH RuntimeProcessHost native smoke",
  () => {
    it.each(['default', 'max'] as const)('sends the selected custom Chat Completions effort (%s) on the wire', async effort => {
      const fixture = await createNativeHostFixture('custom-effort');
      const registry = new DshAttachmentRegistry(fixture.executionEnvironment.attachmentStagingRoot);
      const requests: { method?: string; path?: string; body: Record<string, unknown> }[] = [];
      const server = createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        requests.push({ method: request.method, path: request.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunk = {
          id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: 'test-model',
          choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: `fixture-${requests.length}`, content: 'OK' }, finish_reason: 'stop' }],
        };
        response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
      });
      const host = fixture.createHost({
        ...fixture.hostHandlers,
        'host/credential/resolve': params => params.purpose === 'availability'
          ? { kind: 'availability', available: true, authoritativeCredentialRevision: params.profileRevision }
          : { kind: 'material', authoritativeCredentialRevision: params.profileRevision, material: { apiKey: 'fixture-key' } },
        'host/hook/execute': () => ({ state: 'continue' }),
        'host/attachment/acquire': params => registry.acquire(params),
        'host/attachment/release': params => { registry.release(params); return { ok: true }; },
      });
      try {
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Loopback server did not bind');
        const provider: Provider = {
          id: 'custom-test', name: 'Test', vendor: 'Custom', cloudProvider: 'Test', type: 'api',
          isBuiltin: false, apiProtocol: 'openai', primaryModel: 'test-model',
          config: { baseUrl: `http://127.0.0.1:${address.port}/v1` },
          models: ['test-model', 'sibling'].map(model => ({ model, modelName: model, modelSeries: 'custom' })),
        };
        await registry.initialize();
        const plane = compileDshProductExtensionPlane({ revision: 'test-extensions', skills: [], commands: [], agents: [], mcpServers: [], dynamicTools: [] });
        await host.start();
        await host.request('extension/replace', { snapshotAttachment: await registry.publishJson(plane.snapshot) });
        const catalog = await host.request('extension/catalog', {});
        const { executionEnvironment } = createDshInitializeParams({
          productSessionId: 'native-custom-effort-product-session', productVersion: '0.6.5',
          runtimeHome: fixture.runtimeHome, workspace: { path: fixture.workspace, identity: fixture.executionEnvironment.workspace.identity },
          executionEnvironment: fixture.executionEnvironment, interaction: 'deterministic-headless',
        });
        const environment = {
          executionEnvironmentRevision: executionEnvironment.revision, executionEnvironmentDigest: executionEnvironment.digest,
        };
        const history: string[] = [];
        for (const selection of [effort, 'high', 'low', 'medium', 'xhigh', 'max', 'default'] as const) {
          const profile = compileDshModelExecutionProfile({ provider, modelId: provider.primaryModel, reasoningEffort: selection });
          const { collaboration } = compileDshCollaboration({ profile, apiKey: 'fixture-key', authType: 'both' }, {
            allowedModels: [{ providerId: provider.id, modelId: 'sibling' }],
          }, () => ({ provider, apiKey: 'fixture-key' }));
          const config = { provider: profile, collaboration, systemPrompt: 'Use short replies.',
            permissionMode: 'approval-required', interactionScenario: 'host-interaction-v1' } as const;
          const revision = `config-${history.length}`;
          if (!history.length) {
            await host.request('session/create', { ...config, configRevision: revision, extensionDigest: catalog.digest,
              clientOperationId: 'create', persistenceRef: 'custom-effort' });
          } else {
            expect(await host.request('config/apply', { ...config, ...environment, revision })).toMatchObject({ state: 'applied' });
          }
          const clientOperationId = `turn-${history.length}`;
          await host.request('turn/start', {
            ...environment, configRevision: revision, extensionDigest: catalog.digest, clientOperationId,
            clientUserMessageId: `question-${history.length}`, input: { parts: [{ kind: 'text', text: 'Say OK' }] },
            limits: { maxTurns: 1 }, origin: { kind: 'headless', scenario: 'custom-effort' },
          });
          await expect.poll(async () => (await host.request('turn/get', { clientOperationId })).terminal?.kind,
            { timeout: 20_000 }).toBe('succeeded');
          expect(requests).toHaveLength(history.length + 1);
          const request = requests[history.length];
          expect(request).toMatchObject({ method: 'POST', path: '/v1/chat/completions', body: { model: 'test-model' } });
          if (selection === 'default') expect(request.body).not.toHaveProperty('reasoning_effort');
          else expect(request.body.reasoning_effort).toBe(selection);
          const messages = request.body.messages as Record<string, unknown>[];
          expect(messages[0]).toMatchObject({ role: 'system', content: expect.stringContaining('Use short replies.') });
          expect(messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)).toEqual(history);
          history.push(`fixture-${requests.length}`);
        }
      } finally {
        await host.stop();
        registry.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        await rm(fixture.temporaryRoot, { recursive: true, force: true });
      }
    });

    it.each(['anthropic', 'deepseek'].flatMap(providerKind => ['interrupt', 'kill'].flatMap(stopKind => ['resend', 'prewarm'].map(mode => ({ providerKind, stopKind, mode })))))('restores $providerKind history after $stopKind before $mode and deletes unreadable state', async ({ providerKind, stopKind, mode }) => {
      const inputs: string[] = [];
      const respond: RequestListener = async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        inputs.push(Buffer.concat(chunks).toString('utf8'));
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        const emit = (event: string, data: unknown) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        emit('message_start', { type: 'message_start', message: { id: `stop-${inputs.length}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
        emit('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        emit('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: inputs.length === 1 ? 'INTERRUPTED_PARTIAL' : 'RESUMED_REPLY' } });
        if (inputs.length === 1) return; // Hold the first turn until the Host stops it.
        emit('content_block_stop', { type: 'content_block_stop', index: 0 });
        emit('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } });
        emit('message_stop', { type: 'message_stop' });
        response.end();
      };
      const certificateRoot = providerKind === 'deepseek' ? await mkdtemp(join(tmpdir(), 'myagents-dsh-recovery-tls-')) : undefined;
      const certificate = certificateRoot ? join(certificateRoot, 'certificate.pem') : undefined;
      const key = certificateRoot ? join(certificateRoot, 'key.pem') : undefined;
      if (certificate && key) {
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
          '-subj', '/CN=api.deepseek.com', '-addext', 'subjectAltName=DNS:api.deepseek.com',
          '-keyout', key, '-out', certificate], { stdio: 'ignore' });
      }
      const server = certificate && key
        ? createHttpsServer({ key: await readFile(key), cert: await readFile(certificate) }, respond)
        : createServer(respond);
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Fixture did not bind');
      const sockets = new Set<Socket | Duplex>();
      const proxy = certificate ? createServer((_request, response) => { response.writeHead(502); response.end(); }) : undefined;
      let httpsProxy: string | undefined;
      if (proxy) {
        proxy.on('connect', (request, downstream, head) => {
          // Keep the approved DeepSeek URL and native adapter. Only this child
          // trusts this fixture's certificate, and the proxy cannot forward
          // traffic anywhere except the loopback server.
          if (request.url !== 'api.deepseek.com:443') { downstream.destroy(); return; }
          const upstream = connect({ host: '127.0.0.1', port: address.port });
          for (const socket of [downstream, upstream]) {
            sockets.add(socket);
            socket.on('close', () => sockets.delete(socket));
            socket.on('error', () => { downstream.destroy(); upstream.destroy(); });
          }
          upstream.once('connect', () => {
            downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head.length) upstream.write(head);
            downstream.pipe(upstream); upstream.pipe(downstream);
          });
        });
        await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
        const proxyAddress = proxy.address();
        if (!proxyAddress || typeof proxyAddress === 'string') throw new Error('Proxy did not bind');
        httpsProxy = `http://127.0.0.1:${proxyAddress.port}`;
      }
      const fixture = await createNativeHostFixture(`stop-${providerKind}-${stopKind}-${mode}`, undefined,
        httpsProxy ? { HTTPS_PROXY: httpsProxy, HTTP_PROXY: httpsProxy, NO_PROXY: '' } : undefined, certificate);
      const registry = new DshAttachmentRegistry(fixture.executionEnvironment.attachmentStagingRoot);
      await registry.initialize();
      const events: DshRpcObject[] = [];
      const handlers: DshHostRequestHandlers = { ...fixture.hostHandlers,
        'host/credential/resolve': params => params.purpose === 'availability'
          ? { kind: 'availability', available: true, authoritativeCredentialRevision: params.profileRevision }
          : { kind: 'material', authoritativeCredentialRevision: params.profileRevision, material: { apiKey: 'synthetic-stop-key' },
            ...(httpsProxy ? { providerNetwork: { httpsProxy, noProxy: '' } } : {}) },
        'host/hook/execute': () => ({ state: 'continue' }),
        'host/attachment/acquire': params => registry.acquire(params),
        'host/attachment/release': params => { registry.release(params); return { ok: true }; },
      };
      const notifications: DshRuntimeNotificationHandlers = { 'runtime/event': params => { events.push(params); }, 'host/interaction/cancel': () => undefined };
      let host = fixture.createHost(handlers, notifications);
      try {
        const provider = structuredClone(PRESET_PROVIDERS.find(({ id }) => id === (providerKind === 'deepseek' ? 'deepseek' : 'anthropic-api')))!;
        if (providerKind === 'anthropic') {
          provider.id = 'native-stop-fixture'; provider.config.baseUrl = `http://127.0.0.1:${address.port}`;
        }
        const profile = compileDshModelExecutionProfile({ provider, modelId: providerKind === 'deepseek' ? 'deepseek-flash' : 'claude-sonnet-4-6' });
        const plane = compileDshProductExtensionPlane({ revision: 'stop-extensions', skills: [], commands: [], agents: [], mcpServers: [], dynamicTools: [] });
        const extension = { snapshotAttachment: await registry.publishJson(plane.snapshot) };
        await host.start();
        await host.request('extension/replace', extension);
        const catalog = await host.request('extension/catalog', {});
        const binding = { persistenceRef: 'stop-persistence', provider: profile, configRevision: 'stop-config', extensionDigest: catalog.digest,
          systemPrompt: '', permissionMode: 'full-autonomous' as const, interactionScenario: 'host-interaction-v1' as const };
        const created = await host.request('session/create', { ...binding, clientOperationId: 'stop-create' });
        const runtimeSessionId = String(created.runtimeSessionId);
        const digest = createDshInitializeParams({ productSessionId: `native-stop-${mode}-product-session`, productVersion: '0.5.2',
          runtimeHome: fixture.runtimeHome, workspace: { path: fixture.workspace, identity: fixture.executionEnvironment.workspace.identity },
          executionEnvironment: fixture.executionEnvironment, interaction: 'deterministic-headless' }).executionEnvironment.digest;
        const startTurn = (id: string, text: string) => host.request('turn/start', { clientOperationId: id, clientUserMessageId: `${id}-input`,
          input: { parts: [{ kind: 'text', text }] }, configRevision: binding.configRevision, extensionDigest: catalog.digest,
          executionEnvironmentRevision: fixture.executionEnvironment.revision, executionEnvironmentDigest: digest,
          limits: { maxTurns: 2 }, origin: { kind: 'headless', scenario: 'stop-resume' } });
        await startTurn('interrupted-turn', 'ORIGINAL_HISTORY_MARKER');
        await expect.poll(() => JSON.stringify(events), { timeout: 20_000 }).toContain('INTERRUPTED_PARTIAL');
        if (stopKind === 'interrupt') {
          await host.request('turn/interrupt', { clientOperationId: 'interrupted-turn', cancelQueued: true });
          await host.request('session/close', { clientOperationId: 'stop-close' });
        } else {
          if (!host.pid) throw new Error('Native child has no PID');
          process.kill(host.pid, 'SIGKILL');
          await host.waitForExit();
        }
        await host.stop();
        host = fixture.createHost(handlers, notifications);
        await host.start();
        await host.request('extension/replace', extension);
        expect(await host.request('session/resume', { ...binding, clientOperationId: 'resume-bind', runtimeSessionId })).toMatchObject({ state: 'ready', runtimeSessionId });
        const recovered = new DshMutationController(host, runtimeSessionId);
        expect(JSON.stringify(await recovered.readHistory())).toContain('ORIGINAL_HISTORY_MARKER');
        expect((await recovered.getTurn('interrupted-turn')).terminal).toBeDefined();
        if (mode === 'prewarm') {
          expect(inputs).toHaveLength(1); // Cold binding/reconciliation did not send a prompt.
          expect((await host.request('runtime/status', {})).initialized).toBe(true);
        }
        await startTurn('resumed-turn', 'RESEND_MARKER');
        await expect.poll(async () => (await host.request('turn/get', { clientOperationId: 'resumed-turn' })).terminal?.kind, { timeout: 20_000 }).toBe('succeeded');
        expect(inputs).toHaveLength(2);
        expect(inputs[1]).toContain('ORIGINAL_HISTORY_MARKER');
        expect(inputs[1]).toContain('RESEND_MARKER');
        await host.request('session/close', { clientOperationId: 'before-storage-delete' });
        await host.stop();
        const nativeLogs: string[] = [];
        for await (const path of glob(join(fixture.runtimeHome, 'sessions', '**', '*.jsonl.zstd'))) nativeLogs.push(path);
        expect(nativeLogs.length).toBeGreaterThan(0);
        for (const path of nativeLogs) await writeFile(path, 'invalid compressed history');
        host = fixture.createHost(Object.fromEntries(DSH_REVERSE_METHOD_NAMES.map(method => [method, () => { throw new Error('Storage delete requested execution'); }])) as unknown as DshHostRequestHandlers, {
          'runtime/event': () => { throw new Error('Storage delete emitted a business event'); },
          'host/interaction/cancel': () => { throw new Error('Storage delete emitted an interaction'); },
        });
        await host.start();
        const deletion = new DshMutationController(host, runtimeSessionId);
        const prepared = await deletion.prepareStoredDelete('delete-unreadable');
        expect((await deletion.commitDelete('delete-unreadable', prepared.token)).state).toBe('committed');
        expect((await deletion.purgeDelete('delete-unreadable', prepared.token)).state).toBe('purged');
        expect(inputs).toHaveLength(2);
        for (const path of nativeLogs) await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
      } catch (error) {
        throw new Error(`Stop/resume (${mode}) failed; stderr=${fixture.stderr.join(' | ')}`, { cause: error });
      } finally {
        await host.stop(); registry.close(); server.closeAllConnections();
        for (const socket of sockets) socket.destroy();
        if (proxy) { proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); }
        await new Promise<void>(resolve => server.close(() => resolve()));
        await rm(fixture.temporaryRoot, { recursive: true, force: true });
        if (certificateRoot) await rm(certificateRoot, { recursive: true, force: true });
      }
    }, 120_000);


    it('replaces changed Host tools under unchanged product discovery without revision collisions', async () => {
      const fixture = await createNativeHostFixture('host-tool-revisions');
      const registry = new DshAttachmentRegistry(fixture.executionEnvironment.attachmentStagingRoot);
      await registry.initialize();
      const host = fixture.createHost({ ...fixture.hostHandlers,
        'host/attachment/acquire': params => registry.acquire(params),
        'host/attachment/release': params => { registry.release(params); return { ok: true }; },
      });
      try {
        await host.start();
        for (const description of ['First catalog', 'Changed catalog', null]) {
          const plane = compileDshProductExtensionPlane({ revision: 'unchanged-product-discovery',
            skills: [], commands: [], agents: [], mcpServers: [],
            dynamicTools: description ? [{ name: 'fixture_echo', description, inputSchema: { type: 'object', properties: {} } }] : [],
            hostToolDispatcher: { descriptors: [], dispatch: async () => ({ success: true, contentItems: [] }), dispose() {} },
          });
          const reference = await registry.publishJson(plane.snapshot);
          expect(await host.request('extension/replace', { snapshotAttachment: reference })).toMatchObject({
            state: 'applied', effectiveRevision: plane.snapshot.revision,
          });
        }
      } finally {
        await host.stop(); registry.close();
        await rm(fixture.temporaryRoot, { recursive: true, force: true });
      }
    }, 60_000);

    it('applies a complete oversized Skill snapshot through an attachment before Session binding', async () => {
      const fixture = await createNativeHostFixture('large-extensions');
      const registry = new DshAttachmentRegistry(fixture.executionEnvironment.attachmentStagingRoot);
      await registry.initialize();
      const skills = [];
      for (let index = 0; index < 8; index++) {
        const content = `---\nname: large-${index}\ndescription: Synthetic large Skill\n---\n${'中文\\\n'.repeat(20_000)}`;
        const path = join(fixture.workspace, `large-${index}.md`);
        await writeFile(path, content);
        skills.push({ name: `large-${index}`, description: 'Synthetic large Skill', path,
          contentSha256: createHash('sha256').update(content).digest('hex'), scope: 'user' as const, sourceId: 'fixture' });
      }
      const plane = compileDshProductExtensionPlane({ revision: 'large-extensions', workspacePath: fixture.workspace,
        skills, commands: [], agents: [], mcpServers: [], dynamicTools: [] });
      const reference = await registry.publishJson(plane.snapshot);
      expect(reference.sizeBytes).toBeGreaterThan(1_048_576);
      let releases = 0;
      const host = fixture.createHost({ ...fixture.hostHandlers,
        'host/attachment/acquire': params => registry.acquire(params),
        'host/attachment/release': params => { releases++; registry.release(params); return { ok: true }; },
      });
      try {
        await host.start();
        expect(await host.request('extension/replace', { snapshotAttachment: reference })).toMatchObject({
          state: 'applied', effectiveRevision: plane.snapshot.revision,
          components: skills.map(skill => ({ key: `skill:${skill.name}`, state: 'ready' })),
        });
        expect((await host.request('extension/catalog', {})).skills.map(skill => skill.name)).toEqual(skills.map(skill => skill.name));
        expect(releases).toBe(1);
      } finally {
        await host.stop();
        await rm(fixture.temporaryRoot, { recursive: true, force: true });
      }
    }, 60_000);

    it('preflights credential-free stdio MCP through the real credential reverse port', async () => {
      const fixture = await createNativeHostFixture('mcp-preflight');
      const script = join(fixture.workspace, 'mcp.cjs');
      await writeFile(script, `const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (!Object.hasOwn(request, 'id')) return;
  const result = request.method === 'initialize'
    ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
    : request.method === 'tools/list' ? { tools: [{ name: 'ping', description: 'Synthetic ping', inputSchema: { type: 'object', properties: {} } }] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
});`);
      const plane = compileDshProductExtensionPlane({
        revision: 'mcp-regression', workspacePath: fixture.workspace,
        skills: [], commands: [], agents: [], dynamicTools: [],
        mcpServers: [{ id: 'fixture', name: 'Fixture', type: 'stdio', command: process.execPath, args: [script], isBuiltin: false }],
      });
      const requests: unknown[] = [];
      const host = fixture.createHost({ ...fixture.hostHandlers,
        'host/credential/resolve': params => {
          requests.push(params);
          return resolveDshMcpCredential({ plane, extensionDigest: plane.snapshot.digest, params });
        },
      });
      try {
        await host.start();
        const result = await host.request('extension/replace', plane.snapshot);
        expect({ result, requests, stderr: fixture.stderr }).toMatchObject({
          result: { state: 'applied', components: [{ key: 'mcp:fixture', state: 'ready' }] },
          requests: [expect.objectContaining({ subject: 'mcp', purpose: 'availability' }), expect.objectContaining({ subject: 'mcp', purpose: 'connection' })],
        });
        expect((await host.request('extension/catalog', {})).tools).toContain('mcp__fixture__ping');
      } finally {
        await host.stop();
        await rm(fixture.temporaryRoot, { recursive: true, force: true });
      }
    }, 60_000);

    it('connects authenticated HTTP Browser MCP and rotates its credential through the native reverse port', async () => {
      const fixture = await createNativeHostFixture('browser-http', undefined, undefined, undefined, { mode: 'host-policy', policyRef: 'native-mcp' });
      let token = 'synthetic-browser-token-1';
      const authorizedMethods: string[] = [];
      const server = createServer(async (request, response) => {
        if (request.headers.authorization !== `Bearer ${token}`) { response.writeHead(401).end(); return; }
        if (request.method !== 'POST') { response.writeHead(405).end(); return; }
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        authorizedMethods.push(message.method);
        if (!Object.hasOwn(message, 'id')) { response.writeHead(202).end(); return; }
        const result = message.method === 'initialize'
          ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'browser-fixture', version: '1' } }
          : { tools: [{ name: 'browser_snapshot', description: 'Synthetic browser page', inputSchema: { type: 'object', properties: {} } }] };
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No loopback address');
      const compile = (revision: string) => compileDshProductExtensionPlane({
        revision: 'browser-config', workspacePath: fixture.workspace, skills: [], commands: [], agents: [], dynamicTools: [],
        mcpServers: [{ id: 'myagents-browser', name: 'Browser', type: 'http', isBuiltin: true,
          url: `http://127.0.0.1:${address.port}/mcp/playwright`, headers: { Authorization: `Bearer ${token}` }, runtimeConfigRevision: revision }],
      });
      let plane = compile('browser-credential-1');
      const credentialPurposes: string[] = [];
      const host = fixture.createHost({ ...fixture.hostHandlers,
        'host/credential/resolve': params => {
          credentialPurposes.push(String(params.purpose));
          return resolveDshMcpCredential({ plane, extensionDigest: plane.snapshot.digest, params });
        },
      });
      try {
        await host.start();
        for (const revision of ['browser-credential-1', 'browser-credential-2']) {
          if (revision.endsWith('2')) token = 'synthetic-browser-token-2';
          plane = compile(revision);
          expect(JSON.stringify(plane.snapshot)).not.toContain(token);
          const result = await host.request('extension/replace', plane.snapshot);
          expect(result, JSON.stringify({ stderr: fixture.stderr, authorizedMethods, credentialPurposes })).toMatchObject({
            state: 'applied', components: [{ key: 'mcp:myagents-browser', state: 'ready' }],
          });
          expect((await host.request('extension/catalog', {})).tools).toContain('mcp__myagents-browser__browser_snapshot');
        }
        expect(authorizedMethods.filter(method => method === 'initialize')).toHaveLength(2);
        expect(credentialPurposes.filter(purpose => purpose === 'connection')).toHaveLength(2);
        expect(fixture.stderr.join('\n')).not.toContain('synthetic-browser-token');
      } finally {
        await host.stop();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        await rm(fixture.temporaryRoot, { recursive: true, force: true });
      }
    }, 60_000);

    it.runIf(Boolean(process.env.MYAGENTS_BROWSER_SMOKE_EXECUTABLE)).each([
      ['myagents-browser', 'healthy'], ['playwright', 'healthy'],
      ['myagents-browser', 'immediate failure'], ['myagents-browser', 'late failure'],
      ['playwright', 'missing configuration failure'],
    ] as const)(
      'operates real Chromium through %s from a native DSH turn (%s)', async (id, discovery) => {
      const managed = id === 'myagents-browser';
      const recover = discovery !== 'healthy';
      const firstHandshake = Promise.withResolvers<void>();
      const fixture = await createNativeHostFixture('real-browser', undefined, undefined, undefined, { mode: 'host-policy', policyRef: 'native-browser' });
      const { startBrowserWorkerFixture } = await import('../../browser-host/worker.test-support');
      const { PlaywrightBrowserHost } = await import('../../browser-host/browser-host');
      const token = 'c'.repeat(32);
      const modelInputs: string[] = [];
      const navigate = 'browser_navigate';
      const snapshot = 'browser_snapshot';
      const read = 'read';
      // In the native soak each run crosses the official 3/5/8 thresholds.
      // Operation and tool ids remain distinct even for identical arguments.
      const steps = recover ? [read, '', navigate] : nativeSoakEnabled
        ? [...Array<string>(8).fill(navigate), ...Array<string>(8).fill(snapshot),
          ...Array<string>(8).fill(read), navigate, snapshot, read, snapshot, snapshot, read]
        : [navigate];
      await writeFile(join(fixture.workspace, 'probe.txt'), 'Independent file read succeeded');
      const calls: string[] = [];
      let initialized = 0;
      let expired = false;
      let pageLoads = 0;
      let origin = '';
      const server = createServer(async (request, response) => {
        if (request.url === '/page') {
          pageLoads++;
          response.writeHead(200, { 'content-type': 'text/html' });
          response.end('<html><title>DSH Browser smoke</title><h1>Native browser reached page</h1></html>');
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const bytes = Buffer.concat(chunks);
        if (browserHost && request.url?.startsWith('/mcp/')) {
          if (request.method === 'POST' && bytes.length > 0) {
            const rpc = JSON.parse(bytes.toString());
            if (rpc.method === 'initialize' && ++initialized === 1 && recover) {
              if (discovery === 'late failure') await firstHandshake.promise;
              response.writeHead(503).end();
              return;
            }
            if (rpc.method === 'tools/call') {
              calls.push(rpc.params.name);
              // Return an expired ID once. The following explicit call must
              // initialize again, without replaying the failed operation.
              if (!recover && nativeSoakEnabled && !expired && modelInputs.length === steps.length - 2) {
                expired = true;
                response.writeHead(404).end();
                return;
              }
            }
          }
          const headers = new Headers();
          for (const [key, value] of Object.entries(request.headers)) {
            if (typeof value === 'string') headers.set(key, value);
          }
          const result = await browserHost.handleRequest(new Request(`${origin}${request.url}`, {
            method: request.method, headers, ...(bytes.length ? { body: bytes } : {}),
          }));
          response.writeHead(result.status, Object.fromEntries(result.headers));
          response.end(Buffer.from(await result.arrayBuffer()));
          return;
        }
        if (!new URL(request.url ?? '/', origin).pathname.endsWith('/messages')) { response.writeHead(404).end(); return; }
        modelInputs.push(bytes.toString());
        // When cold discovery takes a second boundary the model must have
        // usable work, with a distinct input, before the real navigation.
        if (recover && modelInputs.length === 3 && !JSON.parse(modelInputs[2]).tools
          .some((tool: { name: string }) => tool.name === `mcp__${id}__${navigate}`)) steps.splice(2, 0, read, '');
        const step = steps[modelInputs.length - 1];
        const name = step === read ? read : `mcp__${id}__${step}`;
        const args = step === read ? { file_path: 'probe.txt' } : step === navigate ? { url: `${origin}/page` } : {};
        const emit = (event: string, data: unknown) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        emit('message_start', { type: 'message_start', message: { id: `browser-${modelInputs.length}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
        emit('content_block_start', { type: 'content_block_start', index: 0, content_block: step
          ? { type: 'tool_use', id: `tool-${modelInputs.length}`, name, input: {} } : { type: 'text', text: '' } });
        emit('content_block_delta', { type: 'content_block_delta', index: 0, delta: step
          ? { type: 'input_json_delta', partial_json: JSON.stringify(args) } : { type: 'text_delta', text: 'Browser verified.' } });
        emit('content_block_stop', { type: 'content_block_stop', index: 0 });
        emit('message_delta', { type: 'message_delta', delta: { stop_reason: step ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } });
        emit('message_stop', { type: 'message_stop' }); response.end();
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Fixture port missing');
      origin = `http://127.0.0.1:${address.port}`;
      const backend = managed ? await startBrowserWorkerFixture(fixture.workspace) : undefined;
      const browserHost = backend ? new PlaywrightBrowserHost(address.port, {
        client: backend.client, marker: async () => true,
        authorize: ({ productSessionId }) => ({ sessionId: productSessionId, workspacePath: fixture.workspace, root: 'browser-turn', turnId: 'browser-turn' }),
        verifyCapability: async candidate => {
          if (recover) return (await import('../../browser-host/capability-client')).verifyBrowserCapability(candidate);
          if (candidate !== token) throw new Error('Synthetic capability mismatch');
          return { productSessionId: 'native-real-browser-product-session', workspacePath: fixture.workspace, hostGeneration: 1 };
        },
      }) : undefined;
      const compile = (revision: string) => compileDshProductExtensionPlane({ revision, workspacePath: fixture.workspace,
        skills: [], commands: [], agents: [], dynamicTools: [], mcpServers: [managed
          ? { id, name: 'Browser', type: 'http', isBuiltin: true,
            url: `${origin}/mcp/playwright`, headers: { Authorization: `Bearer ${token}` }, runtimeConfigRevision: 'native-browser-credential' }
          : { id, name: 'Playwright', type: 'stdio', command: 'npx', isBuiltin: true,
            args: [PLAYWRIGHT_MCP_PACKAGE_SPEC, '--isolated', '--headless', '--executable-path', process.env.MYAGENTS_BROWSER_SMOKE_EXECUTABLE!] }] });
      let plane = compile('native-real-browser');
      const host = fixture.createHost({ ...fixture.hostHandlers,
        'host/credential/resolve': params => params.subject === 'mcp'
          ? resolveDshMcpCredential({ plane, extensionDigest: plane.snapshot.digest, params })
          : params.purpose === 'availability' ? { kind: 'availability', available: true, authoritativeCredentialRevision: params.profileRevision }
          : { kind: 'material', authoritativeCredentialRevision: params.profileRevision, material: { apiKey: 'synthetic-model-key' } },
        'host/hook/execute': () => ({ state: 'continue' }),
      });
      try {
        if (recover) {
          // Run the Product Host's actual safe-boundary logic against a packed
          // Runtime. Only the machine environment and the model are synthetic.
          const sessionId = 'native-real-browser-product-session';
          vi.stubEnv('HOME', fixture.temporaryRoot);
          vi.stubEnv('USERPROFILE', fixture.temporaryRoot);
          vi.stubEnv('MYAGENTS_INTERNAL_CLI_TOKEN', 'fixture-capability');
          vi.stubEnv('MYAGENTS_SIDECAR_ID', sessionId);
          vi.spyOn(await import('../../utils/platform'), 'getHomeDir').mockReturnValue(fixture.temporaryRoot);
          vi.spyOn(await import('../../utils/sidecar-port'), 'getSidecarPort').mockReturnValue(address.port);
          vi.spyOn(await import('../../utils/shell'), 'ensureShellPath').mockResolvedValue(process.env.PATH ?? '');
          vi.spyOn(await import('../../utils/runtime'), 'getBundledNodePath')
            .mockReturnValue(resolve(nativeSmokeResourceRoot ?? 'src-tauri/resources', process.platform === 'win32' ? 'nodejs/node.exe' : 'nodejs/bin/node'));
          vi.spyOn(await import('../../utils/admin-config'), 'loadConfig').mockReturnValue({});
          vi.spyOn(await import('../../SessionStore'), 'getSessionMetadata').mockReturnValue(null);
          const provider = structuredClone(PRESET_PROVIDERS.find(({ id }) => id === 'anthropic-api'))!;
          provider.id = 'native-browser-model';
          provider.config.baseUrl = origin;
          vi.spyOn(await import('./session-provider'), 'resolveDshSessionProvider').mockReturnValue({
            provider, modelId: 'claude-sonnet-4-6', credential: { apiKey: 'synthetic-model-key' },
            constraint: { kind: 'portable', apiFamily: 'anthropic-messages', credentialKind: 'api-key' },
          });
          const { DshRuntime } = await import('./runtime');
          const runtime = new DshRuntime();
          const events: UnifiedEvent[] = [];
          const configPath = join(fixture.workspace, 'playwright.json');
          const preset = PRESET_MCP_SERVERS.find(server => server.id === id)!;
          const server = managed ? preset : { ...preset, args: [
            PLAYWRIGHT_MCP_PACKAGE_SPEC, '--isolated', '--headless', '--executable-path',
            process.env.MYAGENTS_BROWSER_SMOKE_EXECUTABLE!, '--config', configPath,
          ] };
          const child = await runtime.startSession({
            sessionId, workspacePath: fixture.workspace, permissionMode: 'full-autonomous', scenario: { type: 'desktop' },
            dshExtensions: { revision: 'native-browser-failure', workspacePath: fixture.workspace, skills: [], commands: [],
              agents: [], dynamicTools: [], mcpServers: [server] },
          }, event => events.push(event));
          try {
            if (!('host' in child) || !(child.host instanceof DshRuntimeProcessHost)) throw new Error('Native DSH Host missing');
            const native = child.host;
            const pid = child.pid;
            const status = async () => (await native.request('extension/status', {})).components[0]?.reason;
            if (managed) expect(await status()).toBe(discovery === 'late failure' ? 'mcp_browser_preparing' : 'mcp_prepare_failed');
            const turn = async (input: string, n: number) => {
              await runtime.sendMessage(child, input, [], { clientUserMessageId: `message-${n}`, clientOperationId: `turn-${n}` });
              await expect.poll(() => events.filter(event => event.kind === 'turn_complete'), { timeout: 30_000 })
                .toHaveLength(n);
              expect(events.filter(event => event.kind === 'turn_complete').at(-1)).toMatchObject({ status: 'success' });
            };
            await turn('Read the file.', 1);
            expect(modelInputs).toHaveLength(2);
            expect(modelInputs[1]).toContain('Independent file read succeeded');
            expect(initialized).toBe(managed ? 1 : 0);
            expect(calls).toEqual([]);
            firstHandshake.resolve();
            await expect.poll(status, { timeout: 16_000 }).toBe('mcp_prepare_failed');
            if (!managed) await writeFile(configPath, '{}');
            await turn('Open the page.', 2);
            if (steps.length > 3) {
              expect(modelInputs[3]).toContain('Independent file read succeeded');
              await expect.poll(status, { timeout: 16_000 }).toBe('mcp_browser_prepared');
              await turn('Use the now available browser.', 3);
            }
            expect(child.pid).toBe(pid);
            expect(initialized).toBe(managed ? 2 : 0);
            expect(calls).toEqual(managed ? [navigate] : []);
            expect(pageLoads).toBe(1);
            expect(modelInputs).toHaveLength(steps.length + 1);
            expect(modelInputs.at(-1)).toContain('Native browser reached page');
          } finally { await runtime.stopSession(child); }
          return;
        }
        await host.start();
        let applied = await host.request('extension/replace', plane.snapshot);
        if (applied.components.some(component => component.reason === 'mcp_browser_preparing' || component.reason === 'mcp_browser_prepared')) {
          expect((await host.request('extension/catalog', {})).tools).not.toContain(`mcp__${id}__browser_navigate`);
          await expect.poll(async () => (await host.request('extension/status', {})).components[0]?.reason,
            { timeout: 16_000 }).toBe('mcp_browser_prepared');
          plane = compile('native-ready-browser');
          applied = await host.request('extension/replace', plane.snapshot);
        }
        expect(applied).toMatchObject({ state: 'applied', components: [{ key: `mcp:${id}`, state: 'ready' }] });
        const catalog = await host.request('extension/catalog', {});
        expect(catalog.tools).toContain(`mcp__${id}__browser_navigate`);
        const provider = structuredClone(PRESET_PROVIDERS.find(({ id }) => id === 'anthropic-api'))!;
        provider.id = 'native-browser-model'; provider.config.baseUrl = origin;
        const profile = compileDshModelExecutionProfile({ provider, modelId: 'claude-sonnet-4-6' });
        await host.request('session/create', { clientOperationId: 'browser-bind', persistenceRef: 'browser-session', provider: profile,
          configRevision: 'browser-config', extensionDigest: catalog.digest, systemPrompt: '', permissionMode: 'full-autonomous', interactionScenario: 'host-interaction-v1' });
        const digest = createDshInitializeParams({ productSessionId: 'native-real-browser-product-session', productVersion: '0.5.1',
          runtimeHome: fixture.runtimeHome, workspace: { path: fixture.workspace, identity: fixture.executionEnvironment.workspace.identity },
          executionEnvironment: fixture.executionEnvironment, interaction: 'deterministic-headless' }).executionEnvironment.digest;
        await host.request('turn/start', { clientOperationId: 'browser-turn', clientUserMessageId: 'browser-message', input: { parts: [{ kind: 'text', text: 'Open the local fixture page.' }] },
          configRevision: 'browser-config', extensionDigest: catalog.digest, executionEnvironmentRevision: fixture.executionEnvironment.revision,
          executionEnvironmentDigest: digest, limits: { maxTurns: steps.length + 3 }, origin: { kind: 'headless', scenario: 'browser-smoke' } });
        let completedTurn: DshRpcObject = {};
        await expect.poll(async () => {
          completedTurn = await host.request('turn/get', { clientOperationId: 'browser-turn' });
          return Boolean(completedTurn.terminal);
        }, { timeout: nativeSoakEnabled ? 90_000 : 30_000 }).toBe(true);
        expect(completedTurn, JSON.stringify({ stderr: fixture.stderr, modelCalls: modelInputs.length, pageLoads, completedTurn })).toMatchObject({ terminal: { kind: 'succeeded' } });
        expect(calls).toEqual(managed ? steps.filter(step => step !== read) : []);
        expect(pageLoads).toBe(steps.filter(step => step === navigate).length);
        expect(modelInputs).toHaveLength(steps.length + 1);
        expect(initialized).toBe(managed ? nativeSoakEnabled ? 2 : 1 : 0);
        if (nativeSoakEnabled) {
          expect(expired).toBe(managed);
          expect(modelInputs.at(-1)).toContain('Independent file read succeeded');
          const replies = modelInputs.slice(1).map((body, index) => JSON.parse(body).messages
            .flatMap((message: { content: unknown }) => message.content)
            .find((block: { tool_use_id?: string }) => block?.tool_use_id === `tool-${index + 1}`));
          expect(replies.every(Boolean)).toBe(true);
          expect(replies.filter(reply => reply.is_error)).toHaveLength(managed ? 1 : 0);
          if (managed) expect(replies.at(-3).is_error).toBe(true);
          expect(JSON.stringify(replies.at(-2))).toContain('Native browser reached page');
        }
        expect(modelInputs[1]).toContain('Native browser reached page');
        expect(JSON.stringify(plane.snapshot)).not.toContain(token);
        expect(fixture.stderr.join('\n')).not.toContain(token);
      } finally {
        firstHandshake.resolve();
        if (recover) { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
        await host.stop(); await browserHost?.shutdown(); await backend?.shutdown();
        server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
        await rm(fixture.temporaryRoot, { recursive: true, force: true });
      }
    }, 120_000);

    it('consumes realtime followUp at the next model boundary inside the native root turn', async () => {
      const fixture = await createNativeHostFixture('realtime-inbox');
      const events: Record<string, unknown>[] = [];
      const modelInputs: string[] = [];
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
      const server = createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        modelInputs.push(Buffer.concat(chunks).toString());
        const first = modelInputs.length === 1;
        if (first) await firstGate;
        const emit = (name: string, data: unknown) => response.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        emit('message_start', { type: 'message_start', message: { id: `realtime-${modelInputs.length}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
        emit('content_block_start', { type: 'content_block_start', index: 0, content_block: first
          ? { type: 'tool_use', id: 'read-fixture', name: 'read', input: {} } : { type: 'text', text: '' } });
        emit('content_block_delta', { type: 'content_block_delta', index: 0, delta: first
          ? { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: 'note.txt' }) }
          : { type: 'text_delta', text: 'Same native turn finished.' } });
        emit('content_block_stop', { type: 'content_block_stop', index: 0 });
        emit('message_delta', { type: 'message_delta', delta: { stop_reason: first ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } });
        emit('message_stop', { type: 'message_stop' });
        response.end();
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Fixture port missing');
      const host = fixture.createHost({ ...fixture.hostHandlers,
        'host/credential/resolve': params => params.purpose === 'availability'
          ? { kind: 'availability', available: true, authoritativeCredentialRevision: params.profileRevision }
          : { kind: 'material', authoritativeCredentialRevision: params.profileRevision, material: { apiKey: 'synthetic-realtime-key' } },
        'host/hook/execute': () => ({ state: 'continue' }),
      }, { 'runtime/event': params => { events.push(params); }, 'host/interaction/cancel': () => undefined });
      try {
        await writeFile(join(fixture.workspace, 'note.txt'), 'fixture');
        await host.start();
        const catalog = await host.request('extension/catalog', {});
        const provider = structuredClone(PRESET_PROVIDERS.find(({ id }) => id === 'anthropic-api'))!;
        provider.id = 'native-realtime-fixture'; provider.config.baseUrl = `http://127.0.0.1:${address.port}`;
        const profile = compileDshModelExecutionProfile({ provider, modelId: 'claude-sonnet-4-6' });
        await host.request('session/create', { clientOperationId: 'realtime-bind', persistenceRef: 'realtime-session', provider: profile,
          configRevision: 'realtime-config', extensionDigest: catalog.digest, systemPrompt: '', permissionMode: 'full-autonomous', interactionScenario: 'host-interaction-v1' });
        const digest = createDshInitializeParams({ productSessionId: 'native-realtime-inbox-product-session', productVersion: '0.4.25',
          runtimeHome: fixture.runtimeHome, workspace: { path: fixture.workspace, identity: fixture.executionEnvironment.workspace.identity },
          executionEnvironment: fixture.executionEnvironment, interaction: 'deterministic-headless' }).executionEnvironment.digest;
        await host.request('turn/start', { clientOperationId: 'root-A', clientUserMessageId: 'A', input: { parts: [{ kind: 'text', text: 'Read note.txt' }] },
          configRevision: 'realtime-config', extensionDigest: catalog.digest, executionEnvironmentRevision: fixture.executionEnvironment.revision,
          executionEnvironmentDigest: digest, limits: { maxTurns: 3 }, origin: { kind: 'headless', scenario: 'realtime-inbox' } });
        await expect.poll(() => modelInputs.length, { timeout: 20_000 }).toBe(1);
        await host.request('turn/followUp', { clientOperationId: 'root-A', messageId: 'Inbox-C',
          input: { parts: [{ kind: 'text', text: 'INBOX_REALTIME_MARKER' }] }, delivery: 'realtime' });
        expect(modelInputs[0]).not.toContain('INBOX_REALTIME_MARKER');
        releaseFirst();
        await expect.poll(async () => (await host.request('turn/get', { clientOperationId: 'root-A' })).terminal?.kind, { timeout: 20_000 }).toBe('succeeded');
        expect(modelInputs).toHaveLength(2);
        expect(modelInputs[1]).toContain('INBOX_REALTIME_MARKER');
        const rootTurn = (await host.request('turn/get', { clientOperationId: 'root-A' })).admission?.turnId;
        expect(events).toContainEqual(expect.objectContaining({ turnId: rootTurn,
          event: expect.objectContaining({ kind: 'queued_message', messageId: 'Inbox-C', state: 'delivered' }) }));
      } finally {
        releaseFirst();
        await host.stop();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        await rm(fixture.temporaryRoot, { recursive: true, force: true });
      }
    }, 60_000);

    it.runIf(process.platform === 'darwin')('routes packed HTTPS model requests by current Provider policy', async () => {
      const certificateRoot = await mkdtemp(join(tmpdir(), 'myagents-dsh-tls-'));
      const certificate = join(certificateRoot, 'certificate.pem');
      const key = join(certificateRoot, 'key.pem');
      const proxies: ReturnType<typeof createServer>[] = [];
      const sockets = new Set<Socket | Duplex>();
      const proxyReceipts: string[] = [];
      const targetReceipts: string[] = [];
      let fixture: Awaited<ReturnType<typeof createNativeHostFixture>> | undefined;
      let host: DshRuntimeProcessHost | undefined;
      let target: ReturnType<typeof createHttpsServer> | undefined;
      const listen = async (server: ReturnType<typeof createServer>) => {
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('TLS fixture did not bind');
        return address.port;
      };
      try {
        execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
          '-subj', '/CN=provider-route.test', '-addext', 'subjectAltName=DNS:provider-route.test',
          '-keyout', key, '-out', certificate], { stdio: 'ignore' });
        target = createHttpsServer({ key: await readFile(key), cert: await readFile(certificate) }, async (request, response) => {
          for await (const chunk of request) void chunk;
          targetReceipts.push(request.url ?? '');
          const emit = (event: string, data: unknown) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          emit('message_start', { type: 'message_start', message: { id: `tls-${targetReceipts.length}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
          emit('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
          emit('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'TLS fixture complete.' } });
          emit('content_block_stop', { type: 'content_block_stop', index: 0 });
          emit('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } });
          emit('message_stop', { type: 'message_stop' });
          response.end();
        });
        const targetPort = await listen(target);
        const proxy = async (name: string) => {
          const server = createServer((_request, response) => { response.writeHead(502); response.end(); });
          proxies.push(server);
          server.on('connect', (request, downstream, head) => {
            if (request.url !== `provider-route.test:${targetPort}`) { downstream.destroy(); return; }
            proxyReceipts.push(name);
            const upstream = connect({ host: '127.0.0.1', port: targetPort });
            for (const socket of [downstream, upstream]) {
              sockets.add(socket);
              socket.on('close', () => sockets.delete(socket));
              socket.on('error', () => { downstream.destroy(); upstream.destroy(); });
            }
            upstream.once('connect', () => {
              downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n');
              if (head.length) upstream.write(head);
              downstream.pipe(upstream); upstream.pipe(downstream);
            });
          });
          return `http://127.0.0.1:${await listen(server)}`;
        };
        const general = await proxy('general');
        const providerA = await proxy('provider-a');
        const providerB = await proxy('provider-b');
        let currentProxy = providerA;
        fixture = await createNativeHostFixture('tls-provider', undefined,
          { HTTP_PROXY: general, HTTPS_PROXY: general, NO_PROXY: '' }, certificate);
        host = fixture.createHost({ ...fixture.hostHandlers,
          'host/credential/resolve': params => params.purpose === 'availability'
            ? { kind: 'availability', available: true, authoritativeCredentialRevision: params.profileRevision }
            : { kind: 'material', authoritativeCredentialRevision: params.profileRevision,
              material: { apiKey: 'synthetic-tls-model-key' }, providerNetwork: { httpsProxy: currentProxy, noProxy: '' } },
        });
        await host.start();
        const catalog = await host.request('extension/catalog', {});
        const provider = structuredClone(PRESET_PROVIDERS.find(({ id }) => id === 'anthropic-api'));
        if (!provider) throw new Error('Fixture Provider is missing');
        provider.id = 'native-anthropic-fixture';
        provider.config.baseUrl = `https://provider-route.test:${targetPort}`;
        const profile = compileDshModelExecutionProfile({ provider, modelId: 'claude-sonnet-4-6' });
        await host.request('session/create', { clientOperationId: 'tls-bind', persistenceRef: 'tls-session', provider: profile,
          configRevision: 'tls-config', extensionDigest: catalog.digest, systemPrompt: '', permissionMode: 'approval-required', interactionScenario: 'host-interaction-v1' });
        const environmentDigest = createDshInitializeParams({ productSessionId: 'native-tls-provider-product-session', productVersion: '0.4.15',
          runtimeHome: fixture.runtimeHome, workspace: { path: fixture.workspace, identity: fixture.executionEnvironment.workspace.identity },
          executionEnvironment: fixture.executionEnvironment, interaction: 'deterministic-headless' }).executionEnvironment.digest;
        for (const [index, selected] of [providerA, providerB].entries()) {
          currentProxy = selected;
          const clientOperationId = `tls-turn-${index}`;
          await host.request('turn/start', { clientOperationId, clientUserMessageId: `tls-input-${index}`, input: { parts: [{ kind: 'text', text: 'Return the synthetic TLS response.' }] },
            configRevision: 'tls-config', extensionDigest: catalog.digest, executionEnvironmentRevision: fixture.executionEnvironment.revision,
            executionEnvironmentDigest: environmentDigest, limits: { maxTurns: 1 }, origin: { kind: 'headless', scenario: 'native-tls-provider' } });
          const activeHost = host;
          await expect.poll(async () => (await activeHost.request('turn/get', { clientOperationId })).terminal?.kind, { timeout: 20_000 }).toBe('succeeded');
        }
        expect(targetReceipts).toEqual(['/v1/messages?beta=true', '/v1/messages?beta=true']);
        expect(proxyReceipts).toEqual(['provider-a', 'provider-b']);
      } finally {
        await host?.stop();
        for (const socket of sockets) socket.destroy();
        for (const server of [...proxies, ...(target ? [target] : [])]) {
          server.closeAllConnections();
          await new Promise<void>(resolve => server.close(() => resolve()));
        }
        if (fixture) await rm(fixture.temporaryRoot, { recursive: true, force: true });
        await rm(certificateRoot, { recursive: true, force: true });
      }
    }, 90_000);

    it.runIf(process.platform !== 'win32').each([false, true])('allows Action tools and routes child Shell approval after a shared grant (large review: %s)', async largeReview => {
      const productSessionId = randomUUID();
      const cliBundlePath = join(resolve(nativeSmokeResourceRoot ?? 'src-tauri/resources'), 'cli/myagents.cjs');
      const cliCommand = `node '${cliBundlePath.replaceAll("'", "'\\''")}' status --json`;
      const curl = '/usr/bin/curl -q -fsS --max-time 5';
      const command = 'printf "%s|%s" "$MYAGENTS_PORT" "$MYAGENTS_SESSION_ID"'
        + `; ${curl} http://dsh-shell-fixture.invalid/root`
        + `; ${curl} "http://127.0.0.1:$MYAGENTS_PORT/shell-loopback"`
        + (largeReview ? ` # ${"example".repeat(10_000)}` : "");
      const spillSizes = [64_000, 64_001, 81_000, 1_053_000];
      const calls = [
        { id: 'fixture-shell-call', name: 'bash', input: { command, workdir: 'child', description: 'Read the current CLI route' } },
        { id: 'fixture-internal-cli-call', name: 'bash', input: { command: cliCommand, workdir: 'child', description: 'Call the bundled internal CLI' } },
        ...spillSizes.map(size => ({ id: `fixture-spill-${size}`, name: 'bash', input: {
          command: `node -e 'process.stdout.write("x".repeat(${size})); process.stderr.write("\\nspill-tail-marker\\n"); process.exitCode=7'`,
          workdir: 'child', description: 'Verify real foreground output retention',
        } })),
        { id: 'fixture-spill-read', name: 'read', input: { file_path: '', offset: 1, limit: 1 } },
        { id: 'fixture-file-write', name: 'write', input: { file_path: 'native-file-tools/note.txt', content: 'alpha\r\nbeta\r\n' } },
        { id: 'fixture-file-read', name: 'read', input: { file_path: 'native-file-tools/note.txt' } },
        { id: 'fixture-file-edit', name: 'edit', input: { file_path: 'native-file-tools/note.txt', old_string: 'alpha\nbeta', new_string: 'ALPHA\nBETA' } },
        { id: 'fixture-file-glob', name: 'glob', input: { pattern: '*.txt', path: 'native-file-tools' } },
        { id: 'fixture-file-grep', name: 'grep', input: { pattern: 'ALPHA', path: 'native-file-tools' } },
        { id: 'fixture-large-read', name: 'read', input: { file_path: 'native-large.txt', limit: 1 } },
        { id: 'fixture-image-read', name: 'read_image', input: { file_path: 'native-pixel.png' } },
        { id: 'fixture-create-call', name: 'TaskCreate', input: { subject: 'Verify approval progress', description: 'Synthetic native regression' } },
        { id: 'fixture-update-call', name: 'TaskUpdate', input: { taskId: 'task-1', status: 'completed' } },
        { id: 'fixture-skill-call', name: 'Skill', input: { skill: 'permission-review' } },
        { id: 'fixture-agent-call', name: 'subagent', input: { description: 'Verify child approval', prompt: 'Return the synthetic fixture completion.' } },
        { id: 'fixture-child-inherited-call', name: 'bash', input: { command: 'printf inherited-child', workdir: 'child', description: 'Verify the shared directory grant' } },
        { id: 'fixture-child-review-call', name: 'bash', input: { command: `printf approved-child; ${curl} http://dsh-shell-fixture.invalid/child`, description: 'Verify child approval at another directory' } },
        { id: 'fixture-question-call', name: 'AskUserQuestion', input: { questions: [0, 1, 2].map(index => ({ header: `Step ${index}`, question: `Choose synthetic step ${index}`, options: [{ label: 'Continue', description: 'Complete the fixture' }, { label: 'Stop', description: 'Stop the fixture' }, { label: 'Review, then continue', description: 'Review first' }, { label: 'Later', description: 'Defer' }], multiSelect: index === 1 })) } },
        { id: 'fixture-enter-plan-call', name: 'EnterPlanMode', input: {} },
        { id: 'fixture-plan-write-call', name: 'write', input: { file_path: '', content: '# Synthetic plan\n\nVerify permission continuity.\n' } },
        { id: 'fixture-plan-shell-call', name: 'bash', input: { command: 'printf plan-shell-research', workdir: 'child', description: 'Inspect while Plan mode is active' } },
        { id: 'fixture-exit-plan-call', name: 'ExitPlanMode', input: {} },
      ];
      const childCalls = calls.filter(call => call.id.startsWith('fixture-child-'));
      const rootCalls = calls.filter(call => !childCalls.includes(call));
      type ModelCredential = Extract<MethodParams<'host/credential/resolve'>, { subject: 'provider'; purpose: 'model_request' }>;
      const modelCredentials = new Map<string, ModelCredential>();
      const wireCredentials: ModelCredential[] = [];
      const modelFixtureErrors: unknown[] = [];
      let rootAwaitedChild = false;
      let requests = 0;
      let childSystemPrompt = '';
      let planSystemPrompt = '';
      let resumedRootInput = '';
      const proxyRequests: string[] = [];
      const cliReceipts: Array<{ token: string | undefined; authorization: string | undefined; sessionId: string | undefined }> = [];
      const childResults = new Map<string, { content?: unknown; is_error?: boolean }>();
      const modelToolResults = new Map<string, { content?: unknown; is_error?: boolean }>();
      const server = createServer(async (request, response) => {
        if (request.url === '/api/admin/status') {
          for await (const chunk of request) void chunk;
          const token = request.headers[INTERNAL_CLI_TOKEN_HEADER.toLowerCase()];
          const sessionId = request.headers['x-myagents-session-id'];
          cliReceipts.push({
            token: typeof token === 'string' ? token : undefined,
            authorization: request.headers.authorization,
            sessionId: typeof sessionId === 'string' ? sessionId : undefined,
          });
          response.writeHead(token === 'fixture-capability' ? 200 : 403, { 'content-type': 'application/json' });
          response.end(JSON.stringify(token === 'fixture-capability'
            ? { success: true, data: { source: 'internal-cli-fixture' } }
            : { success: false, error: 'internal capability required' }));
          return;
        }
        if (request.url?.startsWith('http://')) {
          proxyRequests.push(request.url);
          response.end('shell-proxy-ok');
          return;
        }
        if (request.url === '/shell-loopback') {
          response.end('shell-loopback-ok');
          return;
        }
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const authorization = request.headers['x-api-key'];
          const credential = typeof authorization === 'string' ? modelCredentials.get(authorization) : undefined;
          if (!credential) throw new Error('Model request has no exact credential authority');
          expect(wireCredentials.some(value => value.modelRequestId === credential.modelRequestId)).toBe(false);
          wireCredentials.push(credential);
          const isChild = credential.authority.rootCallId?.startsWith('child-model-') === true;
          const modelRequest = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            model: string; messages: { role: string; content: string | { type: string; text?: string; tool_use_id?: string; content?: unknown; is_error?: boolean }[] }[];
            system?: unknown; tools?: { name: string }[];
          };
          const userBlocks = modelRequest.messages.filter(message => message.role === 'user')
            .flatMap(message => typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content);
          const completed = new Set(userBlocks.filter(block => block.type === 'tool_result').map(block => block.tool_use_id));
          const childDelivered = userBlocks.some(block => block.type === 'text' && block.text?.includes('Fixture child complete.'));
          expect(modelRequest.model).toBe('claude-sonnet-4-6');
          expect(credential.authority.clientOperationId).toBe('native-shell-review-turn');
          expect(credential.authority.dshTurn).toBe(childDelivered && !isChild ? 2 : 1);
          expect(modelRequest.tools?.some(tool => tool.name === 'bash')).toBe(true);
          for (const block of userBlocks) {
            if (block.type === 'tool_result' && block.tool_use_id) modelToolResults.set(block.tool_use_id, block);
            if (block.type === 'tool_result' && (block.tool_use_id === 'fixture-child-inherited-call' || block.tool_use_id === 'fixture-child-review-call')) childResults.set(block.tool_use_id, block);
          }
          // Native children execute independently. Only this request's owner and
          // completed history choose its next response; network ordering cannot.
          const waitingForChild = !isChild && completed.has('fixture-agent-call') && !childDelivered;
          const tool = waitingForChild ? undefined : (isChild ? childCalls : rootCalls).find(call => !completed.has(call.id));
          if (waitingForChild) rootAwaitedChild = true;
          requests++;
          if (tool?.id === 'fixture-child-inherited-call') childSystemPrompt = JSON.stringify({ system: modelRequest.system, messages: modelRequest.messages });
          if (tool?.id === 'fixture-plan-shell-call') planSystemPrompt = JSON.stringify({ system: modelRequest.system, messages: modelRequest.messages });
          if (tool?.id === 'fixture-question-call') resumedRootInput = JSON.stringify(modelRequest.messages);
          let input: Record<string, unknown> | undefined = tool?.input;
          if (tool?.id === 'fixture-spill-read') {
            const content = modelToolResults.get('fixture-spill-64001')?.content;
            const text = typeof content === 'string' ? content : (content as { text: string }[]).map(block => block.text).join('');
            const path = /\[output truncated; full output: (.+)\]/.exec(text)?.[1];
            input = { ...tool.input, file_path: path ?? 'missing-spill-path' };
          }
          if (tool?.id === 'fixture-plan-write-call') {
            const planResult = modelRequest.messages.flatMap(message => Array.isArray(message.content) ? message.content as { type: string; tool_use_id?: string; content?: unknown }[] : [])
              .find(block => block.type === 'tool_result' && block.tool_use_id === 'fixture-enter-plan-call');
            const content = planResult?.content;
            const text = typeof content === 'string' ? content : (content as { text: string }[]).map(block => block.text).join('');
            const plan = JSON.parse(text) as { planPath: string };
            input = { ...tool.input, file_path: plan.planPath };
          }
          const emit = (event: string, data: unknown) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          emit('message_start', { type: 'message_start', message: { id: `fixture-message-${requests}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
          emit('content_block_start', { type: 'content_block_start', index: 0, content_block: tool ? { type: 'tool_use', id: tool.id, name: tool.name, input: {} } : { type: 'text', text: '' } });
          emit('content_block_delta', { type: 'content_block_delta', index: 0, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(input) } : { type: 'text_delta', text: isChild ? 'Fixture child complete.' : waitingForChild ? 'Waiting for child completion.' : 'Fixture complete.' } });
          emit('content_block_stop', { type: 'content_block_stop', index: 0 });
          emit('message_delta', { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } });
          emit('message_stop', { type: 'message_stop' });
          response.end();
        } catch (error) {
          modelFixtureErrors.push(error);
          response.writeHead(500, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { type: 'api_error', message: 'Synthetic model fixture assertion failed' } }));
        }
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Fixture server did not bind');
      const proxyUrl = `http://127.0.0.1:${address.port}`;
      const fixture = await createNativeHostFixture('shell-review', { productSessionId, sidecarPort: address.port }, {
        HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl,
        NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1',
      }).catch(async error => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        throw error;
      });
      const attachments = new DshAttachmentRegistry(fixture.executionEnvironment.attachmentStagingRoot);
      await attachments.initialize();
      await writeFile(join(fixture.workspace, 'native-large.txt'), 'short line\n'.repeat(850_000));
      await writeFile(join(fixture.workspace, 'native-pixel.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
      const reviews: PermissionReview[] = [];
      const approvals: MethodParams<'host/interaction/request'>[] = [];
      const events: Record<string, unknown>[] = [];
      const host = fixture.createHost({
        ...fixture.hostHandlers,
        'host/credential/resolve': raw => {
          const params = raw as MethodParams<'host/credential/resolve'>;
          if (params.subject !== 'provider') throw new Error('Unexpected fixture credential subject');
          if (params.purpose === 'availability') return { kind: 'availability', available: true, authoritativeCredentialRevision: params.profileRevision };
          const apiKey = `synthetic-native-model-key:${params.modelRequestId}`;
          expect(modelCredentials.has(apiKey)).toBe(false);
          modelCredentials.set(apiKey, params);
          return { kind: 'material', authoritativeCredentialRevision: params.profileRevision, material: { apiKey } };
        },
        'host/hook/execute': () => ({ state: 'continue' }),
        'host/attachment/put': params => attachments.put(params),
        'host/attachment/acquire': params => attachments.acquire(params),
        'host/attachment/release': params => attachments.release(params),
        'host/interaction/request': async params => {
          const approval = params as MethodParams<'host/interaction/request'>;
          if (approval.kind === 'permission') reviews.push(approval.reviewRef ? await attachments.readJson(approval.reviewRef) as PermissionReview : approval.review!);
          approvals.push(approval);
          return { registered: true };
        },
      }, { 'runtime/event': params => { events.push(params); }, 'host/interaction/cancel': () => undefined });
      try {
        await mkdir(join(fixture.workspace, 'child'));
        await host.start();
        const skillPath = join(fixture.workspace, 'SKILL.md');
        const skillContent = '---\nname: permission-review\ndescription: Verify approval continuity\n---\n\nContinue the synthetic fixture.\n';
        await writeFile(skillPath, skillContent);
        const extension = compileDshProductExtensionPlane({
          revision: 'native-shell-review-extensions',
          skills: [{ name: 'permission-review', description: 'Verify approval continuity', contentSha256: createHash('sha256').update(skillContent).digest('hex'), path: skillPath, scope: 'project', sourceId: 'native-permission-regression' }],
          commands: [], agents: [{ name: 'permission-helper', description: 'Verify child approval', prompt: 'Return the synthetic fixture completion.', skills: [], scope: 'project', sourceId: 'native-permission-regression' }], mcpServers: [], dynamicTools: [],
        }).snapshot;
        await host.request('extension/replace', extension);
        const catalog = await host.request('extension/catalog', {});
        const provider = structuredClone(PRESET_PROVIDERS.find(({ id }) => id === 'anthropic-api'));
        if (!provider) throw new Error('Fixture Provider is missing');
        provider.id = 'native-anthropic-fixture';
        provider.config.baseUrl = `http://127.0.0.1:${address.port}`;
        const profile = compileDshModelExecutionProfile({ provider, modelId: 'claude-sonnet-4-6' });
        const binding = await host.request('session/create', { clientOperationId: 'native-shell-review-bind', persistenceRef: 'native-shell-review', provider: profile, configRevision: 'native-shell-review-config', extensionDigest: catalog.digest, systemPrompt: '', permissionMode: 'approval-required', interactionScenario: 'host-interaction-v1' });
        expect(binding.state).toBe('ready');
        const environmentDigest = createDshInitializeParams({ productSessionId, productVersion: '0.4.11', runtimeHome: fixture.runtimeHome, workspace: { path: fixture.workspace, identity: fixture.executionEnvironment.workspace.identity }, executionEnvironment: fixture.executionEnvironment, interaction: 'deterministic-headless' }).executionEnvironment.digest;
        const configured = await host.request('config/apply', { revision: 'native-shell-review-auto', provider: profile, permissionMode: 'approval-required', interactionScenario: 'host-interaction-v1', systemPrompt: '', executionEnvironmentRevision: fixture.executionEnvironment.revision, executionEnvironmentDigest: environmentDigest });
        expect(configured.state).toBe('applied');
        await host.request('turn/start', { clientOperationId: 'native-shell-review-turn', clientUserMessageId: 'native-shell-review-message', input: { parts: [{ kind: 'text', text: 'Read the current CLI route and verify file tools.' }] }, configRevision: 'native-shell-review-auto', extensionDigest: catalog.digest, executionEnvironmentRevision: fixture.executionEnvironment.revision, executionEnvironmentDigest: environmentDigest, limits: { maxTurns: 28 }, origin: { kind: 'headless', scenario: 'native-shell-review' } });
        await expect.poll(() => approvals.length, { timeout: 20_000 }).toBe(1);
        const approval = approvals[0]!;
        expect(approval.authority).toMatchObject({ callId: 'fixture-shell-call', rootCallId: 'fixture-shell-call' });
        expect(approval.reviewRef !== undefined).toBe(largeReview);
        expect(reviews[0]?.operation).toEqual({ kind: 'command', dialect: 'bash', command, cwd: join(fixture.workspace, 'child'), description: 'Read the current CLI route' });
        expect(reviews[0]?.actor.origin).toBe('root');
        expect(events.some(value => (value.event as Record<string, unknown>)?.kind === 'tool' && (value.event as Record<string, unknown>).phase === 'end')).toBe(false);
        const receipt = await host.request('interaction/respond', { interactionId: approval.interactionId, expectedRevision: approval.desiredPolicyRevision, decision: 'always_allow' });
        expect(receipt.state).toBe('applied');
        let approvalIndex = 1;
        let expectedRevision = receipt.state === 'applied' ? receipt.effectivePolicyRevision : '';
        let nativeChildId: string | undefined;
        const approveCall = async (callId: string, origin: 'root' | 'background_child') => {
          await expect.poll(() => approvals.length, { timeout: 20_000 }).toBe(approvalIndex + 1);
          const next = approvals[approvalIndex++]!;
          const call = calls.find(candidate => candidate?.id === callId)!;
          expect(next.kind).toBe('permission');
          // Native delegation retains the Product Agent permission category.
          expect((next.schema as Record<string, unknown>).tool).toBe(call.name === 'subagent' ? 'Agent' : call.name);
          expect(next.review?.actor.origin).toBe(origin);
          expect(next.authority).toMatchObject({ callId: call.id, rootCallId: call.id });
          expect(next.desiredPolicyRevision).toBe(expectedRevision);
          expect(childResults.has(call.id)).toBe(false);
          if (origin === 'background_child') {
            await expect.poll(() => rootAwaitedChild, { timeout: 20_000 }).toBe(true);
            expect((await host.request('turn/get', { clientOperationId: 'native-shell-review-turn' })).terminal).toBeUndefined();
            const children = await host.request('subagent/list', {});
            expect(children.items).toHaveLength(1);
            expect(children.items[0]).toMatchObject({ parentId: binding.runtimeSessionId, depth: 1, mode: 'continuable', label: 'Verify child approval', activity: 'running' });
            nativeChildId = children.items[0]!.id;
            expect(next.review?.actor.agentId).toBe(nativeChildId);
            expect(next.review?.operation).toMatchObject({ kind: 'command', cwd: fixture.workspace });
          }
          const result = await host.request('interaction/respond', { interactionId: next.interactionId, expectedRevision: next.desiredPolicyRevision, decision: 'allow_once' });
          expect(result.state).toBe('applied');
          if (result.state === 'applied') expectedRevision = result.effectivePolicyRevision;
        };
        const answerQuestions = async () => {
          await expect.poll(() => approvals.length, { timeout: 20_000 }).toBe(approvalIndex + 1);
          const next = approvals[approvalIndex++]!;
          expect(next.kind).toBe('ask_user');
          const schema = next.schema as { questions: { id: string; multiSelect?: boolean; options: { label: string }[] }[] };
          expect(schema.questions).toHaveLength(3);
          const invalid = await host.request('interaction/respond', { interactionId: next.interactionId, expectedRevision: next.desiredPolicyRevision, decision: 'answered', value: { answers: schema.questions.map(question => ({ id: question.id, selected: ['invalid synthetic option'] })) } });
          expect(invalid).toMatchObject({ state: 'rejected', code: 'interaction_response_invalid' });
          const answers = schema.questions.map((question, index) => buildDshQuestionAnswer(question.id,
            index === 2 ? { selected: [], custom: 'Write locally, then continue' }
              : { selected: index === 1 ? ['Continue', 'Review, then continue'] : ['Continue'] },
            question.options.map(option => option.label), question.multiSelect === true));
          const result = await host.request('interaction/respond', { interactionId: next.interactionId, expectedRevision: next.desiredPolicyRevision, decision: 'answered', value: { answers } });
          expect(result.state).toBe('applied');
        };
        await approveCall('fixture-create-call', 'root');
        await approveCall('fixture-update-call', 'root');
        await approveCall('fixture-skill-call', 'root');
        await approveCall('fixture-agent-call', 'root');
        await approveCall('fixture-child-review-call', 'background_child');
        await answerQuestions();
        await expect.poll(() => approvals.length, { timeout: 20_000 }).toBe(approvalIndex + 1);
        const planApproval = approvals[approvalIndex++]!;
        expect(planApproval.kind).toBe('plan_approval');
        const planQuestion = (planApproval.schema as { questions: { id: string }[] }).questions[0]!;
        expect(await host.request('interaction/respond', {
          interactionId: planApproval.interactionId,
          expectedRevision: planApproval.desiredPolicyRevision,
          decision: 'answered',
          value: { answers: [{ id: planQuestion.id, selected: ['Approve'] }] },
        })).toMatchObject({ state: 'applied' });
        expect(approvals.filter(value => value.kind === 'permission')).toHaveLength(6);
        expect(childResults.size).toBe(2);
        for (const result of childResults.values()) expect(result.is_error, JSON.stringify(result)).not.toBe(true);
        expect(JSON.stringify(childResults.get('fixture-child-inherited-call')?.content)).toContain('inherited-child');
        expect(JSON.stringify(childResults.get('fixture-child-review-call')?.content)).toContain('approved-child');
        expect(JSON.stringify(childResults.get('fixture-child-review-call')?.content)).toContain('shell-proxy-ok');
        await expect.poll(async () => (await host.request('turn/get', { clientOperationId: 'native-shell-review-turn' })).terminal !== undefined, { timeout: 20_000 }).toBe(true);
        expect((await host.request('turn/get', { clientOperationId: 'native-shell-review-turn' })).terminal?.kind).toBe('succeeded');
        expect((await host.request('subagent/list', {})).items).toEqual([expect.objectContaining({ id: nativeChildId, parentId: binding.runtimeSessionId, activity: 'inactive' })]);
        expect(modelFixtureErrors).toEqual([]);
        const toolResult = events.find(value => (value.event as Record<string, unknown>)?.kind === 'tool' && (value.event as Record<string, unknown>).phase === 'end');
        expect(toolResult).toBeDefined();
        expect(JSON.stringify(toolResult)).toContain(`${address.port}|${productSessionId}`);
        expect(JSON.stringify(toolResult)).toContain('shell-proxy-ok');
        expect(JSON.stringify(toolResult)).toContain('shell-loopback-ok');
        expect(cliReceipts).toEqual([{ token: 'fixture-capability', authorization: undefined, sessionId: productSessionId }]);
        expect(JSON.stringify(modelToolResults.get('fixture-internal-cli-call')?.content)).toContain('internal-cli-fixture');
        expect(proxyRequests).toEqual(['http://dsh-shell-fixture.invalid/root', 'http://dsh-shell-fixture.invalid/child']);
        expect(JSON.stringify(toolResult)).not.toContain('not sealed');
        const toolResults = events.filter(value => (value.event as Record<string, unknown>)?.kind === 'tool' && (value.event as Record<string, unknown>).phase === 'end');
        expect(toolResults.map(result => result.toolCallId)).toEqual(rootCalls.map(call => call.id));
        for (const result of toolResults) expect((result.event as Record<string, unknown>).result).toMatchObject({ isError: false });
        expect(JSON.stringify(toolResults.find(result => result.toolCallId === 'fixture-update-call'))).toContain('completed');
        expect(JSON.stringify(toolResults.at(-1))).toContain('normal');
        expect(JSON.stringify(modelToolResults.get('fixture-question-call'))).toContain('Write locally, then continue');
        expect(JSON.stringify(modelToolResults.get('fixture-question-call'))).toContain('Review, then continue');
        expect(requests).toBe(calls.length + 3);
        expect(wireCredentials).toHaveLength(requests);
        expect(modelCredentials.size).toBe(requests);
        expect(wireCredentials.filter(value => value.authority.rootCallId?.startsWith('child-model-'))).toHaveLength(childCalls.length + 1);
        for (const credential of wireCredentials) {
          expect(credential).toMatchObject({ providerRouteId: profile.providerRouteId, profileRevision: profile.revision, credentialRef: profile.credentialRef });
          expect(credential.authority).toMatchObject({ productSessionId, runtimeSessionId: binding.runtimeSessionId, clientOperationId: 'native-shell-review-turn', expectedConfigRevision: 'native-shell-review-auto' });
        }
        expect(planSystemPrompt).toContain('Bash or PowerShell tool only for read-only inspection');
        expect(modelToolResults.get('fixture-plan-shell-call')).toBeDefined();
        expect(modelToolResults.get('fixture-plan-shell-call')?.is_error).not.toBe(true);
        expect(JSON.stringify(modelToolResults.get('fixture-plan-shell-call')?.content)).toContain('plan-shell-research');
        for (const size of spillSizes) {
          const result = modelToolResults.get(`fixture-spill-${size}`);
          expect(result?.is_error).not.toBe(true);
          const text = typeof result?.content === 'string' ? result.content : (result?.content as { text: string }[]).map(block => block.text).join('');
          expect(text).toContain('[exit code: 7]');
          expect(text).toContain('spill-tail-marker');
          const path = /\[output truncated; full output: (.+)\]/.exec(text)?.[1];
          if (size === 64_000) expect(path).toBeUndefined();
          else {
            expect(path).toBeDefined();
            expect(await realpath(path!)).toBe(path);
            expect(await readFile(path!, 'utf8')).toBe('x'.repeat(size));
          }
          const event = events.find(value => value.toolCallId === `fixture-spill-${size}` && (value.event as Record<string, unknown>)?.phase === 'end');
          expect((event?.event as Record<string, unknown>)?.result).toMatchObject({ isError: false, metadata: { exitCode: 7 } });
        }
        expect(modelToolResults.get('fixture-spill-read')?.is_error).not.toBe(true);
        expect(JSON.stringify(modelToolResults.get('fixture-spill-read')?.content)).toContain('x'.repeat(100));
        expect(await readFile(join(fixture.workspace, 'native-file-tools/note.txt'), 'utf8')).toBe('ALPHA\r\nBETA\r\n');
        expect(JSON.stringify(modelToolResults.get('fixture-file-glob')?.content)).toContain('note.txt');
        expect(JSON.stringify(modelToolResults.get('fixture-file-grep')?.content)).toContain('ALPHA');
        expect(JSON.stringify(modelToolResults.get('fixture-large-read')?.content)).toContain('short line');
        const imageResult = modelToolResults.get('fixture-image-read');
        expect(imageResult?.is_error).not.toBe(true);
        expect(JSON.stringify(imageResult?.content)).toContain('"type":"image"');
        expect(JSON.stringify(imageResult?.content)).toContain('"type":"base64"');
        const childInput = JSON.parse(childSystemPrompt) as {
          system?: string | Array<{ text?: string }>;
          messages: Array<{ content: string | Array<{ text?: string }> }>;
        };
        const systemText = typeof childInput.system === 'string' ? childInput.system
          : Array.isArray(childInput.system) ? childInput.system.map(block => block.text ?? '').join('\n') : '';
        const childText = [systemText, ...childInput.messages.flatMap(message => typeof message.content === 'string'
          ? [message.content] : message.content.map(block => block.text ?? ''))].join('\n');
        expect(childText).toContain(fixture.workspace);
        expect(childText).toMatch(/Approval policy: ask\.|Approval prompts are enabled in this session/u);
        expect(resumedRootInput).toContain('fixture-agent-call');
        expect(resumedRootInput).toContain('Fixture child complete.');
        expect(resumedRootInput).not.toContain('activation_completion');
        expect(resumedRootInput).not.toContain('Your execution identity (Runtime authority)');
        expect(childSystemPrompt).not.toContain('Your execution identity (Runtime authority)');
        // This Provider omits cache buckets, so the native terminal intentionally
        // has no complete usage summary. Reopening must still recover the reply.
        const mutationController = new DshMutationController(host, String(binding.runtimeSessionId));
        const history = await mutationController.readHistory();
        const lookup = await mutationController.getTurn('native-shell-review-turn');
        expect(lookup.terminal?.usage).toBeUndefined();
        const recovered = buildDshTurnProjectionSnapshot(history, new Map([['native-shell-review-turn', lookup]]));
        expect(recovered.assistantTurns).toHaveLength(1);
        expect(recovered.assistantTurns[0]!.assistantMessage.content).toContain('Fixture complete.');
        expect(recovered.assistantTurns[0]!.assistantMessage.usage).toBeUndefined();
        expect(childSystemPrompt).not.toContain('operations that require approval are rejected automatically');
      } catch (error) {
        const progress = { requests, fixtureErrors: modelFixtureErrors.map(error => error instanceof Error ? error.message : String(error)), results: [...modelToolResults].map(([id, result]) => ({ id, isError: result.is_error, content: JSON.stringify(result.content).slice(0, 1500) })), terminal: await host.request('turn/get', { clientOperationId: 'native-shell-review-turn' }).catch(() => undefined), stderr: fixture.stderr.slice(-5) };
        throw new Error(`Native tool sequence failed: ${JSON.stringify(progress)}`, { cause: error });
      } finally {
        await host.stop();
        attachments.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        await rm(fixture.temporaryRoot, { recursive: true, force: true });
      }
    }, 120_000);

    it("handshakes with and shuts down the exact staged Runtime", async () => {
      const fixture = await createNativeHostFixture("smoke");
      const {
        executionEnvironment,
        host,
        runtimeHome,
        stderr,
        temporaryRoot,
        workspace,
      } = fixture;
      try {
        const identity = await host.start().catch((error: unknown) => {
          const message = error instanceof Error ? error.message : "unknown";
          throw new Error(
            `Native DSH start failed: ${message}; stderr=${stderr.join(" | ")}`,
          );
        });
        expect(identity).toMatchObject({
          runtimeGeneration: "artifact-process-generation",
          protocolVersion: GENERATED_PROTOCOL_VERSION,
          sessionFormat: "dsh-session-events-v2",
        });
        expect(host.state).toBe("protocol-ready");
        const skillPath = join(workspace, "SKILL.md");
        const skillContent =
          "---\nname: native-review\ndescription: Review native smoke evidence\n---\n\n# Review\n";
        await writeFile(skillPath, skillContent, "utf8");
        const hostTool = {
          name: "native_fixture",
          description: "Returns native smoke fixture data",
          inputSchema: {
            type: "object",
            properties: { query: { type: "string" } },
            required: ["query"],
          },
        };
        const extensionPlane = compileDshProductExtensionPlane({
          revision: "native-smoke-product-extensions-v1",
          skills: [
            {
              name: "native-review",
              description: "Review native smoke evidence",
              contentSha256: createHash("sha256")
                .update(skillContent)
                .digest("hex"),
              path: skillPath,
              scope: "project",
              sourceId: "native-smoke",
            },
          ],
          commands: [
            {
              name: "native-verify",
              description: "Verify native smoke evidence",
              body: "Verify the exact native smoke evidence.",
              scope: "project",
              sourceId: "native-smoke",
            },
          ],
          agents: [
            {
              name: "native-reviewer",
              description: "Reviews native smoke evidence",
              prompt: "Review the exact native smoke evidence.",
              skills: [{ name: "native-review", path: skillPath }],
              scope: "project",
              sourceId: "native-smoke",
            },
          ],
          mcpServers: [],
          dynamicTools: [hostTool],
          hostToolDispatcher: {
            descriptors: [hostTool],
            dispatch: async () => ({
              success: true,
              contentItems: [{ type: "text", text: "native fixture" }],
            }),
            dispose: () => undefined,
          },
        });
        const extension = extensionPlane.snapshot;
        const extensionResult = await host.request(
          "extension/replace",
          extension,
        );
        if (extensionResult.state !== "applied") {
          throw new Error(
            `Native extension replacement failed: ${JSON.stringify(extensionResult)}; stderr=${stderr.join(" | ")}`,
          );
        }
        expect(extensionResult).toMatchObject({
          state: "applied",
          effectiveRevision: extension.revision,
        });
        // The selected Runtime accepts Agent descriptors but has no role compiler;
        // the unsupported component must not prevent supported extensions loading.
        expect(extensionResult.components).toContainEqual({
          key: "agent:native-reviewer",
          state: "unsupported",
          reason: "implementation_batch_pending",
        });
        const extensionCatalog = await host.request("extension/catalog", {});
        expect(extensionCatalog.skills).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: "native-review" }),
          ]),
        );
        expect(extensionCatalog.agents).not.toContain("native-reviewer");
        expect(extensionCatalog.tools).toContain(
          "mcp__myagents_host__native_fixture",
        );
        const provider = PRESET_PROVIDERS.find(
          ({ id }) => id === "anthropic-api",
        );
        if (!provider)
          throw new Error("Anthropic API Provider fixture is unavailable");
        const profile = compileDshModelExecutionProfile({
          provider: { ...structuredClone(provider), id: 'native-anthropic-fixture' } as Provider,
          modelId: "claude-sonnet-4-6",
        });
        const binding = await host.request("session/create", {
          clientOperationId: "native-smoke-session-create",
          persistenceRef: "native-smoke-persistence",
          provider: profile,
          configRevision: "native-smoke-config-v1",
          extensionDigest: String(extensionCatalog.digest),
          systemPrompt: "",
          permissionMode: "approval-required",
          interactionScenario: "host-interaction-v1",
        });
        expect(binding).toMatchObject({ state: "ready" });
        if (binding.state !== "ready") throw new Error("Native Session was not admitted");
        expect(binding.toolCatalog).toMatchObject({
          effectiveTools: expect.arrayContaining(["web_fetch", "web_search"]),
        });
        const applied = await host.request("config/apply", {
          revision: "native-smoke-config-v2",
          provider: profile,
          permissionMode: "approval-required",
          interactionScenario: "host-interaction-v1",
          systemPrompt: "",
          executionEnvironmentRevision: executionEnvironment.revision,
          executionEnvironmentDigest: createDshInitializeParams({
            productSessionId: "native-smoke-product-session",
            productVersion: "0.4.11",
            runtimeHome,
            workspace: { path: workspace, identity: "native-smoke-workspace" },
            executionEnvironment,
            interaction: "deterministic-headless",
          }).executionEnvironment.digest,
        });
        expect(applied).toMatchObject({
          state: "applied",
          effectiveRevision: "native-smoke-config-v2",
        });
        const plan = await host.request("plan/apply", {
          clientOperationId: "native-smoke-plan-normal",
          expectedRevision: "native-smoke-plan-probe",
          mode: "normal",
        });
        expect(plan).toMatchObject({
          state: "already_effective",
          mode: "normal",
        });
        const rules = await host.request("permission/rules/list", {});
        expect(rules).toMatchObject({
          permissionMode: "approval-required",
          rules: [],
        });
        const granted = await host.request("permission/rules/add", {
          expectedRevision: rules.revision,
          tool: "bash",
          permissionClass: "process.execute",
          target: "echo native-smoke",
        });
        expect(granted).toMatchObject({ state: "applied" });
        if (granted.state !== "applied") throw new Error("Native permission rule was not applied");
        expect(granted.rule).toMatchObject({
          tool: "bash",
          permissionClass: "process.execute",
          target: "echo native-smoke",
          origin: "root",
          expiresAt: null,
        });
        const grantedRule = granted.rule as { ruleId: string };
        const grantedRules = await host.request("permission/rules/list", {});
        expect(grantedRules).toMatchObject({
          revision: granted.revision,
          rules: [{ ruleId: grantedRule.ruleId, target: "echo native-smoke" }],
        });
        const revoked = await host.request("permission/rules/revoke", {
          expectedRevision: grantedRules.revision,
          ruleId: grantedRule.ruleId,
        });
        expect(revoked).toMatchObject({ state: "applied" });
        const revokedRules = await host.request("permission/rules/list", {});
        expect(revokedRules).toMatchObject({
          revision: revoked.revision,
          rules: [],
        });
        const liveReplacement = compileDshProductExtensionPlane({
          revision: "native-smoke-product-extensions-v2",
          skills: [],
          commands: [],
          agents: [],
          mcpServers: [],
          dynamicTools: [],
          components: [],
        });
        const replacementResult = await host.request(
          "extension/replace",
          liveReplacement.snapshot,
        );
        expect(replacementResult).toMatchObject({
          state: "applied",
          desiredRevision: liveReplacement.snapshot.revision,
          effectiveRevision: liveReplacement.snapshot.revision,
        });
        const replacementCatalog = await host.request("extension/catalog", {});
        expect(replacementCatalog).toMatchObject({
          revision: liveReplacement.snapshot.revision,
        });
        expect(replacementCatalog.digest).not.toBe(extensionCatalog.digest);
        expect(replacementCatalog.skills).not.toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: "native-review" }),
          ]),
        );
        expect(replacementCatalog.tools).not.toContain(
          "mcp__myagents_host__native_fixture",
        );
        await host.request("session/close", {
          clientOperationId: "native-smoke-session-close",
        });
        expect(JSON.stringify(stderr)).not.toMatch(
          /(api.?key|authorization|credential-canary)/i,
        );
      } finally {
        await host.stop();
        await rm(temporaryRoot, { recursive: true, force: true });
      }
      expect(host.state).toBe("stopped");
    }, 120_000);

    it("resumes a configured Session and its non-expiring grant after a Runtime process restart", async () => {
      const fixture = await createNativeHostFixture("resume");
      const provider = PRESET_PROVIDERS.find(
        ({ id }) => id === "anthropic-api",
      );
      if (!provider)
        throw new Error("Anthropic API Provider fixture is unavailable");
      const profile = compileDshModelExecutionProfile({
        provider: { ...structuredClone(provider), id: 'native-anthropic-fixture' } as Provider,
        modelId: "claude-sonnet-4-6",
      });
      const extension = compileDshProductExtensionPlane({
        revision: "native-resume-extensions-v1",
        skills: [],
        commands: [],
        agents: [],
        mcpServers: [],
        dynamicTools: [],
        components: [],
      }).snapshot;
      let resumedHost: DshRuntimeProcessHost | undefined;
      try {
        await fixture.host.start();
        const extensionResult = await fixture.host.request(
          "extension/replace",
          extension,
        );
        expect(extensionResult).toMatchObject({
          state: "applied",
          effectiveRevision: extension.revision,
        });
        const catalog = await fixture.host.request("extension/catalog", {});
        const created = await fixture.host.request("session/create", {
          clientOperationId: "native-resume-create",
          persistenceRef: "native-resume-persistence",
          provider: profile,
          configRevision: "native-resume-config-v1",
          extensionDigest: String(catalog.digest),
          systemPrompt: "",
          permissionMode: "approval-required",
          interactionScenario: "host-interaction-v1",
        });
        expect(created).toMatchObject({ state: "ready" });
        const runtimeSessionId = String(created.runtimeSessionId);
        await fixture.host.request("config/apply", {
          revision: "native-resume-config-v2",
          provider: profile,
          permissionMode: "approval-required",
          interactionScenario: "host-interaction-v1",
          systemPrompt: "",
          executionEnvironmentRevision: fixture.executionEnvironment.revision,
          executionEnvironmentDigest: createDshInitializeParams({
            productSessionId: "native-resume-product-session",
            productVersion: "0.4.11",
            runtimeHome: fixture.runtimeHome,
            workspace: {
              path: fixture.workspace,
              identity: "native-resume-workspace",
            },
            executionEnvironment: fixture.executionEnvironment,
            interaction: "deterministic-headless",
          }).executionEnvironment.digest,
        });
        const policy = await fixture.host.request("permission/rules/list", {});
        const grant = await fixture.host.request("permission/rules/add", {
          expectedRevision: policy.revision,
          tool: "bash", permissionClass: "process.execute", target: fixture.workspace,
        });
        expect(grant).toMatchObject({ state: "applied", rule: { expiresAt: null } });
        if (grant.state !== "applied" || !grant.rule) throw new Error("Native Session grant was not applied");
        await fixture.host.stop();

        resumedHost = fixture.createHost();
        await resumedHost.start();
        await resumedHost.request(
          "extension/replace",
          extension,
        );
        const resumed = await resumedHost.request("session/resume", {
          clientOperationId: "native-resume-bind",
          runtimeSessionId,
          persistenceRef: "native-resume-persistence",
          provider: profile,
          configRevision: "native-resume-config-v2",
          extensionDigest: String(catalog.digest),
          systemPrompt: "",
          permissionMode: "approval-required",
          interactionScenario: "host-interaction-v1",
        });
        expect(resumed).toMatchObject({ state: "ready", runtimeSessionId });
        expect(
          await resumedHost.request("permission/rules/list", {}),
        ).toMatchObject({
          permissionMode: "approval-required",
          revision: grant.revision,
          rules: [grant.rule],
        });
        expect(await resumedHost.request("permission/rules/revoke", {
          expectedRevision: grant.revision, ruleId: grant.rule.ruleId,
        })).toMatchObject({ state: "applied" });
        expect(await resumedHost.request("permission/rules/list", {})).toMatchObject({ rules: [] });
      } finally {
        await fixture.host.stop();
        await resumedHost?.stop();
        await rm(fixture.temporaryRoot, { recursive: true, force: true });
      }
    }, 120_000);
  },
);

describe.runIf(nativeSoakEnabled)(
  "DSH RuntimeProcessHost native lifecycle soak",
  () => {
    it("releases every exact packaged Runtime generation within bounded Host resources", async () => {
      const iterations = requestedNativeSoakIterations();
      const rssBefore = process.memoryUsage().rss;
      const descriptorsBefore = await currentOpenFileDescriptorCount();
      const runtimePids: number[] = [];

      for (let index = 0; index < iterations; index += 1) {
        const fixture = await createNativeHostFixture(`soak-${index + 1}`);
        let runtimePid: number | undefined;
        try {
          const identity = await fixture.host.start();
          expect(identity).toMatchObject({
            protocolVersion: GENERATED_PROTOCOL_VERSION,
            sessionFormat: "dsh-session-events-v2",
          });
          runtimePid = fixture.host.pid;
          expect(runtimePid).toBeTypeOf("number");
          const status = await fixture.host.request("runtime/status", {});
          expect(status).toMatchObject({
            runtimeGeneration: identity.runtimeGeneration,
          });
        } finally {
          await fixture.host.stop();
          await rm(fixture.temporaryRoot, { recursive: true, force: true });
        }
        expect(fixture.host.state).toBe("stopped");
        if (runtimePid !== undefined) {
          runtimePids.push(runtimePid);
          expect(processIsAlive(runtimePid)).toBe(false);
        }
      }

      const descriptorsAfter = await currentOpenFileDescriptorCount();
      const rssGrowthBytes = Math.max(0, process.memoryUsage().rss - rssBefore);
      if (descriptorsBefore !== undefined && descriptorsAfter !== undefined) {
        expect(descriptorsAfter).toBeLessThanOrEqual(descriptorsBefore + 8);
      }
      expect(rssGrowthBytes).toBeLessThanOrEqual(192 * 1024 * 1024);
      expect(new Set(runtimePids).size).toBe(iterations);

      process.stdout.write(
        `${JSON.stringify({
          kind: "myagents-dsh-native-lifecycle-soak-v1",
          iterations,
          runtimePids,
          rssGrowthBytes,
          descriptorsBefore,
          descriptorsAfter,
        })}\n`,
      );
    }, 600_000);
  },
);
