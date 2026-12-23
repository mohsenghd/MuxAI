import { z } from 'zod';

const count = z.number().int().nonnegative();

/**
 * Provider-independent usage. Categories do NOT overlap:
 * - inputTokens: uncached prompt tokens only
 * - cachedInputTokens: cache reads
 * - cacheWriteTokens: cache writes, where the provider bills them
 * - outputTokens: all generated tokens, including reasoning
 * - reasoningTokens: informational subset of outputTokens; never billed again
 */
export const normalizedUsageSchema = z.object({
  inputTokens: count,
  cachedInputTokens: count,
  cacheWriteTokens: count,
  outputTokens: count,
  reasoningTokens: count,
  images: count,
  audioSeconds: z.number().nonnegative(),
  videoSeconds: z.number().nonnegative(),
  requests: count,
  source: z.enum(['provider', 'estimated', 'unknown']),
});
export type NormalizedUsage = z.infer<typeof normalizedUsageSchema>;

export function emptyUsage(source: NormalizedUsage['source'] = 'unknown'): NormalizedUsage {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    images: 0,
    audioSeconds: 0,
    videoSeconds: 0,
    requests: 0,
    source,
  };
}
