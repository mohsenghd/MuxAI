// Supply Orchestrator contracts (Phase 2). Owner: ASTRA.
// Source: docs/planning/phase2/S04-contracts.md, with the decisions recorded in BUILD_STATE.md
// ("Phase 2 contract decisions"). Erasable TypeScript only. Money is NanoUsd; quota amounts are
// bigint in ports and decimal strings on the wire; IDs are opaque strings; times are ISO strings
// unless a Date is stated.
//
// Supplier capacity and customer money are different resources: nothing in this file writes to
// the customer ledger, and nothing in the billing contracts reserves supplier capacity.
import type { NanoUsd } from './money.ts';
import type { UnitPrices } from './billing.ts';
import type { NormalizedUsage } from './usage.ts';
import type { ProviderAdapter, RouteAttempt, UpstreamContext } from './gateway.ts';
import type {
  CommercialMode,
  ConnectionCheckResult,
  OverageBehaviour,
  OverageControlGap,
  OverageSplit,
  SupplierBalanceReport,
} from './supply-profiles.ts';

// ---------- 1. Vocabulary ----------

export const SUPPLY_TYPES = [
  'DIRECT_METERED',
  'WHOLESALE_METERED',
  'SUBSCRIPTION_CAPACITY',
  'ENTERPRISE_CAPACITY',
  'DEDICATED_CAPACITY',
  'SELF_HOSTED',
] as const;
export type SupplyType = (typeof SUPPLY_TYPES)[number];

/** For these an approved agreement and the capacity engine are mandatory. */
export const CAPACITY_SUPPLY_TYPES = [
  'SUBSCRIPTION_CAPACITY',
  'ENTERPRISE_CAPACITY',
  'DEDICATED_CAPACITY',
] as const;
export type CapacitySupplyType = (typeof CAPACITY_SUPPLY_TYPES)[number];
export function isCapacitySupplyType(type: SupplyType): type is CapacitySupplyType {
  return (CAPACITY_SUPPLY_TYPES as readonly string[]).includes(type);
}

export const AGREEMENT_STATUSES = [
  'DRAFT',
  'PENDING_VERIFICATION',
  'APPROVED',
  'EXPIRED',
  'SUSPENDED',
  'TERMINATED',
] as const;
export type AgreementStatus = (typeof AGREEMENT_STATUSES)[number];

export const SUPPLY_ACCOUNT_STATES = [
  'PENDING_SETUP',
  'PENDING_VERIFICATION',
  'READY',
  'ACTIVE',
  'LIMITED',
  'QUOTA_EXHAUSTED',
  'AWAITING_RESET',
  'DEGRADED',
  'MAINTENANCE',
  'EXPIRING',
  'EXPIRED',
  'SUSPENDED',
  'DISABLED',
  'ARCHIVED',
] as const;
export type SupplyAccountState = (typeof SUPPLY_ACCOUNT_STATES)[number];

/** DEGRADED is routable only when the pool's minimum health allows it. */
export const ROUTABLE_ACCOUNT_STATES = ['ACTIVE', 'LIMITED', 'EXPIRING', 'DEGRADED'] as const;

/**
 * Programmatic credentials only. There is deliberately no password, cookie or session kind:
 * portal logins are never stored or used.
 */
export const SUPPLY_CREDENTIAL_KINDS = [
  'API_KEY',
  'OAUTH_CLIENT',
  'SERVICE_ACCOUNT',
  'DOCUMENTED_TOKEN',
] as const;
export type SupplyCredentialKind = (typeof SUPPLY_CREDENTIAL_KINDS)[number];

export const CAPACITY_SHARING_MODES = ['NONE', 'WITHIN_POOL', 'UNRESTRICTED'] as const;
/**
 * NONE: one customer workspace per account (the account must be dedicated to it).
 * WITHIN_POOL: the account may serve only through pools that list their authorized workspaces.
 * UNRESTRICTED: any workspace the agreement's customer scope permits.
 */
export type CapacitySharing = (typeof CAPACITY_SHARING_MODES)[number];

export const QUOTA_UNITS = [
  'REQUESTS',
  'TOKENS_TOTAL',
  'TOKENS_INPUT',
  'TOKENS_OUTPUT',
  'INFERENCE_UNITS',
  'IMAGES',
  'AUDIO_MS',
  'VIDEO_MS',
  'CREDITS',
  'CUSTOM',
] as const;
export type QuotaUnit = (typeof QUOTA_UNITS)[number];

export const QUOTA_WINDOW_KINDS = ['FIXED', 'ROLLING', 'CALENDAR', 'SUPPLIER_SCHEDULE'] as const;
export type QuotaWindowKind = (typeof QUOTA_WINDOW_KINDS)[number];

export const QUOTA_SCOPES = ['ACCOUNT', 'QUOTA_GROUP', 'AGREEMENT'] as const;
export type QuotaScope = (typeof QUOTA_SCOPES)[number];

export const STALE_POLICIES = ['REDUCE_WHEN_STALE', 'BLOCK_WHEN_STALE'] as const;
export type StalePolicy = (typeof STALE_POLICIES)[number];

/** Strongest first. An estimate is never displayed or exported as confirmed. */
export const USAGE_SOURCES = [
  'SUPPLIER_REPORTED',
  'MANUALLY_CONFIRMED',
  'MEASURED',
  'ESTIMATED',
] as const;
export type UsageSource = (typeof USAGE_SOURCES)[number];

export const USAGE_CONFIDENCE = ['CONFIRMED', 'HIGH', 'LOW'] as const;
export type UsageConfidence = (typeof USAGE_CONFIDENCE)[number];

