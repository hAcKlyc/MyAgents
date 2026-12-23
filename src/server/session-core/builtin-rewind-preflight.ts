import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { createGuardedSdkQuery } from '../utils/sdk-child-launch-guard';

/**
 * Only the native CLI can select the durable head. An empty, non-persisting
 * fork validates the exact anchor without starting a turn or moving that head.
 * Drain through EOF: an initialization receipt alone is not a success result.
 */
export async function canResumeBuiltinBoundary(
  executable: string, cwd: string, resume: string, resumeSessionAt: string,
): Promise<boolean> {
  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), 10_000);
  let probe: ReturnType<typeof query> | undefined;
  try {
    probe = await createGuardedSdkQuery(executable, () => query({
      prompt: (async function* (): AsyncGenerator<SDKUserMessage> { /* EOF */ })(),
      options: {
        cwd, pathToClaudeCodeExecutable: executable, abortController,
        resume, resumeSessionAt, forkSession: true, persistSession: false,
        settingSources: [], settings: { disableAllHooks: true }, tools: [], strictMcpConfig: true,
        extraArgs: { bare: null },
        env: { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
      },
    }));
    const initialized = probe.initializationResult();
    // Observe both rejection channels even if the child exits before init.
    const [, valid] = await Promise.all([initialized, drainProbe(probe)]);
    return valid && !abortController.signal.aborted;
  } catch {
    // Spawn failure, missing history and timeout must all leave the source intact.
    return false;
  } finally {
    clearTimeout(timeout);
    probe?.close();
  }
}

async function drainProbe(probe: ReturnType<typeof query>): Promise<boolean> {
  for await (const event of probe) {
    if (event.type === 'result' && event.is_error) return false;
  }
  return true;
}
