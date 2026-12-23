// Alert thresholds: percent of the funded credit or of the budget that is used.
import type { NanoUsd } from '@muxai/contracts';

export const ALERT_THRESHOLDS = [100, 90, 70] as const;
export const LOWEST_THRESHOLD = ALERT_THRESHOLDS[2];
export type AlertThreshold = (typeof ALERT_THRESHOLDS)[number];

/** Highest threshold reached, or 0. Exact: no rounding up to a threshold. */
export function thresholdReached(used: NanoUsd, total: NanoUsd): AlertThreshold | 0 {
  if (total <= 0n) return 0;
  return ALERT_THRESHOLDS.find((percent) => used * 100n >= total * BigInt(percent)) ?? 0;
}
