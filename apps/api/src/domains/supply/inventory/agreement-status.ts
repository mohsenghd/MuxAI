// Status machine of a supplier agreement. Pure: the service enforces it and the DTO's
// `allowedActions` are derived from the same functions.
import type { AgreementStatus, AllowedAction, ReasonCode } from '@muxai/contracts';

export type AgreementAction = 'edit' | 'submit' | 'approve' | 'suspend' | 'terminate';

const FROM: Record<AgreementAction, readonly AgreementStatus[]> = {
  // Terms in force never change silently: suspend, edit, approve again.
  edit: ['DRAFT', 'PENDING_VERIFICATION', 'SUSPENDED'],
  submit: ['DRAFT'],
  approve: ['PENDING_VERIFICATION', 'SUSPENDED'],
  suspend: ['APPROVED'],
  terminate: ['DRAFT', 'PENDING_VERIFICATION', 'APPROVED', 'SUSPENDED'],
};

export interface AgreementFacts {
  status: AgreementStatus;
  validFrom: Date | null;
  validTo: Date | null;
}

/** Why the action is refused now; `null` = allowed. */
export function agreementRefusal(
  action: AgreementAction,
  facts: AgreementFacts,
  now: Date,
): ReasonCode | null {
  if (!FROM[action].includes(facts.status))
    return { code: 'AGREEMENT_STATUS', params: { status: facts.status } };
  if (action === 'approve') {
    if (!facts.validFrom) return { code: 'AGREEMENT_START_MISSING' };
    if (facts.validTo && facts.validTo <= now) return { code: 'AGREEMENT_PERIOD_ENDED' };
  }
  return null;
}

export function agreementActions(facts: AgreementFacts, now: Date): AllowedAction[] {
  return (Object.keys(FROM) as AgreementAction[]).map((action) => {
    const refusal = agreementRefusal(action, facts, now);
    return refusal
      ? { action, allowed: false, disabledReason: refusal }
      : { action, allowed: true };
  });
}
