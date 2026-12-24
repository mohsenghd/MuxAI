// Request cost from usage and unit prices. Numerators are summed over every billing dimension
// and divided exactly once.
import { BPS_DENOMINATOR, TOKENS_PER_PRICE_UNIT } from '@muxai/contracts';
import type { NanoUsd, NormalizedUsage, UnitPrices, UsageEstimate } from '@muxai/contracts';
import { assertBps, countToBigInt, divCeil, divHalfUp, secondsToMillis } from './integer.ts';

export type OptionalPriceDimension =
  'perImage' | 'perAudioSecond' | 'perVideoSecond' | 'perRequest';

/** Exact integer quantities. Durations are in milliseconds. */
export interface BillableQuantities {
  inputTokens: bigint;
  cachedInputTokens: bigint;
  cacheWriteTokens: bigint;
  outputTokens: bigint;
  images: bigint;
  audioMs: bigint;
  videoMs: bigint;
  requests: bigint;
}

/** Reasoning tokens are a subset of output tokens and are deliberately not billed again. */
export function billableQuantities(usage: NormalizedUsage): BillableQuantities {
  return {
    inputTokens: countToBigInt(usage.inputTokens, 'inputTokens'),
    cachedInputTokens: countToBigInt(usage.cachedInputTokens, 'cachedInputTokens'),
    cacheWriteTokens: countToBigInt(usage.cacheWriteTokens, 'cacheWriteTokens'),
    outputTokens: countToBigInt(usage.outputTokens, 'outputTokens'),
    images: countToBigInt(usage.images, 'images'),
    audioMs: secondsToMillis(usage.audioSeconds, 'audioSeconds'),
    videoMs: secondsToMillis(usage.videoSeconds, 'videoSeconds'),
    requests: countToBigInt(usage.requests, 'requests'),
  };
}

/** True when nothing except the request count was consumed. */
export function isZeroUsage(usage: NormalizedUsage): boolean {
  const { requests: _requests, ...rest } = billableQuantities(usage);
  return Object.values(rest).every((quantity) => quantity === 0n);
}

/**
 * Consumed dimensions that have no unit price. Callers must treat these as unknown, never as
 * free. A missing `perRequest` price is not listed: it means there is no request fee.
 */
export function unpricedDimensions(
  q: BillableQuantities,
  prices: UnitPrices,
): OptionalPriceDimension[] {
  const missing: OptionalPriceDimension[] = [];
  if (q.images > 0n && prices.perImage === undefined) missing.push('perImage');
  if (q.audioMs > 0n && prices.perAudioSecond === undefined) missing.push('perAudioSecond');
  if (q.videoMs > 0n && prices.perVideoSecond === undefined) missing.push('perVideoSecond');
  return missing;
}

/** Cost numerator over TOKENS_PER_PRICE_UNIT (1,000,000). */
function costNumerator(q: BillableQuantities, prices: UnitPrices): bigint {
  assertPrices(prices);
  const perMillisecond = TOKENS_PER_PRICE_UNIT / 1000n;
  return (
    q.inputTokens * prices.input +
    q.cachedInputTokens * prices.cachedInput +
    q.cacheWriteTokens * prices.cacheWrite +
    q.outputTokens * prices.output +
    q.images * (prices.perImage ?? 0n) * TOKENS_PER_PRICE_UNIT +
    q.requests * (prices.perRequest ?? 0n) * TOKENS_PER_PRICE_UNIT +
    q.audioMs * (prices.perAudioSecond ?? 0n) * perMillisecond +
    q.videoMs * (prices.perVideoSecond ?? 0n) * perMillisecond
  );
}

export function assertPrices(prices: UnitPrices): void {
  for (const [dimension, price] of Object.entries(prices) as [string, bigint | undefined][]) {
    if (price !== undefined && (typeof price !== 'bigint' || price < 0n)) {
      throw new RangeError(`unit price "${dimension}" must be a non-negative bigint`);
    }
  }
}

/** What the customer pays: rounds up to the next nUSD. */
export function customerCharge(usage: NormalizedUsage, prices: UnitPrices): NanoUsd {
  return divCeil(costNumerator(billableQuantities(usage), prices), TOKENS_PER_PRICE_UNIT);
}

/** What the supplier costs us: rounds half up. */
export function supplierCost(usage: NormalizedUsage, unitCosts: UnitPrices): NanoUsd {
  return supplierCostOf(billableQuantities(usage), unitCosts);
}

/** The same for quantities summed over many requests. */
export function supplierCostOf(quantities: BillableQuantities, unitCosts: UnitPrices): NanoUsd {
  return divHalfUp(costNumerator(quantities, unitCosts), TOKENS_PER_PRICE_UNIT);
}

/** The same, rounded up: a bound that is held before the usage is known. */
export function supplierCostCeiling(
  quantities: BillableQuantities,
  unitCosts: UnitPrices,
): NanoUsd {
  return divCeil(costNumerator(quantities, unitCosts), TOKENS_PER_PRICE_UNIT);
}

function estimateQuantities(estimate: UsageEstimate): BillableQuantities {
  return {
    inputTokens: countToBigInt(estimate.inputTokens, 'estimate.inputTokens'),
    cachedInputTokens: 0n,
    cacheWriteTokens: 0n,
    outputTokens: countToBigInt(estimate.maxOutputTokens, 'estimate.maxOutputTokens'),
    images: countToBigInt(estimate.images ?? 0, 'estimate.images'),
    audioMs: secondsToMillis(estimate.audioSeconds ?? 0, 'estimate.audioSeconds'),
    videoMs: secondsToMillis(estimate.videoSeconds ?? 0, 'estimate.videoSeconds'),
    requests: 1n,
  };
}

export function unpricedEstimateDimensions(
  estimate: UsageEstimate,
  prices: UnitPrices,
): OptionalPriceDimension[] {
  return unpricedDimensions(estimateQuantities(estimate), prices);
}

/**
 * Upper bound reserved before execution. Which input tokens will be cache reads or writes is not
 * known yet, so all input is taken at the dearest input-side price.
 */
export function maximumAuthorizedCost(estimate: UsageEstimate, prices: UnitPrices): NanoUsd {
  let input = prices.input;
  if (prices.cachedInput > input) input = prices.cachedInput;
  if (prices.cacheWrite > input) input = prices.cacheWrite;
  return divCeil(
    costNumerator(estimateQuantities(estimate), { ...prices, input }),
    TOKENS_PER_PRICE_UNIT,
  );
}

/** Unit prices after a volume discount. Each unit price is rounded up once. */
export function discountedPrices(prices: UnitPrices, discountBps: number): UnitPrices {
  const rest = BPS_DENOMINATOR - assertBps(discountBps, 9_999, 'discount');
  const result = { ...prices };
  for (const dimension of Object.keys(prices) as (keyof UnitPrices)[]) {
    const price = prices[dimension];
    if (price !== undefined) result[dimension] = divCeil(price * rest, BPS_DENOMINATOR);
  }
  return result;
}
