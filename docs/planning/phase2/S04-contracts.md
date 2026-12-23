# S04 — Supply Contracts

ASTRA turns this into `packages/contracts/src/supply.ts` in Wave 0. Erasable TypeScript only
(no `enum`), money as `NanoUsd`, IDs as opaque strings. Shapes are normative; names may be
aligned with the existing package, with a changelog entry.

## 1. Vocabulary

```ts
export const SUPPLY_TYPES = ['DIRECT_METERED', 'WHOLESALE_METERED', 'SUBSCRIPTION_CAPACITY',
  'ENTERPRISE_CAPACITY', 'DEDICATED_CAPACITY', 'SELF_HOSTED'] as const;
export const CAPACITY_SUPPLY_TYPES = ['SUBSCRIPTION_CAPACITY', 'ENTERPRISE_CAPACITY',
  'DEDICATED_CAPACITY'] as const;                       // agreement and capacity engine mandatory

export const AGREEMENT_STATUSES = ['DRAFT', 'PENDING_VERIFICATION', 'APPROVED', 'EXPIRED',
  'SUSPENDED', 'TERMINATED'] as const;
export const SUPPLY_ACCOUNT_STATES = ['PENDING_SETUP', 'PENDING_VERIFICATION', 'READY', 'ACTIVE',
  'LIMITED', 'QUOTA_EXHAUSTED', 'AWAITING_RESET', 'DEGRADED', 'MAINTENANCE', 'EXPIRING',
  'EXPIRED', 'SUSPENDED', 'DISABLED', 'ARCHIVED'] as const;

export const SUPPLY_CREDENTIAL_KINDS = ['API_KEY', 'OAUTH_CLIENT', 'SERVICE_ACCOUNT',
  'DOCUMENTED_TOKEN'] as const;                         // no password, cookie or session kind exists

export const QUOTA_UNITS = ['REQUESTS', 'TOKENS_TOTAL', 'TOKENS_INPUT', 'TOKENS_OUTPUT',
  'INFERENCE_UNITS', 'IMAGES', 'AUDIO_MS', 'VIDEO_MS', 'CREDITS', 'CUSTOM'] as const;
export const QUOTA_WINDOW_KINDS = ['FIXED', 'ROLLING', 'CALENDAR', 'SUPPLIER_SCHEDULE'] as const;
export const QUOTA_SCOPES = ['ACCOUNT', 'QUOTA_GROUP', 'AGREEMENT'] as const;

export const USAGE_SOURCES = ['SUPPLIER_REPORTED', 'MANUALLY_CONFIRMED', 'MEASURED',
  'ESTIMATED'] as const;                                // strongest first
export const USAGE_CONFIDENCE = ['CONFIRMED', 'HIGH', 'LOW'] as const;

export const ROUTING_STRATEGIES = ['ROUND_ROBIN', 'WEIGHTED', 'LEAST_UTILIZATION', 'LEAST_ACTIVE',
  'LOWEST_EFFECTIVE_COST', 'LOWEST_LATENCY', 'HIGHEST_RELIABILITY', 'CAPACITY_AWARE',
  'EXPIRY_AWARE', 'PRIORITY', 'DEDICATED', 'SMART_COMPOSITE'] as const;
export const HYBRID_POLICIES = ['SUBSCRIPTION_PREFERRED', 'API_PREFERRED', 'LOWEST_PREDICTED_COST',
  'HIGHEST_RELIABILITY', 'DEDICATED_ONLY', 'BALANCED'] as const;
export const DEDICATED_MODES = ['DEDICATED_ONLY', 'DEDICATED_WITH_SHARED_FALLBACK',
  'SHARED_ONLY'] as const;

export const SUPPLY_FAILURE_CLASSES = ['TEMPORARY_UPSTREAM', 'QUOTA_EXHAUSTED',
  'SUBSCRIPTION_EXPIRED', 'AUTHENTICATION', 'INVALID_CONFIGURATION', 'UNSUPPORTED_MODEL',
  'POLICY_RESTRICTION', 'CAPACITY_UNAVAILABLE', 'NETWORK_TIMEOUT'] as const;

export const COST_BASES = ['METERED', 'FIXED_CAPACITY'] as const;
```

