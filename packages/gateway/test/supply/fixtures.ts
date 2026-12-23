import type {
  AgreementGateRequest,
  AgreementView,
  SupplyPoolMembershipView,
  SupplySourceView,
  SupplyWorkspaceProfile,
  UnitPrices,
} from '@muxai/contracts';
import type { RouteCandidate, SupplyCriteria } from '../../src/index.ts';
import { route } from '../helpers.ts';

export const NOW = new Date('2026-06-15T12:00:00.000Z');
export const ZERO: UnitPrices = { input: 0n, cachedInput: 0n, cacheWrite: 0n, output: 0n };

export const agreement = (extra: Partial<AgreementView> = {}): AgreementView => ({
  id: 'agr_1',
  supplierId: 'sup_1',
  status: 'APPROVED',
  validFrom: '2026-01-01T00:00:00.000Z',
  validTo: '2027-01-01T00:00:00.000Z',
  apiDistributionAllowed: true,
  studioUseAllowed: true,
  capacitySharing: 'UNRESTRICTED',
  customerScope: 'ANY',
  permittedSegments: [],
  permittedWorkspaceIds: [],
  dataRequirements: [],
  permittedRoutingStrategies: null,
  documentRef: 'contract-1',
  approvedBy: 'operator',
  approvedAt: '2025-12-20T00:00:00.000Z',
  ...extra,
});

export const gateRequest = (extra: Partial<AgreementGateRequest> = {}): AgreementGateRequest => ({
  at: NOW,
  surface: 'api',
  workspaceId: 'ws_1',
  workspaceSegment: null,
  workspaceDataTags: [],
  accountDedicatedWorkspaceId: null,
  poolAuthorizedWorkspaceIds: null,
  ...extra,
});

export const workspace = (extra: Partial<SupplyWorkspaceProfile> = {}): SupplyWorkspaceProfile => ({
  workspaceId: 'ws_1',
  segment: null,
  dataTags: [],
  dedicatedMode: 'SHARED_ONLY',
  ...extra,
});

export const criteria = (extra: Partial<SupplyCriteria> = {}): SupplyCriteria => ({
  at: NOW,
  surface: 'api',
  workspaceId: 'ws_1',
  modelId: 'synthetic-chat',
  ...extra,
});

export type ViewOptions = Partial<Omit<SupplySourceView, 'pool'>> & {
  pool?: Partial<SupplyPoolMembershipView>;
};

export const view = (
  accountId: string,
  { pool, ...extra }: ViewOptions = {},
): SupplySourceView => ({
  providerId: 'provider-r',
  supplyType: 'SUBSCRIPTION_CAPACITY',
  accountId,
  accountState: 'ACTIVE',
  routingEnabled: true,
  dedicatedWorkspaceId: null,
  termEndsAt: '2026-12-01T00:00:00.000Z',
  termId: 'term_1',
  hasCredential: true,
  supportedModelIds: null,
  quotaGroupIds: [],
  agreement: agreement(),
  pool: {
    poolId: 'pool_1',
    poolStatus: 'ACTIVE',
    dedicatedWorkspaceId: null,
    authorizedWorkspaceIds: null,
    sharedOverflowAllowed: false,
    modelIds: null,
    poolPriority: 100,
    maxConcurrency: null,
    allowDegraded: false,
    weight: 1,
    memberPriority: 100,
    memberEnabled: true,
    ...pool,
  },
  ...extra,
});

/** One account as a route candidate, eligible unless the options say otherwise. */
export const source = (
  accountId: string,
  options: ViewOptions = {},
  extra: Partial<RouteCandidate> = {},
): RouteCandidate => {
  const facts = view(accountId, options);
  return route('r', {
    landedUnitCosts: ZERO,
    planningUnitCosts: { input: 50n, cachedInput: 5n, cacheWrite: 60n, output: 200n },
    costRateId: `rate-${accountId}`,
    costVersionId: null,
    source: {
      routeId: 'r',
      providerId: 'provider-r',
      accountId,
      poolId: facts.pool.poolId,
      agreementId: facts.agreement.id,
      supplyType: facts.supplyType,
      costBasis: 'FIXED_CAPACITY',
    },
    supply: { workspace: workspace(), agreement: facts.agreement, view: facts },
    ...extra,
  });
};
