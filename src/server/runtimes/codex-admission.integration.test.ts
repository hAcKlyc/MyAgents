import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexRuntime, JsonRpcClient } from './codex';
import type { RuntimeProcess, UnifiedEvent } from './types';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as subprocess from '../utils/subprocess';
import * as codexCommands from './codex-command-context';
import type { Subprocess } from '../utils/subprocess';

it('reports an unavailable installation separately from a successful empty model directory', async () => {
  const context = vi.spyOn(codexCommands, 'resolveCodexCommandContext')
    .mockRejectedValue(new Error('private CLI diagnostic'));
  try {
    await expect(new CodexRuntime().queryModels()).rejects.toThrow('Codex installation unavailable for system-cli');
  } finally {
    context.mockRestore();
  }
});

it('launches disposable Codex discovery from the current Rust executable and search path', async () => {
  const executable = join(tmpdir(), 'fresh-cli', process.platform === 'win32' ? 'codex.exe' : 'codex');
  const searchPath = join(tmpdir(), 'fresh-cli');
  const originalPath = process.env.PATH;
  const launch = subprocess.spawn;
  let model = 'old';
  const server = String.raw`
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line);
      if (id == null) return;
      const result = method === 'initialize' ? { userAgent: 'MyAgents/0.177.3' }
        : method === 'config/read' ? { config: { model: process.argv[1] } }
        : { data: [
          { id: process.argv[1], serviceTiers: [{id: 'priority', name: 'Fast'}] },
          { id: 'provider-default', isDefault: true, serviceTiers: [] },
        ] };
      process.stdout.write(JSON.stringify({ id, result }) + String.fromCharCode(10));
    });
  `;
  const spawn = vi.spyOn(subprocess, 'spawn').mockImplementation((_args, options) =>
    launch([process.execPath, '-e', server, model], options));
  try {
    const runtime = new CodexRuntime();
    const query = (revision: string) => runtime.queryModels({ catalogTarget: { executable, searchPath, revision } });
    expect((await query('previous')).find(item => item.isDefault)?.value).toBe('old');
    model = 'fresh';
    const fresh = await query('fresh');
    expect(fresh.filter(item => item.isDefault)).toMatchObject([{ value: 'fresh', serviceTiers: [{ id: 'priority' }] }]);
    await expect(query('fresh')).resolves.toEqual(fresh);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn).toHaveBeenCalledWith(expect.arrayContaining([executable, 'app-server']), expect.objectContaining({
      env: expect.objectContaining({ [process.platform === 'win32' ? 'Path' : 'PATH']: searchPath }),
    }));
    expect(process.env.PATH).toBe(originalPath);
  } finally {
    spawn.mockRestore();
  }
});

describe('Codex input acknowledgement lifecycle', () => {
  let output: ReadableStreamDefaultController<Uint8Array>;
  let rpc: JsonRpcClient;
  let reading: Promise<void>;
  let write: ReturnType<typeof vi.fn>;
  let requests: Array<{ id: number; method: string }>;
  const encoder = new TextEncoder();
  const reply = (result: unknown) => output.enqueue(encoder.encode(
    JSON.stringify({ id: requests.at(-1)!.id, result }) + '\n',
  ));

  beforeEach(() => {
    vi.useFakeTimers();
    requests = [];
    write = vi.fn(async (bytes: Uint8Array) => {
      requests.push(JSON.parse(new TextDecoder().decode(bytes)));
    });
    rpc = new JsonRpcClient({
      stdin: { write },
      stdout: new ReadableStream({ start(controller) { output = controller; } }),
    } as unknown as Subprocess);
    reading = rpc.startReading();
  });

  afterEach(async () => {
    rpc.destroy();
    try { output.close(); } catch { /* test already closed stdout */ }
    await reading;
    vi.useRealTimers();
  });

  it.each(['managed-provider', 'system-cli'] as const)(
    'keeps root and steer input waiting for their actual response (%s)',
    async runtimeSource => {
      const events: UnifiedEvent[] = [];
      const process = {
        rpc, exited: false, runtimeSource, threadId: 'thread', workspacePath: '/fixture',
        model: 'fixture', models: [], reasoningEffort: 'low', sandbox: 'read-only', approvalPolicy: 'never',
        rootEventHandler: (event: UnifiedEvent) => events.push(event),
        activeSteerTurnId: '', activeRootTurnAdmission: null,
      } as unknown as RuntimeProcess;
      const runtime = new CodexRuntime();
      let state = 'pending';
      const root = runtime.sendMessage(process, 'fixture', undefined, { clientUserMessageId: 'user' });
      void root.then(() => { state = 'resolved'; }, () => { state = 'rejected'; });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(state).toBe('pending');
      expect(requests).toHaveLength(1);
      reply({ turn: { id: 'turn' } });
      await root;
      expect(events).toContainEqual({ kind: 'root_turn_admitted', runtimeTurnId: 'turn', clientUserMessageId: 'user' });

      state = 'pending';
      const steer = runtime.steerMessage(process, 'follow-up', undefined, { clientUserMessageId: 'follow-up' });
      void steer.then(() => { state = 'resolved'; }, () => { state = 'rejected'; });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(state).toBe('pending');
      expect(requests.map(request => request.method)).toEqual(['turn/start', 'turn/steer']);
      reply({ turnId: 'turn' });
      await steer;
    },
  );

  it('reports a real write error without waiting for an RPC deadline', async () => {
    write.mockRejectedValueOnce(new Error('fixture broken pipe'));
    const result = rpc.call('turn/start', {}, null);
    const assertion = expect(result).rejects.toThrow('fixture broken pipe');
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
  });

  it('keeps the deadline for bounded control requests', async () => {
    const result = rpc.call('model/list', {}, 100);
    const assertion = expect(result).rejects.toThrow('timed out after 100ms');
    await vi.advanceTimersByTimeAsync(101);
    await assertion;
  });

  it.each(['exit', 'stop'] as const)('releases unbounded requests on %s and ignores late responses', async reason => {
    const result = rpc.call('turn/start', {}, null);
    const assertion = expect(result).rejects.toThrow(reason === 'exit' ? 'process exited' : 'Client destroyed');
    if (reason === 'exit') output.close();
    else {
      rpc.destroy();
      reply({ turn: { id: 'too-late' } });
    }
    await assertion;
  });
});

