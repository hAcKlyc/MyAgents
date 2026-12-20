import { expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('./utils/fs-utils', () => ({ ensureDirSync: vi.fn() }));
vi.mock('./utils/sdk-child-launch-guard', () => ({ createGuardedSdkQuery: (_path: string, create: () => unknown) => create() }));
vi.mock('./agent-session', () => ({ resolveClaudeCodeCli: () => 'unused-sdk', getSidecarPort: () => 0,
  buildClaudeSessionEnv: () => ({}), startOneShotBridge: () => null }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: mocks.query,
  createSdkMcpServer: (config: unknown) => config,
  tool: (_name: string, _description: string, _schema: unknown, handler: () => unknown) => ({ handler }),
}));
import { generateTitle } from './title-generator';

it('preserves title instructions and tool isolation', async () => {
  mocks.query.mockReturnValue({ close: vi.fn(), async *[Symbol.asyncIterator]() {
    yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Example title' }] } };
    yield { type: 'result', subtype: 'success' };
  } });
  expect(await generateTitle([{ user: 'Plan the trip', assistant: 'Here is a plan.' }], 'approved-model')).toBe('Example title');
  const options = mocks.query.mock.calls[0][0].options;
  expect(options.systemPrompt).toEqual(expect.stringContaining('title'));
  expect(options.tools).toEqual([]);
  expect(options.mcpServers).toEqual({});
  expect(options.strictMcpConfig).toBe(true);
});
