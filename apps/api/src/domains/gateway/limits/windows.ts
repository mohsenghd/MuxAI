import type { RateLimitWindow } from '@muxai/contracts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Sliding windows built from buckets. A bucket counts until all of it has left the window, so a
 * limit is never exceeded in any true window; the price is that usage is released up to one bucket
 * late (1/12 of the window or less).
 */
export const WINDOWS: Record<RateLimitWindow, { sizeMs: number; bucketMs: number }> = {
  '1m': { sizeMs: MINUTE, bucketMs: 5_000 },
  '5m': { sizeMs: 5 * MINUTE, bucketMs: 30_000 },
  '1h': { sizeMs: HOUR, bucketMs: 5 * MINUTE },
  '1d': { sizeMs: DAY, bucketMs: HOUR },
  '7d': { sizeMs: 7 * DAY, bucketMs: 6 * HOUR },
  '30d': { sizeMs: 30 * DAY, bucketMs: DAY },
};
