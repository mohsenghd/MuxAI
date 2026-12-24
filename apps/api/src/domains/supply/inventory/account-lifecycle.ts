// Lifecycle of a supply account: one table, used by the port, the operator API, the jobs and the
// `allowedActions` of the DTO. Pure.
import type {
  AllowedAction,
  ReasonCode,
  SupplyAccountState,
  TransitionCause,
} from '@muxai/contracts';
import {
  callRefusal,
  credentialRefusal,
  isPending,
  renewalRefusal,
  serviceRefusal,
  WITHOUT_ACCESS,
  type ConnectionFacts,
} from './connection-facts.ts';

type State = SupplyAccountState;
type CauseKind = TransitionCause['kind'];

const TRANSITIONS: Record<State, readonly State[]> = {
  PENDING_SETUP: ['PENDING_VERIFICATION', 'SUSPENDED', 'DISABLED', 'ARCHIVED'],
  PENDING_VERIFICATION: ['READY', 'EXPIRED', 'SUSPENDED', 'DISABLED', 'ARCHIVED'],
  READY: ['ACTIVE', 'PENDING_VERIFICATION', 'EXPIRED', 'SUSPENDED', 'DISABLED', 'ARCHIVED'],
  ACTIVE: [
    'LIMITED',
    'QUOTA_EXHAUSTED',
    'DEGRADED',
    'MAINTENANCE',
    'EXPIRING',
    'EXPIRED',
    'SUSPENDED',
    'DISABLED',
    'ARCHIVED',
  ],
  LIMITED: [
    'ACTIVE',
    'QUOTA_EXHAUSTED',
    'DEGRADED',
    'MAINTENANCE',
    'EXPIRING',
    'EXPIRED',
    'SUSPENDED',
    'DISABLED',
    'ARCHIVED',
  ],
  QUOTA_EXHAUSTED: [
    'AWAITING_RESET',
    'ACTIVE',
    'MAINTENANCE',
    'EXPIRED',
    'SUSPENDED',
    'DISABLED',
    'ARCHIVED',
  ],
  AWAITING_RESET: ['ACTIVE', 'MAINTENANCE', 'EXPIRED', 'SUSPENDED', 'DISABLED', 'ARCHIVED'],
  DEGRADED: [
    'ACTIVE',
    'LIMITED',
    'QUOTA_EXHAUSTED',
    'MAINTENANCE',
    'EXPIRING',
    'EXPIRED',
    'SUSPENDED',
    'DISABLED',
    'ARCHIVED',
  ],
  MAINTENANCE: ['ACTIVE', 'PENDING_VERIFICATION', 'EXPIRED', 'SUSPENDED', 'DISABLED', 'ARCHIVED'],
  EXPIRING: [
    'ACTIVE',
    'QUOTA_EXHAUSTED',
    'DEGRADED',
    'MAINTENANCE',
    'EXPIRED',
    'SUSPENDED',
    'DISABLED',
    'ARCHIVED',
  ],
  EXPIRED: ['PENDING_VERIFICATION', 'READY', 'SUSPENDED', 'DISABLED', 'ARCHIVED'],
  SUSPENDED: ['PENDING_VERIFICATION', 'READY', 'ACTIVE', 'DISABLED', 'ARCHIVED'],
  DISABLED: ['PENDING_VERIFICATION', 'READY', 'SUSPENDED', 'ARCHIVED'],
  ARCHIVED: [],
};

/** Targets an operator picks. The others are measured facts, or have an endpoint of their own. */
export const OPERATOR_TARGETS = [
  'PENDING_VERIFICATION',
  'READY',
  'ACTIVE',
  'MAINTENANCE',
  'SUSPENDED',
  'DISABLED',
] as const satisfies readonly State[];

/** Left automatically only for these; everything else needs a person. */
const AUTOMATIC_EXITS: Partial<Record<State, readonly State[]>> = {
  SUSPENDED: [],
  DISABLED: ['SUSPENDED'],
  MAINTENANCE: ['EXPIRED', 'SUSPENDED'],
};

export interface AccountFacts {
  state: State;
  routingEnabled: boolean;
  hasCredential: boolean;
  hasCurrentTerm: boolean;
  agreementStatus: string;
  supplyType: string;
  capacitySharing: string;
  dedicatedWorkspaceId: string | null;
  /** The seller's own identifier of the account, as the operator reads it there. */
  hasReference: boolean;
  /** Of the stored credential: `null` = never checked, or the seller has no free check. */
  verified: boolean | null;
  attested: boolean;
  /** `null` = a provider without a supplier profile. */
  connection: ConnectionFacts | null;
}

export function transitionRefusal(from: State, to: State, kind: CauseKind): ReasonCode | null {
  const params = { from, to };
  if (!TRANSITIONS[from].includes(to)) return { code: 'TRANSITION_NOT_ALLOWED', params };
  if (kind !== 'operator' && AUTOMATIC_EXITS[from] && !AUTOMATIC_EXITS[from].includes(to))
    return { code: 'OPERATOR_REVIEW_REQUIRED', params };
  // Archiving also checks for held capacity, so it is never a side effect of a job.
  if (to === 'ARCHIVED' && kind !== 'operator') return { code: 'OPERATOR_REVIEW_REQUIRED', params };
  return null;
}