export const CAPACITY_RESERVATION_STATES = ['HELD', 'SETTLED', 'RELEASED', 'RECONCILE'] as const;
export type CapacityReservationState = (typeof CAPACITY_RESERVATION_STATES)[number];

export const ROUTING_STRATEGIES = [
  'ROUND_ROBIN',
  'WEIGHTED',
  'LEAST_UTILIZATION',
  'LEAST_ACTIVE',
  'LOWEST_EFFECTIVE_COST',
  'LOWEST_LATENCY',
  'HIGHEST_RELIABILITY',
  'CAPACITY_AWARE',
  'EXPIRY_AWARE',
  'PRIORITY',
  'DEDICATED',
  'SMART_COMPOSITE',
] as const;
export type RoutingStrategy = (typeof ROUTING_STRATEGIES)[number];

export const HYBRID_POLICIES = [
  'SUBSCRIPTION_PREFERRED',
  'API_PREFERRED',
  'LOWEST_PREDICTED_COST',
  'HIGHEST_RELIABILITY',
  'DEDICATED_ONLY',
  'BALANCED',
] as const;
export type HybridPolicy = (typeof HYBRID_POLICIES)[number];

export const DEDICATED_MODES = [
  'DEDICATED_ONLY',
  'DEDICATED_WITH_SHARED_FALLBACK',
  'SHARED_ONLY',
] as const;
export type DedicatedMode = (typeof DEDICATED_MODES)[number];

export const SUPPLY_FAILURE_CLASSES = [
  'TEMPORARY_UPSTREAM',
  'QUOTA_EXHAUSTED',
  'SUBSCRIPTION_EXPIRED',
  'AUTHENTICATION',
  'INVALID_CONFIGURATION',
  'UNSUPPORTED_MODEL',
  'POLICY_RESTRICTION',
  'CAPACITY_UNAVAILABLE',
  'NETWORK_TIMEOUT',
] as const;
export type SupplyFailureClass = (typeof SUPPLY_FAILURE_CLASSES)[number];

/**
 * After one of these on a source, no other source under the same quota group or agreement is
 * tried for that request: failing over would route around the supplier's decision.
 */
export const NO_FAILOVER_WITHIN_SCOPE: readonly SupplyFailureClass[] = [
  'POLICY_RESTRICTION',
  'AUTHENTICATION',
];

export const COST_BASES = ['METERED', 'FIXED_CAPACITY'] as const;
export type CostBasis = (typeof COST_BASES)[number];

/** Added to the gateway's existing route rejection reasons. */
export const SUPPLY_REJECTION_REASONS = [
  'agreement_inactive',
  'agreement_scope',
  'account_state',
  'not_dedicated_to_workspace',
  'pool_closed',
  'pool_workspace',
  'data_requirements',
  'capacity',
  'concurrency',
  'quota_stale',
  'no_quota_defined',
  'expired',
  'enforcement_hold',
  /** A bundle-only account with a standing overage-control gap (0.3.4, D-P3-6). */
  'overage_uncontrolled',
  /** The worst-case metered overflow of the request does not fit under a cap (0.3.4, D-P3-7). */
  'overflow_cap',
  /** The request would take what a routing policy keeps back on the account (0.3.10). */
  'account_reserve',
] as const;
export type SupplyRejectionReason = (typeof SUPPLY_REJECTION_REASONS)[number];

export const SUPPLY_EXPENSE_KINDS = [
  'PURCHASE',
  'RENEWAL',
  'PROCUREMENT_TAX',
  'VERIFICATION',
  'TRANSFER_FEE',
  'OTHER_FEE',
  'INCREMENTAL_USAGE',
  'REFUND',
  'SUPPLIER_CREDIT',
] as const;
export type SupplyExpenseKind = (typeof SUPPLY_EXPENSE_KINDS)[number];

export const EXPENSE_RECOGNITION_METHODS = ['STRAIGHT_LINE', 'IMMEDIATE'] as const;
export type ExpenseRecognition = (typeof EXPENSE_RECOGNITION_METHODS)[number];

export const SUPPLY_SURFACES = ['api', 'studio'] as const;
export type SupplySurface = (typeof SUPPLY_SURFACES)[number];

// ---------- 2. Supply source ----------

/** A capability a source may lack. Callers never assume it exists. */
export type Supported<T> = { supported: true; value: T } | { supported: false; reason: string };

/** Identifies what a request is dispatched to. */
export interface SupplySourceRef {
  routeId: string;
  providerId: string;
  /** `null` for metered provider-level supply (every Phase 1 route). */
  accountId: string | null;
  poolId: string | null;
  agreementId: string | null;
  supplyType: SupplyType;
  costBasis: CostBasis;
}

export interface SupplyAdapterCapabilities {
  /** The supplier documents a usage or quota report endpoint. */
  quotaReport: boolean;
  /** The supplier documents an account or plan endpoint (expiry, state). */
  accountInfo: boolean;
  /** Responses carry usage; when false every settlement is an estimate. */
  usageInResponse: boolean;
  /** `validateConnection` costs nothing at the supplier. When false health comes from traffic only. */
  nonBillableHealthCheck: boolean;
}

export interface SupplierQuotaWindowReport {
  /** The supplier's name for the window; matched to a quota definition's `supplierKey`. */
  key: string;
  unit: QuotaUnit;
  /** `null` = the supplier does not state it. */
  allowance: bigint | null;
  consumed: bigint;
  resetsAt: string | null;
  /** True when the window is shared with other accounts (a quota group or the agreement). */
  shared: boolean;
  model?: string;
}

