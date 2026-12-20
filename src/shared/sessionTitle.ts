import { isLikelyErrorTitle } from './titleFilters';
import type { TranscriptMessage, TranscriptTurn } from './sessionTranscript';
import type { SessionMessage } from './types/session-message';
import {
  LOCAL_COMMAND_OUTPUT_TAG,
  parseLeadingSystemReminder,
  parseSessionSendRequestDisplay,
  hasLiteralReminderTail,
} from './systemReminder';

/**
 * Canonical session-title derivation, shared by the sidecar (storage layer,
 * agent-session.ts / external-session.ts) and the renderer (display layer,
 * sessionDisplay.ts).
 *
 * WHY THIS IS SHARED (the bug it fixes):
 * The storage layer used to set a session's title to `rawMessage.slice(0, 40)`.
 * For a cron / heartbeat / system turn the first message is wrapped, e.g.
 *   `<system-reminder>\n<CRON_TASK>\n执行任务：请你帮 Ethan 查收今天的邮件…\n</CRON_TASK>\n</system-reminder>`
 * The wrapper alone (`<system-reminder>` + `<CRON_TASK>` + `执行任务：`) is ~35
 * chars, so a blind 40-char slice stored `…执行任务：请你帮 E...` — the real task
 * text was destroyed BEFORE it could be unwrapped. The renderer's stripper then
 * could only recover the scrap "请你帮 E...". Fix: strip the wrapper FIRST, then
 * truncate — and use the SAME stripper on both sides so they can't drift.
 */

/**
 * Remove MyAgents system wrappers from a raw message and recover the meaningful
 * title text. Handles `<system-reminder>` envelopes (even when truncated before
 * the closing tag), strips `<CRON_TASK>` / `<HEARTBEAT>` / `<MEMORY_UPDATE>`
 * markers, collapses whitespace, and extracts the `执行任务：<name>` task title
 * when present. Returns '' if nothing meaningful remains.
 */
