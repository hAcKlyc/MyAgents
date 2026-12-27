import type { ProviderEnv } from '../provider-types';
import {
  MANAGED_CODEX_PROVIDER,
  PRESET_PROVIDERS,
} from '../../shared/config-types';
import {
  RUNTIME_DISPLAY_NAMES,
  type RuntimeType,
} from '../../shared/types/runtime';

export type ProviderApiFamily =
  | 'anthropic-messages'
  | 'openai-responses'
  | 'openai-completions';

/** Non-secret attribution frozen by the execution configuration owner. */
export type TurnProviderAnalytics = {
  provider_id?: string | null;
  provider_name: string | null;
  api_protocol: 'anthropic' | 'openai' | null;
  provider_api_protocol: 'anthropic' | 'openai' | null;
  provider_api_family?: ProviderApiFamily | null;
  provider_base_url: string | null;
};

const PRESET_PROVIDER_NAMES = new Map<string, string>(
  [...PRESET_PROVIDERS, MANAGED_CODEX_PROVIDER].map((provider) => [
    provider.id,
    provider.name,
  ]),
);

const PRIVATE_DOMAIN_SUFFIXES = [
  '.local',
  '.internal',
  '.lan',
  '.home',
  '.home.arpa',
  '.corp',
  '.localdomain',
  '.intranet',
];

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function classifyIpv4(octets: [number, number, number, number]): 'localhost' | 'private-endpoint' | null {
  const [a, b] = octets;
  if (a === 127 || a === 0) return 'localhost';
  if (a === 10) return 'private-endpoint';
  if (a === 172 && b >= 16 && b <= 31) return 'private-endpoint';
  if (a === 192 && b === 168) return 'private-endpoint';
  if (a === 100 && b >= 64 && b <= 127) return 'private-endpoint';
  if (a === 169 && b === 254) return 'private-endpoint';
  return null;
}

