# S02 — Supply Architecture

How the Supply Orchestrator fits into the existing modular monolith. One new backend domain,
no second router, no second billing system.

## 1. Where things live

```
apps/api/src/domains/supply/
  supply.module.ts            SupplyDomainModule (ASTRA scaffolds; registered in app.module.ts by ORION)
  inventory/                  ORION  suppliers, agreements, plans, accounts, terms, credentials,
                                     pools, quota groups, lifecycle, CSV import/export, renewals
  capacity/                   VEGA   quota definitions, windows, buckets, snapshots, reservations,
                                     usage events, sweeper, supplier reconciliation
  routing/                    NOVA   source expansion, eligibility, pool policies, strategies glue,
                                     decisions, simulator, health, incidents
  economics/                  TERRA  expenses, recognition, cost rates, allocation, unit economics,
                                     procurement planning, supply reports
  jobs/                       each owner's handlers, registered through JobRegistry
packages/gateway/src/supply/  NOVA   pure strategy and scoring functions, supply adapter interface,
                                     synthetic-subscription adapter, adapter template
packages/billing/src/supply/  TERRA  pure recognition, allocation and unit-economics math
packages/contracts/src/supply.ts            ASTRA  ports and shared types
packages/contracts/src/http/supply.ts       ORION, VEGA, NOVA, TERRA each own a clearly marked section
packages/database/prisma/schema/
  supply-inventory.prisma ORION · supply-capacity.prisma VEGA
  supply-routing.prisma NOVA · supply-economics.prisma TERRA
apps/web/src/app/[locale]/(app)/admin/supply/**   LUNA (pages), SOL (usage, economics, detail analytics)
apps/web/src/features/admin/supply/**             LUNA
apps/web/src/features/admin/supply-analytics/**   SOL
apps/web/messages/*/supply.json LUNA · supply-analytics.json SOL
tests/fixtures/synthetic-supplier/**              ATLAS  the standalone synthetic supplier server
```

## 2. Supply types

Stored on `gateway_providers.supply_type` (default `DIRECT_METERED`, so existing rows keep
their meaning).

| Type | Cost model | Agreement required to route live | Capacity engine | Credential |
|---|---|---|---|---|
| `DIRECT_METERED` | per usage | no (public API terms) | optional | provider |
| `WHOLESALE_METERED` | per usage, negotiated | optional; gates if attached | optional | provider |
| `SUBSCRIPTION_CAPACITY` | fixed per term, optional incremental fees | **yes** | **yes** | per account |
| `ENTERPRISE_CAPACITY` | fixed commitment, shared contractual quota | **yes** | **yes** | per account or per agreement |
| `DEDICATED_CAPACITY` | fixed, reserved for one workspace | **yes** | **yes** | per account |
| `SELF_HOSTED` | operator's own cost rate | no | optional | provider |

## 3. Entities and relations

```
Supplier 1─n SupplierAgreement
Supplier 1─n GatewayProvider            (technical connection: kind, base URL, options)
Supplier 1─n SupplyPlan                 (the supplier's plan: cycle, list price, quota template)
SupplierAgreement 1─n SupplyAccount     (one purchased subscription or capacity allocation)
SupplyAccount n─1 GatewayProvider, n─1 SupplyPlan, 0..1 SupplyCredential, 0..1 dedicated Workspace
SupplyAccount 1─n SupplyTerm            (each paid service period: purchase or renewal)
SupplyAccount n─0..1 SupplyQuotaGroup   (shared contractual limit; groups may nest; a group
                                         belongs to one agreement)
SupplyPool n─n SupplyAccount via SupplyPoolMember (weight, priority, enabled)
SupplyPool 1─1 current SupplyRoutingPolicy (versioned)
SupplyQuotaDefinition → scope ACCOUNT | QUOTA_GROUP | AGREEMENT
SupplyQuotaDefinition 1─n SupplyQuotaWindow, SupplyQuotaBucket, SupplyQuotaSnapshot
SupplyCapacityReservation → account, request, attempt; 1─n holds on windows
SupplyUsageEvent → account, attempt, source, confidence
SupplyExpense → account and term (or agreement); SupplyCostRate → account, model
```

Existing tables change only by nullable or defaulted additions:
`gateway_providers.supplier_id`, `gateway_providers.supply_type`;
`gateway_attempts` and `usage_attempts` gain `supply_account_id`, `cost_basis`
(`METERED` default, `FIXED_CAPACITY`), and `allocated_cost` (analytic, nullable).

## 4. Agreement

Machine-checkable fields, besides the descriptive ones in SPEC §4:

- `status`: `DRAFT → PENDING_VERIFICATION → APPROVED → EXPIRED | SUSPENDED | TERMINATED`
  (`SUSPENDED → APPROVED` allowed with a new approval record)
- `validFrom`, `validTo`
- `apiDistributionAllowed`, `studioUseAllowed`
- `capacitySharing`: `NONE` (one customer per account), `WITHIN_POOL`, `UNRESTRICTED`
- `permittedSegments`: workspace segments or explicit workspace IDs
- `dataRequirements`: tags a workspace must satisfy
- `documentRef`, `approvedBy`, `approvedAt`, `attestation`

`AgreementGate.check(agreement, request)` is one pure function used by routing, by the
simulator and by tests. Every refusal names the failed clause.

## 5. Account lifecycle

`PENDING_SETUP → PENDING_VERIFICATION → READY → ACTIVE`

