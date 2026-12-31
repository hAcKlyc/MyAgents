import { OFFICIAL_DEEPSEEK_ANTHROPIC_BASE_URL } from './integrated-runtimes/provider-constraints';

// Reasoning effort (推理强度) — shared vocabulary between renderer and sidecar.
//
// Issue #324: expose per-session control over the provider's reasoning-depth
// knob. One UI selector, three wire mappings:
//   - builtin + Anthropic-protocol → Claude Agent SDK effort / applyFlagSettings
//   - builtin + OpenAI-protocol   → OpenAI bridge injects `reasoning_effort`
//     (chat_completions) / `reasoning.effort` (responses)
//   - external runtimes           → Claude Code `--effort`, Codex `turn/start.effort`
//
// 'default' = follow provider/runtime default. Builtin Claude explicitly resets
// to the model default; the OpenAI bridge omits reasoning fields entirely.
//
// Storage convention: session snapshot / agent config persist the LITERAL
// string 'default'. That keeps the `sessionMeta.x ?? agent.x` fallback chain
// able to express "this session explicitly reverted to default" even when the
// agent-level value is non-default. Absent/undefined also means default.

import type { RuntimeModelInfo } from './types/runtime';
import type { Provider } from './config-types';
import { resolveProviderForModel } from './provider-model-routing';

export const REASONING_EFFORT_DEFAULT = 'default';

export type ModelReasoningCapabilities = Pick<RuntimeModelInfo, 'supportedReasoningEfforts' | 'defaultReasoningEffort'>;

/** Catalog absence means unknown, never permission to erase a saved choice. */
export function reasoningEffortAfterModelChange(
  value: string | null | undefined,
  model: ModelReasoningCapabilities | undefined,
  options?: { requireConfirmedSupport?: boolean },
): string {
  const effort = normalizeReasoningEffort(value);
  if (!effort) return REASONING_EFFORT_DEFAULT;
  const supported = model?.supportedReasoningEfforts;
  if (!supported) return options?.requireConfirmedSupport ? REASONING_EFFORT_DEFAULT : effort;
  return supported.some(option => option.reasoningEffort === effort) ? effort : REASONING_EFFORT_DEFAULT;
}

/** Claude Agent SDK `EffortLevel` — also exactly the Claude Code CLI
 *  `--effort` vocabulary (verified against `claude --help`, CC 2.x). */
export const SDK_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type SdkEffortLevel = (typeof SDK_EFFORT_LEVELS)[number];

// DSH has its own wire vocabulary, independent of Claude Code's SDK.
export const DSH_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type DshReasoningEffort = (typeof DSH_EFFORT_LEVELS)[number];
export function isDshEffortLevel(value: string | undefined): value is DshReasoningEffort {
  return !!value && (DSH_EFFORT_LEVELS as readonly string[]).includes(value);
}

type EffortProvider = Pick<Provider, 'id' | 'type' | 'apiProtocol' | 'upstreamFormat' | 'models'> & Partial<Pick<Provider, 'isBuiltin'>>;

/** Custom Chat Completions gateways opt in per request. Respect any narrower model catalog. */
export function dshChatCompletionEfforts(provider: EffortProvider | null | undefined, modelId: string): readonly string[] | null {
  if (provider?.isBuiltin !== false || provider.type !== 'api' || provider.apiProtocol !== 'openai'
    || (provider.upstreamFormat ?? 'chat_completions') !== 'chat_completions') return null;
  if (!Array.isArray(provider.models)) return null;
  const model = provider.models.find(candidate => candidate?.model === modelId);
  if (!model) return null;
  const declared = model.supportedReasoningEfforts;
  if (declared === undefined) return DSH_EFFORT_LEVELS;
  if (!Array.isArray(declared)) return null;
  const levels = DSH_EFFORT_LEVELS.filter(level => declared.some(item => item?.reasoningEffort === level));
  return levels.length ? levels : null;
}

/** Union of effort values across OpenAI-compatible providers (researched
 *  2026-06: OpenAI none/minimal/low/medium/high/xhigh; Volcano Ark
 *  minimal..max; DeepSeek high/max with silent mapping). 'none' is excluded —
 *  it overlaps 'minimal' semantically and only OpenAI 5.1+ accepts it.
 *  Values are passed through verbatim; whether a given upstream accepts a
 *  given value is the provider's contract (hence the UI hint 需服务商支持). */
export const OPENAI_EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/** Legacy system-CLI menu only. Managed Codex reads its model catalog;
 *  this list must never validate Codex persistence or execution. */
export const CODEX_EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh'] as const;
const GROK_46_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh'] as const;
const GROK_45_EFFORT_LEVELS = ['low', 'medium', 'high'] as const;
const GROK_43_EFFORT_LEVELS = ['none', 'low', 'medium', 'high'] as const;

export function providerReasoningEffortChoices(
  providerId: string | undefined,
  model: string | undefined,
): readonly string[] | null | undefined {
  if (providerId !== 'xai-sub') return undefined;
  if (model === 'grok-4.6') return GROK_46_EFFORT_LEVELS;
  if (model === 'grok-4.5') return GROK_45_EFFORT_LEVELS;
  if (model === 'grok-4.3') return GROK_43_EFFORT_LEVELS;
  return null;
}

