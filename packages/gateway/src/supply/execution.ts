// What one attempt on a capacity-type source needs besides the adapter call: admission by the
// capacity engine before it, one settlement or release after it, and the memory of what the
// supplier refused during this request.
import type {
  CapacityEstimate,
  CapacitySettleInput,
  CapacitySettlement,
  NormalizedUsage,
  RouteAttempt,
  SupplyCapacityPort,
  SupplyFailureClass,
  SupplySourceRef,
} from '@muxai/contracts';
import { emptyUsage, NO_FAILOVER_WITHIN_SCOPE } from '@muxai/contracts';
import type { UpstreamError } from '../errors.ts';
import type { RouteCandidate } from '../router.ts';
import type { SupplyRejection } from './eligibility.ts';

export interface SupplyExecution {
  capacity: Pick<SupplyCapacityPort, 'reserve' | 'markDispatched' | 'settle' | 'release'>;
  /** Called for the one source that is about to be used, after its capacity is reserved. */
  credentialsOf(accountId: string): Promise<Record<string, string>>;
  modelId: string;
  workspaceId: string;
  estimate: CapacityEstimate;
  /** The gateway's own count of what was delivered, for an answer without a usage report. */
  countedUsage(): NormalizedUsage;
  /** Repeats the eligibility check right before an attempt. A rejection counts as refused. */
  recheck?(route: RouteCandidate): Promise<SupplyRejection | null>;
  /** The source was passed over without an attempt. */
  onRefused?(
    route: RouteCandidate,
    reason: string,
    clause?: string,
    reservationId?: string | null,
  ): void;
  /** After settlement. Holds, suspension and incidents; awaited, so the next request sees them. */
  onFailure?(
    route: RouteCandidate,
    failureClass: SupplyFailureClass,
    failure: UpstreamError | null,
  ): Promise<void>;
  /** Something of the bookkeeping failed; the request goes on. */
  onError?(
    route: RouteCandidate,
    what: string,
    error: unknown,
    reservationId?: string | null,
  ): void;
}

export type CapacitySource = SupplySourceRef & { accountId: string };

export type Admission =
  | {
      kind: 'admitted';
      reservationId: string;
      credentials: Record<string, string>;
      /** Held against the overflow cap; 0 = the request fits the bundle. */
      heldCost: bigint;
    }
  /** Refused; no reservation exists and the attempt number is still free. */
  | { kind: 'refused' }
  /** Nothing was sent, but the attempt number is used up. */
  | { kind: 'failed'; reservationId: string; failureClass: SupplyFailureClass }
  | { kind: 'aborted' };

/** Never rejects. On every result but `admitted` no capacity stays held. */
export async function admitSource(
  route: RouteCandidate,
  source: CapacitySource,
  supply: SupplyExecution,
  attempt: { requestId: string; sequence: number; signal: AbortSignal | undefined },
): Promise<Admission> {
  let reservationId: string;
  let heldCost: bigint;
  let failureClass: SupplyFailureClass = 'INVALID_CONFIGURATION';
  try {
    const rejection = await supply.recheck?.(route);
    if (rejection) {
      supply.onRefused?.(route, rejection.reason, rejection.clause);
      return { kind: 'refused' };
    }
  } catch (error) {
    // What cannot be verified is not used.
    supply.onError?.(route, 'verify the agreement', error);
    return { kind: 'refused' };
  }
  try {
    const reserved = await supply.capacity.reserve({
      source,
      requestId: attempt.requestId,
      attempt: attempt.sequence,
      modelId: supply.modelId,
      workspaceId: supply.workspaceId,
      estimate: supply.estimate,
      holdForMs: route.totalTimeoutMs,
      ...(route.overflow ? { overflow: route.overflow } : {}),
      ...(route.keepBack ? { keepBack: route.keepBack } : {}),
    });
    if (!reserved.ok) {
      supply.onRefused?.(route, reserved.reason);
      return { kind: 'refused' };
    }
    reservationId = reserved.reservationId;
    heldCost = reserved.overflowHeldCost ?? 0n;
  } catch (error) {
    // Without a reservation there is no attempt. Should one have been stored after all, it was
    // never marked as dispatched, and the engine's sweeper releases it.
    supply.onError?.(route, 'reserve capacity', error);
    supply.onRefused?.(route, 'capacity');
    return { kind: 'refused' };
  }
  try {
    const credentials = await supply.credentialsOf(source.accountId);
    if (attempt.signal?.aborted) {
      await releaseCapacity(route, supply, reservationId, 'the caller left before dispatch');
      return { kind: 'aborted' };
    }
    failureClass = 'CAPACITY_UNAVAILABLE';
    if (await supply.capacity.markDispatched(reservationId)) {
      if (!attempt.signal?.aborted)
        return { kind: 'admitted', reservationId, credentials, heldCost };
      // Marked, so it can no longer be released; settling says that nothing left the gateway.
      await settleCapacity(route, supply, {
        reservationId,
        reachedProvider: false,
        definitiveError: false,
        usage: null,
      });
      return { kind: 'aborted' };
    }
    // It ran out, or an operator or the supplier stopped the source since it was checked.
    const stopped = await supply.recheck?.(route).catch(() => null);
    supply.onRefused?.(
      route,
      stopped?.reason ?? 'reservation_expired',
      stopped?.clause,
      reservationId,
    );
  } catch (error) {
    supply.onError?.(route, 'admit the attempt', error, reservationId);
  }
  await releaseCapacity(route, supply, reservationId, 'nothing was dispatched');
  return { kind: 'failed', reservationId, failureClass };
}

