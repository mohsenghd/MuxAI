// Metered use beyond a prepaid amount (HYBRID capacity). The part inside the prepaid amount is paid
// for already; only the part beyond it costs something more, at the metered rate of the connection.
import type { CapacityEstimate, NanoUsd, UnitPrices } from '@muxai/contracts';
import { countToBigInt } from '../integer.ts';
import {
  supplierCostCeiling,
  supplierCostOf,
  unpricedDimensions,
  type BillableQuantities,
} from '../pricing.ts';
import { planningRate, type PlanningInputs } from './planning.ts';

const DIMENSIONS = [
  'inputTokens',
  'cachedInputTokens',
  'cacheWriteTokens',
  'outputTokens',
  'images',
  'audioMs',
  'videoMs',
  'requests',
] as const satisfies readonly (keyof BillableQuantities)[];

/** What is left of `total` without `part`; `null` when `part` is not contained in it. */
export function withoutPart(
  total: BillableQuantities,
  part: BillableQuantities,
): BillableQuantities | null {
  const rest = { ...total };
  for (const key of DIMENSIONS) {
    rest[key] -= part[key];
    if (rest[key] < 0n) return null;
  }
  return rest;
}

/** Cost at the metered rate, rounded half up once. `null` = a used dimension has no price. */
export function meteredCost(quantities: BillableQuantities, unitCosts: UnitPrices): NanoUsd | null {
  return unpricedDimensions(quantities, unitCosts).length > 0
    ? null
    : supplierCostOf(quantities, unitCosts);
}

/**
 * The most a request can cost when all of it lands beyond the prepaid amount: what is held against
 * the overflow cap before dispatch. Input is taken at the dearest input-side rate, because cache
 * reads and writes are not known yet. Rounded up. `null` = a dimension has no price: no bound.
 */
export function worstCaseOverflowCost(
  estimate: CapacityEstimate,
  unitCosts: UnitPrices,
): NanoUsd | null {
  const quantities: BillableQuantities = {
    inputTokens: countToBigInt(estimate.inputTokens, 'estimate.inputTokens'),
    cachedInputTokens: 0n,
    cacheWriteTokens: 0n,
    outputTokens: countToBigInt(estimate.maxOutputTokens, 'estimate.maxOutputTokens'),
    images: countToBigInt(estimate.images ?? 0, 'estimate.images'),
    audioMs: countToBigInt(estimate.audioMs ?? 0, 'estimate.audioMs'),
    videoMs: countToBigInt(estimate.videoMs ?? 0, 'estimate.videoMs'),
    requests: countToBigInt(estimate.requests, 'estimate.requests'),
  };
  if (unpricedDimensions(quantities, unitCosts).length > 0) return null;
  let { input } = unitCosts;
  if (unitCosts.cachedInput > input) input = unitCosts.cachedInput;
  if (unitCosts.cacheWrite > input) input = unitCosts.cacheWrite;
  return supplierCostCeiling(quantities, { ...unitCosts, input });
}

/**
 * Value of the unused units of a term at the planning rate, never more than was paid for the term:
 * the rate expects part of the allowance to stay unused, so all units at it would exceed the cost.
 * Analytic, never an expense.
 */
export function prepaidRemainingValue(inputs: PlanningInputs, remainingUnits: bigint): NanoUsd {
  if (remainingUnits <= 0n || inputs.landedCost <= 0n) return 0n;
  const value = planningRate(inputs, remainingUnits);
  return value < inputs.landedCost ? value : inputs.landedCost;
}