export interface SupplierQuotaReport {
  source: 'supplier';
  reportedAt: string;
  windows: SupplierQuotaWindowReport[];
}

/** An operator's confirmation of a figure read from the supplier by hand. Audited. */
export interface ManualQuotaReport {
  source: 'manual';
  definitionId: string;
  consumed: bigint;
  asOf: string;
  operatorUserId: string;
  reason: string;
}

/**
 * The common interface of every supply source. It extends the existing adapter: `chat`, `embed`
 * and `media` are SPEC §3's executeRequest and streamRequest. Health, availability, cost,
 * reservation, settlement and reconciliation are platform services (ports below), not adapter
 * methods: an adapter only talks to the supplier, through the supplier's documented
 * programmatic interface.
 */
export interface SupplySourceAdapter extends ProviderAdapter {
  capabilities(): SupplyAdapterCapabilities;
  validateConnection(ctx: UpstreamContext): Promise<{ ok: boolean; detail?: string }>;
  quotaSnapshot?(ctx: UpstreamContext): Promise<Supported<SupplierQuotaReport>>;
  classifyFailure(error: unknown): SupplyFailureClass;
}

// ---------- 3. Agreements ----------

export interface AgreementView {
  id: string;
  supplierId: string;
  status: AgreementStatus;
  /** Inclusive start; `null` = not set, which never routes. */
  validFrom: string | null;
  /** Exclusive end; `null` = open-ended. */
  validTo: string | null;
  apiDistributionAllowed: boolean;
  studioUseAllowed: boolean;
  capacitySharing: CapacitySharing;
  /** RESTRICTED: the workspace must match a permitted segment or be listed by ID. */
  customerScope: 'ANY' | 'RESTRICTED';
  permittedSegments: string[];
  permittedWorkspaceIds: string[];
  /** Tags the workspace must all carry. */
  dataRequirements: string[];
  /** Strategies a pool serving this agreement's accounts may use; `null` = any. Checked when a pool policy is activated. */
  permittedRoutingStrategies: RoutingStrategy[] | null;
  /** Approval record. A connection that works is not an approval. */
  documentRef: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  // ---- Phase 3 (0.3.2). All optional: absent means the Phase 2 meaning given at each field. ----
  /** The seller's product or SKU the agreement is about. Absent or `null` = not recorded. */
  productReference?: string | null;
  /**
   * https origins a NEGOTIATED_CAPACITY connection of this agreement may be called at (D-P3-12).
   * Part of what is approved. Absent = none.
   */
  approvedOrigins?: string[];
  /** The agreement states that its credentials are used through MuxAI only (D-P3-6). Absent = false. */
  exclusiveUse?: boolean;
  /**
   * Ceiling of metered overflow beyond prepaid capacity, in supplier-cost nano-USD, over all
   * accounts and the whole life of the agreement (D-P3-7). Absent or `null` = overflow is not
   * authorized. An account or group cap of the capacity engine can only be tighter.
   */
  overflowCap?: NanoUsd | null;
}

/** What `AgreementGate.check` needs to know about one request on one source. */
export interface AgreementGateRequest {
  at: Date;
  surface: SupplySurface;
  workspaceId: string;
  workspaceSegment: string | null;
  workspaceDataTags: readonly string[];
  accountDedicatedWorkspaceId: string | null;
  /** Authorized workspaces of the pool the source is reached through; `null` = the pool lists none. */
  poolAuthorizedWorkspaceIds: readonly string[] | null;
}

export const AGREEMENT_CLAUSES = [
  'status',
  'dates',
  'approval_record',
  'api_distribution',
  'studio_use',
  'customer_scope',
  'data_requirements',
  'capacity_sharing',
  /** The agreement does not permit the routing strategy that would be applied to its sources. */
  'routing_strategy',
] as const;
export type AgreementClause = (typeof AGREEMENT_CLAUSES)[number];

/** Every refusal names the failed clause. */
export type AgreementVerdict =
  | { ok: true }
  | {
      ok: false;
      reason: Extract<
        SupplyRejectionReason,
        'agreement_inactive' | 'agreement_scope' | 'data_requirements'
      >;
      clause: AgreementClause;
    };

// ---------- 4. Directory port (inventory, ORION) ----------

export interface SupplyWorkspaceProfile {
  workspaceId: string;
  /** Operator-managed. `null` = unclassified: fails any agreement that restricts by segment. */
  segment: string | null;
  dataTags: string[];
  dedicatedMode: DedicatedMode;
}

export interface SupplyPoolMembershipView {
  poolId: string;
  poolStatus: 'ACTIVE' | 'PAUSED' | 'ARCHIVED';
  /** `null` = not a dedicated pool. */
  dedicatedWorkspaceId: string | null;
  /** `null` = no explicit list (any workspace the agreements permit). */
  authorizedWorkspaceIds: string[] | null;
  /** A dedicated pool that lets other workspaces overflow into it (explicit configuration only). */
  sharedOverflowAllowed: boolean;
  /** `null` = every model the account supports. */
  modelIds: string[] | null;
  /** Lower number is preferred by the hybrid ordering between pools. */
  poolPriority: number;
  maxConcurrency: number | null;
  /** DEGRADED sources are eligible only when true. */
  allowDegraded: boolean;
  weight: number;
  memberPriority: number;
  memberEnabled: boolean;
}

