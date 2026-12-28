import { randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isPendingSessionId } from '../../shared/constants';
import { createTranscriptProjection, fromStoredTranscriptMessage } from '../../shared/sessionTranscript';
import { isValidProductSessionId } from '../../shared/transcriptFormat';
import { workspacePathsEqual } from '../../shared/workspacePath';
import { readMetadata, writeMetadata } from '../session-index';
import type { SessionMessage, SessionMetadata } from '../types/session';
import { readTranscriptFile, TranscriptFile } from './file';

async function regularFile(path: string) {
  const info = await lstat(path, { bigint: true }).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info) return null;
  if (!info.isFile()) throw new Error('Unexpected transcript file type');
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/');
}

export function isLegacyMessage(value: unknown): value is SessionMessage {
  if (!value || typeof value !== 'object') return false;
  const { role, content } = value as Partial<SessionMessage>;
  return (role === 'user' || role === 'assistant') && typeof content === 'string';
}

function decode(bytes: Uint8Array) {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

// The converter, read-only previews and the fallback writer must agree about
// ownership. Older JSON snapshots may contain no identity fields at all.
export function parseLegacySnapshot(bytes: Uint8Array, id: string, owner: SessionMetadata | null): SessionMessage[] {
  const data = JSON.parse(decode(bytes));
  if (!Array.isArray(data?.messages) || !data.messages.every(isLegacyMessage)) {
    throw new Error('Malformed legacy session messages');
  }
  const wrongWorkspace = data.projectId && owner?.projectId
    ? data.projectId !== owner.projectId
    : data.agentDir != null && owner && !workspacePathsEqual(data.agentDir, owner.agentDir);
  if ((data.id != null && data.id !== id) || wrongWorkspace) throw new Error('Conflicting legacy session identity');
  return data.messages;
}

// Never publish a filtered projection over a partial V1 source.
async function legacyProjection(path: string, owner: SessionMetadata) {
  const bytes = await readFile(path);
  const rows = path.endsWith('.json')
    ? parseLegacySnapshot(bytes, owner.id, owner)
    : decode(bytes).split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
  const projection = createTranscriptProjection();
  for (const row of rows) {
    if (!isLegacyMessage(row)) throw new Error('Invalid legacy message');
    const id = row.id ?? randomUUID();
    if (!id || typeof id !== 'string' || projection.messages.has(id)) throw new Error('Invalid legacy message ID');
    projection.messages.set(id, fromStoredTranscriptMessage({ ...row, id, timestamp: row.timestamp ?? '' }));
  }
  return projection;
}

function canUpgrade(row: SessionMetadata) {
  // An unfinished edit must settle against the format in which it was issued.
  return row.transcriptFormat === undefined && !isPendingSessionId(row.id)
    && row.materializationState !== 'prepared' && !row.pendingConversationMutation && !row.pendingDshMutation;
}

// Called only under the activation owner's transcript lock. Publication
// precedes the short SQLite transaction so the next activation can adopt
// a fully written V2 after a crash.
export async function upgradeLegacyTranscriptLocked(root: string, id: string): Promise<void> {
  if (!isValidProductSessionId(id)) return;
  const [before] = readMetadata([id]);
  if (!before || !canUpgrade(before)) return;
  const filePath = join(root, 'sessions-v2', id + '.jsonl');
  try {
    if (await regularFile(filePath)) {
      // Includes interrupted publication. The reader checks the Session ID,
      // generation and complete baseline. Never overwrite a foreign V2.
      const existing = await readTranscriptFile(filePath, id);
      if (existing.tail === 'invalid') throw new Error('Invalid V2 transcript');
    } else {
      const lines = join(root, 'sessions', id + '.jsonl');
      const snapshot = join(root, 'sessions', id + '.json');
      const [jsonl, json] = await Promise.all([regularFile(lines), regularFile(snapshot)]);
      if (jsonl && json) throw new Error('Multiple legacy sources');
      const source = jsonl ? lines : snapshot;
      // Imported, unused sessions have metadata but no body. Give their
      // first message a V2 writer too, without creating any V1 files.
      const projection = jsonl || json ? await legacyProjection(source, before) : createTranscriptProjection();
      const generation = randomUUID();
      const file = new TranscriptFile({
        sessionId: id, filePath, generation, allowCreate: true,
        // The outer lock already serializes all V1 and V2 writers.
        withLock: run => run(),
        prepareReplacement: async () => {
          if (await regularFile(filePath) || await regularFile(source) !== (jsonl ?? json)
            || await regularFile(jsonl ? snapshot : lines)) {
            throw new Error('Legacy history changed during conversion');
          }
        },
      });
      try { await file.replace({ generation, revision: 0 }, projection, 0); }
      catch (error) { await file.discardCandidate(); throw error; }
    }
    await writeMetadata(tx => {
      const [current] = tx.select([id]);
      if (!current || !canUpgrade(current) || current.createdAt !== before.createdAt || current.agentDir !== before.agentDir) {
        throw new Error('Legacy session changed during conversion');
      }
      tx.save([{ ...current, transcriptFormat: 2 }]);
    });
  } catch (error) {
    // Only the unchanged legacy source may continue on V1. A published
    // candidate must first be reconciled, never create divergent appends.
    console.warn('[SessionStore] Legacy upgrade deferred', { id, reason: (error as NodeJS.ErrnoException)?.code ?? 'unverified' });
  }
}
