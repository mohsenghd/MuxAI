// The most a request can have cost at its suppliers while the split of an overflow is not known.
import { AppError, formatNanoUsd, type NanoUsd } from '@muxai/contracts';
import type { UsageAttempt } from '@muxai/database';

type CostedAttempt = Pick<
  UsageAttempt,
  'supplierCost' | 'overflowSplit' | 'overflowExposure' | 'overflowResolvedCost'
>;

/** What {@link boundOf} reads. */
export const BOUND_COLUMNS = {
  supplierCost: true,
  overflowSplit: true,
  overflowExposure: true,
  overflowResolvedCost: true,
} as const;

export const isOpenOverflow = ({ overflowSplit, overflowResolvedCost }: CostedAttempt): boolean =>
  overflowSplit === 'UNKNOWN' && overflowResolvedCost === null;

export interface CostBound {
  /** Worst case of the open overflow alone. */
  overflowExposure: NanoUsd;
  /** The same plus the known attempts. `null` = another attempt is open too, so nothing bounds it. */
  supplierCostBound: NanoUsd | null;
}

/** `null` = no overflow is open. */
export function boundOf(attempts: readonly CostedAttempt[]): CostBound | null {
  const open = attempts.filter(isOpenOverflow);
  if (open.length === 0) return null;
  const overflowExposure = open.reduce((sum, a) => sum + (a.overflowExposure ?? 0n), 0n);
  const others = attempts.filter((attempt) => !isOpenOverflow(attempt));
  return {
    overflowExposure,
    supplierCostBound: others.some(({ supplierCost }) => supplierCost === null)
      ? null
      : others.reduce((sum, a) => sum + (a.supplierCost ?? 0n), overflowExposure),
  };
}

/** The two fields of both reconciliation lists. */
export function boundFields(attempts: readonly CostedAttempt[]) {
  const bound = boundOf(attempts);
  const limit = bound?.supplierCostBound ?? null;
  return {
    overflowExposure: bound && formatNanoUsd(bound.overflowExposure),
    supplierCostBound: limit === null ? null : formatNanoUsd(limit),
  };
}

/**
 * A figure above the worst case is a slip of the pen or a price nobody told us about. The second is
 * real money, so it can be booked, but only when the operator says so. Returns whether it is above.
 */
export function assertWithinBound(
  attempts: readonly CostedAttempt[],
  supplierCost: NanoUsd,
  confirmed: boolean,
): boolean {
  const limit = boundOf(attempts)?.supplierCostBound ?? null;
  if (limit === null || supplierCost <= limit) return false;
  if (confirmed) return true;
  throw AppError.conflict(
    'SUPPLIER_COST_ABOVE_BOUND',
    'The stated cost is more than this request can have cost at the rates on file',
    { supplierCostBound: formatNanoUsd(limit) },
  );
}