/**
 * One account reachable for a model through one pool, with the facts routing needs. Unfiltered:
 * the directory reports, the router decides and records the reason.
 */
export interface SupplySourceView {
  providerId: string;
  supplyType: SupplyType;
  accountId: string;
  accountState: SupplyAccountState;
  routingEnabled: boolean;
  dedicatedWorkspaceId: string | null;
  /** End of the current paid term; `null` = no current term, which never routes. */
  termEndsAt: string | null;
  termId: string | null;
  hasCredential: boolean;
  /** `null` = every model of the provider's routes. */
  supportedModelIds: string[] | null;
  /** Nearest group first, then its ancestors. */
  quotaGroupIds: string[];
  agreement: AgreementView;
  pool: SupplyPoolMembershipView;
}

export interface SupplySourcesResult {
  workspace: SupplyWorkspaceProfile;
  sources: SupplySourceView[];
}

export interface CapacityScopes {
  accountId: string;
  agreementId: string;
  /** Nearest group first, then its ancestors. */
  quotaGroupIds: string[];
  accountMaxConcurrency: number | null;
  /** By quota group ID. */
  groupMaxConcurrency: Record<string, number | null>;
  /**
   * By pool ID, for every pool the account is a member of. The engine applies the limit of the
   * pool named by the reservation's source, counted over all members of that pool.
   */
  poolMaxConcurrency: Record<string, number | null>;
  termEndsAt: string | null;
  /** Facts for the overage gate; null = the connection has no profile (0.3.4). */
  overage: AccountOverageFacts | null;
}

/** Facts the overage gate reads; all of them come from the inventory, none from a request (0.3.4). */
export interface AccountOverageFacts {
  commercialMode: CommercialMode;
  /** Of the profile. */
  overage: OverageBehaviour;
  supplierHardStopAvailable: boolean;
  /** The profile documents a usage or quota report the seller answers. */
  quotaReport: boolean;
  chargeUnits: QuotaUnit[];
  /** Enabled models of the connection; each needs a bounding quota. */
  modelIds: string[];
  /** Of the APPROVED agreement: the seller account is used through MuxAI only. */
  exclusiveUse: boolean;
  /** Of the APPROVED agreement; null = metered overflow is not authorized. */
  overflowCap: NanoUsd | null;
}

export interface SupplyPoolSummary {
  id: string;
  name: string;
  status: 'ACTIVE' | 'PAUSED' | 'ARCHIVED';
  dedicatedWorkspaceId: string | null;
  /** Members of any state, enabled or not. */
  memberCount: number;
}

export interface SupplyAccountSummary {
  id: string;
  displayName: string;
  supplierId: string;
  supplierName: string;
  agreementId: string;
  providerId: string;
  planId: string | null;
  planName: string | null;
  state: SupplyAccountState;
  /** The operator switch. An account serves only with this on, whatever its state (0.2.9). */
  routingEnabled: boolean;
  supplyType: SupplyType;
  dedicatedWorkspaceId: string | null;
  currentTermId: string | null;
  termStartsAt: string | null;
  termEndsAt: string | null;
  poolIds: string[];
  quotaGroupIds: string[];
  archivedAt: string | null;
  /** How the capacity is paid for (0.3.1). Absent = FIXED, every Phase 2 account. */
  commercialMode?: CommercialMode;
}

export interface TransitionCause {
  kind: 'operator' | 'verification' | 'quota' | 'expiry' | 'health' | 'enforcement' | 'system';
  /** `null` for jobs and the engine. */
  actorUserId: string | null;
  /** A stable code plus free text for the operator; never a secret. */
  reason: string;
  incidentId?: string;
  metadata?: Record<string, unknown>;
}

export interface TransitionOptions {
  /** Compare-and-set: the transition happens only from one of these states. */
  expectedFrom?: readonly SupplyAccountState[];
  /** The caller's Prisma transaction client, as for AuditPort.record. */
  transaction?: unknown;
}

