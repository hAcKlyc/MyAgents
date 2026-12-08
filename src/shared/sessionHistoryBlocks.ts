import type { z } from 'zod';
import type { sessionHistoryBlockSchema } from '@myagents/agent-network-protocol';

export type SessionHistoryBlock = z.infer<typeof sessionHistoryBlockSchema>;

/** Reconstruct the public plain text when the ordered blocks are sent on the wire. */
export function sessionHistoryText(blocks: readonly SessionHistoryBlock[]): string {
  const content = blocks
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n\n');
  return content.trim() ? content : '';
}