## 2. Supply source

One common interface. A source says explicitly what it cannot do; callers never assume.

```ts
type Supported<T> = { supported: true; value: T } | { supported: false; reason: string };

interface SupplySourceRef {              // identifies what a request is dispatched to
  routeId: string; providerId: string;
  accountId: string | null;              // null for metered provider-level supply
  poolId: string | null; agreementId: string | null;
  supplyType: SupplyType; costBasis: CostBasis;
}

interface SupplySourceAdapter extends ProviderAdapter {      // extends the existing adapter
  capabilities(): SupplyAdapterCapabilities;                 // which optional methods exist
  validateConnection(ctx: UpstreamContext): Promise<{ ok: boolean; detail?: string }>;
  quotaSnapshot?(ctx: UpstreamContext): Promise<Supported<SupplierQuotaReport>>;
  classifyFailure(error: unknown): SupplyFailureClass;
}

interface SupplierQuotaReport {
  reportedAt: string;
  windows: { key: string; unit: QuotaUnit; allowance: bigint | null; consumed: bigint;
             resetsAt: string | null; shared: boolean; model?: string }[];
}
```

`getHealth`, `getAvailability`, `getEstimatedCost`, `reserveCapacity`, `settleUsage`,
`releaseCapacity` and `reconcileUsage` from SPEC §3 are services of the platform (routing,
capacity, economics), not of each adapter: an adapter only talks to the supplier. `executeRequest`
and `streamRequest` are the existing `chat`, `embed` and `media`.

## 3. Ports

```ts
interface SupplyDirectoryPort {                     // ORION
  sourcesFor(input: { modelId: string; workspaceId: string; surface: 'api' | 'studio';
                      at: Date }): Promise<SupplySourceView[]>;     // unfiltered, with facts
  credentialsOf(accountId: string): Promise<Record<string, string>>; // server-side only
  agreement(agreementId: string): Promise<AgreementView>;
  transition(accountId: string, to: SupplyAccountState, cause: TransitionCause): Promise<void>;
}

interface SupplyCapacityPort {                      // VEGA
  reserve(input: { source: SupplySourceRef; requestId: string; attempt: number;
                   estimate: CapacityEstimate; dryRun?: boolean }):
    Promise<{ ok: true; reservationId: string; expiresAt: string }
          | { ok: false; reason: 'capacity' | 'concurrency' | 'quota_stale' | 'enforcement_hold';
              limitedBy: QuotaRef; resetsAt: string | null }>;
  settle(input: { reservationId: string; usage: NormalizedUsage | null;
                  reachedProvider: boolean; failure?: SupplyFailureClass }): Promise<void>; // idempotent
  release(reservationId: string, reason: string): Promise<void>;                             // idempotent
  availability(accountIds: string[]): Promise<Map<string, AvailabilityView>>;
  recordSnapshot(accountId: string, report: SupplierQuotaReport | ManualQuotaReport): Promise<void>;
}

interface CapacityEstimate { requests: number; inputTokens: number; maxOutputTokens: number;
                             images?: number; audioMs?: number; videoMs?: number; }

interface SupplyCostPort {                          // TERRA
  effectiveUnitCosts(accountId: string, modelId: string, at: Date):
    Promise<{ unitCosts: UnitPrices; costRateId: string } | null>;   // planning rate, for the guard
  recordAttemptCost(/* called inside billing settlement */): void;
}

interface SupplyHealthPort {                        // NOVA
  report(source: SupplySourceRef, outcome: AttemptOutcome): Promise<void>;
  openIncident(input: IncidentInput): Promise<string>;
}
```

`dryRun: true` computes the answer and changes nothing; it is how the simulator and the policy
preview work.