it('retires a cancelled discovery process tree while an independent live RPC remains usable', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'codex-model-cancel-'));
  const marker = join(directory, 'descendant.pid');
  const launch = subprocess.spawn;
  // A system CLI shim can exit on TERM while its worker holds the inherited
  // pipe open and ignores TERM. The temporary query owns the whole group.
  const worker = `
    process.on('SIGTERM', () => {});
    require('node:fs').writeFileSync(process.argv[1], String(process.pid));
    setInterval(() => {}, 1000);
  `;
  const shim = String.raw`
    const { spawn } = require('node:child_process');
    const lines = require('node:readline').createInterface({ input: process.stdin });
    lines.on('line', line => {
      const { method, id } = JSON.parse(line);
      if (method === 'initialize') process.stdout.write(JSON.stringify({id,result:{}})+'\n');
      if (method === 'model/list') {
        spawn(process.execPath, ['-e', process.argv[2], process.argv[1]], {stdio:['ignore','inherit','inherit']});
      }
    });
  `;
  const liveServer = String.raw`
    let requests = 0;
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id } = JSON.parse(line);
      if (++requests > 1) process.stdout.write(JSON.stringify({id, result:{data:[{id:'live'}]}})+'\n');
    });
  `;
  const live = launch([process.execPath, '-e', liveServer]);
  const rpc = new JsonRpcClient(live);
  const reading = rpc.startReading();
  const processHandle = { rpc, exited: false, models: [] } as unknown as RuntimeProcess;
  const context = vi.spyOn(codexCommands, 'resolveCodexCommandContext').mockResolvedValue({
    source: 'system-cli', commandPath: join(directory, 'codex'), env: {},
  });
  let temporary: Subprocess | undefined;
  const spawning = vi.spyOn(subprocess, 'spawn').mockImplementation((_argv, options) => {
    temporary = launch([process.execPath, '-e', shim, marker, worker], options);
    return temporary;
  });
  let descendant = 0;
  try {
    const runtime = new CodexRuntime();
    const abort = new AbortController();
    const temporaryQuery = runtime.queryModels({ signal: abort.signal });
    const liveQuery = runtime.queryModels({ signal: abort.signal, process: processHandle });
    const stopped = Promise.all([temporaryQuery, liveQuery].map(query =>
      expect(query).rejects.toMatchObject({ name: 'AbortError' })));
    await vi.waitFor(() => { descendant = Number(readFileSync(marker, 'utf8')); }, { timeout: 5_000 });
    abort.abort();
    await stopped;
    expect(temporary?.pid).toBeGreaterThan(0);
    await vi.waitFor(() => expect(() => process.kill(descendant, 0)).toThrow());
    expect(() => process.kill(temporary!.pid, 0)).toThrow();
    await expect(runtime.queryModels({ process: processHandle })).resolves.toMatchObject([{ value: 'live' }]);
    expect(spawning).toHaveBeenCalledTimes(1);
  } finally {
    // The fixture must clean up even if a future regression strands a child.
    if (descendant) try { process.kill(descendant, 'SIGKILL'); } catch { /* exited */ }
    temporary?.kill('SIGKILL');
    rpc.destroy();
    live.kill();
    await Promise.all([live.exited, reading]);
    spawning.mockRestore();
    context.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
}, 12_000);