export interface SupplyDirectoryPort {
  /**
   * Every account that could serve `modelId` through the given capacity-type providers for this
   * workspace, one entry per pool membership. No eligibility decision is made here.
   */
  sourcesFor(input: {
    providerIds: readonly string[];
    modelId: string;
    workspaceId: string;
    surface: SupplySurface;
    at: Date;
    /** Restricts the answer to these accounts (re-reading one source right before an attempt). */
    accountIds?: readonly string[];
  }): Promise<SupplySourcesResult>;
  /** Decrypted programmatic credentials. Server-side only; never logged, returned or exported. */
  credentialsOf(accountId: string): Promise<Record<string, string>>;
  agreement(agreementId: string): Promise<AgreementView | null>;
  workspaceProfile(workspaceId: string): Promise<SupplyWorkspaceProfile>;
  /** Scope chain and concurrency limits the capacity engine applies to an account. */
  capacityScopes(accountId: string): Promise<CapacityScopes | null>;
  /** Pools by ID, members or not; `poolIds` omitted = every pool that is not archived. */
  pools(poolIds?: readonly string[]): Promise<SupplyPoolSummary[]>;
  /** Lets a limit be defined on a quota group before any account belongs to it. */
  quotaGroupExists(quotaGroupId: string): Promise<boolean>;
  /** `accountIds` omitted = every account, archived ones included. */
  accountSummaries(accountIds?: readonly string[]): Promise<SupplyAccountSummary[]>;
  /**
   * How many supply accounts and stored supply credentials point at a provider connection. The
   * gateway refuses to move a provider to another origin while credentials > 0: a supplier key
   * must never be sent to a host it was not entered for.
   */
  /**
   * `transaction`: the caller's open transaction handle. A caller that holds one MUST pass it:
   * a second pool connection taken inside a transaction can starve the pool (0.2.8).
   */
  providerUsage(
    providerId: string,
    options?: { transaction?: unknown },
  ): Promise<{ accounts: number; credentials: number }>;
  /**
   * True when one of these secret values is, or ever was, the credential of a supply account
   * (compared by the inventory's keyed fingerprint). The ordinary Providers path asks before it
   * stores credentials and refuses on true: a supply key must not be reclassified as an ordinary
   * metered key (0.3.0, D-P3-2). The answer names no account.
   *
   * With a `transaction` it also takes a lock on each secret value that lasts until that
   * transaction ends, and the inventory takes the same lock before it stores a supply credential
   * (0.3.9). The Providers path therefore asks INSIDE the transaction that stores the credential:
   * of two writers of one key, one on each side, the second waits and is refused.
   */
  credentialInInventory(
    credentials: Readonly<Record<string, string>>,
    options?: { transaction?: unknown },
  ): Promise<boolean>;
  /**
   * What the overage gate needs to know about each account, from its connection's profile, its
   * enabled models and its APPROVED agreement (0.3.4). An account whose connection has no profile
   * (a Phase 2 adapter) has no entry.
   */
  overageFacts(
    accountIds: readonly string[],
    options?: { transaction?: unknown },
  ): Promise<Map<string, AccountOverageFacts>>;
  /**
   * Validates the lifecycle transition, writes the account event and the audit entry. Returns
   * `changed: false` when `expectedFrom` did not match or the account is already in `to`.
   * Throws when the transition is not allowed by the lifecycle.
   */
  transition(
    accountId: string,
    to: SupplyAccountState,
    cause: TransitionCause,
    options?: TransitionOptions,
  ): Promise<{ changed: boolean; from: SupplyAccountState }>;
}

// ---------- 5. Capacity port (quota engine, VEGA) ----------

export interface CapacityEstimate {
  requests: number;
  inputTokens: number;
  maxOutputTokens: number;
  images?: number;
  /** Milliseconds; usage seconds convert with ceil(seconds × 1000). */
  audioMs?: number;
  videoMs?: number;
}

/** What limited a reservation. */
export type QuotaRef =
  | {
      kind: 'quota';
      definitionId: string;
      scope: QuotaScope;
      scopeId: string;
      unit: QuotaUnit;
      windowKind: QuotaWindowKind;
    }
  | {
      kind: 'concurrency';
      scope: 'ACCOUNT' | 'QUOTA_GROUP' | 'POOL';
      scopeId: string;
      limit: number;
    }
  | { kind: 'hold'; holdId: string; scope: QuotaScope; scopeId: string }
  /** The cap on metered overflow of that scope (0.3.4). */
  | { kind: 'overflow_cap'; scope: QuotaScope; scopeId: string }
  | { kind: 'none' };

export type CapacityRefusalReason = Extract<
  SupplyRejectionReason,
  | 'capacity'
  | 'concurrency'
  | 'quota_stale'
  | 'enforcement_hold'
  | 'no_quota_defined'
  | 'expired'
  | 'overage_uncontrolled'
  | 'overflow_cap'
  | 'account_reserve'
>;

export type CapacityReserveResult =
  | {
      ok: true;
      reservationId: string;
      expiresAt: string;
      /**
       * Worst-case metered cost held against the overflow caps for this request; absent = nothing
       * may overflow. Lets a settlement that never arrives show its real exposure (0.3.5).
       */
      overflowHeldCost?: NanoUsd;
    }
  | { ok: false; reason: CapacityRefusalReason; limitedBy: QuotaRef; resetsAt: string | null };

export interface CapacityReserveInput {
  source: SupplySourceRef;
  /** The gateway request ID; with `attempt` the idempotency key of the reservation. */
  requestId: string;
  /** Equal to the gateway attempt sequence. */
  attempt: number;
  modelId: string;
  workspaceId: string;
  estimate: CapacityEstimate;
  /** The route's total timeout; the engine adds its own margin to get the expiry. */
  holdForMs: number;
  /** Computes the answer and changes nothing (simulator, policy preview). */
  dryRun?: boolean;
  /**
   * The metered rate beyond the bundle, for an account in HYBRID mode. When the estimate does not
   * fit the bundle, the engine holds the worst-case metered cost of the WHOLE request against
   * the overflow caps before dispatch. Absent or null = nothing may overflow (0.3.4, D-P3-7).
   */
  overflow?: { unitCosts: UnitPrices; costRateId: string } | null;
  /**
   * What the routing policy keeps back on this account from general traffic (0.3.10). The engine
   * refuses with `account_reserve` when, with this hold, what is left on a window of the account
   * would be less: for `bps` on every window (share of its usable allowance), for `units` on
   * the windows of that unit; an account without such a window is refused. It is decided on the
   * locked counters with the holds of requests in flight, so requests that start at the same moment
   * cannot take the reserve together. A request beyond it is refused, never turned into metered
   * overflow. Absent or null = nothing is kept back from this request (the workspace the account
   * or its pool is dedicated to). One field or both; with both, each is checked (0.3.11): the
   * share a pool keeps free on every window (`capacityReserveBps`) and the amount kept back on
   * this account. An object with neither field keeps nothing back.
   */
  keepBack?: { bps?: number; units?: { unit: QuotaUnit; amount: bigint } } | null;
}

