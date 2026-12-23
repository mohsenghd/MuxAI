// Lifecycle of a supply account: one table, used by the port, the operator API, the jobs and the
// `allowedActions` of the DTO. Pure.
import type {
  AllowedAction,
  ReasonCode,
  SupplyAccountState,
  TransitionCause,
} from '@muxai/contracts';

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
  if ((to === 'READY' || to === 'ACTIVE') && !facts.hasCredential)
    return { code: 'CREDENTIAL_MISSING' };
  if (to === 'ACTIVE' && !facts.hasCurrentTerm) return { code: 'NO_CURRENT_TERM' };
  return null;
}

export function routingRefusal(facts: AccountFacts): ReasonCode | null {
  if (facts.state === 'ARCHIVED') return { code: 'ACCOUNT_ARCHIVED' };
  if (!facts.hasCredential) return { code: 'CREDENTIAL_MISSING' };
  if (facts.agreementStatus !== 'APPROVED')
    return { code: 'AGREEMENT_NOT_APPROVED', params: { status: facts.agreementStatus } };
  const dedicated = facts.capacitySharing === 'NONE' || facts.supplyType === 'DEDICATED_CAPACITY';
  if (dedicated && facts.dedicatedWorkspaceId === null)
    return { code: 'DEDICATED_WORKSPACE_REQUIRED' };
  return null;
}

export function accountActions(facts: AccountFacts): AllowedAction[] {
  const item = (action: string, refusal: ReasonCode | null): AllowedAction =>
    refusal ? { action, allowed: false, disabledReason: refusal } : { action, allowed: true };
  const archived: ReasonCode | null =
    facts.state === 'ARCHIVED' ? { code: 'ACCOUNT_ARCHIVED' } : null;
  const connected = archived ?? (facts.hasCredential ? null : { code: 'CREDENTIAL_MISSING' });
  return [
    item('edit', archived),
    item('set_credential', archived),
    item('add_term', archived),
    item('verify', connected),
    item('refresh_quota', connected),
    item(
      'enable_routing',
      facts.routingEnabled ? { code: 'ALREADY_ENABLED' } : routingRefusal(facts),
    ),
    item('disable_routing', facts.routingEnabled ? null : { code: 'ALREADY_DISABLED' }),
    item('archive', archived),
    ...OPERATOR_TARGETS.map((to) => item(`transition:${to}`, operatorTransitionRefusal(facts, to))),
  ];
}
