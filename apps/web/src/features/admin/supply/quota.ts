// Pure helpers for quota windows. Quantities are whole-number strings and stay in BigInt.
import type { QuotaWindowDto } from '@muxai/contracts';

export const WINDOW_BUCKETS = ['short', 'weekly', 'monthly'] as const;
export type WindowBucket = (typeof WINDOW_BUCKETS)[number];

const DAY = 86_400_000;

/**
 * By the size of the window: up to two days is short, up to ten is weekly, longer is monthly.
 * The defined size or calendar unit decides; without either, the period now running does.
 */
export function bucketOf(window: Pick<QuotaWindowDto, 'windowStart' | 'windowEnd' | 'windowSeconds' | 'calendarUnit'>, now = Date.now()): WindowBucket {
  if (window.calendarUnit) return window.calendarUnit === 'DAY' ? 'short' : window.calendarUnit === 'WEEK' ? 'weekly' : 'monthly';
  const end = window.windowEnd ? Date.parse(window.windowEnd) : now;
  const length = window.windowSeconds !== null ? window.windowSeconds * 1000 : end - Date.parse(window.windowStart);
  return length <= 2 * DAY ? 'short' : length <= 10 * DAY ? 'weekly' : 'monthly';
}

/** Consumed plus reserved, in basis points of the allowance, capped at 10000. */
export function usedBps(window: Pick<QuotaWindowDto, 'allowance' | 'consumed' | 'reserved'>): number {
  const allowance = BigInt(window.allowance);
  if (allowance === 0n) return 10_000;
  const bps = ((BigInt(window.consumed) + BigInt(window.reserved)) * 10_000n) / allowance;
  return Number(bps > 10_000n ? 10_000n : bps);
}

/** The fullest window of each bucket. */
export function tightestByBucket(windows: QuotaWindowDto[], now = Date.now()): Partial<Record<WindowBucket, QuotaWindowDto>> {
  const result: Partial<Record<WindowBucket, QuotaWindowDto>> = {};
  for (const window of windows) {
    const bucket = bucketOf(window, now);
    const current = result[bucket];
    if (!current || usedBps(window) > usedBps(current)) result[bucket] = window;
  }
  return result;
}

/** Whether a figure may be drawn as fact. Anything else is visibly marked as an estimate. */
export function isEstimate(window: Pick<QuotaWindowDto, 'usageSource' | 'confidence'>): boolean {
  return window.usageSource === 'ESTIMATED' || window.confidence === 'LOW';
}