/** What the supplier said about its quota in an error response (S04 §6: 429 headers). */
export interface QuotaSignal {
  scope: 'account' | 'group';
  resetsAt: string | null;
  key?: string;
}

export interface CapacitySettleInput {
  reservationId: string;
  /** false = the request never left the gateway: everything is released. */
  reachedProvider: boolean;
  /**
   * true = the supplier answered with a definitive error before any content. Then a failed
   * attempt counts 1 request plus the input estimate. Otherwise the attempt counts what
   * `usage` carries, and the whole hold when `usage` is null. Reported usage always wins.
   *
   * Broken-off streams (0.2.7): when the SUPPLIER ended the stream after content, the caller
   * passes the gateway's counted estimate (what was produced is what was received). When the
   * customer left, the gateway's own timeout ended the attempt, or nobody counted anything,
   * the caller passes `usage: null`: the supplier may have gone on generating, so the whole
   * hold is booked as an ESTIMATED upper bound until a supplier report or an operator corrects
   * it. The customer is still charged only for what was delivered.
   */
  definitiveError: boolean;
  /** Supplier-reported (`source: 'provider'`) or counted by the gateway (`'estimated'`); `null` = none. */
  usage: NormalizedUsage | null;
  failure?: SupplyFailureClass;
  quotaSignal?: QuotaSignal;
}

export interface CapacitySettlement {
  state: Extract<CapacityReservationState, 'SETTLED' | 'RELEASED'>;
  /** `null` when released. */
  usageSource: UsageSource | null;
  confidence: UsageConfidence | null;
  /** Absent = everything was prepaid capacity (0.3.1). */
  overage?: CapacityOverage;
}

/**
 * The part of a request beyond the prepaid amount (HYBRID connections, D-P3-7). A request is
 * never both prepaid and metered: `usage` is only the part beyond the prepaid amount.
 */
export interface CapacityOverage {
  split: OverageSplit;
  /** The overflow part; set only when `split` is KNOWN. UNKNOWN goes to reconciliation. */
  usage: NormalizedUsage | null;
  /** Worst-case supplier cost that was held against the overflow cap before dispatch. */
  heldCost: NanoUsd;
}

/** The state of the separately authorized overflow of one account, in supplier-cost nano-USD. */
export interface OverflowState {
  authorized: boolean;
  capCost: NanoUsd;
  /** Posted at settlement. */
  spentCost: NanoUsd;
  /** Held by requests in flight. */
  heldCost: NanoUsd;
  /** Waiting for reconciliation (split unknown): exposure, not fact. */
  openCost: NanoUsd;
  periodStart: string | null;
  periodEnd: string | null;
}

export interface QuotaWindowView {
  definitionId: string;
  scope: QuotaScope;
  scopeId: string;
  unit: QuotaUnit;
  windowKind: QuotaWindowKind;
  /** `null` = every model. */
  modelIds: string[] | null;
  label: string | null;
  allowance: bigint;
  /** Allowance after the stale-safety margin. */
  usableAllowance: bigint;
  consumed: bigint;
  reserved: bigint;
  /** Never negative. */
  available: bigint;
  windowStart: string;
  windowEnd: string | null;
  /** False = a usage bundle that is used up once and never refills (0.3.4). */
  renews: boolean;
  /** True = use beyond this limit may be metered (HYBRID); false = the limit is the end (0.3.8). */
  overflowMetered: boolean;
  nextResetAt: string | null;
  lastSyncAt: string | null;
  usageSource: UsageSource;
  confidence: UsageConfidence;
  stale: boolean;
  /** Set by a supplier-reported exhaustion; nothing is admitted until then. */
  exhaustedUntil: string | null;
}

export const ENFORCEMENT_HOLD_CAUSES = [
  'AUTHENTICATION',
  'POLICY_RESTRICTION',
  'OPERATOR',
] as const;
export type EnforcementHoldCause = (typeof ENFORCEMENT_HOLD_CAUSES)[number];

export interface EnforcementHoldView {
  id: string;
  scope: QuotaScope;
  scopeId: string;
  cause: EnforcementHoldCause;
  /** The account whose failure caused it; `null` for an operator hold. */
  originAccountId: string | null;
  incidentId: string | null;
  placedAt: string;
}

export interface AvailabilityView {
  accountId: string;
  /** Whether a typical request would be admitted now, on capacity grounds alone. */
  admits: boolean;
  refusal: { reason: CapacityRefusalReason; limitedBy: QuotaRef; resetsAt: string | null } | null;
  inFlight: number;
  maxConcurrency: number | null;
  /** Every window that applies: the account's own, its groups' and its agreement's. */
  windows: QuotaWindowView[];
  /** The window with the least headroom; `null` when no quota is defined. */
  tightest: { definitionId: string; remaining: bigint; utilizationBps: number } | null;
  /** The weakest confidence among the applicable windows. */
  confidence: UsageConfidence;
  holds: EnforcementHoldView[];
}

export interface CapacityInvariantDifference {
  /** S05 §8 invariant number, 1 to 5. */
  invariant: number;
  subject: string;
  expected: string;
  actual: string;
}

export interface ScopeLimitsInForce {
  scope: QuotaScope;
  scopeId: string;
  holds: EnforcementHoldView[];
  exhaustedUntil: string | null;
  /** Windows with consumed or reserved above zero. */
  usedWindows: QuotaWindowView[];
  /** null for the agreement, which has no counter. */
  inFlight: number | null;
}