/** What an operator's transition needs beyond the table. */
export function operatorTransitionRefusal(facts: AccountFacts, to: State): ReasonCode | null {
  const refusal = transitionRefusal(facts.state, to, 'operator');
  if (refusal) return refusal;
  if (isPending(facts.connection) && !WITHOUT_ACCESS.includes(to))
    return { code: 'PENDING_TECHNICAL_ACCESS' };
  if ((to === 'READY' || to === 'ACTIVE') && !facts.hasCredential)
    return { code: 'CREDENTIAL_MISSING' };
  if (to === 'READY' || to === 'ACTIVE') {
    const unverified = verificationRefusal(facts);
    if (unverified) return unverified;
  }
  if (to === 'ACTIVE' && !facts.hasCurrentTerm) return { code: 'NO_CURRENT_TERM' };
  if (to !== 'ACTIVE') return null;
  return (
    serviceRefusal(facts.connection) ?? (facts.routingEnabled ? referenceRefusal(facts) : null)
  );
}

/**
 * Behind a supplier profile a credential is checked, or vouched for where the seller has no free
 * check. A check that failed outweighs an earlier attestation.
 */
function verificationRefusal({ connection, verified, attested }: AccountFacts): ReasonCode | null {
  if (!connection || verified === true || (attested && verified === null)) return null;
  return connection.profile?.connectionCheck === null && verified === null
    ? { code: 'ATTESTATION_REQUIRED' }
    : { code: 'CONNECTION_NOT_VERIFIED' };
}

/** Why an operator may not vouch for the credential and so make the account READY. */
export function attestationRefusal(facts: AccountFacts): ReasonCode | null {
  const { connection, verified } = facts;
  const refusal = transitionRefusal(facts.state, 'READY', 'operator') ?? callRefusal(connection);
  if (refusal) return refusal;
  if (!facts.hasCredential) return { code: 'CREDENTIAL_MISSING' };
  if (verified === false) return { code: 'CONNECTION_NOT_VERIFIED' };
  return connection?.profile?.connectionCheck === null && verified === null
    ? null
    : { code: 'ATTESTATION_NOT_NEEDED' };
}

/**
 * Where all keys of a seller account draw on one allowance, a second key is no second capacity. Two
 * keys look unrelated, so the account has to say whose it is before it serves; that no other live
 * account says the same is checked by `IdentityService`.
 */
export const referenceRefusal = ({
  connection,
  hasReference,
}: Pick<AccountFacts, 'connection' | 'hasReference'>): ReasonCode | null =>
  connection?.profile?.keysShareAccountQuota && !hasReference
    ? { code: 'REFERENCE_MISSING' }
    : null;

export function routingRefusal(facts: AccountFacts): ReasonCode | null {
  if (facts.state === 'ARCHIVED') return { code: 'ACCOUNT_ARCHIVED' };
  if (isPending(facts.connection)) return { code: 'PENDING_TECHNICAL_ACCESS' };
  if (!facts.hasCredential) return { code: 'CREDENTIAL_MISSING' };
  if (facts.agreementStatus !== 'APPROVED')
    return { code: 'AGREEMENT_NOT_APPROVED', params: { status: facts.agreementStatus } };
  const dedicated = facts.capacitySharing === 'NONE' || facts.supplyType === 'DEDICATED_CAPACITY';
  if (dedicated && facts.dedicatedWorkspaceId === null)
    return { code: 'DEDICATED_WORKSPACE_REQUIRED' };
  return serviceRefusal(facts.connection) ?? referenceRefusal(facts);
}

export function accountActions(facts: AccountFacts): AllowedAction[] {
  const item = (action: string, refusal: ReasonCode | null): AllowedAction =>
    refusal ? { action, allowed: false, disabledReason: refusal } : { action, allowed: true };
  const archived: ReasonCode | null =
    facts.state === 'ARCHIVED' ? { code: 'ACCOUNT_ARCHIVED' } : null;
  const storable = archived ?? credentialRefusal(facts.connection);
  const connected =
    storable ??
    (facts.hasCredential ? null : { code: 'CREDENTIAL_MISSING' }) ??
    callRefusal(facts.connection);
  return [
    item('edit', archived),
    item('set_credential', storable),
    item('add_term', archived),
    item('renew', archived ?? renewalRefusal(facts.connection)),
    item('verify', connected),
    item('refresh_quota', connected),
    item(
      'enable_routing',
      facts.routingEnabled ? { code: 'ALREADY_ENABLED' } : routingRefusal(facts),
    ),
    item('disable_routing', facts.routingEnabled ? null : { code: 'ALREADY_DISABLED' }),
    item('archive', archived),
    item('attest', attestationRefusal(facts)),
    ...OPERATOR_TARGETS.map((to) => item(`transition:${to}`, operatorTransitionRefusal(facts, to))),
  ];
}
