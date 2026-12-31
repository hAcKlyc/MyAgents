import { describe, it, expect } from 'vitest';
import { PRESET_PROVIDERS } from './config-types';

import {
  coerceReasoningEffortForRuntime,
  coerceReasoningEffortSettingForRuntime,
  normalizeReasoningEffort,
  isSdkEffortLevel,
  reasoningEffortChoices,
  modelEffortChoices,
  reasoningEffortAfterModelChange,
  reasoningEffortForProviderModel,
  SDK_EFFORT_LEVELS,
  OPENAI_EFFORT_LEVELS,
  CODEX_EFFORT_LEVELS,
  REASONING_EFFORT_DEFAULT,
} from './reasoningEffort';

describe('normalizeReasoningEffort (#324)', () => {
  it("collapses 'default' / empty / whitespace / nullish to undefined", () => {
    expect(normalizeReasoningEffort(REASONING_EFFORT_DEFAULT)).toBeUndefined();
    expect(normalizeReasoningEffort('')).toBeUndefined();
    expect(normalizeReasoningEffort('   ')).toBeUndefined();
    expect(normalizeReasoningEffort(null)).toBeUndefined();
    expect(normalizeReasoningEffort(undefined)).toBeUndefined();
  });
  it('passes levels through trimmed', () => {
    expect(normalizeReasoningEffort('max')).toBe('max');
    expect(normalizeReasoningEffort(' high ')).toBe('high');
    expect(normalizeReasoningEffort('minimal')).toBe('minimal');
  });
});

describe('isSdkEffortLevel', () => {
  it('accepts exactly the SDK EffortLevel union', () => {
    for (const level of SDK_EFFORT_LEVELS) expect(isSdkEffortLevel(level)).toBe(true);
  });
  it("rejects OpenAI-side values and 'default'/undefined — these must never reach query({ effort })", () => {
    expect(isSdkEffortLevel('minimal')).toBe(false);
    expect(isSdkEffortLevel('none')).toBe(false);
    expect(isSdkEffortLevel(REASONING_EFFORT_DEFAULT)).toBe(false);
    expect(isSdkEffortLevel(undefined)).toBe(false);
  });
});

describe('reasoningEffortChoices — per-surface vocabularies', () => {
  it('builtin + Anthropic protocol → SDK levels (no minimal)', () => {
    expect(reasoningEffortChoices('builtin')).toEqual(SDK_EFFORT_LEVELS);
    expect(reasoningEffortChoices('builtin', 'anthropic')).toEqual(SDK_EFFORT_LEVELS);
  });
  it('builtin + OpenAI protocol → cross-provider union incl. minimal/max', () => {
    expect(reasoningEffortChoices('builtin', 'openai')).toEqual(OPENAI_EFFORT_LEVELS);
  });
  it('uses model-specific Grok vocabularies and hides unverified model knobs', () => {
    expect(reasoningEffortChoices('builtin', 'openai', 'xai-sub', 'grok-4.6'))
      .toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(reasoningEffortChoices('builtin', 'openai', 'xai-sub', 'grok-4.5'))
      .toEqual(['low', 'medium', 'high']);
    expect(reasoningEffortChoices('builtin', 'openai', 'xai-sub', 'grok-4.3'))
      .toEqual(['none', 'low', 'medium', 'high']);
    expect(reasoningEffortChoices('builtin', 'openai', 'xai-sub', 'grok-build-0.1'))
      .toBeNull();
  });
  it('claude-code → SDK levels (matches `claude --effort` vocabulary)', () => {
    expect(reasoningEffortChoices('claude-code')).toEqual(SDK_EFFORT_LEVELS);
  });
  it('codex → minimal..xhigh (no max tier)', () => {
    expect(reasoningEffortChoices('codex')).toEqual(CODEX_EFFORT_LEVELS);
    expect(CODEX_EFFORT_LEVELS).not.toContain('max');
  });
  it('DSH projects the exact selected Provider effort vocabulary', () => {
    expect(reasoningEffortChoices(
      'dsh',
      'anthropic',
      'deepseek',
      'deepseek-v4-flash',
      'https://api.deepseek.com/anthropic',
    ))
      .toEqual(['high', 'max']);
    expect(reasoningEffortChoices('dsh', 'anthropic', 'anthropic-api', 'claude-sonnet-4-6'))
      .toBeNull();
    expect(reasoningEffortChoices('dsh', 'openai', 'openrouter', 'unsupported'))
      .toBeNull();
  });
  it('keeps an explicit DSH gateway effort only for a compatible model and protocol', () => {
    const provider = {
      ...PRESET_PROVIDERS.find(p => p.id === 'deepseek')!,
      id: 'custom-gateway', isBuiltin: false, apiProtocol: 'openai' as const,
      config: { baseUrl: 'https://gateway.example.test/v1' },
    };
    const model = provider.primaryModel;
    expect(modelEffortChoices('dsh', provider, undefined)).toContain('max');
    expect(reasoningEffortForProviderModel('max', 'dsh', provider, model)).toBe('max');
    expect(reasoningEffortForProviderModel('minimal', 'dsh', provider, model)).toBe('default');
    expect(reasoningEffortForProviderModel('max', 'dsh', provider, 'missing')).toBe('default');
    expect(reasoningEffortForProviderModel('max', 'dsh', { ...provider, upstreamFormat: 'responses' }, model)).toBe('default');
    expect(reasoningEffortForProviderModel('max', 'dsh', { ...provider, isBuiltin: true }, model)).toBe('default');
  });

  it('gemini / unknown → null (UI hides the row entirely)', () => {
    expect(reasoningEffortChoices('unknown-runtime')).toBeNull();
    expect(reasoningEffortChoices('some-future-runtime')).toBeNull();
  });
});

