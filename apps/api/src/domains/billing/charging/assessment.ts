// Pure decision: what a finished request means financially. No I/O, no balances.
import {
  customerCharge,
  isZeroUsage,
  supplierCost,
  unpricedDimensions,
  billableQuantities,
} from '@muxai/billing';
import {
  emptyUsage,
  normalizedUsageSchema,
  type NanoUsd,
  type NormalizedUsage,
  type RouteAttempt,
  type SettleInput,
  type UnitPrices,
} from '@muxai/contracts';

export type ReconciliationReason =
  | 'USAGE_UNKNOWN'
  | 'USAGE_ESTIMATED'
  | 'PROVIDER_OUTCOME_UNKNOWN'
  | 'SUPPLIER_COST_UNKNOWN'
  | 'SUPPLIER_COST_ESTIMATED'
  | 'UNPRICED_DIMENSION'
  | 'WRITTEN_OFF'
  | 'SETTLED_AFTER_RELEASE';

export interface AttemptCost {
  attempt: RouteAttempt;
  /** What the supplier charges for this attempt. `null` = unknown. */
  cost: NanoUsd | null;
  /**
   * Fixed-price capacity only: usage at the planning rate. Analytic, never part of a cost total.
   * `null` for metered attempts and when the usage or the rate is not known.
   */
  allocated: NanoUsd | null;
}

export interface Assessment {
  /**
   * charge  — close the reservation with `charge`
   * release — close it in full, nothing is owed
   * hold    — keep the money reserved until someone resolves what happened
   */
  action: 'charge' | 'release' | 'hold';
  usage: NormalizedUsage;
  charge: NanoUsd;
  attempts: AttemptCost[];
  /** `null` when any attempt's cost is unknown. */
  supplierCost: NanoUsd | null;
  knownSupplierCost: NanoUsd;
  reasons: ReconciliationReason[];
}

/** Malformed usage is unknown usage, never zero usage. */
function validUsage(usage: NormalizedUsage | null): NormalizedUsage | null {
  const parsed = normalizedUsageSchema.safeParse(usage);
  if (!parsed.success) return null;
  try {
    billableQuantities(parsed.data);
    return parsed.data;
  } catch {
    return null;
  }
}

/**
 * Refused before any answer: nobody is billed for that unless the supplier reports usage for it.
 * What the gateway notes as usage then is an estimate of the capacity taken, not of work done.
 * An answer that broke off has a first byte, and a silent supplier (timeout) refused nothing.
 */
const isRefusedFreeOfCharge = ({ result, firstByteMs, usage }: RouteAttempt): boolean => {
  const source = usage === null ? null : validUsage(usage)?.source;
  return (
    (result === 'rate_limited' && (source === 'estimated' || source === 'unknown')) ||
    (result === 'error' && source === 'estimated' && firstByteMs === null)
  );
};

function costOfAttempt(attempt: RouteAttempt): { cost: NanoUsd | null; estimated: boolean } {
  if (!attempt.reachedProvider) return { cost: 0n, estimated: false };
  const usage = validUsage(attempt.usage);
  // A rate-limit rejection does no work, so no usage means no cost.
  if (!usage && attempt.usage === null && attempt.result === 'rate_limited') {
    return { cost: 0n, estimated: false };
  }
  const unitCosts = attempt.landedUnitCosts;
  if (!usage || usage.source === 'unknown' || !unitCosts) return { cost: null, estimated: false };
  if (unpricedDimensions(billableQuantities(usage), unitCosts).length > 0) {
    return { cost: null, estimated: false };
  }
  try {
    return { cost: supplierCost(usage, unitCosts), estimated: usage.source === 'estimated' };
  } catch {
    return { cost: null, estimated: false }; // malformed unit costs must not block settlement
  }
}

/**
 * Capacity bought for a fixed price: the price is an expense of the account and was recorded when
 * the term was bought. The attempt itself costs only the per-use fees in `landedUnitCosts`. A
 * dimension without a fee has none. Without any fee the attempt costs exactly nothing more,
 * whatever it used; with one, unknown usage is an unknown cost as for metered supply. A missing
 * planning rate leaves only the analytic figure open.
 */
function costOfFixedAttempt(attempt: RouteAttempt): { cost: NanoUsd | null; estimated: boolean } {
  const fees = attempt.landedUnitCosts;
  if (!fees) return { cost: null, estimated: false };
  const complete: UnitPrices = { ...fees };
  complete.perImage ??= 0n;
  complete.perAudioSecond ??= 0n;
  complete.perVideoSecond ??= 0n;
  complete.perRequest ??= 0n;
  if (Object.values(complete).every((fee) => fee === 0n)) return { cost: 0n, estimated: false };
  return costOfAttempt({ ...attempt, landedUnitCosts: complete });
}

/** Usage at the planning rate, that of a refusal included: it took capacity. `null` = not known. */
function allocatedCost(attempt: RouteAttempt): NanoUsd | null {
  if (!attempt.planningUnitCosts) return null;
  return costOfAttempt({ ...attempt, landedUnitCosts: attempt.planningUnitCosts }).cost;
}

export function assess(input: Omit<SettleInput, 'reservationId'>, prices: UnitPrices): Assessment {
  const reasons = new Set<ReconciliationReason>();
  const usage = validUsage(input.usage) ?? emptyUsage('unknown');
  const malformed = validUsage(input.usage) === null;
  const zero = isZeroUsage(usage);

  const attempts: AttemptCost[] = [];
  let known = 0n;
  for (const attempt of input.attempts) {
    const fixed = attempt.costBasis === 'FIXED_CAPACITY';
    const { cost, estimated } = isRefusedFreeOfCharge(attempt)
      ? { cost: 0n, estimated: false }
      : fixed
        ? costOfFixedAttempt(attempt)
        : costOfAttempt(attempt);
    if (cost === null) reasons.add('SUPPLIER_COST_UNKNOWN');
    else known += cost;
    if (estimated) reasons.add('SUPPLIER_COST_ESTIMATED');
    attempts.push({ attempt, cost, allocated: fixed ? allocatedCost(attempt) : null });
  }
  const costUnknown = attempts.some((a) => a.cost === null);

  // Dispatched, then silence: the provider may have done the work and may still report it.
  const outcomeUnknown = input.attempts.some(
    (a) =>
      a.reachedProvider && a.usage === null && (a.result === 'timeout' || a.result === 'aborted'),
  );

  let action: Assessment['action'] = 'charge';
  let charge = 0n;
  if (zero && usage.source !== 'provider' && outcomeUnknown) {
    action = 'hold';
    reasons.add('PROVIDER_OUTCOME_UNKNOWN');
  } else if (usage.source === 'unknown' && (malformed || !zero || input.outcome !== 'failed')) {
    action = 'hold';
    reasons.add('USAGE_UNKNOWN');
  } else if (zero && input.outcome === 'failed') {
    action = 'release';
  } else {
    charge = customerCharge(usage, prices);
    if (usage.source === 'estimated') reasons.add('USAGE_ESTIMATED');
    if (unpricedDimensions(billableQuantities(usage), prices).length > 0)
      reasons.add('UNPRICED_DIMENSION');
  }

  return {
    action,
    usage,
    charge,
    attempts,
    supplierCost: costUnknown ? null : known,
    knownSupplierCost: known,
    reasons: [...reasons],
  };
}
