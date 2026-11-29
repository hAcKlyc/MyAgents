// RuntimeFactory — creates and caches AgentRuntime instances (v0.1.59)

import type { RuntimeSource, RuntimeType } from '../../shared/types/runtime';
import type { AgentRuntime } from './types';
// ─── Runtime registry ───

const runtimes: Partial<Record<RuntimeType, Promise<AgentRuntime>>> = {};

// Runtime types that have actual implementations
const SUPPORTED_AGENT_RUNTIMES = new Set<RuntimeType>(['dsh', 'claude-code', 'codex', 'antigravity']);

/** A title request owns its own adapter. Session callers use the cached instance below. */
export async function createExternalRuntime(type: RuntimeType): Promise<AgentRuntime> {
  switch (type) {
    case 'dsh': return new (await import('../integrated-runtimes/dsh/runtime')).DshRuntime();
    case 'claude-code': return new (await import('./claude-code')).ClaudeCodeRuntime();
    case 'antigravity': return new (await import('./antigravity')).AntigravityRuntime();
    case 'codex': return new (await import('./codex')).CodexRuntime();
    default: throw new Error('builtin runtime uses the SessionEngine SDK adapter');
  }
}

/**
 * Check if a runtime type has an actual implementation (not just type definition)
 */
export function isRuntimeSupported(type: RuntimeType): boolean {
  return type === 'builtin' || SUPPORTED_AGENT_RUNTIMES.has(type);
}

/**
 * Get a runtime instance by type.
 * 'builtin' is not handled here — it uses the existing agent-session.ts path.
 */
export function getExternalRuntime(type: RuntimeType): Promise<AgentRuntime> {
  return runtimes[type] ??= createExternalRuntime(type);
}

/**
 * External CLI classification (Claude Code / Codex), excluding Integrated DSH.
 * This does not imply SDK ownership: builtin-only operations must check
 * `type === 'builtin'` explicitly.
 */
export function isExternalRuntime(type: RuntimeType | undefined): boolean {
  return type === 'claude-code' || type === 'codex' || type === 'antigravity';
}

export function isDshRuntime(type: RuntimeType | undefined): type is 'dsh' {
  return type === 'dsh';
}

/**
 * Get the current runtime type from environment or default to 'builtin'
 */
export function getCurrentRuntimeType(): RuntimeType {
  const env = process.env.MYAGENTS_RUNTIME;
  if (env === 'dsh' || env === 'claude-code' || env === 'codex' || env === 'antigravity') return env;
  return 'builtin';
}

/**
 * Get the current runtime source from environment.
 *
 * Missing source on existing external runtime sessions is intentionally
 * interpreted as system-cli for backward compatibility.
 */
export function getCurrentRuntimeSource(): RuntimeSource | undefined {
  if (getCurrentRuntimeType() === 'dsh') return 'integrated';
  if (!isExternalRuntime(getCurrentRuntimeType())) return undefined;
  return getCurrentRuntimeType() === 'codex' && process.env.MYAGENTS_RUNTIME_SOURCE === 'managed-provider'
    ? 'managed-provider'
    : 'system-cli';
}
