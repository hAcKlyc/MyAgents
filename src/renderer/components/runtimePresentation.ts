import type { RuntimeDetection, RuntimeSource, RuntimeType } from '../../shared/types/runtime';

import antigravityIcon from '@/assets/runtime-icons/antigravity.png';
import myagentsIcon from '@/assets/runtime-icons/myagents.png';
import claudeCodeIcon from '@/assets/runtime-icons/claude-code.png';
import codexIcon from '@/assets/runtime-icons/codex.png';
import dshIcon from '@/assets/runtime-icons/deepseek-harness.png';

export function isDetectedRuntimeReady(detection?: RuntimeDetection): boolean {
  return !!detection?.installed && detection.reason !== 'protocol-mismatch';
}

export function runtimeChoicePatch(choice: RuntimeOption) {
  return choice === 'managed-codex'
    ? { runtime: 'codex' as const, runtimePreference: { family: 'managed-provider' as const, id: 'managed-codex' as const } }
    : { runtime: choice };
}

interface RuntimePresentation {
  name: string;
  icon: string;
  engineIcon?: string;
}

export type RuntimeOption = RuntimeType | 'managed-codex';

export function runtimeOption(runtime: RuntimeType, source?: RuntimeSource | null): RuntimeOption {
  return runtime === 'codex' && source === 'managed-provider' ? 'managed-codex' : runtime;
}

export const RUNTIME_PRESENTATION: Record<RuntimeOption, RuntimePresentation> = {
  builtin: { name: 'MyAgents (Claude Agent SDK)', icon: myagentsIcon, engineIcon: claudeCodeIcon },
  dsh: { name: 'MyAgents (DeepSeek Harness)', icon: myagentsIcon, engineIcon: dshIcon },
  'claude-code': { name: 'Claude Code CLI', icon: claudeCodeIcon },
  antigravity: { name: 'Antigravity CLI', icon: antigravityIcon },
  'managed-codex': { name: 'MyAgents (Codex)', icon: myagentsIcon, engineIcon: codexIcon },
  codex: { name: 'Codex CLI', icon: codexIcon },
};

/** Managed Codex and the user's Codex CLI share a runtime type, but not an owner. */
export function sessionRuntimePresentation(
  runtime: RuntimeType,
  source?: RuntimeSource | null,
): RuntimePresentation {
  return RUNTIME_PRESENTATION[runtimeOption(runtime, source)];
}

export function isDshReadyForLaunch(readiness: string | undefined) {
  return readiness === 'ready' || readiness === 'unverified-dev-runtime';
}
