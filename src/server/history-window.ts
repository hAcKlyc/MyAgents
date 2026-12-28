import { createHash } from 'node:crypto';
import { isAgentHistorySource } from '../shared/cli-session-scope';
import {
  historyWindowSchema,
  type HistoryRow,
  type HistoryWindow,
  type HistoryWindowRequest,
  type SessionQuote,
} from '../shared/sessionQuotes';
import { parseLeadingSystemReminder } from '../shared/systemReminder';
import { getSessionMetadata, historyFileStamp, isHistoryVisibleSession, storedHistoryRows } from './SessionStore';
import { getSessionEngine } from './session-engine';
import {
  mergeSessionMessagesByIdentity,
  projectSessionTextMessage,
  userHistoryText,
  readSessionTextPage,
  SessionTextProjectionError,
} from './session-text-projection';
import type { SessionMessage } from './types/session';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const unavailable = (code = 'SESSION_HISTORY_CHANGED'): never => {
  throw new SessionTextProjectionError(code, code);
};
const limit = 128 * 1024;
const maxRows = 32;
const failMissing = () => unavailable('SESSION_NOT_FOUND');
function visible({ sessionId, verify }: HistoryWindowRequest) {
  const meta = getSessionMetadata(sessionId);
  if (!meta || !isHistoryVisibleSession(meta) || (verify && !isAgentHistorySource(meta))) return failMissing();
  return meta;
}

/** Same projection as session get -- text only, with collaboration payloads
 * labelled separately. Never serve tool names, reminder headers or raw blocks. */
export function historyRows(messages: SessionMessage[]): HistoryRow[] {
  const rows: HistoryRow[] = [];
  const turns = new Map<string, HistoryRow[]>();
  const ids = new Set<string>();
  const ambiguous = new Set<string>();
  for (const m of messages) {
    if (ids.has(m.id)) ambiguous.add(m.id);
    ids.add(m.id);
  }
  let root: string | undefined;
  for (const message of messages) {
    if (message.role !== 'assistant' || message.turnId) root = undefined;
    const m = projectSessionTextMessage(message, 'text');
    if (!m?.content) continue;
    // Local cursors cannot be used as product IDs for opening or quoting.
    const unanchored = !m.id || m.id.length > 256 || m.id.trim() !== m.id || ambiguous.has(m.id);
    let cursorId = m.id;
    if (unanchored) {
      cursorId = 'local-' + rows.length;
      while (ids.has(cursorId)) cursorId = 'local-' + cursorId;
      root = undefined;
    }
    const user = m.role === 'user' ? userHistoryText(message.content) : '';
    const collaboration = m.role === 'user' && !parseLeadingSystemReminder(user).visibleText;
    if (
      m.role === 'user' &&
      !m.turnId &&
      !unanchored &&
      !collaboration &&
      !user.trimStart().startsWith('<system-reminder>')
    )
      root = m.id;
    const key = m.turnId ? 't:' + m.turnId : root ? 'l:' + root : undefined;
    const row: HistoryRow = {
      id: cursorId,
      unanchored: unanchored || undefined,
      role: m.role,
      timestamp: m.timestamp,
      text: m.content,
      length: m.content.length,
      start: 0,
      fingerprint: digest(m.content),
      state: m.transcriptState === 'streaming' || m.transcriptState === 'interrupted' ? m.transcriptState : undefined,
      collaboration: collaboration || undefined,
    };
    if (key && !collaboration) {
      const group = turns.get(key) ?? [];
      group.push(row);
      turns.set(key, group);
    }
    rows.push(row);
  }
  let number = 0;
  for (const [key, group] of turns) {
    const first = group[0],
      last = group[group.length - 1];
    number++;
    if (group.some((row) => row.unanchored)) continue;
    const turn = {
      id: key.slice(2),
      number,
      first: first.id,
      last: last.id,
      fingerprint: digest(JSON.stringify(group.map((m) => [m.id, m.role, m.fingerprint]))),
    };
    for (const row of group) row.turn = turn;
  }
  return rows;
}

export function validateQuote(rows: HistoryRow[], quote: SessionQuote) {
  if (quote.kind === 'session') return;
  const row = rows.find((r) => r.id === quote.messageId);
  if (!row || row.unanchored || row.collaboration || row.role !== quote.role) return unavailable();
  if (quote.kind === 'turn') {
    if (
      row.turn?.id !== quote.turnId ||
      row.turn.first !== quote.firstMessageId ||
      row.turn.last !== quote.lastMessageId ||
      row.turn.fingerprint !== quote.fingerprint
    )
      return unavailable();
  } else if (row.fingerprint !== quote.fingerprint || (quote.kind === 'selection' && !row.text.includes(quote.quote)))
    return unavailable();
}

