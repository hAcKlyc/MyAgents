import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi, type MockInstance } from 'vitest';
import type { Subprocess } from '../utils/subprocess';
import type { UnifiedEvent } from './types';
import { PLAYWRIGHT_MCP_PACKAGE_SPEC } from '../../shared/mcpPackages';
import { fingerprintSessionMcp } from '../session-core/mcp-sync-policy';

const fixture = vi.hoisted(() => ({ home: '', spawn: vi.fn() }));
vi.mock('os', async original => ({ ...await original<typeof import('os')>(), homedir: () => fixture.home }));
vi.mock('../utils/subprocess', async original => ({ ...await original<typeof import('../utils/subprocess')>(), spawn: (...args: unknown[]) => fixture.spawn(...args) }));
vi.mock('./codex-command-context', () => ({ resolveCodexCommandContext: async () => ({ commandPath: '/fixture/codex', env: {}, version: '0.162.1' }) }));
vi.mock('../browser-host/capability-client', () => ({
  acquireBrowserCapability: async () => ({ hostGeneration: 1, token: 'a'.repeat(32), url: 'http://127.0.0.1:1/mcp/playwright' }),
  adoptBrowserProductSession: vi.fn(), retireBrowserRuntime: vi.fn(),
}));

describe('Codex process MCP lifecycle', () => {
  let exit: (code: number) => void;
  let notify: (method: string, params: unknown) => void;
  let runtime: import('./codex').CodexRuntime;
  let rpcCall: MockInstance<import('./codex').JsonRpcClient['call']>;
  let events: UnifiedEvent[];

  beforeEach(async () => {
    vi.resetModules();
    fixture.home = await mkdtemp(join(tmpdir(), 'codex-mcp-lifecycle-'));
    vi.spyOn(await import('../utils/platform'), 'getHomeDirOrNull').mockReturnValue(fixture.home);
    fixture.spawn.mockClear();
    events = [];
    const exited = new Promise<number>(resolve => { exit = resolve; });
    fixture.spawn.mockReturnValue({
      pid: 987654321,
      exited,
      stdout: new ReadableStream({ start(controller) { controller.close(); } }),
      stderr: new ReadableStream({ start(controller) { controller.close(); } }),
      stdin: { write: vi.fn(async () => {}), flush: vi.fn(async () => {}), end: async () => { exit(0); } },
      kill: () => { exit(143); },
    } as unknown as Subprocess);
    const { CodexRuntime, JsonRpcClient } = await import('./codex');
    runtime = new CodexRuntime();
    vi.spyOn(JsonRpcClient.prototype, 'startReading').mockResolvedValue();
    vi.spyOn(JsonRpcClient.prototype, 'setNotificationHandler').mockImplementation(handler => { notify = handler; });
    rpcCall = vi.spyOn(JsonRpcClient.prototype, 'call').mockImplementation(async (method, params) => {
      if (method === 'thread/start' || method === 'thread/resume') {
        notify('mcpServer/startupStatus/updated', { name: 'fixture', status: 'ready', threadId: null });
        const requested = params as { approvalsReviewer: string; approvalPolicy: string; sandbox: string };
        return {
          thread: { id: 'native-thread' }, model: 'fixture-model',
          approvalsReviewer: requested.approvalsReviewer, approvalPolicy: requested.approvalPolicy,
          sandbox: {
            type: requested.sandbox === 'danger-full-access' ? 'dangerFullAccess' : requested.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite',
            writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false,
          },
        };
      }
      if (method === 'mcpServerStatus/list') return { data: [{ name: 'fixture', tools: { lookup: {} }, authStatus: 'unsupported' }] };
      if (method === 'turn/start') return { turn: { id: 'fixture-turn' } };
      if (method === 'getAuthStatus') return { authMethod: 'apikey' };
      if (method === 'config/read') return { config: {} };
      return { data: [] };
    });
  });

  afterEach(async () => {
    exit?.(0);
    await Promise.resolve();
    vi.restoreAllMocks();
    await rm(fixture.home, { recursive: true, force: true });
  });

  async function start() {
    const process = await runtime.startSession({
      sessionId: 'product-session', workspacePath: fixture.home, scenario: { type: 'desktop' },
      runtimeSource: 'managed-provider',
      managedCodexExtensions: {
        revision: 'fixture', workspacePath: fixture.home, scenario: { type: 'desktop' },
        skills: [], commands: [], agents: [], dynamicTools: [], components: [], enabledPluginIds: [],
        mcpServers: [{ id: 'fixture', name: 'Fixture', type: 'http', url: 'http://127.0.0.1:1/mcp', isBuiltin: false }],
      },
    }, event => { events.push(event); });
    await vi.waitFor(() => expect(latest()?.servers[0]?.state).toBe('ready'));
    return process;
  }

  function latest() {
    return events.filter(event => event.kind === 'mcp_effective_update').at(-1);
  }

  it('preserves native MCP settings and their reserved credential names', async () => {
    const { buildCodexAppServerLaunchConfig } = await import('./codex');
    const codexEnv = { NO_PROXY: 'native.example' };
    const server = (id: string, env?: Record<string, string>) => ({
      id, name: id, type: 'stdio' as const, isBuiltin: false, command: 'node', env,
    });
    const launch = buildCodexAppServerLaunchConfig({
      commandPath: '/fixture/codex', runtimeSource: 'system-cli', codexEnv,
      nativeMcp: { names: new Set(['native_tool']), environmentKeys: new Set(['NATIVE_MCP_TOKEN']) },
      mcpServers: [
        server('native.tool'),
        server('unsafe_env', { NATIVE_MCP_TOKEN: 'fixture-only' }),
        server('extra'),
      ],
    });
    expect(launch.mcpServerNames).toEqual(['extra']);
    expect(launch.skippedMcpServers).toEqual(new Map([
      ['native.tool', 'MCP_NATIVE_NAME_CONFLICT'],
      ['unsafe_env', 'MCP_CONFIG_INVALID'],
    ]));
    expect(codexEnv).toEqual({ NO_PROXY: 'native.example' });
    expect(launch.args.join(' ')).not.toContain('fixture-only');
  });

  it.each([['managed-provider', 'myagents'], ['system-cli', 'terminal']] as const)(
    'reports the effective proxy policy for %s with a saved terminal preference', async (runtimeSource, proxyPolicy) => {
      const proc = await runtime.startSession({
        sessionId: 'proxy-policy', workspacePath: fixture.home, scenario: { type: 'desktop' },
        runtimeSource, envPolicy: { proxy: 'terminal' },
      }, event => { events.push(event); });
      await vi.waitFor(() => expect(events.find(event => event.kind === 'runtime_diagnostics')).toMatchObject({
        diagnostics: { effectiveEnv: { proxyPolicy } },
      }));
      await runtime.stopSession(proc);
    },
  );

  describe.each(['system-cli', 'managed-provider'] as const)('%s native permissions', runtimeSource => {
    it.each(['thread/start', 'thread/resume'])('keeps all confirmed workspace roots through %s and turn launch', async method => {
      const related = join(fixture.home, 'related');
      const native = join(fixture.home, 'native');
      const roots = [fixture.home, related, native];
      const dispatch = rpcCall.getMockImplementation()!;
      let experimentalApi = false;
      rpcCall.mockImplementation(async (name, ...args) => {
        const params = args[0] as { capabilities?: { experimentalApi?: boolean }; runtimeWorkspaceRoots?: string[] } | undefined;
        if (name === 'initialize') experimentalApi = params?.capabilities?.experimentalApi === true;
        if (params?.runtimeWorkspaceRoots && !experimentalApi) {
          throw new Error(`${name}.runtimeWorkspaceRoots requires experimentalApi capability`);
        }
        if (name === 'config/read') return { config: { sandbox_workspace_write: { writable_roots: [native], exclude_slash_tmp: true } } };
        const result = await dispatch(name, ...args);
        return name === method ? {
          ...result as object,
          runtimeWorkspaceRoots: roots,
          sandbox: { type: 'workspaceWrite', writableRoots: [related, native], networkAccess: false,
            excludeTmpdirEnvVar: false, excludeSlashTmp: true },
        } : result;
      });
      const process = await runtime.startSession({
        sessionId: 'multi-root', workspacePath: fixture.home, relatedWorkspacePaths: [related],
        scenario: { type: 'desktop' }, runtimeSource, permissionMode: 'auto-edit', reasoningEffort: 'medium',
        ...(method === 'thread/resume' ? { resumeSessionId: 'native-thread' } : {}),
      }, () => {});
      expect(rpcCall).toHaveBeenCalledWith(method, expect.objectContaining({ runtimeWorkspaceRoots: roots }), expect.any(Number));
      const threadParams = rpcCall.mock.calls.find(([name]) => name === method)?.[1];
      if (runtimeSource === 'managed-provider' && method === 'thread/start') {
        expect(threadParams).toHaveProperty('experimentalRawEvents', true);
      } else {
        expect(threadParams).not.toHaveProperty('experimentalRawEvents');
      }
      await runtime.sendMessage(process, 'test', undefined, { clientUserMessageId: 'message-id' });
      expect(rpcCall).toHaveBeenCalledWith('turn/start', expect.objectContaining({
        runtimeWorkspaceRoots: roots,
        sandboxPolicy: expect.objectContaining({ writableRoots: [related, native], excludeSlashTmp: true }),
      }), null);
      await runtime.stopSession(process);
    });

    it.each(['thread/start', 'thread/resume'])('passes manual approval on %s and automatic review on the next turn', async method => {
      const proc = await runtime.startSession({
        sessionId: 'product-session', workspacePath: fixture.home, scenario: { type: 'desktop' },
        runtimeSource, permissionMode: 'auto-edit', reasoningEffort: 'medium',
        ...(method === 'thread/resume' ? { resumeSessionId: 'native-thread' } : {}),
      }, () => {});
      expect(rpcCall).toHaveBeenCalledWith('initialize', expect.objectContaining({
        capabilities: expect.objectContaining({ experimentalApi: runtimeSource === 'managed-provider' && method === 'thread/start' }),
      }), expect.any(Number));
      expect(rpcCall).toHaveBeenCalledWith(method, expect.objectContaining({
        sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'user',
      }), expect.any(Number));

      await runtime.setPermissionMode(proc, 'full-auto');
      if (runtimeSource === 'system-cli') {
        expect(proc.confirmedCliConfig).toMatchObject({ permissionMode: 'auto-edit' });
      }
      await runtime.sendMessage(proc, 'test', undefined, { clientUserMessageId: 'message-id' });
      expect(rpcCall).toHaveBeenCalledWith('turn/start', expect.objectContaining({
        sandboxPolicy: expect.objectContaining({ type: 'workspaceWrite', networkAccess: false }),
        approvalPolicy: 'on-request', approvalsReviewer: 'auto_review',
      }), null);
      if (runtimeSource === 'system-cli') {
        expect(proc.confirmedCliConfig).toMatchObject({ permissionMode: 'auto-edit', reasoningEffort: undefined });
      }
      await runtime.stopSession(proc);
    });
  });

  it('rejects a reported system Codex sandbox that differs from the requested permission', async () => {
    const dispatch = rpcCall.getMockImplementation()!;
    rpcCall.mockImplementation(async (method, ...args) => {
      const response = await dispatch(method, ...args);
      return method === 'thread/start'
        ? { ...(response as object), sandbox: { type: 'readOnly', networkAccess: false } }
        : response;
    });
    await expect(runtime.startSession({
      sessionId: 'system-native-permission', workspacePath: fixture.home, scenario: { type: 'desktop' },
      runtimeSource: 'system-cli', permissionMode: 'auto-edit',
    }, () => {})).rejects.toThrow(/did not apply permissionMode 'auto-edit'/);
  });

  it('starts independent bootstrap RPCs together and admits the thread after required configuration', async () => {
    await mkdir(join(fixture.home, '.claude', 'skills'), { recursive: true });
    const roots = Promise.withResolvers<void>();
    const config = Promise.withResolvers<void>();
    const call = rpcCall.getMockImplementation()!;
    rpcCall.mockImplementation(async (method, ...rest) => {
      if (method === 'skills/extraRoots/set') await roots.promise;
      if (method === 'config/read') await config.promise;
      if (method === 'model/list') throw new Error('fixture catalog unavailable');
      return call(method, ...rest);
    });
    const starting = runtime.startSession({
      sessionId: 'bootstrap', workspacePath: fixture.home, scenario: { type: 'desktop' }, runtimeSource: 'managed-provider',
    }, () => {});
    const methods = () => rpcCall.mock.calls.map(([method]) => method);
    try {
      await vi.waitFor(() => expect(methods()).toEqual(expect.arrayContaining(['skills/extraRoots/set', 'config/read', 'model/list'])));
      expect(methods()).not.toContain('skills/list');
      roots.resolve();
      await vi.waitFor(() => expect(methods()).toContain('skills/list'));
      expect(methods()).not.toContain('thread/start');
      config.resolve();
      const handle = await starting;
      expect(methods()).toContain('thread/start');
      await runtime.stopSession(handle);
    } finally { roots.resolve(); config.resolve(); }
  });

  it.each(['managed-provider', 'system-cli'] as const)(
    'revalidates Playwright after %s startup admission or native inventory before spawning', async runtimeSource => {
      const config = join(fixture.home, '.myagents', 'config.json');
      await mkdir(join(fixture.home, '.myagents'), { recursive: true });
      await writeFile(config, JSON.stringify({ mcpEnabledServers: ['playwright', 'fixture'] }));
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const lease = { requestId:'fixture', executableIdentity:'fixture', runtimeGeneration:1, configGeneration:1, leaseEpoch:1 };
      const admission = await import('../utils/mcp-startup-admission-client');
      const settle = vi.spyOn(admission, 'settleMcpStartupLease').mockResolvedValue(true);
      if (runtimeSource === 'managed-provider') {
        vi.spyOn(admission, 'startMcpStartupDemand').mockImplementation(({priority}) => {
          if (priority === 'browser') return { ...lease, cancel:vi.fn(), ready:Promise.resolve(lease) };
          reached.resolve();
          return { requestId:'ordinary', executableIdentity:'ordinary', cancel:vi.fn(), ready:release.promise.then(() => null) };
        });
      } else {
        fixture.spawn.mockImplementationOnce(() => {
          reached.resolve();
          return { stdout: new Response('[]').body, exited: release.promise.then(() => 0), kill: vi.fn() };
        });
      }
      const ordinary = { id: 'fixture', name: 'Fixture', type: 'stdio' as const, command: 'node', isBuiltin: false };
      const starting = runtime.startSession({
        sessionId: 'browser-revocation', workspacePath: fixture.home, scenario: { type: 'desktop' }, runtimeSource,
        mcpServers: [ordinary, { id:'playwright', name:'Playwright', type:'stdio', isBuiltin:true,
          command:'npx', args:[PLAYWRIGHT_MCP_PACKAGE_SPEC, '--isolated'] }],
      }, event => { events.push(event); });
      await reached.promise;
      try {
        // A shared inventory may outlive the browser-only discovery deadline.
        if (runtimeSource === 'system-cli') await new Promise(resolve => setTimeout(resolve, 450));
        await writeFile(config, JSON.stringify({ mcpEnabledServers: ['fixture'] }));
      } finally { release.resolve(); }
      const proc = await starting;
      try {
        const launch = fixture.spawn.mock.calls.find(([argv]) => argv.at(-1) === 'app-server')![0].join(' ');
        expect(launch).toContain('mcp_servers.fixture.command');
        expect(launch).not.toContain('mcp_servers.playwright');
        expect(latest()?.servers.map(server => server.id)).toEqual(['fixture']);
        if (runtimeSource === 'managed-provider') {
          expect(settle).toHaveBeenCalledExactlyOnceWith(lease, 'released');
        } else expect(proc.sessionMcpFingerprint).toBe(fingerprintSessionMcp([ordinary]));
      } finally { await runtime.stopSession(proc); }
    },
  );

  it.each([
    ['managed-provider', false, false], ['managed-provider', true, false],
    ['system-cli', false, false], ['system-cli', true, false],
    ['managed-provider', false, true], ['managed-provider', true, true],
    ['system-cli', false, true], ['system-cli', true, true],
  ] as const)(
    'isolates Playwright startup in %s (queued=%s, denied=%s)', async (runtimeSource, queued, denied) => {
      vi.stubEnv('MYAGENTS_SIDECAR_ID', 'mixed-codex');
      onTestFinished(() => { vi.unstubAllEnvs(); });
      await mkdir(join(fixture.home, '.myagents'), { recursive:true });
      await writeFile(join(fixture.home, '.myagents', 'config.json'), JSON.stringify({mcpEnabledServers:['playwright','fixture']}));
      if (runtimeSource === 'system-cli') {
        fixture.spawn.mockImplementationOnce(() => ({ stdout:new Response('[]').body, exited:Promise.resolve(0), kill:vi.fn() }));
      }
      const client = await import('../utils/mcp-startup-admission-client');
      const grant = Promise.withResolvers<void>();
      const files = { requestId:'files', executableIdentity:'files', runtimeGeneration:1, configGeneration:1, leaseEpoch:1 };
      const browser = { ...files, requestId:'browser', executableIdentity:'browser', configGeneration:2 };
      const demands = vi.spyOn(client, 'startMcpStartupDemand').mockImplementation(({priority}) => {
        const lease = priority === 'browser' ? browser : files;
        const result = lease === browser && denied ? null : lease;
        return { ...lease, cancel:vi.fn(), ready:queued && lease === browser ? grant.promise.then(() => result) : Promise.resolve(result) };
      });
      const settle = vi.spyOn(client, 'settleMcpStartupLease').mockResolvedValue(true);
      const proc = await runtime.startSession({
        sessionId:'mixed', workspacePath:fixture.home, scenario:{ type:'desktop' }, runtimeSource,
        initialTurn:{message:'read a file',clientUserMessageId:'initial'},
        mcpServers:[
          { id:'fixture', name:'Files', type:'stdio', isBuiltin:false, command:'node' },
          { id:'playwright', name:'Playwright', type:'stdio', isBuiltin:true,
            command:'npx', args:[PLAYWRIGHT_MCP_PACKAGE_SPEC,'--isolated'] },
        ],
      }, event => { events.push(event); });
      try {
        const waves = demands.mock.calls.map(([d]) => [d.priority,d.executables.length]);
        expect(waves).toContainEqual(['browser',1]);
        if (runtimeSource === 'managed-provider') {
          expect(waves).toContainEqual(['interactive',1]);
          expect(settle).toHaveBeenCalledExactlyOnceWith(files,'ready');
        } else expect(settle).not.toHaveBeenCalled();
        const launch = fixture.spawn.mock.calls.find(([argv]) => argv.at(-1) === 'app-server')![0].join(' ');
        expect(launch).toContain('mcp_servers.fixture.command');
        expect(launch.includes('mcp_servers.playwright.command')).toBe(!queued && !denied);
        if (denied) {
          grant.resolve();
          await vi.waitFor(() => expect(latest()?.servers).toContainEqual(expect.objectContaining({
            id:'playwright', state:'failed', errorCode:'MCP_STARTUP_FAILED',
          })));
          expect(events.some(event => event.kind === 'mcp_runtime_replacement_required' || event.kind === 'mcp_startup_admission_ready')).toBe(false);
        } else if (queued) {
          expect(latest()?.servers).toContainEqual(expect.objectContaining({ id:'playwright',state:'queued' }));
          grant.resolve();
          await vi.waitFor(() => expect(events.filter(event => event.kind === 'mcp_runtime_replacement_required')).toHaveLength(1));
          const { beginNativePlaywrightAdmission } = await import('./playwright-admission');
          const replacement = beginNativePlaywrightAdmission(runtimeSource, 'mixed', [
            { id:'playwright', name:'Playwright', type:'stdio', isBuiltin:true, command:'npx', args:[PLAYWRIGHT_MCP_PACKAGE_SPEC,'--isolated'] },
          ]);
          expect(replacement?.queued).toBe(false);
          expect(demands.mock.calls.filter(([d]) => d.priority === 'browser')).toHaveLength(1);
          replacement?.settle('ready');
          expect(settle).toHaveBeenCalledWith(browser,'ready');
        } else {
          notify('mcpServer/startupStatus/updated', {name:'playwright',status:'failed',threadId:null});
          expect(settle).toHaveBeenCalledWith(browser,'failed');
        }
        expect(rpcCall.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(1);
      } finally { await runtime.stopSession(proc); }
    },
  );

  it.each([{ok:false, code:'sidecar_replaced'}, {ok:true, admitted:true, leaseEpoch:0}])(
    'keeps HTTP available when the Sidecar receives no valid Playwright or file lease (%j)', async response => {
      vi.stubEnv('MYAGENTS_SIDECAR_ID', 'mixed-codex');
      onTestFinished(() => { vi.unstubAllEnvs(); });
      await mkdir(join(fixture.home, '.myagents'), { recursive:true });
      await writeFile(join(fixture.home, '.myagents', 'config.json'), JSON.stringify({mcpEnabledServers:['playwright','files','fixture']}));
      // Keep the actual demand client and exercise its malformed-grant cancellation.
      const management = vi.spyOn(await import('../utils/management-api-client'), 'managementApi')
        .mockImplementation(async path => path.endsWith('/acquire') ? response : {ok:true});
      const proc = await runtime.startSession({
        sessionId:'mixed', workspacePath:fixture.home, scenario:{type:'desktop'}, runtimeSource:'managed-provider',
        initialTurn:{message:'use remote tool', clientUserMessageId:'initial'},
        mcpServers:[
          { id:'fixture', name:'Fixture', type:'http', isBuiltin:false, url:'http://127.0.0.1:1/mcp' },
          { id:'files', name:'Files', type:'stdio', isBuiltin:false, command:'node' },
          { id:'playwright', name:'Playwright', type:'stdio', isBuiltin:true, command:'npx', args:[PLAYWRIGHT_MCP_PACKAGE_SPEC,'--isolated'] },
        ],
      }, event => events.push(event));
      try {
        const launch = fixture.spawn.mock.calls.find(([argv]) => argv.at(-1) === 'app-server')![0].join(' ');
        expect(launch).toContain('mcp_servers.fixture.url');
        for (const id of ['files','playwright']) {
          expect(launch).not.toContain('mcp_servers.' + id + '.command');
          expect(latest()?.servers).toContainEqual(expect.objectContaining({ id, state:'failed', errorCode:'MCP_STARTUP_FAILED' }));
        }
        expect(management.mock.calls.filter(([path]) => path.endsWith('/acquire'))).toHaveLength(2);
        expect(rpcCall.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(1);
        expect(events.some(event => event.kind === 'mcp_runtime_replacement_required' || event.kind === 'mcp_startup_admission_ready')).toBe(false);
      } finally { await runtime.stopSession(proc); }
    },
  );

  it.each(['0.177.3', '0.171.0'])('withdraws a stale browser catalog for a %s handshake', async version => {
    const base = rpcCall.getMockImplementation()!;
    const name = 'myagents-browser';
    await mkdir(join(fixture.home, '.myagents'), { recursive: true });
    await writeFile(join(fixture.home, '.myagents', 'config.json'), JSON.stringify({ mcpEnabledServers: [name] }));
    const snapshot = { browser_snapshot: { name: 'browser_snapshot' } };
    let service: Record<string, unknown> = { tools: snapshot };
    rpcCall.mockImplementation(async (method, params, timeout) => {
      if (method === 'initialize') return { userAgent: 'codex_cli_rs/' + version };
      if (method === 'thread/start') notify('mcpServer/startupStatus/updated', { name, status: 'ready', threadId: null });
      if (method === 'mcpServerStatus/list') return { data: [{ name, authStatus: 'unsupported', ...service }] };
      return base(method, params, timeout);
    });
    const proc = await runtime.startSession({
      sessionId: 'browser-catalog', workspacePath: fixture.home, scenario: { type: 'desktop' },
      runtimeSource: 'managed-provider',
      mcpServers: [{ id: name, type: 'stdio', name, command: '__browser_host__', isBuiltin: true }],
    }, event => { events.push(event); });
    await vi.waitFor(() => expect(latest()?.servers[0]).toMatchObject({ state: 'ready', toolCount: 1 }));
    const calls = rpcCall.mock.calls.filter(([method]) => method === 'mcpServerStatus/list');
    expect(calls.length).toBeGreaterThan(0);
    for (const [, params] of calls) {
      expect(params).toMatchObject({ threadId: 'native-thread' });
      if (version === '0.177.3') expect(params).toMatchObject({ serverName: name });
      else expect(params).not.toHaveProperty('serverName');
    }
    for (const [failure, state] of [
      [{ tools: snapshot, toolsError: 'unavailable' }, 'failed'],
      [{ tools: {} }, 'failed'],
      [{}, 'unreported'],
    ] as const) {
      service = failure;
      notify('mcpServer/startupStatus/updated', { name, status: 'ready', threadId: 'native-thread' });
      await vi.waitFor(() => expect(latest()).toMatchObject({ servers: [{ state, toolCount: 0 }], tools: [] }));
      service = { tools: snapshot };
      notify('mcpServer/startupStatus/updated', { name, status: 'ready', threadId: 'native-thread' });
      await vi.waitFor(() => expect(latest()?.servers[0]).toMatchObject({ state: 'ready', toolCount: 1 }));
    }
    await runtime.stopSession(proc);
  });

  it.each(['managed-provider', 'system-cli'] as const)(
    'keeps cached %s browser catalogs withdrawn until a newer call or connection succeeds', async runtimeSource => {
      const base = rpcCall.getMockImplementation()!;
      const name = 'myagents-browser';
      await mkdir(join(fixture.home, '.myagents'), { recursive: true });
      await writeFile(join(fixture.home, '.myagents', 'config.json'), JSON.stringify({ mcpEnabledServers: [name] }));
      if (runtimeSource === 'system-cli') {
        fixture.spawn.mockReturnValueOnce({ exited: Promise.resolve(0), stdout: new Response('[]').body! });
      }
      const status = (name: string, status: string) => notify('mcpServer/startupStatus/updated', {
        name, status, threadId: 'native-thread',
      });
      rpcCall.mockImplementation(async (method, params, timeout) => {
        if (method === 'initialize') return { userAgent: 'codex_cli_rs/0.177.3' };
        if (method === 'thread/start') status(name, 'ready');
        if (method === 'mcpServerStatus/list') return { data: [
          { name, tools: { browser_snapshot: {} } }, { name: 'fixture', tools: { lookup: {} } },
        ] };
        return base(method, params, timeout);
      });
      const proc = await runtime.startSession({
        sessionId: 'browser-outage', workspacePath: fixture.home, scenario: { type: 'desktop' }, runtimeSource,
        mcpServers: [{ id: name, type: 'stdio', name, command: '__browser_host__', isBuiltin: true }],
      }, event => events.push(event));
      const item = (phase: string, turnId: string, fields = {}) => notify('item/' + phase, {
        threadId: 'native-thread', turnId, item: {
          type: 'mcpToolCall', server: name, id: 'call-1', tool: 'browser_snapshot', ...fields,
        },
      });
      const fail = { status: 'failed', error: { message: 'tool call error: Transport send error: HTTP status 503' } };
      const ok = { status: 'completed', result: { content: [{ type: 'text', text: 'ok' }] } };
      const browser = () => latest()?.servers.find(s => s.id === name);
      try {
        await vi.waitFor(() => expect(browser()).toMatchObject({ state: 'ready', toolCount: 1 }));
        for (const terminal of [
          { status: 'failed', result: { isError: true, content: [{ type: 'text', text: 'locator timed out' }] } },
          { status: 'failed', error: { message: 'user declined tool call' } },
        ]) {
          item('started', 'action');
          item('completed', 'action', terminal);
          expect(browser()).toMatchObject({ state: 'ready', toolCount: 1 });
        }
        item('started', 'late');
        item('started', 'outage');
        item('completed', 'outage', fail);
        expect(browser()).toMatchObject({ state: 'failed', toolCount: 0, errorCode: 'MCP_CONNECTION_FAILED' });
        item('completed', 'late', ok);
        status('fixture', 'ready');
        await vi.waitFor(() => expect(latest()?.tools).toContain('mcp__fixture__lookup'));
        expect(browser()).toMatchObject({ state: 'failed', toolCount: 0 });
        expect(latest()?.tools).not.toContain('mcp__myagents-browser__browser_snapshot');
        item('started', 'fresh');
        item('completed', 'fresh', ok);
        await vi.waitFor(() => expect(browser()).toMatchObject({ state: 'ready', toolCount: 1 }));
        item('completed', 'outage', fail);
        expect(browser()).toMatchObject({ state: 'ready', toolCount: 1 });
        item('started', 'pending');
        status(name, 'starting');
        status(name, 'ready');
        item('completed', 'pending', fail);
        await vi.waitFor(() => expect(browser()).toMatchObject({ state: 'ready', toolCount: 1 }));
      } finally {
        await runtime.stopSession(proc);
      }
    },
  );

  it('invalidates callable catalogs on deliberate stop and rejects late ready events', async () => {
    const process = await start();
    expect(latest()?.tools).toEqual(['mcp__fixture__lookup']);
    await runtime.stopSession(process);
    expect(latest()).toMatchObject({
      servers: [{ id: 'fixture', desired: true, state: 'stopped', toolCount: 0 }], tools: [],
      dispatch: { state: 'released', releaseReason: 'cancelled' },
    });
    expect(latest()?.servers[0]).not.toHaveProperty('errorCode');
    expect(events.filter(event => event.kind === 'runtime_tool_catalog').at(-1)).toMatchObject({ tools: [] });
    const count = events.length;
    notify('mcpServer/startupStatus/updated', { name: 'fixture', status: 'ready', threadId: 'native-thread' });
    expect(events).toHaveLength(count);
    expect(rpcCall.mock.calls.some(([method]) => method === 'turn/start')).toBe(false);
  });

  it.each([0, 1])('classifies an unrequested exit with code %i as runtime failure', async (code) => {
    await start();
    exit(code);
    await Promise.resolve();
    expect(latest()).toMatchObject({
      servers: [{ desired: true, state: 'failed', errorCode: 'MCP_RUNTIME_EXITED', toolCount: 0 }], tools: [],
    });
  });

  it('does not relabel protocol-failure cleanup as an intentional stop', async () => {
    const process = await start();
    await runtime.stopSession(process, 'failure');
    expect(latest()?.servers[0]).toMatchObject({ state: 'failed', errorCode: 'MCP_RUNTIME_EXITED' });
  });
});