From `ACTIVE`: `LIMITED`, `QUOTA_EXHAUSTED → AWAITING_RESET → ACTIVE`, `DEGRADED`,
`MAINTENANCE`, `EXPIRING → EXPIRED`, `SUSPENDED`, `DISABLED`. Any state `→ ARCHIVED` except
while reservations are held.

- Routable states: `ACTIVE`, `LIMITED`, `EXPIRING`, `DEGRADED` (the last only if the pool's
  minimum health allows it).
- Automatic transitions (quota, expiry, health) are made by jobs and by the capacity engine;
  manual ones by operators. Every transition writes a `SupplyAccountEvent` and an audit entry.
- `SUSPENDED` after an authentication failure or supplier policy restriction is left only by
  an operator review.
- Archiving never deletes: terms, expenses, usage and decisions stay and stay referenced.

## 6. Request flow (extends the existing orchestrator; SPEC §9)

```
1–3  Principal, workspace, model access                       existing
4    rate limits                                              existing
5    eligible routes exist?  → expand capacity-type routes into sources
       route (model × provider) × eligible accounts reachable through pools the workspace may use
6    billing.authorize → customer funds reserved              existing (returns maxLandedUnitCosts)
7    eligibility filter: existing reasons + agreement gate, account state, dedicated assignment,
     pool rules, data requirements, margin guard on the effective unit cost
8    order: hybrid policy between supply types, then the pool's strategy within a pool
9    per attempt: route-state acquire (breaker, concurrency) → capacity.reserve(source, estimate)
       'capacity' → next source, with the reason recorded
10   dispatch through the existing adapter with the account's credential
11   attempt result → capacity.settle / release / reconcile (per S05)
12   billing.settle once for the request                      existing
13   routing decision stored; usage event stored; health and incident state updated
```

Failover keeps every Phase 1 rule (before first content only, never another model, one
customer charge) and adds: after a supplier policy restriction, an authentication failure or a
supplier-reported exhaustion of a shared limit, no other source under the same quota group or
agreement is tried for that request.

## 7. Routing

Eligibility first, always. Scores are applied only to sources that passed every check.

Rejection reasons added to the existing set: `agreement_inactive`, `agreement_scope`,
`account_state`, `not_dedicated_to_workspace`, `pool_closed`, `pool_workspace`,
`data_requirements`, `capacity`, `concurrency`, `quota_stale`, `expired`, `enforcement_hold`.

Strategies (pure functions in `packages/gateway/src/supply/`, one policy per pool):

| Strategy | Rule |
|---|---|
| Round robin | Rotating cursor per pool, atomic |
| Weighted | Smooth weighted round robin over member weights |
| Least utilization | Lowest consumed ÷ allowance on the tightest window |
| Least active | Fewest in-flight requests |
| Lowest effective cost | Lowest planning rate for the request's expected mix |
| Lowest latency / Highest reliability | From route-state snapshots |
| Capacity aware | Most remaining absolute capacity on the tightest window |
| Expiry aware | Soonest-expiring term first, while capacity remains |
| Priority | Member priority, then weight |
| Dedicated | Only the workspace's dedicated sources |
| Smart composite | Normalized score: capacity 30, cost 25, reliability 20, latency 15, expiry efficiency 10 (configurable), with a tolerance band so near-equal sources do not flap |

Hybrid policy per model: `SUBSCRIPTION_PREFERRED`, `API_PREFERRED`, `LOWEST_PREDICTED_COST`,
`HIGHEST_RELIABILITY`, `DEDICATED_ONLY`, `BALANCED`. Dedicated mode per workspace:
`DEDICATED_ONLY`, `DEDICATED_WITH_SHARED_FALLBACK`, `SHARED_ONLY`.

Every request stores a `SupplyRoutingDecision`: policy version, each candidate with its
verdict and reason, the order, the chosen source, and failovers. The simulator runs the same
code with `dryRun: true`: it reads state, reserves nothing, sends nothing.

Policy changes are versioned; a preview shows the eligible set and the predicted distribution
before a version is activated.

## 8. Health and incidents

Per source: connectivity, authentication state, success and failure counts, recent error
rate, average latency, time to first token, in-flight requests, last successful sync,
agreement validity.

| Failure class | Action |
|---|---|
| Temporary upstream error, network timeout | Circuit breaker (existing), retry or fail over |
| Capacity unavailable | Skip source; no breaker penalty |
| Quota exhaustion | Mark the limiting window exhausted until reset; state `QUOTA_EXHAUSTED` |
| Expired subscription | State `EXPIRED`; incident |
| Authentication failure | State `SUSPENDED`; incident; no retry until an operator reviews |
| Supplier policy restriction | State `SUSPENDED`; incident; enforcement hold on the quota group and agreement |
| Invalid configuration, unsupported model | Route disabled for that model; incident |

Incidents are operator-visible history: opened, updated, resolved, by whom.

## 9. Synthetic supplier

A standalone process under `tests/fixtures/synthetic-supplier/`, plus the
`synthetic_subscription` adapter. Protocol in `S04-contracts.md` §6. It simulates independent
accounts, shared quota, fixed and rolling windows, different reset times, costs, per-model
usage, concurrency limits, expiry, latency, temporary failures, supplier-reported usage,
estimated-only mode and delayed reports. It runs in demo mode and tests only.

## 10. What customers can see

Nothing about supply. Customer-facing responses, errors, exports and the customer UI never
contain supplier, agreement, account, pool, credential, cost or margin data. A capacity
shortage reaches the customer as the existing `no_eligible_route`. Test coverage for this is
part of the isolation suite.