export interface SupplyCapacityPort {
  reserve(input: CapacityReserveInput): Promise<CapacityReserveResult>;
  /**
   * Called immediately before the adapter call of that attempt. Returns false unless the
   * reservation is still HELD (the sweeper has not taken it): then the caller must not dispatch.
   * A reservation never marked dispatched is released by the sweeper; a marked one becomes
   * RECONCILE and its hold is counted as ESTIMATED consumption.
   */
  markDispatched(reservationId: string): Promise<boolean>;
  /** Idempotent. A late settle of a RECONCILE reservation replaces the estimate once. */
  settle(input: CapacitySettleInput): Promise<CapacitySettlement>;
  /** Idempotent; only valid from HELD and only when nothing was dispatched. */
  release(reservationId: string, reason: string): Promise<void>;
  availability(
    accountIds: readonly string[],
    options?: { modelId?: string; at?: Date },
  ): Promise<Map<string, AvailabilityView>>;
  recordSnapshot(accountId: string, report: SupplierQuotaReport | ManualQuotaReport): Promise<void>;
  /**
   * Idempotent per open (scope, scopeId, cause). While a hold exists no member of the scope is
   * eligible. A second AUTHENTICATION hold on a different account of the same quota group or
   * agreement, while the first is unreviewed, is placed on the shared scope as well.
   */
  placeHold(input: {
    scope: QuotaScope;
    scopeId: string;
    cause: EnforcementHoldCause;
    originAccountId: string | null;
    incidentId?: string;
    detail: string;
  }): Promise<string>;
  /** Operator review only. Audited. */
  liftHold(holdId: string, review: { operatorUserId: string; reason: string }): Promise<void>;
  /**
   * Number of HELD reservations on the account (archiving is refused while above zero).
   * Inside a transaction pass its handle as `transaction` (0.2.8).
   */
  heldCount(accountId: string, options?: { transaction?: unknown }): Promise<number>;
  /**
   * What stands against moving an account out of these scopes: open holds, a supplier's
   * "used up", windows with consumption or reservations, requests in flight. Reads only through
   * the caller's transaction and locks the counters of the account and its groups until that
   * transaction ends, so no reservation can slip in between the check and the edit (0.2.8).
   */
  limitsInForce(
    scopes: Pick<CapacityScopes, 'accountId' | 'agreementId' | 'quotaGroupIds'>,
    options: { transaction: unknown },
  ): Promise<ScopeLimitsInForce[]>;
  /** S05 §8. Zero rows is the invariant. */
  invariants(): Promise<CapacityInvariantDifference[]>;
  /** Overflow cap and its use per account; accounts without an overflow cap are left out (0.3.1). */
  overflow(accountIds: readonly string[]): Promise<Map<string, OverflowState>>;
  /**
   * Every overage-control gap that stands, per account (0.3.4, D-P3-6). An empty list = safe for
   * bundle-only. An account without an entry is not under the bundle-only gate (no profile, or a
   * mode the gate does not cover) and has no gap. An account outside that gate still gets an
   * entry when no worst case can be held for it on a cap (`NO_OVERFLOW_RATE`, 0.3.12, D-P3-18).
   * The same gate runs inside every `reserve`.
   */
  overageControlGaps(
    accountIds: readonly string[],
    options?: { transaction?: unknown },
  ): Promise<Map<string, OverageControlGap[]>>;
  /**
   * Closes the open overflow of a settlement whose split was UNKNOWN with the cost an operator
   * established (zero included). Called by billing only, inside the transaction that posts that
   * cost, so the cap's spent figure and the posted cost never differ (0.3.4).
   */
  resolveOverflow(
    input: { reservationId: string; cost: NanoUsd; operatorUserId: string; reason: string },
    options: { transaction: unknown },
  ): Promise<void>;
}

// ---------- 6. Cost port (economics, TERRA) ----------

export interface EffectiveUnitCosts {
  /**
   * Planning rate: landed term cost ÷ expected usable units, per model. Used for eligibility,
   * ranking and live margin estimates only; never posted as an expense.
   */
  unitCosts: UnitPrices;
  /** Per-usage fees the supplier really charges on top of the fixed price; usually all zero. */
  incrementalUnitCosts: UnitPrices;
  costRateId: string;
  /** The metered rate the seller charges beyond the prepaid amount; `null` = none on file (0.3.1). */
  overflowUnitCosts?: UnitPrices | null;
}

export interface TermExpenseLine {
  kind: SupplyExpenseKind;
  /** Decimal string in `currency`, exact (no floating point). Negative for REFUND and SUPPLIER_CREDIT. */
  originalAmount: string;
  /** ISO 4217 code. Nothing in the supply module names a particular currency. */
  currency: string;
  /** USD per one unit of `currency` when paid, decimal string; `null` only when the currency is USD. */
  rateToUsd: string | null;
  paidAt: string;
  recognition: ExpenseRecognition;
  /** Idempotency key of this line; the same key is recorded once. */
  idempotencyKey: string;
  reference?: string;
  note?: string;
}

export interface RecordTermExpensesInput {
  accountId: string;
  agreementId: string;
  termId: string;
  servicePeriodStart: string;
  servicePeriodEnd: string;
  lines: TermExpenseLine[];
  recordedByUserId: string;
}

