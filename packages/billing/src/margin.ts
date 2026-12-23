// Gross margin is profit over revenue. It is not markup (profit over cost).
import { BPS_DENOMINATOR } from '@muxai/contracts';
import type { NanoUsd, UnitPrices } from '@muxai/contracts';
import { assertBps, divCeil, divFloor } from './integer.ts';

/** A 100 % margin target has no finite price. */
export const MAX_TARGET_MARGIN_BPS = 9_999;

export function landedCost(supplierCostAmount: NanoUsd, procurementFees: NanoUsd): NanoUsd {
  if (supplierCostAmount < 0n || procurementFees < 0n) {
    throw new RangeError('costs must not be negative');
  }
  return supplierCostAmount + procurementFees;
}

export function grossProfit(netRevenue: NanoUsd, landed: NanoUsd): NanoUsd {
  return netRevenue - landed;
}

/**
 * Gross margin in basis points, rounded down so a margin is never overstated.
 * `null` when there is no revenue: the ratio is undefined, not zero.
 */
export function grossMarginBps(netRevenue: NanoUsd, landed: NanoUsd): bigint | null {
  if (netRevenue <= 0n) return null;
  return divFloor(grossProfit(netRevenue, landed) * BPS_DENOMINATOR, netRevenue);
}

/** ceil(landed x 10000 / (10000 - target)) */
export function minimumSellingPrice(landed: NanoUsd, targetMarginBps: number): NanoUsd {
  if (landed < 0n) throw new RangeError('landed cost must not be negative');
  const target = assertBps(targetMarginBps, MAX_TARGET_MARGIN_BPS, 'target margin');
  return divCeil(landed * BPS_DENOMINATOR, BPS_DENOMINATOR - target);
}

/**
 * Highest landed unit cost that still meets the target at this price. Exact inverse of
 * `minimumSellingPrice`: cost <= maximumLandedCost(p) if and only if minimumSellingPrice(cost) <= p.
 */
export function maximumLandedCost(price: NanoUsd, targetMarginBps: number): NanoUsd {
  if (price < 0n) throw new RangeError('price must not be negative');
  const target = assertBps(targetMarginBps, MAX_TARGET_MARGIN_BPS, 'target margin');
  return divFloor(price * (BPS_DENOMINATOR - target), BPS_DENOMINATOR);
}

/**
 * Margin guard per billing dimension. A dimension the customer has no price for stays absent:
 * a route that bills for it cannot be proven profitable.
 */
export function maxLandedUnitCosts(prices: UnitPrices, targetMarginBps: number): UnitPrices {
  const cap = (price: NanoUsd) => maximumLandedCost(price, targetMarginBps);
  const result: UnitPrices = {
    input: cap(prices.input),
    cachedInput: cap(prices.cachedInput),
    cacheWrite: cap(prices.cacheWrite),
    output: cap(prices.output),
  };
  if (prices.perImage !== undefined) result.perImage = cap(prices.perImage);
  if (prices.perAudioSecond !== undefined) result.perAudioSecond = cap(prices.perAudioSecond);
  if (prices.perVideoSecond !== undefined) result.perVideoSecond = cap(prices.perVideoSecond);
  if (prices.perRequest !== undefined) result.perRequest = cap(prices.perRequest);
  return result;
}
