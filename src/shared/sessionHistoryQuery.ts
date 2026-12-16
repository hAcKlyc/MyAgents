import { z } from 'zod';

const identifier = z.string().trim().min(1).max(512);
const anchor = identifier.max(256);
export const historyRead = z
  .strictObject({
    sessionId: identifier,
    limit: z.number().int().min(1).max(500).optional(),
    before: anchor.optional(),
    around: anchor.optional(),
    after: anchor.optional(),
    offset: z.number().int().nonnegative().safe().optional(),
  })
  .superRefine(({ limit, before, after, around, offset }, ctx) => {
    if ([before, after, around].filter(Boolean).length > 1)
      ctx.addIssue({ code: 'custom', message: 'Use only one of --around, --before and --after.' });
    if (offset !== undefined && (!around || limit !== undefined))
      ctx.addIssue({ code: 'custom', message: 'Use --offset with --around only, without --limit.' });
  });

const instant = z
  .string()
  .datetime({ offset: true })
  .regex(/T\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/)
  .refine((value) => Number.isFinite(Date.parse(value)));
const firstSearch = z
  .strictObject({
    agentId: identifier.optional(),
    sessionId: identifier.optional(),
    query: z
      .string()
      .trim()
      .min(1)
      .refine(
        (value) => [...value].length <= 256 && value.split(/\s+/u).length <= 8,
        'Search accepts at most 8 keywords and 256 characters.',
      ),
    limit: z.number().int().min(1).max(20).optional(),
    match: z.enum(['all', 'any', 'phrase']).optional(),
    sort: z.enum(['relevance', 'recent']).optional(),
    role: z.enum(['user', 'assistant']).optional(),
    since: instant.optional(),
    until: instant.optional(),
  })
  .refine(
    ({ since, until }) => !since || !until || Date.parse(since) < Date.parse(until),
    '--since must be earlier than --until.',
  );

export const historySearch = z.union([firstSearch, z.strictObject({ cursor: z.string().min(1).max(2048) })]);
export type HistorySearch = z.infer<typeof firstSearch>;