export interface SupplyCostPort {
  /** `null` = no rate: the margin guard treats the source as cost-unknown, hence ineligible. */
  effectiveUnitCosts(
    accountId: string,
    modelId: string,
    at: Date,
  ): Promise<EffectiveUnitCosts | null>;
  /**
   * The same answer for every candidate account in one read. An account without an entry has no
   * rate. Never cached by the caller: a rate published a moment ago decides the next request.
   */
  effectiveUnitCostsOf(
    accountIds: readonly string[],
    modelId: string,
    at: Date,
  ): Promise<Map<string, EffectiveUnitCosts>>;
  /**
   * Writes the fixed expenses of a purchased or renewed term, once, inside the caller's
   * transaction (the one that creates the term). Serving a request never calls this.
   */
  recordTermExpenses(
    input: RecordTermExpensesInput,
    options: { transaction: unknown },
  ): Promise<{ expenseIds: string[]; landedCost: NanoUsd }>;
  /** Total landed cost per term, from the immutable expense rows. */
  termLandedCosts(termIds: readonly string[]): Promise<Map<string, NanoUsd>>;
}

// ---------- 7. Health and connection ports (routing, NOVA) ----------

export interface AttemptOutcome {
  requestId: string;
  result: RouteAttempt['result'];
  reachedProvider: boolean;
  firstByteMs: number | null;
  totalMs: number;
  failureClass: SupplyFailureClass | null;
  at: string;
}

export interface IncidentInput {
  accountId: string | null;
  agreementId: string | null;
  providerId: string | null;
  failureClass: SupplyFailureClass;
  /** Stable code for localization, e.g. 'authentication_failed'. */
  code: string;
  /** For the operator; never a credential, prompt or customer content. */
  detail: string;
  requestId?: string;
  /** Set when the failure concerns one model of the account (UNSUPPORTED_MODEL). */
  modelId?: string | null;
}

export interface SupplyHealthPort {
  report(source: SupplySourceRef, outcome: AttemptOutcome): Promise<void>;
  /** Returns the open incident for the same account and code if one exists. */
  openIncident(input: IncidentInput): Promise<string>;
}

export interface SourceReliability {
  attempts: number;
  failures: number;
  /** `null` = no traffic in the range. */
  errorRateBps: number | null;
  averageLatencyMs: number | null;
  lastSuccessAt: string | null;
  lastFailureClass: SupplyFailureClass | null;
  openIncidents: number;
}

/** Measured reliability of supply accounts, read by procurement planning (routing, NOVA). */
export interface SupplyReliabilityPort {
  /** By account ID; an account without an entry was never attempted. */
  reliability(input: {
    accountIds: readonly string[];
    from: Date;
    to: Date;
  }): Promise<Map<string, SourceReliability>>;
}

/** Lets inventory verify an account and refresh its quota without knowing adapters. */
export interface SupplyConnectionPort {
  /** Supplier-supported, non-billable check. A success proves connectivity, not authorization. */
  validate(
    accountId: string,
  ): Promise<{ ok: boolean; detail?: string; failureClass?: SupplyFailureClass }>;
  fetchQuota(accountId: string): Promise<Supported<SupplierQuotaReport>>;
  /**
   * The check of a connection with a profile: the seller's documented free call when there is
   * one, otherwise VERIFICATION_PENDING without any call. Never a billable request (0.3.7).
   */
  checkConnection(accountId: string): Promise<ConnectionCheckResult>;
  /** The seller's documented, free balance query; unsupported when the profile has none (0.3.4). */
  fetchBalance(accountId: string): Promise<Supported<SupplierBalanceReport>>;
}

/**
 * The other direction of D-P3-2 (0.3.9, NOVA): a key that is the stored credential of an ordinary
 * provider must not become a supply credential either. The inventory asks before it stores a supply
 * credential, inside its transaction and after it has taken the lock of `credentialInInventory`,
 * and refuses on true. Without this port the inventory stores no credential.
 */
export interface ProviderCredentialPort {
  /**
   * True when one of these secret values is the stored credential of a provider under Providers
   * (any kind, enabled or not), compared as the Providers path compares: surrounding whitespace
   * does not make another key. Takes no row lock. The answer names no provider.
   */
  credentialInProviders(
    credentials: Readonly<Record<string, string>>,
    options?: { transaction?: unknown },
  ): Promise<boolean>;
}
export const PROVIDER_CREDENTIAL_PORT = Symbol.for('muxai.gateway.ProviderCredentialPort');

// ---------- 8. Credential vault (existing AES-256-GCM vault of the gateway domain, NOVA) ----------

/**
 * Seals and opens programmatic credentials. `bindingId` is authenticated with the blob, so a
 * blob copied to another row does not open. Supply credentials bind `supply-credential:<id>`.
 * Same token as the gateway's own vault, so there is one vault and one key set.
 */
export interface CredentialVaultPort {
  seal(bindingId: string, credentials: Record<string, string>): Uint8Array<ArrayBuffer>;
  /** Throws when the key is unknown or the blob was altered. The message carries no secret. */
  open(bindingId: string, blob: Uint8Array): Record<string, string>;
}
export const CREDENTIAL_VAULT_PORT = Symbol.for('muxai.gateway.CredentialVault');

// ---------- 9. DI tokens ----------

export const SUPPLY_DIRECTORY_PORT = Symbol.for('muxai.SupplyDirectoryPort');
export const SUPPLY_CAPACITY_PORT = Symbol.for('muxai.SupplyCapacityPort');
export const SUPPLY_COST_PORT = Symbol.for('muxai.SupplyCostPort');
export const SUPPLY_RELIABILITY_PORT = Symbol.for('muxai.supply.ReliabilityPort');
export const SUPPLY_HEALTH_PORT = Symbol.for('muxai.SupplyHealthPort');
export const SUPPLY_CONNECTION_PORT = Symbol.for('muxai.SupplyConnectionPort');
