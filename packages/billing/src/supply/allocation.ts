// Splits the recognized fixed cost of an account over its usage at the end of a period.
import type { NanoUsd } from '@muxai/contracts';
import { divFloor } from '../integer.ts';

export interface UsageShare {
  /** Model, customer, or a pair of them. Unique. */
  id: string;
  consumedUnits: bigint;
  /** Consumed units x planning rate; `null` = no rate, hence no cap. */
  cap: NanoUsd | null;
}

export interface PeriodAllocation {
  /** One per share, in the order given. */
  allocations: { id: string; amount: NanoUsd }[];
  /** What no usage carries. Shown as its own line, never spread over requests. */
  unusedCapacityCost: NanoUsd;
}

/**
 * In proportion to consumed units. The integer remainder goes to the largest share (ties: lowest
 * ID); then every share is cut to its cap. Allocations and unused cost add up to `recognized`
 * exactly. Without usage, or when refunds exceed the cost, everything is unused capacity cost.
 */
export function allocateRecognizedCost(
  recognized: NanoUsd,
  shares: readonly UsageShare[],
): PeriodAllocation {
  if (new Set(shares.map((share) => share.id)).size !== shares.length) {
    throw new RangeError('share IDs must be unique');
  }
  let units = 0n;
  let largest: UsageShare | undefined;
  for (const share of shares) {
    if (share.consumedUnits < 0n || (share.cap !== null && share.cap < 0n)) {
      throw new RangeError('consumed units and caps must not be negative');
    }
    units += share.consumedUnits;
    if (
      !largest ||
      share.consumedUnits > largest.consumedUnits ||
      (share.consumedUnits === largest.consumedUnits && share.id < largest.id)
    ) {
      largest = share;
    }
  }
  if (units === 0n || recognized <= 0n) {
    return {
      allocations: shares.map(({ id }) => ({ id, amount: 0n })),
      unusedCapacityCost: recognized,
    };
  }
  const proportional = shares.map((share) => divFloor(recognized * share.consumedUnits, units));
  const remainder = recognized - proportional.reduce((total, amount) => total + amount, 0n);
  let used = 0n;
  const allocations = shares.map((share, index) => {
    const amount = (proportional[index] ?? 0n) + (share === largest ? remainder : 0n);
    const capped = share.cap !== null && share.cap < amount ? share.cap : amount;
    used += capped;
    return { id: share.id, amount: capped };
  });
  return { allocations, unusedCapacityCost: recognized - used };
}
