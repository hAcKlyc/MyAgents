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
