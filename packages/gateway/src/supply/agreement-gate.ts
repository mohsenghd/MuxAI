// The agreement gate: may this request be served from capacity bought under this agreement?
// One pure function for routing, the simulator and the policy preview. It reads the record that an
// operator approved and never infers anything: a connection that works is not an authorization.
// Every check passes only on an explicit match, so an unknown or missing value refuses.
import type {
  AgreementClause,
  AgreementGateRequest,
  AgreementVerdict,
  AgreementView,
} from '@muxai/contracts';

type Refusal = Extract<AgreementVerdict, { ok: false }>;

const refuse = (reason: Refusal['reason'], clause: AgreementClause): Refusal => ({
  ok: false,
  reason,
  clause,
});

const filled = (value: string | null): value is string => value !== null && value.trim() !== '';

/** Epoch ms; `NaN` for a missing or unreadable date, which fails every comparison below. */
const instant = (value: string | null): number => (value === null ? NaN : Date.parse(value));

function check(agreement: AgreementView, request: AgreementGateRequest): AgreementVerdict {
  const at = request.at.getTime();

  if (agreement.status !== 'APPROVED') return refuse('agreement_inactive', 'status');

  // An approval dated after the request did not exist when the request was made.
  const approved =
    filled(agreement.documentRef) &&
    filled(agreement.approvedBy) &&
    instant(agreement.approvedAt) <= at;
  if (!approved) return refuse('agreement_inactive', 'approval_record');

  // Inclusive start, exclusive end. No start = not in force; no end = open-ended.
  const started = instant(agreement.validFrom) <= at;
  const running = agreement.validTo === null || at < instant(agreement.validTo);
  if (!started || !running) return refuse('agreement_inactive', 'dates');

  if (request.surface === 'api') {
    if (agreement.apiDistributionAllowed !== true)
      return refuse('agreement_scope', 'api_distribution');
  } else if (agreement.studioUseAllowed !== true) {
    return refuse('agreement_scope', 'studio_use');
  }

  if (agreement.customerScope !== 'ANY') {
    const listed = agreement.permittedWorkspaceIds.includes(request.workspaceId);
    // An unclassified workspace matches no segment.
    const inSegment =
      filled(request.workspaceSegment) &&
      agreement.permittedSegments.includes(request.workspaceSegment);
    if (!listed && !inSegment) return refuse('agreement_scope', 'customer_scope');
  }

  if (!agreement.dataRequirements.every((tag) => request.workspaceDataTags.includes(tag))) {
    return refuse('data_requirements', 'data_requirements');
  }

  const shareable =
    agreement.capacitySharing === 'UNRESTRICTED' ||
    (agreement.capacitySharing === 'WITHIN_POOL' &&
      request.poolAuthorizedWorkspaceIds !== null &&
      request.poolAuthorizedWorkspaceIds.includes(request.workspaceId)) ||
    (agreement.capacitySharing === 'NONE' &&
      request.accountDedicatedWorkspaceId === request.workspaceId);
  if (!shareable) return refuse('agreement_scope', 'capacity_sharing');

  return { ok: true };
}

export const AgreementGate = { check } as const;
