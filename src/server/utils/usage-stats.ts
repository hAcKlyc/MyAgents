import type { MessageUsage, SessionData, SessionMessage } from '../types/session';
import { isHumanUserMessage, resolveVisibleUserTurnText } from './session-message-preview';

export interface UsageByModelEntry {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  count: number;
  model: string;
  providerId?: string;
}

export type UsageByModel = Record<string, UsageByModelEntry>;

export interface UsageStatsSummary {
  turnCount: number;
  humanQueryCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheCreationTokens: number;
}

export interface GlobalUsageStats {
  summary: UsageStatsSummary & { totalSessions: number };
  daily: Array<{
    date: string;
    turnCount: number;
    humanQueryCount: number;
    inputTokens: number;
    outputTokens: number;
  }>;
  byModel: UsageByModel;
}

export interface SessionDetailedUsageStats {
  summary: UsageStatsSummary;
  byModel: UsageByModel;
  details: Array<{
    turnTrigger: string;
    model?: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    toolCount?: number;
    durationMs?: number;
  }>;
}

function usageModelKey(model: string, providerId?: string): string {
  return providerId ? JSON.stringify([providerId, model]) : model;
}

function usageProviderId(usage: MessageUsage, fallbackProviderId?: string): string | undefined {
  const providerId = usage.providerId ?? fallbackProviderId;
  return typeof providerId === 'string' && providerId.trim() ? providerId : undefined;
}

// Historical payloads predate the current usage schema. Never let a
// malformed counter change the type of a running total.
function tokens(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function addUsageToByModel(
  byModel: UsageByModel,
  model: string,
  stats: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
  },
  providerId?: string,
): void {
  if (!stats || typeof stats !== 'object' || typeof model !== 'string') return;
  const key = usageModelKey(model, providerId);
  if (!byModel[key]) {
    byModel[key] = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      count: 0,
      model,
      ...(providerId ? { providerId } : {}),
    };
  }
  byModel[key].inputTokens += tokens(stats.inputTokens);
  byModel[key].outputTokens += tokens(stats.outputTokens);
  byModel[key].cacheReadTokens += tokens(stats.cacheReadTokens);
  byModel[key].cacheCreationTokens += tokens(stats.cacheCreationTokens);
  byModel[key].count++;
}

export function addMessageUsageToByModel(
  byModel: UsageByModel,
  message: Pick<SessionMessage, 'usage'>,
  fallbackProviderId?: string,
): void {
  const usage = message.usage;
  if (!usage) return;

  const providerId = usageProviderId(usage, fallbackProviderId);
  if (usage.modelUsage && typeof usage.modelUsage === 'object' && Object.keys(usage.modelUsage).length > 0) {
    for (const [model, stats] of Object.entries(usage.modelUsage)) {
      addUsageToByModel(byModel, model, stats, providerId);
    }
    return;
  }

  addUsageToByModel(byModel, usage.model || 'unknown', usage, providerId);
}

function localDateKey(timestampMs: number): string {
  const date = new Date(timestampMs);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function emptySummary(): UsageStatsSummary {
  return {
    turnCount: 0,
    humanQueryCount: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheCreationTokens: 0,
  };
}

export function aggregateGlobalUsageStats(
  sessions: readonly SessionData[],
  cutoffMs: number,
): GlobalUsageStats {
  const summary = { ...emptySummary(), totalSessions: 0 };
  const dailyMap = new Map<string, GlobalUsageStats['daily'][number]>();
  const byModel: UsageByModel = {};

  for (const session of sessions) {
    let hasInRangeMessage = false;
    for (const message of session.messages) {
      if (typeof message?.timestamp !== 'string' || typeof message.content !== 'string') continue;
      const timestampMs = Date.parse(message.timestamp);
      if (!Number.isFinite(timestampMs) || timestampMs < cutoffMs) continue;

      hasInRangeMessage = true;
      const date = localDateKey(timestampMs);
      let daily = dailyMap.get(date);
      if (!daily) {
        daily = { date, turnCount: 0, humanQueryCount: 0, inputTokens: 0, outputTokens: 0 };
        dailyMap.set(date, daily);
      }

      if (message.role === 'user') {
        summary.turnCount++;
        daily.turnCount++;
        if (isHumanUserMessage(message, session.origin)) {
          summary.humanQueryCount++;
          daily.humanQueryCount++;
        }
        continue;
      }

      if (!message.usage) continue;
      summary.totalInputTokens += tokens(message.usage.inputTokens);
      summary.totalOutputTokens += tokens(message.usage.outputTokens);
      summary.totalCacheReadTokens += tokens(message.usage.cacheReadTokens);
      summary.totalCacheCreationTokens += tokens(message.usage.cacheCreationTokens);
      daily.inputTokens += tokens(message.usage.inputTokens);
      daily.outputTokens += tokens(message.usage.outputTokens);
      addMessageUsageToByModel(byModel, message, session.providerId);
    }
    if (hasInRangeMessage) summary.totalSessions++;
  }

  return {
    summary,
    daily: [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date)),
    byModel,
  };
}

function attachmentTurnTrigger(message: SessionMessage): string {
  const names = message.attachments?.map(attachment => attachment.name).filter(Boolean) ?? [];
  return names.length > 0 ? `📎 ${names.join(', ')}`.slice(0, 100) : '';
}

export function buildSessionDetailedUsageStats(session: SessionData): SessionDetailedUsageStats {
  const summary = emptySummary();
  const byModel: UsageByModel = {};
  const details: SessionDetailedUsageStats['details'] = [];
  let turnTrigger = '';

  for (const message of session.messages) {
    if (message.role === 'user') {
      summary.turnCount++;
      if (isHumanUserMessage(message, session.origin)) summary.humanQueryCount++;
      turnTrigger = resolveVisibleUserTurnText(message.content)?.trim().slice(0, 100)
        || attachmentTurnTrigger(message);
      continue;
    }

    if (!message.usage) continue;
    summary.totalInputTokens += tokens(message.usage.inputTokens);
    summary.totalOutputTokens += tokens(message.usage.outputTokens);
    summary.totalCacheReadTokens += tokens(message.usage.cacheReadTokens);
    summary.totalCacheCreationTokens += tokens(message.usage.cacheCreationTokens);
    addMessageUsageToByModel(byModel, message, session.providerId);
    details.push({
      turnTrigger,
      model: message.usage.model,
      inputTokens: tokens(message.usage.inputTokens),
      outputTokens: tokens(message.usage.outputTokens),
      cacheReadTokens: message.usage.cacheReadTokens,
      cacheCreationTokens: message.usage.cacheCreationTokens,
      toolCount: message.toolCount,
      durationMs: message.durationMs,
    });
  }

  return { summary, byModel, details };
}