## 4. Changes to existing contracts (additive)

- `RouteCandidate` (gateway package) gains `source: SupplySourceRef` (for Phase 1 routes:
  `accountId: null`, `costBasis: 'METERED'`).
- `RouteAttempt` gains `supplyAccountId: string | null`, `costBasis: CostBasis`,
  `capacityReservationId: string | null`, `failureClass: SupplyFailureClass | null`.
- `RouteRejection` gains the reasons listed in S02 §7.
- `SettleInput.attempts` carries the above; billing computes `supplier_cost` for `METERED`
  attempts as today, and for `FIXED_CAPACITY` attempts only the incremental fee, storing the
  planning-rate figure in `allocated_cost`.
- `ProviderKind` gains `synthetic_subscription`.
- `DomainEvent` gains `supply.account_state_changed`, `supply.quota_exhausted`,
  `supply.expiring` (with days), `supply.expired`, `supply.incident_opened`,
  `supply.agreement_status_changed`, `supply.margin_breach`.

## 5. HTTP surface (operator only)

All under `/api/admin/supply`, session cookie plus platform operator. No customer route.

| Area | Routes (owner) |
|---|---|
| Suppliers and agreements | `suppliers`, `suppliers/:id`, `agreements`, `agreements/:id/{submit,approve,suspend,terminate}` (ORION) |
| Plans, accounts, terms | `plans`, `accounts` (filters, search, cursor), `accounts/:id`, `accounts/:id/{verify,refresh-quota,routing,archive,transition}`, `accounts/:id/terms`, `accounts/bulk`, `accounts/import`, `accounts/export` (ORION) |
| Credentials | `accounts/:id/credential` (write-only; reads return kind and last four) (ORION) |
| Pools | `pools`, `pools/:id`, `pools/:id/members` (ORION) |
| Quotas | `quota-groups`, `quota-definitions`, `accounts/:id/quota`, `accounts/:id/snapshots`, `reconciliations` (VEGA) |
| Routing | `pools/:id/policy` (versions, preview, activate), `routing/decisions`, `routing/simulate`, `routing/distribution`, `incidents`, `health` (NOVA) |
| Economics | `expenses`, `accounts/:id/economics`, `economics/summary`, `renewals`, `procurement/plan`, `margin/breaches` (TERRA) |
| Usage | `usage?range=5m|1h|today|7d|month|custom` by account, pool, supplier, model (VEGA data, SOL screens) |

Responses follow the existing `{ data }` / `{ error }` envelope and cursor pagination.

## 6. Synthetic supplier protocol

Standalone HTTP server, loopback only. Every response carries `x-muxai-synthetic: true`. Model
IDs start with `synthetic-`. Account keys look like `syn_<accountId>_<secret>`.

| Endpoint | Behaviour |
|---|---|
| `POST /v1/chat/completions` | OpenAI-compatible, streaming and non-streaming, deterministic text; usage in the response unless the account is in estimated-only mode |
| `GET /v1/account/usage` | Quota report for the calling account: windows with allowance, consumed, reset time, shared flag; may be disabled or delayed by configuration |
| `GET /v1/account` | Plan, expiry, state |
| `POST /__control/reset` | Remove everything |
| `POST /__control/accounts` | Create accounts, shared groups, per-model limits, fixed and rolling windows, reset times, concurrency limits, costs |
| `POST /__control/clock` | Set or advance the supplier's clock |
| `POST /__control/faults` | Per account or global: latency range, error rate, 5xx, 429, authentication failure, policy restriction, mid-stream cut, usage-report delay, usage-report outage |
| `POST /__control/expire` | Expire an account now |

Error shapes: 401 invalid key; 402 `subscription_expired`; 403 `policy_restricted`; 429 with
`x-quota-scope: account|group`, `x-quota-reset: <ISO time>`; 5xx temporary. The control plane
needs a separate token and is never reachable through MuxAI.