describe('reasoning effort coercion', () => {
  it('preserves DSH compiler intents before model discovery, independently of menu visibility', () => {
    for (const effort of ['off', ...SDK_EFFORT_LEVELS]) {
      expect(coerceReasoningEffortForRuntime(effort, 'dsh')).toBe(effort);
      expect(coerceReasoningEffortSettingForRuntime(effort, 'dsh')).toBe(effort);
    }
    expect(coerceReasoningEffortForRuntime('minimal', 'dsh')).toBeUndefined();
    expect(coerceReasoningEffortSettingForRuntime('default', 'dsh')).toBe('default');
  });

  it('validates the resolved Provider/model protocol without loosening Claude Code', () => {
    const grok = { apiProtocol: 'openai', providerId: 'xai-sub', model: 'grok-4.3' } as const;
    expect(coerceReasoningEffortForRuntime('none', 'builtin', grok)).toBe('none');
    expect(coerceReasoningEffortForRuntime('minimal', 'builtin', { apiProtocol: 'openai' })).toBe('minimal');
    expect(coerceReasoningEffortForRuntime('minimal', 'claude-code', grok)).toBeUndefined();
  });

  it('wire coercion collapses default so runtimes receive no effort override', () => {
    expect(coerceReasoningEffortForRuntime(REASONING_EFFORT_DEFAULT, 'codex')).toBeUndefined();
  });

  it('setting coercion preserves default so snapshots can override inherited values', () => {
    expect(coerceReasoningEffortSettingForRuntime(REASONING_EFFORT_DEFAULT, 'codex')).toBe(REASONING_EFFORT_DEFAULT);
    expect(coerceReasoningEffortSettingForRuntime('xhigh', 'codex')).toBe('xhigh');
    expect(coerceReasoningEffortSettingForRuntime('max', 'codex')).toBe('max');
  });
});


describe('model-advertised reasoning choices', () => {
  const model = { defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'future-tier' }] };
  it('preserves future values through birth and restore before discovery exists', () => {
    for (const value of ['ultra', 'future-tier']) {
      expect(coerceReasoningEffortSettingForRuntime(value, 'codex')).toBe(value);
      expect(coerceReasoningEffortForRuntime(value, 'codex')).toBe(value);
      expect(reasoningEffortAfterModelChange(value, undefined)).toBe(value);
      expect(reasoningEffortAfterModelChange(value, {})).toBe(value);
    }
  });
  it('resets only a known unsupported choice on explicit model selection', () => {
    expect(reasoningEffortAfterModelChange('future-tier', model)).toBe('future-tier');
    expect(reasoningEffortAfterModelChange('ultra', model)).toBe('default');
    expect(reasoningEffortAfterModelChange('default', model)).toBe('default');
    expect(reasoningEffortAfterModelChange('high', { supportedReasoningEfforts: [] })).toBe('default');
  });

  it('preserves DSH native thinking-off when selecting a different model', () => {
    const provider = PRESET_PROVIDERS.find(item => item.id === 'deepseek')!;
    expect(reasoningEffortForProviderModel('off', 'dsh', provider, 'deepseek-flash')).toBe('off');
    expect(reasoningEffortForProviderModel('xhigh', 'dsh', provider, 'deepseek-flash')).toBe('default');
    expect(reasoningEffortForProviderModel('max', 'dsh', provider, 'deepseek-flash')).toBe('max');
  });
});