function classifyHostname(rawHostname: string): 'localhost' | 'private-endpoint' | null {
  let host = rawHostname.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  if (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  if (!host) return 'private-endpoint';

  if (host === 'localhost' || host.endsWith('.localhost')) {
    return 'localhost';
  }

  const ipv4 = parseIpv4Octets(host);
  if (ipv4) {
    return classifyIpv4(ipv4);
  }

  if (host.includes(':')) {
    // Strip optional zone id (%en0)
    const bareV6 = host.split('%')[0];
    if (bareV6 === '::1' || bareV6 === '::' || bareV6 === '0:0:0:0:0:0:0:1') {
      return 'localhost';
    }
    // IPv4-mapped IPv6: dotted (::ffff:192.168.1.1) or canonical hex (::ffff:c0a8:101)
    if (bareV6.startsWith('::ffff:')) {
      const suffix = bareV6.slice('::ffff:'.length);
      const dotted = parseIpv4Octets(suffix);
      if (dotted) return classifyIpv4(dotted);
      const hexMatch = suffix.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
      if (hexMatch) {
        const hi = parseInt(hexMatch[1], 16);
        const lo = parseInt(hexMatch[2], 16);
        return classifyIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
      }
    }
    const firstHextet = bareV6.split(':')[0];
    if (firstHextet) {
      const value = parseInt(firstHextet, 16);
      if (!Number.isNaN(value)) {
        // ULA fc00::/7 or Link-Local fe80::/10
        if ((value & 0xfe00) === 0xfc00 || (value & 0xffc0) === 0xfe80) {
          return 'private-endpoint';
        }
      }
    }
    return null;
  }

  if (PRIVATE_DOMAIN_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return 'private-endpoint';
  }

  // Single-label internal hostname (e.g., http://ollama:11434, http://litellm:4000)
  if (!host.includes('.')) {
    return 'private-endpoint';
  }

  return null;
}

export function normalizeAnalyticsProviderId(providerId: string | null | undefined): string | null {
  const trimmed = providerId?.trim();
  if (!trimmed) return null;
  return PRESET_PROVIDER_NAMES.has(trimmed) ? trimmed : 'custom';
}

export function sanitizeAnalyticsBaseUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const hostClass = classifyHostname(url.hostname);
    if (hostClass) return hostClass;
    // Preserve existing endpoint grouping when there are no secret components.
    if (!url.username && !url.password && !url.search && !url.hash) return value.trim();
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

export function buildTurnProviderAnalytics(
  providerEnv?: Pick<
    ProviderEnv,
    'providerId' | 'providerName' | 'baseUrl' | 'apiProtocol' | 'upstreamFormat'
  >,
  effectiveFamily?: ProviderApiFamily,
): TurnProviderAnalytics {
  const defaultFamily = providerEnv?.apiProtocol === 'openai'
    ? providerEnv.upstreamFormat === 'responses'
      ? 'openai-responses'
      : 'openai-completions'
    : 'anthropic-messages';
  const family = effectiveFamily ?? defaultFamily;
  const protocol = family === 'anthropic-messages' ? 'anthropic' : 'openai';

  let providerId: string | null;
  let providerName: string | null;
  if (!providerEnv) {
    providerId = 'anthropic-sub';
    providerName = PRESET_PROVIDER_NAMES.get('anthropic-sub') ?? 'Anthropic (订阅)';
  } else {
    const trimmedId = providerEnv.providerId?.trim() || null;
    const presetName = trimmedId ? PRESET_PROVIDER_NAMES.get(trimmedId) : undefined;
    if (presetName !== undefined) {
      providerId = trimmedId;
      providerName = presetName;
    } else if (trimmedId || providerEnv.providerName?.trim()) {
      providerId = 'custom';
      providerName = 'custom';
    } else {
      providerId = null;
      providerName = null;
    }
  }

  return Object.freeze({
    provider_id: providerId,
    provider_name: providerName,
    api_protocol: protocol,
    provider_api_protocol: protocol,
    provider_api_family: family,
    provider_base_url: sanitizeAnalyticsBaseUrl(
      providerEnv?.baseUrl ?? (protocol === 'anthropic' ? 'https://api.anthropic.com' : undefined),
    ),
  });
}

/** CLI-owned credentials do not reveal a configured API endpoint to the Host. */
export function runtimeProviderAnalytics(runtime: RuntimeType): TurnProviderAnalytics {
  return {
    provider_id: null,
    provider_name: runtime === 'dsh' ? null : RUNTIME_DISPLAY_NAMES[runtime],
    api_protocol: null,
    provider_api_protocol: null,
    provider_api_family: null,
    provider_base_url: null,
  };
}

export type TurnErrorCategory =
  | 'auth'
  | 'rate_limit'
  | 'quota'
  | 'network'
  | 'timeout'
  | 'context_length'
  | 'runtime_crash'
  | 'protocol'
  | 'empty_result'
  | 'persist_failed'
  | 'unknown';

export type TurnErrorClassificationInput = {
  errorCode?: string | null;
  statusCode?: number | null;
  rawError?: string | null;
  source?:
    | 'watchdog_timeout'
    | 'empty_result'
    | 'persist_failed'
    | 'process_crash'
    | 'transient_provider_text';
};

/**
 * Normalize a turn failure into a low-cardinality privacy-safe category.
 * Prefers structured codes/HTTP statuses over bounded keyword fallbacks and
 * never emits raw provider/runtime error prose.
 */
export function classifyTurnErrorCategory(
  input: TurnErrorClassificationInput,
): TurnErrorCategory {
  if (input.source === 'watchdog_timeout') return 'timeout';
  if (input.source === 'empty_result') return 'empty_result';
  if (input.source === 'persist_failed') return 'persist_failed';

  const code = input.errorCode?.trim().toLowerCase();
  if (code) {
    if (/(auth|unauth|forbidden|invalid_api_key|credential|permission)/.test(code)) {
      return 'auth';
    }
    if (/(rate_limit|too_many_requests|overloaded|throttle)/.test(code)) {
      return 'rate_limit';
    }
    if (/(quota|billing|payment|insufficient_balance|balance)/.test(code)) {
      return 'quota';
    }
    if (/(context_length|context_window|max_tokens|prompt_too_long|too_large)/.test(code)) {
      return 'context_length';
    }
    if (/(timeout|timed_out|deadline)/.test(code)) {
      return 'timeout';
    }
    if (/(network|connect|dns|econn|socket|tls|fetch_failed|upstream_unavailable)/.test(code)) {
      return 'network';
    }
    if (/(protocol|invalid_request|bad_request|schema|parse|unsupported|model_not_found|invalid_model)/.test(code)) {
      return 'protocol';
    }
    if (/(crash|exit|terminated|spawn|process|oom|killed|sig)/.test(code)) {
      return 'runtime_crash';
    }
  }

  const status = input.statusCode;
  if (typeof status === 'number') {
    if (status === 401 || status === 403) return 'auth';
    if (status === 402) return 'quota';
    if (status === 429 || status === 529) return 'rate_limit';
    if (status === 408 || status === 504) return 'timeout';
    if (status === 413) return 'context_length';
    if (status === 400 || status === 404 || status === 422) return 'protocol';
    if (status >= 500 && status <= 599) return 'network';
  }

  const raw = input.rawError?.toLowerCase() ?? '';
  if (raw) {
    if (
      raw.includes('context_length')
      || raw.includes('context length')
      || raw.includes('maximum context')
      || raw.includes('prompt is too long')
      || raw.includes('too many tokens')
      || raw.includes('input too long')
      || raw.includes('context window')
    ) {
      return 'context_length';
    }
    if (
      raw.includes('insufficient_quota')
      || raw.includes('insufficient balance')
      || raw.includes('payment required')
      || raw.includes('billing')
      || raw.includes('余额不足')
      || raw.includes('欠费')
      || /\b402\b/.test(raw)
    ) {
      return 'quota';
    }
    if (
      raw.includes('rate_limit')
      || raw.includes('rate limit')
      || raw.includes('too many requests')
      || raw.includes('overloaded')
      || raw.includes('频率限制')
      || /\b(429|529)\b/.test(raw)
    ) {
      return 'rate_limit';
    }
    if (
      raw.includes('unauthorized')
      || raw.includes('authentication')
      || raw.includes('invalid_api_key')
      || raw.includes('invalid api key')
      || raw.includes('forbidden')
      || raw.includes('token expired')
      || raw.includes('login required')
      || raw.includes('登录已过期')
      || /\b(401|403)\b/.test(raw)
    ) {
      return 'auth';
    }
    if (
      raw.includes('timeout')
      || raw.includes('timed out')
      || raw.includes('etimedout')
      || raw.includes('deadline exceeded')
      || raw.includes('watchdog')
      || raw.includes('超时')
      || /\b(408|504)\b/.test(raw)
    ) {
      return 'timeout';
    }
    if (
      raw.includes('econnrefused')
      || raw.includes('econnreset')
      || raw.includes('enotfound')
      || raw.includes('ehostunreach')
      || raw.includes('socket hang up')
      || raw.includes('fetch failed')
      || raw.includes('network error')
      || raw.includes('网络连接失败')
      || /\b(502|503)\b/.test(raw)
    ) {
      return 'network';
    }
    if (
      raw.includes('invalid_request')
      || raw.includes('bad request')
      || raw.includes('model_not_found')
      || raw.includes('model not found')
      || raw.includes('unknown variant')
      || raw.includes('invalid json')
      || raw.includes('json parse')
      || /\b(400|404|422)\b/.test(raw)
    ) {
      return 'protocol';
    }
    if (
      raw.includes('process exited')
      || raw.includes('exited with code')
      || raw.includes('sigsegv')
      || raw.includes('sigabrt')
      || raw.includes('closed unexpectedly')
      || raw.includes('crashed')
    ) {
      return 'runtime_crash';
    }
  }

  if (input.source === 'process_crash') return 'runtime_crash';
  return 'unknown';
}
