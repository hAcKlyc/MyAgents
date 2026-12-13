import type { SessionMetadata } from '@/api/sessionClient';
// Canonical wrapper-stripper shared with the sidecar storage layer (cron-title
// fix) so the display and persistence paths can never drift.
import { stripSystemWrapper, capWithEllipsis } from '../../shared/sessionTitle';

const PREVIEW_MAX_LENGTH = 35;
const GENERIC_TITLES = new Set(['', 'New Chat', 'New Tab']);

// The sidebar receives a short, sometimes mid-Markdown excerpt. Keep link
// labels and code content without mounting a Markdown renderer per Agent.
export function formatMessagePreview(excerpt: string): string {
  return excerpt
    // The session summary may already have flattened newlines after a fence.
    .replace(/(?:```|~~~)[\w.+#-]*/g, ' ')
    .replace(/^\s*(?:#{1,6}|>|[-+*])\s+/gm, '')
    .replace(/!?\[([^\]\n]+)\]\((?:[^()\n]|\([^()\n]*\))*(?:\)|$)/g, '$1')
    .replace(/\*\*(?=\S)|(?<=\S)\*\*|~~|`/g, '')
    .replace(/(^|\s)_{1,2}(\S(?:.*?\S)?)_{1,2}(?=\s|[.,!?，。！？]|$)/g, '$1$2')
    .replace(/(^|\s)\*([^*\s][^*\n]*)\*/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateDisplayText(raw: string): string {
  return capWithEllipsis(raw, PREVIEW_MAX_LENGTH);
}

function normalizeCandidate(value: string | null | undefined): string {
  const stripped = stripSystemWrapper(value ?? '');
  if (GENERIC_TITLES.has(stripped)) return '';
  return stripped;
}

/**
 * Canonical session display policy for every session list and the Chat header:
 * usable title first; otherwise the last real user-message preview; otherwise
 * the product's empty-session title.
 */
export function getSessionDisplayText(session: Pick<SessionMetadata, 'title' | 'lastMessagePreview'>): string {
  return truncateDisplayText(getFullSessionDisplayText(session));
}

/**
 * Resolve the canonical Session title without applying list-surface truncation.
 * Overflow affordances use this projection so they can reveal the real title
 * while rows and Tab chrome keep their existing compact display contract.
 */
export function getFullSessionDisplayText(session: Pick<SessionMetadata, 'title' | 'lastMessagePreview'>): string {
  const title = normalizeCandidate(session.title);
  if (title) return title;

  const preview = normalizeCandidate(session.lastMessagePreview);
  if (preview) return preview;

  return 'New Chat';
}
