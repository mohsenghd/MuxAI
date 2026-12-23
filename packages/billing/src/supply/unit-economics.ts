// Ratios of a supply account. Without a denominator a ratio is `null`: undefined, not zero.
import { BPS_DENOMINATOR, TOKENS_PER_PRICE_UNIT } from '@muxai/contracts';
import type { NanoUsd } from '@muxai/contracts';
import { divHalfUp } from '../integer.ts';
import { minimumSellingPrice } from '../margin.ts';

/**
 * numerator / denominator in basis points, rounded half up. `grossMarginBps` of the customer
 * ledger rounds down instead; its stored results must not change.
 */
export function ratioBps(numerator: NanoUsd, denominator: NanoUsd): bigint | null {
  return denominator <= 0n ? null : divHalfUp(numerator * BPS_DENOMINATOR, denominator);
}

/** nUSD per 1M consumed units, rounded half up. */
export function perMillionUnits(amount: NanoUsd, consumedUnits: bigint): NanoUsd | null {
  return consumedUnits <= 0n ? null : divHalfUp(amount * TOKENS_PER_PRICE_UNIT, consumedUnits);
}

/** ceil(landed x 10000 / (10000 - target)): the net revenue that reaches the target margin. */
export const targetRevenue = minimumSellingPrice;

export interface AccountResult {
  grossProfit: NanoUsd;
  /** Gross profit / attributed net revenue. */
  grossMarginBps: bigint | null;
  /** Gross profit / total landed cost. */
  returnOnCostBps: bigint | null;
}

export function accountResult(figures: {
  attributedNetRevenue: NanoUsd;
  recognizedExpense: NanoUsd;
  incrementalExpense: NanoUsd;
  landedCost: NanoUsd;
}): AccountResult {
  const profit =
    figures.attributedNetRevenue - figures.recognizedExpense - figures.incrementalExpense;
  return {
    grossProfit: profit,
    grossMarginBps: ratioBps(profit, figures.attributedNetRevenue),
    returnOnCostBps: ratioBps(profit, figures.landedCost),
  };
}
