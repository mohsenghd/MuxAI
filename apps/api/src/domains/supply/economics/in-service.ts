// Whether the router could use an account right now, whoever asks. The router decides per request
// about models, pools and workspaces; capacity an account has while one of these stands is no
// capacity to sell.
import {
  ROUTABLE_ACCOUNT_STATES,
  type AgreementView,
  type AvailabilityView,
  type SupplyAccountSummary,
  type SupplyNotInServiceReason,
} from '@muxai/contracts';
import type { ServiceFacts } from './service-facts.ts';

/** `null` = approved and inside its validity range. */
export function agreementProblem(
  agreement: AgreementView | null,
  now: Date,
): SupplyNotInServiceReason | null {
  if (agreement?.status === 'SUSPENDED') return 'AGREEMENT_SUSPENDED';
  if (agreement?.status !== 'APPROVED') return 'AGREEMENT_NOT_APPROVED';
  const { validFrom, validTo } = agreement;
  // Without a start it never routes.
  const valid =
    validFrom !== null &&
    new Date(validFrom) <= now &&
    (validTo === null || new Date(validTo) > now);
  return valid ? null : 'AGREEMENT_NOT_VALID_NOW';
}

/**
 * Everything that keeps the account out of service; empty = in service. The conditions are those of
 * the router's `supplyRejection`, except that the state QUOTA_EXHAUSTED counts here: it follows the
 * reset of the quota at the next sweep. Without `facts` what they decide is left out.
 */
export function notInServiceReasons(
  account: SupplyAccountSummary,
  agreement: AgreementView | null,
  view: AvailabilityView | undefined,
  now: Date,
  facts?: ServiceFacts,
): SupplyNotInServiceReason[] {
  const { state, termStartsAt, termEndsAt } = account;
  const paid =
    termEndsAt !== null &&
    new Date(termEndsAt) > now &&
    (termStartsAt === null || new Date(termStartsAt) <= now);
  const checks: (SupplyNotInServiceReason | null | undefined | false)[] = [
    agreementProblem(agreement, now),
    // No pool of a degraded account takes degraded ones: the state is what stands against it.
    (!(ROUTABLE_ACCOUNT_STATES as readonly string[]).includes(state) ||
      (state === 'DEGRADED' && facts?.activePool && !facts.degradedAllowed)) &&
      'ACCOUNT_STATE',
    !paid && 'NO_CURRENT_TERM',
    !account.routingEnabled && 'ROUTING_OFF',
    // Holds of the account, its quota groups and its agreement.
    (view?.holds.length ?? 0) > 0 && 'ENFORCEMENT_HOLD',
    facts?.activePool === false && 'NO_ACTIVE_POOL',
    facts?.connected === false && 'CONNECTION_DISABLED',
    facts?.rated === false && 'NO_PLANNING_RATE',
  ];
  return checks.filter((reason) => reason !== null && reason !== false && reason !== undefined);
}