export function isProviderReasoningEffortSupported(
  providerId: string | undefined,
  model: string | undefined,
  effort: string,
): boolean {
  const choices = providerReasoningEffortChoices(providerId, model);
  return choices === undefined || choices?.includes(effort) === true;
}

/**
 * Normalize a persisted/wire setting to the internal representation:
 * `undefined` = default (don't send anything; keep today's behavior).
 */
export function normalizeReasoningEffort(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed === REASONING_EFFORT_DEFAULT) return undefined;
  return trimmed;
}

export function isSdkEffortLevel(value: string | undefined): value is SdkEffortLevel {
  return !!value && (SDK_EFFORT_LEVELS as readonly string[]).includes(value);
}

/**
 * The selectable effort levels for a given surface, or `null` when the
 * surface has no reasoning-effort knob (the UI hides the row entirely).
 *
 * @param runtime     'builtin' | 'dsh' | 'claude-code' | 'codex' | ...
 * @param apiProtocol The active provider's protocol for integrated runtimes
 *                    (undefined = Anthropic official / subscription)
 */
export function reasoningEffortChoices(
  runtime: string,
  apiProtocol?: 'anthropic' | 'openai',
  providerId?: string,
  model?: string,
  providerBaseUrl?: string,
): readonly string[] | null {
  switch (runtime) {
    case 'builtin': {
      const providerChoices = providerReasoningEffortChoices(providerId, model);
      if (providerChoices !== undefined) return providerChoices;
      return apiProtocol === 'openai' ? OPENAI_EFFORT_LEVELS : SDK_EFFORT_LEVELS;
    }
    case 'claude-code':
      return SDK_EFFORT_LEVELS;
    case 'antigravity': return null; // The active ACP session owns the available choices.
    case 'codex':
      return CODEX_EFFORT_LEVELS;
    case 'dsh': {
      if (!providerId || !model) return null;
      return providerId === 'deepseek'
        && (apiProtocol ?? 'anthropic') === 'anthropic'
        && providerBaseUrl === OFFICIAL_DEEPSEEK_ANTHROPIC_BASE_URL
        ? ['high', 'max']
        : null;
    }
    default:
      // Unknown runtimes → hidden.
      return null;
  }
}

/** Keep the composer, workspace and worker menus on the same effective model. */
export function modelEffortChoices(
  runtime: string,
  provider: Provider | null | undefined,
  model: string | null | undefined,
): readonly string[] | null {
  const modelId = model ?? provider?.primaryModel;
  if (runtime === 'dsh' && provider?.apiProtocol === 'openai') {
    return modelId ? dshChatCompletionEfforts(provider, modelId) : null;
  }
  return reasoningEffortChoices(runtime, provider?.apiProtocol, provider?.id, modelId, provider?.config?.baseUrl);
}

/** Resolve the saved effort for an explicit Product Provider/model selection. */
export function reasoningEffortForProviderModel(
  value: string | null | undefined,
  runtime: 'builtin' | 'dsh',
  provider: Provider,
  model: string,
): string {
  if (runtime === 'dsh' && normalizeReasoningEffort(value) === 'off') return 'off';
  const effective = resolveProviderForModel(provider, model);
  const effort = reasoningEffortAfterModelChange(value, provider.models.find(candidate => candidate.model === model));
  const choices = modelEffortChoices(runtime, effective, model);
  return choices?.includes(effort) ? effort : REASONING_EFFORT_DEFAULT;
}

export type ReasoningEffortRoute = {
  providerId?: string;
  model?: string;
  apiProtocol?: 'anthropic' | 'openai';
  providerBaseUrl?: string;
};

export function coerceReasoningEffortForRuntime(
  value: string | null | undefined,
  runtime: string,
  route?: ReasoningEffortRoute,
): string | undefined {
  const effort = normalizeReasoningEffort(value);
  if (!effort) return undefined;
  if (runtime === 'codex' || runtime === 'antigravity') return effort;
  if (runtime === 'dsh') return effort === 'off' || isDshEffortLevel(effort) ? effort : undefined;
  if (runtime === 'claude-code') return isSdkEffortLevel(effort) ? effort : undefined;
  if (runtime !== 'builtin') return undefined;
  const choices = reasoningEffortChoices(runtime, route?.apiProtocol, route?.providerId, route?.model, route?.providerBaseUrl);
  return choices?.includes(effort) ? effort : undefined;
}

/** The stored sentinel overrides an inherited non-default choice. */
export function coerceReasoningEffortSettingForRuntime(
  value: string | null | undefined,
  runtime: string,
  route?: ReasoningEffortRoute,
): string | undefined {
  return value?.trim() === REASONING_EFFORT_DEFAULT
    ? REASONING_EFFORT_DEFAULT
    : coerceReasoningEffortForRuntime(value, runtime, route);
}

/** Short UI annotation per level (uniform menu typography; see DESIGN.md §5.5). */
export const REASONING_EFFORT_DESCRIPTIONS: Record<string, string> = {
  [REASONING_EFFORT_DEFAULT]: '跟随服务商',
  minimal: '最浅',
  low: '较浅',
  medium: '均衡',
  high: '较深',
  xhigh: '深度',
  max: '最深',
  none: '关闭',
};
