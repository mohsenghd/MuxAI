// Usage objects of the profile-driven adapter, to the non-overlapping categories of
// docs/planning/05-financial-rules.md. Owner: NOVA.
import type { NormalizedUsage, UsageParserId } from '@muxai/contracts';
import { count, isRecord } from '../../adapters/http.ts';
import { normalizeOpenAiUsage } from '../../adapters/openai-compatible.ts';

/**
 * DeepSeek splits the prompt itself: `prompt_tokens` = cache hits + cache misses. Without a usable
 * split the general reading applies, which counts what is not reported as cached at the full price.
 * https://api-docs.deepseek.com/api/create-chat-completion (read 2026-12-24)
 */
export function normalizeDeepSeekUsage(raw: unknown): NormalizedUsage | null {
  const usage = normalizeOpenAiUsage(raw);
  if (!usage || !isRecord(raw)) return usage;
  const hit = count(raw.prompt_cache_hit_tokens);
  const miss = count(raw.prompt_cache_miss_tokens);
  if (hit === null || miss === null || hit + miss !== count(raw.prompt_tokens)) return usage;
  return { ...usage, inputTokens: miss, cachedInputTokens: hit, cacheWriteTokens: 0 };
}

export const USAGE_READERS: Record<UsageParserId, (raw: unknown) => NormalizedUsage | null> = {
  openai_usage: normalizeOpenAiUsage,
  deepseek_usage: normalizeDeepSeekUsage,
};
