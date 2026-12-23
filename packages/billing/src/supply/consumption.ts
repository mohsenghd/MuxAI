// Consumption of an account in the unit its allowance is counted in.
import type { QuotaUnit } from '@muxai/contracts';
import type { BillableQuantities } from '../pricing.ts';

export const totalTokens = (q: BillableQuantities): bigint =>
  q.inputTokens + q.cachedInputTokens + q.cacheWriteTokens + q.outputTokens;

/** `null` for units that cannot be measured from usage: credits, inference units, custom. */
export function consumedUnits(q: BillableQuantities, unit: QuotaUnit): bigint | null {
  switch (unit) {
    case 'REQUESTS':
      return q.requests;
    case 'TOKENS_TOTAL':
      return totalTokens(q);
    case 'TOKENS_INPUT':
      return q.inputTokens + q.cachedInputTokens + q.cacheWriteTokens;
    case 'TOKENS_OUTPUT':
      return q.outputTokens;
    case 'IMAGES':
      return q.images;
    case 'AUDIO_MS':
      return q.audioMs;
    case 'VIDEO_MS':
      return q.videoMs;
    case 'INFERENCE_UNITS':
    case 'CREDITS':
    case 'CUSTOM':
      return null;
  }
}
