import type { RuntimeModelInfo } from './types/runtime';

export interface CodexServiceTier {
  id: string;
  name: string;
  description: string;
}

// Only IDs go into a snapshot. Names, prices and availability belong to model/list.
export function isCodexTierId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value);
}

export function codexServiceTiers(raw: unknown): CodexServiceTier[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set(['default']);
  const choices: CodexServiceTier[] = [];
  for (const item of raw) {
    if (!isCodexTierId(item?.id) || seen.has(item.id) || typeof item.name !== 'string' || !item.name.trim()) continue;
    seen.add(item.id);
    choices.push({
      id: item.id,
      name: item.name.trim(),
      description: typeof item.description === 'string' ? item.description.trim() : '',
    });
  }
  return choices;
}

/** Missing discovery is not evidence that a saved preference was revoked.
 * Execution separately requires positive confirmation from the serving process. */
export function codexTierAfterModelChange(tier: string, model: Pick<RuntimeModelInfo, 'serviceTiers'> | undefined): string {
  return !model?.serviceTiers || model.serviceTiers.some(item => item.id === tier) ? tier : 'default';
}
