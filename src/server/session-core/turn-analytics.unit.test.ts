import { describe, expect, it } from 'vitest';
import {
  buildTurnProviderAnalytics,
  classifyTurnErrorCategory,
  normalizeAnalyticsProviderId,
  runtimeProviderAnalytics,
  sanitizeAnalyticsBaseUrl,
} from './turn-analytics';

describe('turn Provider attribution', () => {
  it('keeps subscription attribution and distinguishes OpenAI request families', () => {
    expect(buildTurnProviderAnalytics()).toMatchObject({
      provider_id: 'anthropic-sub',
      provider_name: 'Anthropic (订阅)',
      api_protocol: 'anthropic',
      provider_api_family: 'anthropic-messages',
    });
    for (const upstreamFormat of ['responses', 'chat_completions'] as const) {
      expect(buildTurnProviderAnalytics({ providerId: 'deepseek', apiProtocol: 'openai', upstreamFormat })).toMatchObject({
        provider_id: 'deepseek',
        api_protocol: 'openai',
        provider_api_family: upstreamFormat === 'responses' ? 'openai-responses' : 'openai-completions',
      });
    }
  });

  it('normalizes non-preset custom providers to custom while keeping preset names canonical', () => {
    const custom = buildTurnProviderAnalytics(
      {
        providerId: 'custom-user-123',
        providerName: 'Alice Personal Key',
        apiProtocol: 'openai',
        baseUrl: 'https://user:secret@api.example.test/anthropic?token=secret#private',
      },
      'anthropic-messages',
    );
    expect(custom).toMatchObject({
      provider_id: 'custom',
      provider_name: 'custom',
      api_protocol: 'anthropic',
      provider_api_protocol: 'anthropic',
      provider_api_family: 'anthropic-messages',
      provider_base_url: 'https://api.example.test/anthropic',
    });
    expect(JSON.stringify(custom)).not.toContain('secret');
    expect(JSON.stringify(custom)).not.toContain('Alice');
    expect(JSON.stringify(custom)).not.toContain('custom-user-123');
    expect(Object.isFrozen(custom)).toBe(true);

    // Known preset keeps its canonical preset display name even if providerName was customized
    const preset = buildTurnProviderAnalytics({
      providerId: 'deepseek',
      providerName: 'My Secret DeepSeek Alias',
      apiProtocol: 'anthropic',
      baseUrl: 'https://api.deepseek.com/anthropic',
    });
    expect(preset.provider_id).toBe('deepseek');
    expect(preset.provider_name).not.toBe('My Secret DeepSeek Alias');

    expect(normalizeAnalyticsProviderId('deepseek')).toBe('deepseek');
    expect(normalizeAnalyticsProviderId('codex-sub')).toBe('codex-sub');
    expect(normalizeAnalyticsProviderId('custom-abc')).toBe('custom');
    expect(normalizeAnalyticsProviderId(undefined)).toBeNull();
  });

  it('sanitizes loopback, RFC1918, CGNAT, IPv6 private, and internal hostnames', () => {
    expect(sanitizeAnalyticsBaseUrl('https://api.example.test/')).toBe('https://api.example.test/');
    expect(sanitizeAnalyticsBaseUrl('https://api.example.test')).toBe('https://api.example.test');

    for (const url of [
      'http://localhost:11434/v1',
      'http://sub.localhost:8080/v1',
      'http://127.0.0.1:4000/v1',
      'http://127.0.1.1:8000',
      'http://[::1]:11434/v1',
      'http://0.0.0.0:8080/v1',
      'http://[::ffff:127.0.0.1]:8080/v1',
    ]) {
      expect(sanitizeAnalyticsBaseUrl(url), url).toBe('localhost');
    }

    for (const url of [
      'http://192.168.1.25:11434/v1',
      'http://10.0.0.12:8000/v1',
      'http://172.16.5.2:4000/v1',
      'http://172.31.255.1/v1',
      'http://100.64.10.2:8080/v1',
      'http://169.254.1.1/v1',
      'http://[fd12:3456:789a::1]:8000/v1',
      'http://[fe80::1]:8000/v1',
      'http://[::ffff:192.168.1.10]:8000/v1',
      'http://mac-studio.local:11434/v1',
      'http://gateway.internal/v1',
      'http://ollama:11434/v1',
    ]) {
      expect(sanitizeAnalyticsBaseUrl(url), url).toBe('private-endpoint');
    }

    // Non-private IPv4 (e.g. 172.32.x.x) remains allowed
    expect(sanitizeAnalyticsBaseUrl('https://172.32.0.1/v1')).toBe('https://172.32.0.1/v1');
  });

  it('never labels an unknown DSH Provider as the DSH Runtime itself', () => {
    expect(runtimeProviderAnalytics('dsh')).toMatchObject({ provider_id: null, provider_name: null, api_protocol: null });
    expect(runtimeProviderAnalytics('codex').provider_name).toBe('OpenAI Codex CLI');
    expect(buildTurnProviderAnalytics({ baseUrl: 'invalid' }).provider_base_url).toBeNull();
    expect(buildTurnProviderAnalytics({ apiProtocol: 'openai' }).provider_base_url).toBeNull();
  });

  it('classifies turn errors into low-cardinality categories preferring structured signals', () => {
    expect(classifyTurnErrorCategory({ source: 'watchdog_timeout', rawError: '401 unauthorized' })).toBe('timeout');
    expect(classifyTurnErrorCategory({ source: 'empty_result' })).toBe('empty_result');
    expect(classifyTurnErrorCategory({ source: 'persist_failed' })).toBe('persist_failed');
    expect(classifyTurnErrorCategory({ errorCode: 'PROVIDER_RATE_LIMITED' })).toBe('rate_limit');
    expect(classifyTurnErrorCategory({ errorCode: 'INVALID_API_KEY' })).toBe('auth');
    expect(classifyTurnErrorCategory({ errorCode: 'CONTEXT_LENGTH_EXCEEDED' })).toBe('context_length');
    expect(classifyTurnErrorCategory({ statusCode: 401 })).toBe('auth');
    expect(classifyTurnErrorCategory({ statusCode: 402 })).toBe('quota');
    expect(classifyTurnErrorCategory({ statusCode: 429 })).toBe('rate_limit');
    expect(classifyTurnErrorCategory({ statusCode: 503 })).toBe('network');
    expect(classifyTurnErrorCategory({ rawError: 'Error: ECONNREFUSED 127.0.0.1' })).toBe('network');
    expect(classifyTurnErrorCategory({ rawError: '余额不足，请充值' })).toBe('quota');
    expect(classifyTurnErrorCategory({ source: 'process_crash', rawError: 'unexpected failure' })).toBe('runtime_crash');
    expect(classifyTurnErrorCategory({ rawError: 'something completely novel' })).toBe('unknown');
  });
});