function boundary(text: string, pos: number) {
  return pos > 0 && pos < text.length && /[\uDC00-\uDFFF]/.test(text[pos]) ? pos - 1 : pos;
}
/** UTF-16 cursors, bounded UTF-8 payload. Use a conservative slice only for
 * individual oversized messages, with no gap between consecutive slices. */
export function historyWindow(rows: HistoryRow[], input: HistoryWindowRequest, version: string): HistoryWindow {
  const { sessionId, around, beforeCursor, afterCursor } = input;
  if (input.version && input.version !== version) return unavailable();
  for (const quote of input.verify ?? []) {
    if (quote.sessionId !== sessionId) return unavailable();
    validateQuote(rows, quote);
  }
  const out: HistoryWindow = { sessionId, version, rows: [] };
  if (input.verify) return out;
  const cursor = beforeCursor ?? afterCursor;
  const anchorId = cursor?.id ?? around;
  let center = anchorId ? rows.findIndex((m) => m.id === anchorId) : rows.length - 1;
  // Start at the last question. Spend the available space on its answer
  // before including the previous exchange, even for a huge final reply.
  if (!anchorId && center >= 0) {
    const turn = rows[center].turn;
    if (turn) {
      while (center > 0 && rows[center - 1].turn === turn) center--;
    }
  }
  if (center < 0) return anchorId ? unavailable() : out;
  const anchor = rows[center];
  if (around && !cursor && anchor.unanchored) return unavailable();
  if (input.evidence?.length) {
    if (input.evidence[0].messageId !== around) return unavailable();
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const proof of input.evidence) {
      const row = byId.get(proof.messageId);
      if (
        !row ||
        row.unanchored ||
        row.collaboration ||
        row.fingerprint !== proof.fingerprint ||
        (row !== anchor && (!anchor.turn || row.turn !== anchor.turn))
      )
        return unavailable();
    }
  }
  out.anchor = around ?? anchor.id;
  const offset = cursor?.offset;
  if (offset !== undefined && (offset > anchor.length || boundary(anchor.text, offset) !== offset))
    return unavailable();
  let bytes = 0;
  let lo = center,
    hi = center;
  const add = (index: number, prepend: boolean) => {
    if (index < 0 || index >= rows.length || out.rows.length >= maxRows) return false;
    const row = rows[index];
    const room = limit - bytes;
    if (room < 4) return false;
    let start = index === center && afterCursor ? afterCursor.offset : 0;
    let end = index === center && beforeCursor ? beforeCursor.offset : row.length;
    if (Buffer.byteLength(row.text.slice(start, end)) > room) {
      const size = Math.floor(room / 3);
      if (size < 2) return false;
      if (prepend) start = boundary(row.text, Math.max(0, end - size + 1));
      else {
        if (index === center && !cursor && input.focus) {
          const at = row.text.toLowerCase().indexOf(input.focus.toLowerCase());
          start = boundary(row.text, Math.max(0, at - Math.floor(size / 2)));
        }
        end = boundary(row.text, Math.min(row.length, start + size));
      }
    }
    const text = row.text.slice(start, end);
    if (!text) return false;
    bytes += Buffer.byteLength(text);
    if (prepend) {
      out.rows.unshift({ ...row, start, text });
      lo = index;
    } else {
      out.rows.push({ ...row, start, text });
      hi = index;
    }
    return prepend ? start === 0 : end === row.length;
  };
  const walk = (back: boolean, maxTurns: number) => {
    let turns = 0;
    let previous = anchor.turn?.id ?? anchor.id;
    for (let n = center + (back ? -1 : 1); n >= 0 && n < rows.length; n += back ? -1 : 1) {
      const current = rows[n].turn?.id ?? rows[n].id;
      if (previous !== current && ++turns > maxTurns) break;
      previous = current;
      if (!add(n, back)) break;
    }
  };
  const whole = add(center, !!beforeCursor);
  if (!beforeCursor && whole) walk(false, cursor ? maxRows : 2);
  if (!afterCursor && out.rows[0]?.start === 0) walk(true, cursor ? maxRows : around ? 2 : 1);
  const first = out.rows[0],
    last = out.rows.at(-1);
  if (!first || !last) return unavailable();
  if (first.start > 0) out.previous = { id: first.id, offset: first.start };
  else if (lo > 0) out.previous = { id: rows[lo - 1].id, offset: rows[lo - 1].length };
  const end = last.start + last.text.length;
  if (end < last.length) out.next = { id: last.id, offset: end };
  else if (hi < rows.length - 1) out.next = { id: rows[hi + 1].id, offset: 0 };
  return out;
}

