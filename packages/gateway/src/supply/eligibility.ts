// Whether one supply source may serve one request, before any score, strategy or cost is looked at.
// The directory reports facts; the reasons are decided here, for routing and the simulator alike.
import { isCapacitySupplyType, ROUTABLE_ACCOUNT_STATES } from '@muxai/contracts';
import type {
  AgreementClause,
  AgreementView,
  RoutingStrategy,
  SupplyRejectionReason,
  SupplySourceRef,
  SupplySourceView,
  SupplySurface,
  SupplyWorkspaceProfile,
} from '@muxai/contracts';
import { AgreementGate } from './agreement-gate.ts';
import { connectionRefused, staysUncalled } from './contracted/connection.ts';
import type { SupplierConnection } from './contracted/connection.ts';

/** Of a pool without a policy. */
export const DEFAULT_STRATEGY: RoutingStrategy = 'ROUND_ROBIN';

export interface SupplyFacts {
  workspace: SupplyWorkspaceProfile;
  agreement: AgreementView;
  /** `null` for metered supply that only has an agreement attached. */
  view: SupplySourceView | null;
  /** Strategy in force for the pool. */
  strategy?: RoutingStrategy;
  /** An unresolved incident says this account cannot serve this model. */
  blockedBy?: 'INVALID_CONFIGURATION' | 'UNSUPPORTED_MODEL';
  /** Of a profile-driven provider; absent = the provider has no supplier profile. */
  connection?: SupplierConnection;
}

export interface SupplyCriteria {
  at: Date;
  surface: SupplySurface;
  workspaceId: string;
  modelId: string;
  /** The workspace or the model's policy takes dedicated capacity only; metered supply is refused too. */
  dedicatedOnly?: boolean;
}

export interface SupplyRejection {
  /** `capability`: the account or the pool does not offer the model. */
  reason: SupplyRejectionReason | 'capability';
  /** The agreement clause that failed. */
  clause?: AgreementClause;
}

/** Marks supply whose agreement is attached but could not be read; it is refused, not waved through. */
export type AttachedSupply = SupplyFacts | 'unavailable';

/** `null` = nothing on the supply side forbids it. */
export function supplyRejection(
  source: SupplySourceRef | undefined,
  supply: AttachedSupply | undefined,
  criteria: SupplyCriteria | undefined,
): SupplyRejection | null {
  const capacityType = source !== undefined && isCapacitySupplyType(source.supplyType);
  if (!capacityType && criteria?.dedicatedOnly) return { reason: 'not_dedicated_to_workspace' };
  // Metered supply under public API terms needs no agreement (every Phase 1 route).
  if (supply === undefined && !capacityType) return null;
  if (supply === undefined || supply === 'unavailable' || criteria === undefined) {
    return { reason: 'agreement_inactive' };
  }
  const { view, workspace, agreement } = supply;
  if (capacityType && view === null) return { reason: 'agreement_inactive' };

  const verdict = AgreementGate.check(agreement, {
    at: criteria.at,
    surface: criteria.surface,
    workspaceId: criteria.workspaceId,
    workspaceSegment: workspace.segment,
    workspaceDataTags: workspace.dataTags,
    accountDedicatedWorkspaceId: view?.dedicatedWorkspaceId ?? null,
    poolAuthorizedWorkspaceIds: view?.pool.authorizedWorkspaceIds ?? null,
  });
  if (!verdict.ok) return { reason: verdict.reason, clause: verdict.clause };
  // The product or the address is not what the agreement and the profile allow.
  const { connection } = supply;
  if (connection && (connectionRefused(connection, agreement) || staysUncalled(connection)))
    return { reason: 'agreement_scope' };
  if (view === null) return null;
  const permitted = agreement.permittedRoutingStrategies;
  // Not even the default is applied to sources whose agreement does not name it.
  if (permitted !== null && !permitted.includes(supply.strategy ?? DEFAULT_STRATEGY)) {
    return { reason: 'agreement_scope', clause: 'routing_strategy' };
  }

  const { pool } = view;
  // QUOTA_EXHAUSTED follows the capacity engine's block and lags behind its end; the engine itself
  // decides, before anything is sent.
  const routable =
    view.accountState === 'QUOTA_EXHAUSTED' ||
    (ROUTABLE_ACCOUNT_STATES as readonly string[]).includes(view.accountState);
  if (
    // The provider's type decides how it is routed; an account of another type is a set-up error.
    view.supplyType !== source?.supplyType ||
    !view.routingEnabled ||
    !view.hasCredential ||
    !routable ||
    (view.accountState === 'DEGRADED' && !pool.allowDegraded)
  ) {
    return { reason: 'account_state' };
  }
  // No current term, an unreadable one and a finished one are the same: nothing is paid for.
  if (!(criteria.at.getTime() < Date.parse(view.termEndsAt ?? ''))) return { reason: 'expired' };

  const ownOnly = criteria.dedicatedOnly || supply.strategy === 'DEDICATED';
  if (
    !dedicationAllows(view, workspace, criteria.workspaceId) ||
    (ownOnly && !isDedicatedTo(view, criteria.workspaceId))
  ) {
    return { reason: 'not_dedicated_to_workspace' };
  }
  if (pool.poolStatus !== 'ACTIVE' || !pool.memberEnabled) return { reason: 'pool_closed' };
  if (
    pool.authorizedWorkspaceIds !== null &&
    !pool.authorizedWorkspaceIds.includes(criteria.workspaceId)
  ) {
    return { reason: 'pool_workspace' };
  }
  for (const modelIds of [pool.modelIds, view.supportedModelIds]) {
    if (modelIds !== null && !modelIds.includes(criteria.modelId)) return { reason: 'capability' };
  }
  if (supply.blockedBy) {
    return { reason: supply.blockedBy === 'UNSUPPORTED_MODEL' ? 'capability' : 'account_state' };
  }
  return null;
}

/** The account or the pool is reserved for this workspace. */
export function isDedicatedTo(view: SupplySourceView, workspaceId: string): boolean {
  return (
    view.dedicatedWorkspaceId === workspaceId ||
    (view.dedicatedWorkspaceId === null && view.pool.dedicatedWorkspaceId === workspaceId)
  );
}

function dedicationAllows(
  view: SupplySourceView,
  workspace: SupplyWorkspaceProfile,
  workspaceId: string,
): boolean {
  // An account reserved for someone else is never shared, whatever the pool says.
  if (view.dedicatedWorkspaceId !== null && view.dedicatedWorkspaceId !== workspaceId) return false;
  const { dedicatedWorkspaceId: poolOwner, sharedOverflowAllowed } = view.pool;
  if (poolOwner !== null && poolOwner !== workspaceId && !sharedOverflowAllowed) return false;

  // This kind of capacity is bought for one workspace; without an assignment nobody may use it.
  if (
    view.supplyType === 'DEDICATED_CAPACITY' &&
    view.dedicatedWorkspaceId === null &&
    poolOwner === null
  ) {
    return false;
  }
  const dedicated = isDedicatedTo(view, workspaceId);
  switch (workspace.dedicatedMode) {
    case 'DEDICATED_ONLY':
      return dedicated;
    case 'SHARED_ONLY':
      return !dedicated;
    case 'DEDICATED_WITH_SHARED_FALLBACK':
      return true;
    default:
      return false;
  }
}