export function stripSystemWrapper(raw: string): string {
  let text = (raw ?? '').trim();
  if (!text) return '';

  const reminder = parseLeadingSystemReminder(text);
  const isCronReminder = reminder.hasReminder && reminder.kind === 'CRON_TASK';
  if (reminder.hasReminder) {
    if (hasLiteralReminderTail(reminder.body)) return reminder.visibleText.replace(/\s+/g, ' ').trim();
    if (reminder.kind === LOCAL_COMMAND_OUTPUT_TAG) return '';
    // Only visible text may become a title. Older scheduled tasks embedded
    // their name in the envelope itself, which we extract below.
    text = reminder.visibleText || parseSessionSendRequestDisplay(reminder)?.payload
      || (isCronReminder ? reminder.body : '');
  }

  // The `执行任务：<name>` extraction is a CRON-specific convention. Gate it on an
  // actual <CRON_TASK> marker so a normal user message that merely contains
  // "执行任务：" (e.g. "请解释这段日志：执行任务：#123 …") is NOT silently rewritten
  // to the regex capture. Mixed cron reminders keep <CRON_TASK> hidden in the
  // parsed reminder body and expose the task prompt as visibleText, so preserve
  // the reminder kind before replacing `text`. Run the regex on the PRE-collapse
  // text so the `\n` boundary in the char-class is honored (a multiline cron
  // prompt stops at the first line instead of bleeding the body into the title).
  if (isCronReminder || /<CRON_TASK>/.test(text)) {
    const taskTitle = text.match(/执行任务[:：]\s*#?\s*([^。；;\n]+)/);
    if (taskTitle?.[1]?.trim()) {
      return taskTitle[1].trim();
    }
  }

  if (isCronReminder && !reminder.visibleText) return '';
  if (/^<(?:HEARTBEAT|MEMORY_UPDATE)>/u.test(text)) return '';
  return text
    .replace(/<\/?(?:CRON_TASK|HEARTBEAT|MEMORY_UPDATE)>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Truncate to `maxLen` CODE POINTS (not UTF-16 units), appending '...' only when
 * actually shortened. Spreading to code points means the cut never splits a
 * surrogate pair (an emoji straddling the cap would otherwise leave a lone
 * surrogate that renders as "�"). Shared by the storage cap (deriveSessionTitle)
 * and the renderer display cap so both are surrogate-safe. [adversarial-review #2]
 */
export function capWithEllipsis(str: string, maxLen: number): string {
  const codePoints = [...str];
  return codePoints.length > maxLen ? `${codePoints.slice(0, maxLen).join('')}...` : str;
}

/**
 * Derive a clean, length-capped session title from a raw first message.
 * Strips the system wrapper BEFORE truncating, so the cap applies to real
 * content. Returns '' when the message has no meaningful text (caller supplies
 * its own fallback, e.g. '图片消息' / 'New Chat').
 *
 * @param maxLen storage cap (default 40). The renderer applies its own (smaller)
 *               display cap on top, so this only bounds what we persist.
 */
export function deriveSessionTitle(rawMessage: string | null | undefined, maxLen = 40): string {
  const stripped = stripSystemWrapper(rawMessage ?? '');
  if (!stripped) return '';
  return capWithEllipsis(stripped, maxLen);
}

// ─────────────────────────────────────────────────────────────────────────────
// Auto-title generation: pure policy + round reconstruction (#296)
//
// These power the backend-owned Title Service (session-title-service.ts). They
// live in shared/ so they can be unit-tested as pure functions and so the
// renderer and sidecar can't drift on what counts as a titleable round.
// ─────────────────────────────────────────────────────────────────────────────

/** Minimum number of completed, titleable QA rounds before auto-title fires. */
export const AUTO_TITLE_MIN_ROUNDS = 2;

// Count human inputs only. Persisted messageCount also includes maintenance.
export const TITLE_GEN_MESSAGE_LIMIT = 20;

/**
 * Bounded retries: stop after this many *generation* attempts for one session.
 * Keep this above the historical 0.2.49 cap (5) so sessions that exhausted the
 * old, too-fragile title path get a post-upgrade retry window.
 */
export const MAX_TITLE_GEN_ATTEMPTS = 10;

export interface TitleRound {
  user: string;
  assistant: string;
}

export type TitleRoundMessage = Pick<TranscriptMessage,
  'role' | 'content' | 'attachments' | 'turnId' | 'transcriptState' | 'messageKind'
  | 'completionState' | 'terminalStatus' | 'silentHeartbeat' | 'runtimeTurnAnchor'>;

const PER_SIDE_ROUND_CHARS = 200;

// V2 has structured blocks in memory. V1 and exported history may encode
// those blocks as JSON. Never serialize tools or thinking for title generation.
function assistantText(content: TitleRoundMessage['content']): string {
  if (typeof content === 'string' && content.trimStart().startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(content);
      if (Array.isArray(parsed)) content = parsed;
    } catch { /* Plain text starting with a bracket. */ }
  }
  if (typeof content === 'string') return content.trim();
  return content.filter(b => b?.type === 'text' && typeof b.text === 'string')
    .map(b => b.text).join('').trim();
}

/** Count a split V2 turn once, and keep adjacent-pair compatibility for V1. */
export function buildTitleRoundsFromMessages(
  messages: Iterable<TitleRoundMessage>,
  options?: {
    turns?: ReadonlyMap<string, TranscriptTurn>;
    isUserTitleable?: (message: Pick<SessionMessage, 'content' | 'attachments'>) => boolean;
    isSilentReply?: (text: string) => boolean;
    requireLatestRound?: boolean;
  },
): TitleRound[] {
  const rounds = new Map<string | number, TitleRound>();
  let humanInputs = 0;
  let latestUserAnswered = false;
  let pending: { user: string; turnId?: string } | undefined;
  for (const message of messages) {
    if (message.role === 'user') {
      pending = undefined;
      latestUserAnswered = false;
      const { content, attachments, turnId } = message;
      if (typeof content !== 'string' || /^\s*<(?:HEARTBEAT|MEMORY_UPDATE)>/.test(content)) continue;
      if (options?.isUserTitleable && !options.isUserTitleable({ content, attachments })) continue;
      const reminder = parseLeadingSystemReminder(content);
      const user = reminder.visibleText.trim();
      if (!user && (reminder.hasReminder || !attachments?.length)) continue;
      if (++humanInputs > TITLE_GEN_MESSAGE_LIMIT) return [];
      pending = { user: user.slice(0, PER_SIDE_ROUND_CHARS), turnId };
      continue;
    }
    // Diagnostics and native collaboration can be interleaved with the real reply.
    if (!pending || message.messageKind === 'diagnostic' || message.runtimeTurnAnchor?.origin === 'collaboration') continue;
    const { user, turnId } = pending;
    if (message.turnId && turnId && message.turnId !== turnId) continue;
    pending = undefined;
    const id = message.turnId ?? turnId;
    const turn = id ? options?.turns?.get(id) : undefined;
    if ((turn && (turn.status !== 'complete' || turn.origin === 'collaboration'))
      || message.silentHeartbeat
      || message.completionState === 'partial' || message.terminalStatus
      || (message.transcriptState && message.transcriptState !== 'complete')) continue;
    const text = assistantText(message.content);
    if (!text || isLikelyErrorTitle(text) || options?.isSilentReply?.(text)) continue;
    rounds.set(id ?? humanInputs, { user, assistant: text.slice(0, PER_SIDE_ROUND_CHARS) });
    latestUserAnswered = true;
  }
  // A background heartbeat must not retry a failed title on old rounds.
  if (options?.requireLatestRound && !latestUserAnswered) return [];
  return [...rounds.values()];
}

/** Exact neutral labels only. Never reject a real topic containing these words. */
export function isPlaceholderTitle(title: string): boolean {
  const label = title.trim().replace(/^["'“‘「『]|["'”’」』]$/gu, '').trim();
  return /^(?:新对话|新会话|新聊天|未命名(?:对话|会话)?|new (?:chat|tab|conversation|session)|untitled(?: chat| conversation)?)$/iu.test(label);
}

/** The raw count can rule out short histories, but cannot bound human inputs. */
export function shouldAttemptAutoTitle(input: {
  title?: string;
  titleSource?: 'default' | 'auto' | 'user';
  titleGenAttempts?: number;
  userMessageCount: number;
}): boolean {
  if (input.titleSource === 'user') return false;
  if (input.titleSource === 'auto' && !isPlaceholderTitle(input.title ?? '')) return false;
  return (input.titleGenAttempts ?? 0) < MAX_TITLE_GEN_ATTEMPTS && input.userMessageCount >= AUTO_TITLE_MIN_ROUNDS;
}

/**
 * Cap a generated title to `maxLen` code points, but back off a mid-word cut.
 * Pure code-point slice (`capWithEllipsis` without the ellipsis) severs Latin
 * words ("…SSE 流式调" → "…SSE 流") and reads as broken. When the cut would land
 * inside a run of ASCII word characters, retreat to the last whitespace — as long
 * as that keeps at least a third of the budget (so a clean word boundary wins, but
 * a single over-long word with no usable whitespace just hard-cuts rather than
 * shrinking to almost nothing). Pure CJK (no whitespace) is cut as-is since each
 * glyph is its own word. No ellipsis: a title is a label, not a snippet.
 */
export function capTitleAtBoundary(str: string, maxLen: number): string {
  const cp = [...str];
  if (cp.length <= maxLen) return str;
  let end = maxLen;
  const cutsMidWord = /\w/.test(cp[maxLen - 1] ?? '') && /\w/.test(cp[maxLen] ?? '');
  if (cutsMidWord) {
    let i = maxLen - 1;
    while (i > 0 && !/\s/.test(cp[i])) i--;
    if (i >= Math.ceil(maxLen / 3)) end = i;
  }
  return cp.slice(0, end).join('').trimEnd();
}