// One transient text projection per reader. Reuse only within a selection,
// never for a new selection, quote verification, or after an owner change.
let selection: {
  id: string;
  stamp: string;
  revision: number | null;
  version: string;
  rows: HistoryRow[];
  timer: NodeJS.Timeout;
} | undefined;
function release() {
  if (selection) clearTimeout(selection.timer);
  selection = undefined;
}
export async function localHistoryWindow(id: string, raw?: HistoryWindowRequest, owned = false) {
  const input = historyWindowSchema.parse(raw);
  if (input.sessionId !== id) return failMissing();
  if (input.release) {
    if (selection?.id === id && selection.version === input.version) release();
    return { success: true };
  }
  const meta = visible(input);
  // The caller can itself be a Session Sidecar checking a quote from an
  // inactive source. Only the host's explicit dispatch denotes an active owner.
  if (owned && process.env.MYAGENTS_SIDECAR_ROLE !== 'session') return unavailable('SESSION_OWNER_UNAVAILABLE');
  const engine = owned ? getSessionEngine() : undefined;
  if (engine && engine.getRuntimeIdentity().sessionId !== id) return unavailable('SESSION_OWNER_UNAVAILABLE');
  const currentRevision = () => {
    if (!engine) return null;
    const snapshot = engine.getStreamReplaySnapshot({ includeHistory: false });
    if (snapshot.sessionId !== id || snapshot.snapshotRevision == null) return unavailable('SESSION_OWNER_UNAVAILABLE');
    return snapshot.snapshotRevision;
  };
  if (!input.verify && input.version && selection?.id === id && selection.version === input.version) {
    // Reading only replay state flushes pending live events without copying
    // all messages. Check the file stamp afterwards in case the flush wrote it.
    if (selection.revision !== currentRevision() || selection.stamp !== historyFileStamp(id, meta.transcriptFormat)) {
      release();
      return unavailable();
    }
    selection.timer.refresh();
    return { success: true, window: historyWindow(selection.rows, input, selection.version) };
  }
  const overlay = engine?.getLiveSessionOverlay(id);
  const live = overlay?.isActive ? overlay : undefined;
  if (engine && !live) return unavailable('SESSION_OWNER_UNAVAILABLE');
  const stamp = historyFileStamp(id, meta.transcriptFormat);
  // The active V2 projection is captured synchronously. Do not materialize
  // the entire live transcript a second time just to read its revision.
  let stored: SessionMessage[] = [];
  if (!live || meta.transcriptFormat !== 2) {
    stored = await storedHistoryRows(meta);
    if ((engine && currentRevision() !== live?.snapshotRevision) || stamp !== historyFileStamp(id, meta.transcriptFormat))
      return unavailable();
    visible(input);
  }
  const merged = live
    ? mergeSessionMessagesByIdentity(stored, live.inMemoryMessages, live.liveStreamingMessage)
    : stored;
  const rows = historyRows(merged);
  const version = digest(JSON.stringify([id, stamp, live?.snapshotRevision, rows.map((r) => [r.id, r.fingerprint])]));
  const result = historyWindow(rows, input, version);
  if (!input.verify && (!live || live.snapshotRevision != null)) {
    release();
    selection = { id, stamp, revision: live?.snapshotRevision ?? null, rows, version, timer: setTimeout(release, 30000).unref() };
  }
  return { success: true, window: result };
}

export async function readHistoryWindow(raw: HistoryWindowRequest): Promise<HistoryWindow> {
  const input = historyWindowSchema.parse(raw);
  if (!input.release) visible(input);
  const result = await readSessionTextPage({ sessionId: input.sessionId, projection: 'desktop', window: input }, () =>
    localHistoryWindow(input.sessionId, input),
  );
  if (input.release) return { sessionId: input.sessionId, version: '', rows: [] };
  const data = result.window as HistoryWindow;
  if (!data || data.sessionId !== input.sessionId || !Array.isArray(data.rows)) return unavailable();
  visible(input);
  return data;
}
