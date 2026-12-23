import type { CapacityEstimate, UsageEstimate } from '@muxai/contracts';

const milliseconds = (seconds: number): number => Math.ceil(seconds * 1_000);

/** What the capacity engine is asked to hold for a request. */
export const capacityEstimate = (estimate: UsageEstimate): CapacityEstimate => ({
  requests: 1,
  inputTokens: estimate.inputTokens,
  maxOutputTokens: estimate.maxOutputTokens,
  ...(estimate.images ? { images: estimate.images } : {}),
  ...(estimate.audioSeconds ? { audioMs: milliseconds(estimate.audioSeconds) } : {}),
  ...(estimate.videoSeconds ? { videoMs: milliseconds(estimate.videoSeconds) } : {}),
});
