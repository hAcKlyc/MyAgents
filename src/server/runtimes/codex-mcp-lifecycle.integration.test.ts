import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { Subprocess } from '../utils/subprocess';
import type { UnifiedEvent } from './types';

const fixture = vi.hoisted(() => ({ home: '', spawn: vi.fn() }));
vi.mock('os', async original => ({ ...await original<typeof import('os')>(), homedir: () => fixture.home }));
vi.mock('../utils/subprocess', async original => ({ ...await original<typeof import('../utils/subprocess')>(), spawn: (...args: unknown[]) => fixture.spawn(...args) }));
vi.mock('./codex-command-context', () => ({ resolveCodexCommandContext: async () => ({ commandPath: '/fixture/codex', env: {}, version: '0.162.1' }) }));

describe('Codex process MCP lifecycle', () => {
  let exit: (code: number) => void;
  let notify: (method: string, params: unknown) => void;
  let runtime: import('./codex').CodexRuntime;
  let rpcCall: MockInstance<import('./codex').JsonRpcClient['call']>;
  let events: UnifiedEvent[];

  beforeEach(async () => {
    vi.resetModules();
    fixture.home = await mkdtemp(join(tmpdir(), 'codex-mcp-lifecycle-'));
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
