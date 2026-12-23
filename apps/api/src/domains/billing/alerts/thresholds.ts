// Alert thresholds: percent of the funded credit, budget or allowance that is used.
import type { NanoUsd } from '@muxai/contracts';
import type { Tx } from '../database.ts';

/** Fixed for subscription allowances; the default of the wallet and budget settings. */
export const ALERT_THRESHOLDS = [70, 90, 100] as const;
export const LOWEST_THRESHOLD = ALERT_THRESHOLDS[0];

/** Highest threshold reached, or 0. Exact: no rounding up to a threshold. */
export function thresholdReached(
  used: NanoUsd,
  total: NanoUsd,
  thresholds: readonly number[] = ALERT_THRESHOLDS,
): number {
  if (total <= 0n) return 0;
  return thresholds.reduce(
    (highest, percent) =>
      percent > highest && used * 100n >= total * BigInt(percent) ? percent : highest,
    0,
  );
}

/** The thresholds in force, read in the transaction that spends. */
export async function configuredThresholds(
  tx: Tx,
): Promise<{ wallet: readonly number[]; budget: readonly number[] }> {
  const row = await tx.billingSettings.findUnique({
    where: { id: 'default' },
    select: { walletAlertPercents: true, budgetAlertPercents: true },
  });
  return {
    wallet: row?.walletAlertPercents ?? ALERT_THRESHOLDS,
    budget: row?.budgetAlertPercents ?? ALERT_THRESHOLDS,
  };
}
