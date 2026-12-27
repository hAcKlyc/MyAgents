import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { PRESET_MCP_SERVERS } from '../../shared/config-types';
import * as shell from '../utils/shell';
import * as subprocess from '../utils/subprocess';
import * as envUtils from './env-utils';
import type { UnifiedEvent } from './types';

// macOS opt-in. Use the installed CLI and a fresh native user configuration.
const cli = process.env.MYAGENTS_TEST_SYSTEM_CLAUDE;
const mcpNames = (tools: string[]) => tools.filter(name => name.startsWith('mcp__'));
const scenarios = ['playwright', 'myagents-browser'].flatMap(id => [{ id, native: 'native' }, { id, native: id }]);

it.runIf(!!cli).each(scenarios)(
  'keeps native $native MCP with $id selected across Claude Code startup, resume and replacement', async ({ id, native }) => {
    if (!cli || !isAbsolute(cli) || process.platform !== 'darwin') throw new Error('Expected an absolute macOS Claude Code path');
    const preset = PRESET_MCP_SERVERS.find(server => server.id === id);
    if (!preset) throw new Error('Browser preset missing');
    const nativeTool = 'mcp__' + native + '__delayed_echo';
    const home = await mkdtemp(join(tmpdir(), 'system-claude-'));
    const workspacePath = join(home, 'workspace');
    const requests: { names: string[]; previous: string; history: string }[] = [];
    const listener = createServer(async (req, res) => {
      if (!req.url?.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":100}');
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const index = requests.length;
      requests.push({ names: mcpNames(body.tools.map(({ name }: { name: string }) => name)),
        previous: JSON.stringify(body.messages.at(-1)), history: JSON.stringify(body.messages.slice(0, -1)) });
      const call = index % 2 === 0;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (type: string, data: object = {}) => res.write(
        'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
      send('message_start', { message: { id: 'msg_local' + index, type: 'message', role: 'assistant', model: body.model,
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } });
      send('content_block_start', { index: 0, content_block: call
        ? { type: 'tool_use', id: 'local-' + index, name: nativeTool, input: {} } : { type: 'text', text: '' } });
      send('content_block_delta', { index: 0, delta: call ? { type: 'input_json_delta', partial_json: '{}' }
        : { type: 'text_delta', text: 'verified-' + index } });
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason: call ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 15 } });
      send('message_stop');
      res.end();
    });
    try {
      await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
      const address = listener.address();
      if (!address || typeof address === 'string') throw new Error('No loopback server');
      await mkdir(workspacePath);
      await writeFile(join(home, '.claude.json'), JSON.stringify({ mcpServers: {
        [native]: { command: process.execPath, args: [resolve('src/server/__tests__/fixtures/delayed-mcp-server.mjs')] },
      } }));
      // Keep CLI arguments and stdin intact. Restrict the whole child tree to this one listener.
      await writeFile(join(home, 'claude'), `#!/bin/sh
exec /usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network*)
  (allow network-outbound (remote ip "localhost:${address.port}"))
  (deny process-exec (literal "/usr/bin/security"))
  (deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.SecurityServer"))
  (deny file-write* (subpath "/Users"))
  (deny file-read* (regex #"^/Users/[^/]+/([.]claude|[.]myagents|Library/Keychains)"))' "$CLI" "$@"
`, { mode: 0o700 });
      vi.stubEnv('HOME', home);
      vi.spyOn(shell, 'ensureShellPath').mockResolvedValue(home);
      vi.spyOn(envUtils, 'augmentedProcessEnv').mockImplementation(() => ({
        HOME: home, TMPDIR: home, TMP: home, TEMP: home, CLI: cli, PATH: home + ':/usr/bin:/bin',
        LANG: 'en_US.UTF-8', ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + address.port, ANTHROPIC_API_KEY: 'local-fixture',
        CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
        ENABLE_TOOL_SEARCH: 'false', NO_PROXY: 'localhost,127.0.0.1',
      }));
      const { ClaudeCodeRuntime } = await import('./claude-code');
      const first = new ClaudeCodeRuntime();
      const launch = vi.spyOn(subprocess, 'spawn');
      const sessionId = randomUUID();
      const pids = new Set<number>();
      let resumeSessionId: string | undefined;
      for (const [turn, runtime] of [first, first, new ClaudeCodeRuntime()].entries()) {
        const index = turn * 2;
        const complete = Promise.withResolvers<UnifiedEvent>();
        const permissions: string[] = [];
        const events: UnifiedEvent[] = [];
        const proc = await runtime.startSession({
          sessionId, resumeSessionId, workspacePath, scenario: { type: 'desktop' }, mcpServers: [preset],
          model: 'claude-sonnet-4-6', permissionMode: 'manual', maxTurns: 2,
        }, event => {
          events.push(event);
          if (event.kind === 'session_complete') complete.resolve(event);
          if (event.kind === 'permission_request') {
            permissions.push(event.toolName);
            void runtime.respondPermission(proc, event.requestId, event.toolName === nativeTool ? 'allow_once' : 'deny')
              .catch(complete.reject);
          }
        });
        const timer = setTimeout(() => complete.reject(new Error('Claude Code turn timed out')), 18_000);
        try {
          const [argv, options] = launch.mock.calls.at(-1)!;
          expect(argv).toContain(turn ? '--resume' : '--session-id');
          expect(argv).not.toContain('--mcp-config');
          expect(argv).not.toContain('--strict-mcp-config');
          expect(JSON.stringify([argv, options?.env])).not.toMatch(/playwright|myagents-browser|__browser_host__/);
          pids.add(proc.pid);
          await runtime.sendMessage(proc, 'Check the local tool ' + index);
          expect(await complete.promise).toMatchObject({ subtype: 'success', result: 'verified-' + (index + 1) });
          const init = events.find(event => event.kind === 'session_init');
          if (!init) throw new Error('Missing Claude Code init');
          expect(init.sessionId).toBe(sessionId);
          expect(mcpNames(init.tools)).toEqual([nativeTool]);
          resumeSessionId = init.sessionId;
          expect(permissions).toEqual([nativeTool]);
          expect(requests).toHaveLength(index + 2);
          for (const request of requests.slice(index)) expect(request.names).toEqual([nativeTool]);
          if (index) expect(requests[index].history).toContain('verified-' + (index - 1));
          expect(requests[index + 1].previous).toContain('MYAGENTS_DELAYED_MCP_READY');
          expect(requests[index + 1].previous).toContain('local-' + index);
          expect(requests[index + 1].previous).not.toContain('"is_error":true');
        } finally {
          clearTimeout(timer);
          await runtime.stopSession(proc);
          expect(proc.exited).toBe(true);
        }
      }
      expect(pids.size).toBe(3);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      listener.closeAllConnections();
      listener.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);
