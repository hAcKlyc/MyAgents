/** Readers follow the published format. Only the V1 upgrade can change it. */
export type TranscriptFormatDecision = 'legacy' | 'v2' | 'conflict' | 'unsupported' | 'unindexed';

export function resolveTranscriptFormat(input: {
  metadataExists: boolean;
  transcriptFormat?: unknown;
  legacyFileExists: boolean;
  v2FileExists: boolean;
}): TranscriptFormatDecision {
  if (!input.metadataExists) return 'unindexed';
  if (input.transcriptFormat !== undefined && input.transcriptFormat !== 2) return 'unsupported';
  // A V1 copy can contain independent messages. Leave it alone and use the
  // indexed V2 file, including its normal validation and recovery rules.
  if (input.transcriptFormat === 2) return input.legacyFileExists && !input.v2FileExists ? 'conflict' : 'v2';
  return input.v2FileExists ? 'conflict' : 'legacy';
}

export function isValidProductSessionId(sessionId: string): boolean {
  return /^[a-zA-Z0-9-]+$/.test(sessionId) && sessionId.length < 100;
}
