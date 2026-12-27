import { describe, expect, it, vi } from 'vitest';
import * as subprocess from '../utils/subprocess';
import * as shell from '../utils/shell';
import * as envUtils from './env-utils';
import { PRESET_MCP_SERVERS } from '../../shared/config-types';

import type { UnifiedEvent } from './types';
import { ClaudeCodeRuntime, ClaudeCodeStreamParser } from './claude-code';

vi.mock('fs', async original => ({ ...await original<typeof import('node:fs')>(), readdirSync: () => [] }));

it.each([false, true])('keeps the system Claude Code CLI on native MCP settings (resume=%s)', async resume => {
  const runtime = new ClaudeCodeRuntime();
  const stop = new Error('stop at process boundary');
  const launch = vi.spyOn(subprocess, 'spawn').mockImplementation(() => { throw stop; });
  vi.spyOn(shell, 'ensureShellPath').mockResolvedValue('');
  vi.spyOn(envUtils, 'augmentedProcessEnv').mockReturnValue({});
  vi.spyOn(envUtils, 'resolveCommand').mockReturnValue('fixture-claude');
  try {
    const mcpServers = PRESET_MCP_SERVERS.filter(server => ['playwright', 'myagents-browser'].includes(server.id));
    expect(mcpServers).toHaveLength(2);
    for (const server of mcpServers) {
      await expect(runtime.startSession({
        sessionId: 'product-fixture', workspacePath: '/fixture', scenario: { type: 'desktop' },
        ...(resume ? { resumeSessionId: 'native-fixture' } : {}),
        mcpServers: [server],
      }, () => {})).rejects.toBe(stop);
      const [argv, options] = launch.mock.calls.at(-1)!;
      expect(argv).toContain(resume ? '--resume' : '--session-id');
      expect(argv).not.toContain('--mcp-config');
      expect(argv).not.toContain('--strict-mcp-config');
      expect(JSON.stringify([argv, options?.env])).not.toContain(server.id);
    }
  } finally {
    vi.restoreAllMocks();
  }
});

it('writes a trusted reminder before the final Claude command block without parsing user XML', async () => {
  const runtime = new ClaudeCodeRuntime();
  const writeLine = vi.fn(async (_line: string) => undefined);
  const proc = {writeLine, pid: 1, exited: false, kill: vi.fn(), waitForExit: async () => 0};
  const commandReminder = '<system-reminder>channel</system-reminder>';
  const text = '/init\tkeep the summary';
  await runtime.sendMessage(proc, text, [], {commandReminder});
  await runtime.sendMessage(proc, commandReminder + '\n' + text);
  expect(writeLine.mock.calls.map(([line]) => JSON.parse(line).message.content)).toEqual([
    [{type: 'text', text: commandReminder}, {type: 'text', text}],
    commandReminder + '\n' + text,
  ]);
});