/**
 * What the capacity engine books for a request that the supplier answered with an error: the
 * request and its input as it was reserved.
 */
export const refusedUsage = ({ inputTokens }: CapacityEstimate): NormalizedUsage => ({
  ...emptyUsage('estimated'),
  inputTokens,
  requests: 1,
});

/** Both calls are idempotent in the engine, so a transient failure is repeated. */
const RETRY_DELAYS_MS = [100, 400];

async function insist<T>(
  route: RouteCandidate,
  supply: SupplyExecution,
  what: string,
  reservationId: string,
  action: () => Promise<T>,
): Promise<T | null> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      const delay = RETRY_DELAYS_MS[attempt];
      if (delay === undefined) {
        // The reservation expires; the engine's sweeper then releases or reconciles it.
        supply.onError?.(route, what, error, reservationId);
        return null;
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/** `null` = the engine gave no answer; the reservation is then reconciled. */
export const settleCapacity = (
  route: RouteCandidate,
  supply: SupplyExecution,
  input: CapacitySettleInput,
): Promise<CapacitySettlement | null> =>
  insist(route, supply, 'settle capacity', input.reservationId, () =>
    supply.capacity.settle(input),
  );

const releaseCapacity = (
  route: RouteCandidate,
  supply: SupplyExecution,
  reservationId: string,
  reason: string,
): Promise<unknown> =>
  insist(route, supply, 'release capacity', reservationId, () =>
    supply.capacity.release(reservationId, reason),
  );

/**
 * The part of the attempt beyond the prepaid amount, at the rate it was reserved with. Without an
 * answer from the engine it is unknown for a request that could overflow, and never silently
 * taken as prepaid.
 */
export function overageOf(
  route: RouteCandidate,
  settlement: CapacitySettlement | null,
  heldCost: bigint,
): NonNullable<RouteAttempt['overage']> | null {
  const unitCosts = route.overflow?.unitCosts ?? null;
  if (settlement) return settlement.overage ? { ...settlement.overage, unitCosts } : null;
  return unitCosts && { split: 'UNKNOWN', usage: null, heldCost, unitCosts };
}

/** Classes that may pass within a second; the others are never tried again within a request. */
const REPEATABLE: readonly SupplyFailureClass[] = ['TEMPORARY_UPSTREAM', 'NETWORK_TIMEOUT'];

/** The customer's answer to these is "no capacity", not "the provider failed". */
export const SHORTAGES: readonly SupplyFailureClass[] = [
  'QUOTA_EXHAUSTED',
  'CAPACITY_UNAVAILABLE',
  'SUBSCRIPTION_EXPIRED',
];

/** Accounts, quota groups and agreements that must not be tried again for this request. */
export class RefusedScopes {
  private readonly scopes = new Set<string>();

  blocks(route: RouteCandidate): boolean {
    if (this.scopes.size === 0) return false;
    const { account, groups, agreement } = scopesOf(route);
    return [account, ...groups, agreement].some((scope) => this.scopes.has(scope));
  }

  record(
    route: RouteCandidate,
    failureClass: SupplyFailureClass,
    failure: UpstreamError | null,
  ): void {
    if (REPEATABLE.includes(failureClass)) return;
    const { account, groups, agreement } = scopesOf(route);
    this.scopes.add(account);
    if (NO_FAILOVER_WITHIN_SCOPE.includes(failureClass)) {
      for (const scope of [...groups, agreement]) this.scopes.add(scope);
    } else if (failure?.quotaSignal?.scope === 'group') {
      // The supplier does not say which of nested groups it means, so all of them count. Without a
      // recorded group the shared limit can only be the agreement's.
      for (const scope of groups.length > 0 ? groups : [agreement]) this.scopes.add(scope);
    }
  }
}

function scopesOf(route: RouteCandidate): { account: string; groups: string[]; agreement: string } {
  const facts = route.supply === 'unavailable' ? undefined : route.supply;
  return {
    account: `account:${route.source?.accountId ?? ''}`,
    groups: (facts?.view?.quotaGroupIds ?? []).map((id) => `group:${id}`),
    agreement: `agreement:${route.source?.agreementId ?? ''}`,
  };
}
