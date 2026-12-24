// The one decision whether capacity admits a request. Reserving, the dry run of the simulator and
// the availability view all use it.
import { AppError } from '@muxai/contracts';
import type {
  CapacityRefusalReason,
  CapacityReserveInput,
  CapacityScopes,
  QuotaRef,
} from '@muxai/contracts';
import type { SupplyCapacityScopeState, SupplyEnforcementHold } from '@muxai/database';
import { longest, quotaRef, refusalOf, type QuotaState } from './quota-state.ts';

export interface Refusal {
  reason: CapacityRefusalReason;
  limitedBy: QuotaRef;
  resetsAt: Date | null;
}

export interface AdmissionFacts {
  scopes: CapacityScopes;
  /** Capacity supply types: a paid term and at least one limit are mandatory. */
  contractual: boolean;
  holds: SupplyEnforcementHold[];
  scopeStates: SupplyCapacityScopeState[];
  /** `beyond`: the part that an authorized overflow takes; `amount` is then the rest. */
  demands: { state: QuotaState; amount: bigint; beyond?: bigint }[];
  /** The pool the request comes through, when that pool has a concurrency limit. */
  pool?: PoolLoad | null;
  now: Date;
}

export interface PoolLoad {
  poolId: string;
  limit: number;
  inFlight: number;
}

const NONE: QuotaRef = { kind: 'none' };

/** The seller can charge beyond the prepaid amount, and nothing bounds that. */
export const uncontrolled = (): Refusal => ({
  reason: 'overage_uncontrolled',
  limitedBy: NONE,
  resetsAt: null,
});

export function refusal(facts: AdmissionFacts): Refusal | null {
  const { scopes, holds, scopeStates, demands, now } = facts;
  const [held] = holds;
  if (held) {
    const { id, scope, scopeId } = held;
    return {
      reason: 'enforcement_hold',
      limitedBy: { kind: 'hold', holdId: id, scope, scopeId },
      resetsAt: null,
    };
  }
  if (facts.contractual) {
    if (scopes.termEndsAt === null || new Date(scopes.termEndsAt) <= now) {
      return { reason: 'expired', limitedBy: NONE, resetsAt: null };
    }
    // Limits that measure nothing of this request say nothing about what is allowed.
    if (demands.every(({ amount, beyond = 0n }) => amount + beyond === 0n)) {
      return { reason: 'no_quota_defined', limitedBy: NONE, resetsAt: null };
    }
  }
  const refused: Refusal[] = [
    ...scopeStates.flatMap(({ exhaustedUntil }) =>
      exhaustedUntil && exhaustedUntil > now
        ? [{ reason: 'capacity' as const, limitedBy: NONE, resetsAt: exhaustedUntil }]
        : [],
    ),
    ...demands.flatMap(({ state, amount }) => refusalOf(state, amount) ?? []),
  ];
  return longest(refused) ?? concurrencyRefusal(scopes, scopeStates, facts.pool ?? null);
}

type KeepBack = NonNullable<CapacityReserveInput['keepBack']>;

/** What cannot be kept back is refused loudly: it would silently keep back nothing, or too little. */
export function assertKeepBack(keepBack: KeepBack | null): void {
  if (!keepBack) return;
  const { bps, units } = keepBack;
  const share = bps === undefined || (Number.isSafeInteger(bps) && bps >= 0 && bps <= 10_000);
  const amount = units === undefined || units.amount >= 0n;
  if (!share || !amount)
    throw AppError.badRequest('INVALID_KEEP_BACK', 'Keep back a share or an amount.');
}

/**
 * What a policy keeps back on the account. The planner compares the same figures before
 * (`keepsReserve` of the gateway); here they are locked and contain the requests in flight.
 * `amount` is all that the request would take, whatever an overflow could cover.
 */
export function reserveRefusal(
  wanted: { state: QuotaState; amount: bigint }[],
  keepBack: KeepBack | null,
): Refusal | null {
  if (!keepBack) return null;
  const { bps, units } = keepBack;
  const left = wanted.map(({ state, amount }) => ({ state, left: state.available - amount }));
  const ofUnit = left.filter(({ state }) => state.definition.unit === units?.unit);
  const short =
    (units && ofUnit.find((window) => window.left < units.amount)) ??
    (bps === undefined
      ? undefined
      : left.find((window) => window.left * 10_000n < window.state.usable * BigInt(bps)));
  // What nothing measures is not known to be kept.
  const unmeasured = (units && ofUnit.length === 0) || (bps !== undefined && left.length === 0);
  if (!short && !unmeasured) return null;
  return {
    reason: 'account_reserve',
    // Not a limit of the supplier, and nothing says when others need less of it.
    limitedBy: short ? quotaRef(short.state.definition) : NONE,
    resetsAt: null,
  };
}

function concurrencyRefusal(
  scopes: CapacityScopes,
  states: SupplyCapacityScopeState[],
  pool: PoolLoad | null,
): Refusal | null {
  const limits = [
    { scope: 'ACCOUNT' as const, scopeId: scopes.accountId, limit: scopes.accountMaxConcurrency },
    ...scopes.quotaGroupIds.map((scopeId) => ({
      scope: 'QUOTA_GROUP' as const,
      scopeId,
      limit: scopes.groupMaxConcurrency[scopeId] ?? null,
    })),
  ];
  for (const { scope, scopeId, limit } of limits) {
    if (limit === null) continue;
    const inFlight = states.find((s) => s.scope === scope && s.scopeId === scopeId)?.inFlight ?? 0;
    if (inFlight >= limit) {
      return {
        reason: 'concurrency',
        limitedBy: { kind: 'concurrency', scope, scopeId, limit },
        resetsAt: null,
      };
    }
  }
  if (pool && pool.inFlight >= pool.limit) {
    const { poolId: scopeId, limit } = pool;
    return {
      reason: 'concurrency',
      limitedBy: { kind: 'concurrency', scope: 'POOL', scopeId, limit },
      resetsAt: null,
    };
  }
  return null;
}