describe('Claude Code NDJSON log ownership', () => {
  it('honors is_error even when the CLI emits a successful result subtype', () => {
    const runtime = new ClaudeCodeStreamParser();
    expect(runtime.parseLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Login required' })))
      .toMatchObject({ kind: 'session_complete', subtype: 'error', result: 'Login required' });
    expect(runtime.parseLine(JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true })))
      .toMatchObject({ kind: 'session_complete', subtype: 'error_max_turns' });
  });

  it('preserves local retraction and child supersedes before replacement content', () => {
    const runtime = new ClaudeCodeStreamParser();
    const parse = (frame: unknown) => runtime.parseLine(JSON.stringify(frame));
    expect(parse({ type: 'system', subtype: 'model_refusal_fallback', scope: 'local', retracted_message_uuids: ['refused'] }))
      .toEqual({ kind: 'native_retraction', scope: 'local', messageIds: ['refused'] });
    const replacement = parse({ type: 'assistant', uuid: 'replacement', parent_tool_use_id: 'parent', supersedes: ['refused'],
      message: { id: 'model', content: [{ type: 'text', text: 'answer' }] },
    });
    expect(replacement).toMatchObject([
      { kind: 'native_retraction', messageIds: ['refused'], scope: 'local', parentToolUseId: 'parent' },
      { kind: 'message_replay', message: { id: 'replacement' }, nativeSource: { parentToolUseId: 'parent' } },
    ]);
  });

  it('preserves can_use_tool child authority independently of tool IDs', () => {
    const runtime = new ClaudeCodeStreamParser();
    for (const agent_id of [undefined, 'background-child']) {
      expect(runtime.parseLine(JSON.stringify({ type: 'control_request', request_id: 'permission',
        request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'call', input: {}, agent_id },
      }))).toMatchObject({ kind: 'permission_request', affectsRootActivity: !agent_id });
    }
  });

  it('retains model-message/block provenance and isolates child stream indexes', () => {
    const runtime = new ClaudeCodeStreamParser();
    const parse = (frame: unknown) => runtime.parseLine(JSON.stringify(frame));
    const stream = (event: unknown, parent_tool_use_id?: string) => parse({ type: 'stream_event', parent_tool_use_id, event });
    stream({ type: 'message_start', message: { id: 'main-message' } });
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'main-tool', name: 'Read' } });
    stream({ type: 'message_start', message: { id: 'child-message' } }, 'parent');
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'child-tool', name: 'Read' } }, 'parent');
    expect(stream({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } })).toMatchObject({ kind: 'tool_input_delta', toolUseId: 'main-tool', nativeSource: { messageId: 'main-message', blockIndex: 0 } });
    expect(stream({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } }, 'parent')).toMatchObject({ kind: 'tool_input_delta', toolUseId: 'child-tool', nativeSource: { messageId: 'child-message', parentToolUseId: 'parent', blockIndex: 0 } });
    expect(parse({ type: 'assistant', uuid: 'delivery', parent_tool_use_id: 'parent', message: { id: 'child-message', content: [{ type: 'text', text: 'full' }] } })).toMatchObject({ kind: 'message_replay', message: { id: 'delivery' }, nativeSource: { messageId: 'child-message', parentToolUseId: 'parent' } });
  });

  it('keeps parallel main and title stdout block indexes on their own processes', async () => {
    const runtime = new ClaudeCodeRuntime() as unknown as {
      readEvents(stream: ReadableStream<Uint8Array>, receive: (event: UnifiedEvent) => void, handle: { exited: boolean }): Promise<void>;
    };
    const stream = () => {
      const pipe = new TransformStream<Uint8Array, Uint8Array>();
      const input = pipe.writable.getWriter();
      const events: UnifiedEvent[] = [];
      const done = runtime.readEvents(pipe.readable, event => events.push(event), { exited: false });
      const write = (event: unknown) => input.write(new TextEncoder().encode(JSON.stringify({ type: 'stream_event', event }) + '\n'));
      return { input, events, done, write };
    };
    const main = stream(), title = stream();
    await main.write({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'main', name: 'Read' } });
    await title.write({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'title', name: 'Read' } });
    const delta = { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } };
    await Promise.all([main.write(delta), title.write(delta)]);
    await Promise.all([main.input.close(), title.input.close()]);
    await Promise.all([main.done, title.done]);
    expect(main.events).toContainEqual(expect.objectContaining({ kind: 'tool_input_delta', toolUseId: 'main' }));
    expect(title.events).toContainEqual(expect.objectContaining({ kind: 'tool_input_delta', toolUseId: 'title' }));
  });

  it('delivers all delta kinds without first-N or every-N payload logging', async () => {
    const frames = [
      JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'thinking' },
        },
      }),
      JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'thinking_delta', thinking: 'secret-thinking-delta' },
        },
      }),
      JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 2,
          content_block: { type: 'tool_use', id: 'tool-1', name: 'Read' },
        },
      }),
      JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 2,
          delta: { type: 'input_json_delta', partial_json: 'secret-tool-delta' },
        },
      }),
      JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'secret-text-delta' },
        },
      }),
      ...Array.from({ length: 44 }, (_, index) => JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: `filler-${index}` },
        },
      })),
      JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'secret-every-50-delta' },
        },
      }),
      JSON.stringify({ type: 'result', subtype: 'success', result: 'composed final answer' }),
    ];
    expect(frames).toHaveLength(51);
    const rawLines = frames.join('\n') + '\n';
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(rawLines));
        controller.close();
      },
    });
    const events: UnifiedEvent[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const runtime = new ClaudeCodeRuntime();

    try {
      await (runtime as unknown as {
        readEvents: (
          stream: ReadableStream<Uint8Array>,
          onEvent: (event: UnifiedEvent) => void,
          handle: { exited: boolean },
        ) => Promise<void>;
      }).readEvents(stdout, event => events.push(event), { exited: false });

      expect(events).toContainEqual({ kind: 'thinking_delta', text: 'secret-thinking-delta', index: 1 });
      expect(events).toContainEqual({ kind: 'tool_input_delta', toolUseId: 'tool-1', delta: 'secret-tool-delta' });
      expect(events).toContainEqual({ kind: 'text_delta', text: 'secret-text-delta' });
      expect(events).toContainEqual({ kind: 'text_delta', text: 'secret-every-50-delta' });
      const messages = log.mock.calls.map(args => args.join(' '));
      expect(messages.some(message => message.includes('secret-thinking-delta'))).toBe(false);
      expect(messages.some(message => message.includes('secret-tool-delta'))).toBe(false);
      expect(messages.some(message => message.includes('secret-text-delta'))).toBe(false);
      expect(messages.some(message => message.includes('secret-every-50-delta'))).toBe(false);
      expect(messages.some(message => message.includes('composed final answer'))).toBe(false);
      expect(messages.some(message => message.includes('session_complete subtype=success result=21chars'))).toBe(true);
    } finally {
      log.mockRestore();
    }
  });
});
