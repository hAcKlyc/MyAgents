import { apiPostJson } from '@/api/apiFetch';
import type { HistoryFilters } from '@/api/searchClient';
import type { HistoryWindow, HistoryWindowRequest, SessionQuote } from '../../../shared/sessionQuotes';
import { CUSTOM_EVENTS } from '../../../shared/constants';

export type HistoryPicker = {
  shared?: boolean;
  accept: (quote: SessionQuote) => boolean;
};
export type HistoryReturn = {
  query: string;
  tag: string | null;
  filters: HistoryFilters;
  sessionId: string;
  scrollTop: number;
  occurrence: number;
  messageId?: string;
  fingerprint?: string;
  evidence?: { messageId: string; fingerprint: string }[];
  terms?: string[];
};
export function pickHistory(detail: HistoryPicker) {
  window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_HISTORY, { detail }));
}
export function readWindow(input: HistoryWindowRequest) {
  return apiPostJson<HistoryWindow>('/api/session/history-window', input);
}
export async function verifyQuotes(items: SessionQuote[]) {
  for (const sessionId of new Set(items.map((item) => item.sessionId))) {
    await readWindow({ sessionId, verify: items.filter((item) => item.sessionId === sessionId) });
  }
}
export function quoteSubtitle(item: SessionQuote, whole: string, turn: string) {
  if (item.kind === 'session') return whole;
  if (item.kind === 'turn' && item.turnNumber) return turn;
  if (item.kind === 'selection') return item.quote;
  return item.excerpt;
}
