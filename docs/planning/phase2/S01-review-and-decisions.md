# S01 — Phase 1 Review and Phase 2 Decisions

Written before Phase 2 starts, from a static read of the repository at commit `d07556f`
(113 commits, about 78,000 lines of TypeScript, five migrations) and of `BUILD_STATE.md` and
`QA_REPORT.md`. Nothing was executed during this review: tests, builds and the running stack
were not touched. ASTRA re-establishes the baseline by running everything in Wave 0.

Phase 2 has two goals:

1. Build the **Supply Orchestrator** described in `docs/SUPPLY_SPEC.md`.
2. Close the gaps between the Phase 1 MVP and a **commercially usable, thoroughly tested
   release candidate** (`S08-commercial-hardening.md`).

## 1. What Phase 1 delivered (as read from the code)

- Money is integer nano-USD from the database to the API boundary; the few `Number()` calls in
  billing are counts and basis points and are annotated.
- The ledger is append-only by trigger, wallet rows are locked with `FOR UPDATE`, settlement
  is idempotent on the reservation and returns the stored result on a repeat.
- The gateway is a pure library: canonical model, five inbound dialects, adapters, filter
  (`selectRoutes`) → rank (`rankRoutes`) → execute with bounded retries and failover before
  first content only. The margin guard treats an unknown cost as ineligible.
- Rate limits are bucketed sliding windows in Redis Lua that never over-admit.
- Honest reporting: every vendor adapter is recorded as "Implemented but unverified".

The structure is sound and Phase 2 builds on it. Do not rewrite it.

## 2. Findings Phase 2 must act on

| # | Finding | Where | Consequence for Phase 2 |
|---|---|---|---|
| R1 | A provider has exactly one credential set (`gateway_providers.encrypted_credentials`). | `gateway.prisma` | Subscription supply needs one credential per account. Add a credential vault referenced by supply accounts; do not create one provider per account. |
| R2 | A route is `model × provider`; route state (breaker, in-flight) is keyed by `routeId`. | `router.ts`, `route-state.ts` | A subscription source is `route × account`. Extend the candidate with a `source` and key state by source. |
| R3 | The margin guard rejects a route whose landed unit cost is unknown. | `router.ts` `rejectionReason` | Fixed-price capacity has no per-token purchase cost. It needs an *effective unit cost* (planning rate), versioned and immutable like `route_cost_versions`. |
| R4 | `usage_attempts.supplier_cost` is summed into supplier cost and gross profit. | `billing.prisma`, reports | A fixed subscription expense must never be re-booked per request. Attempts need a cost basis; fixed-capacity attempts carry only incremental fees. |
| R5 | Customer subscriptions already use `Plan`, `Subscription`, `SubscriptionTerm`, `SubscriptionSeat`. | `billing.prisma` | The supply side must not reuse these names. Every supply entity is prefixed `Supply` / `Supplier`; the UI says "Supplier subscriptions" versus "Customer subscriptions". |
| R6 | Supplier-side money already has a home outside the customer ledger: `provider_credit_entries` (append-only). | `gateway.prisma` | Follow the same pattern for procurement expenses; keep customer liabilities and supplier costs in separate books that reconcile in reports. |
| R7 | Synchronous `/v1` requests have no idempotency; a client retry is charged twice. | decision log | Must be fixed for commercial use (H1). |
| R8 | Custom upstream hosts are validated when configured, not when connected (DNS rebinding). | known issues | Must be fixed before supplier-provided endpoints are routed in live mode (H2). |
| R9 | No second factor, no key rotation, fixed alert thresholds, lockout by e-mail, CSP allows inline, CSRF secret stored in clear. | known issues | Hardening track H3–H8. |
| R10 | Docker, CI, BullMQ, a reverse proxy, real SMTP and every real provider were never exercised. | QA report | Cannot be verified on this machine. Stays "Blocked" with the exact missing resource unless the owner provides it. |
| R11 | Free memory is low (2.5–5 GB); full test runs during engineers' edits gave false failures twice. | known issues | One heavy suite at a time; gate runs only while API engineers are idle; six engineers at most at once. |
| R12 | Leftover `.data/atlas space test/` (about 1.8 GB). | known issues | Untouched. The owner decides. |

## 3. Commercial authorization rules (non-negotiable)

`SUPPLY_SPEC.md` §1 states that the owner holds supplier authorizations for redistributing
subscription capacity. The software cannot verify that, so it enforces the following and never
assumes more:

1. **Authorization is recorded per agreement, never inferred.** A working connection proves
   connectivity only. Capacity-type supply (subscription, enterprise, dedicated) routes live
   traffic only under an agreement that is `APPROVED`, inside its dates, and whose recorded
   scope covers the request (API distribution, Studio use, customer segment, capacity sharing,
   data-handling requirements). Approval requires a document reference and a named operator,
   and is audited.
2. **Only programmatic credentials are stored or used**: API keys, service credentials, official
   OAuth client flows, or another mechanism the supplier documents. A portal e-mail is kept as
   masked inventory metadata. Portal passwords, cookies and session tokens are never accepted:
   the credential form has no such kind, and CSV import rejects columns that look like them.
3. **No circumvention.** No session extraction, browser automation against supplier portals,
   client impersonation, header spoofing or anything that makes MuxAI traffic look like a
   supplier's first-party app. No rotating accounts to get around a supplier's limit, ban or
   enforcement decision: a restriction on one source applies to every source under the same
   quota group or agreement.
4. **Shared limits are shared.** Several accounts under one contractual limit are one capacity.
5. **Real supplier status is never fabricated.** Without a supplier's integration
   specification and credentials, the deliverable is the generic infrastructure, the synthetic
   supplier, the adapter template and a list of what is missing. Status: "Implemented but
   unverified".
6. Metered API providers (the Phase 1 kind) keep working under their public API terms without
   an agreement record. If an agreement is attached to one, its status gates routing too.

## 4. Ambiguities resolved

| Topic | Decision |
|---|---|
| Suggested entity names collide with customer subscriptions | `Supplier`, `SupplierAgreement`, `SupplyPlan`, `SupplyAccount`, `SupplyTerm`, `SupplyCredential`, `SupplyPool`, `SupplyPoolMember`, `SupplyQuotaGroup`, `SupplyQuotaDefinition`, `SupplyQuotaWindow`, `SupplyQuotaBucket`, `SupplyQuotaSnapshot`, `SupplyCapacityReservation`, `SupplyUsageEvent`, `SupplyReconciliation`, `SupplyRoutingPolicy`, `SupplyRoutingDecision`, `SupplyIncident`, `SupplyExpense`, `SupplyCostRate`, `SupplyRevenueAllocation`, `SupplyAccountEvent` |
| Where capacity counters live | PostgreSQL. Contractual capacity is correctness-critical and must survive crashes; Redis keeps only non-critical routing rotation state. |
| Order of the two reservations | Customer funds first (existing `authorize`), then supplier capacity per attempt, immediately before dispatch. If no source can be reserved, the funds are released and the request fails with `no_eligible_route`. |
| A failed attempt that reached the supplier | Capacity is settled with a conservative estimate flagged `ESTIMATED`, never released as free. |
| Fixed cost in routing and margin checks | An immutable planning rate per account and model: landed term cost ÷ expected usable units. Used for eligibility, ranking and live margin estimates only. |
| Fixed cost in the books | Recorded once as an expense, recognized straight-line by day over the service period. Request-level allocation is analytic and never posted as an expense. |
| Weighted distribution | Deterministic smooth weighted round robin, so the tolerance is tight and testable. |
| Rolling windows | Bucketed, conservative (a bucket counts until all of it has left the window), same principle as Phase 1 rate limits. |
| Currency | Supplier billing currency is any ISO code with a rate snapshot to USD at the time of each expense. Nothing in the supply module names a country, currency or supplier. |
| Dedicated capacity | Assigned at account or pool level to one workspace. Other workspaces can never draw on it unless the pool explicitly allows shared overflow. |
| Automatic renewal or purchase | Never. The system notifies and recommends; an operator records the renewal. |
| Health probes | Supplier-supported, non-billable checks only. If none exists, health is derived from live traffic. |
| Synthetic supplier | A separate local HTTP process started only in demo mode and in tests; every resource and response is labelled synthetic; it does not exist in live mode. |

## 5. Scope tiers for Phase 2

**P0 — never cut:** agreement gating; inventory and lifecycle; credential vault; quota engine
with shared groups; capacity reservation with crash recovery; pool routing with round robin,
weighted, priority, dedicated and capacity-aware strategies; failover rules; fixed-cost
accounting recorded once; Supply UI for suppliers, subscriptions, pools and routing; synthetic
supplier; Tests 1–16; hardening H1 and H2; zero regressions.

**P1 — in order, cut from the bottom:** remaining routing strategies and hybrid policies;
routing simulator; incidents and health classification; unit economics; renewals and
procurement planning; usage analytics screens; CSV import and export; bulk operations;
hardening H3–H12; adapter template and supplier guide.

**P2 — only if everything above is verified:** seasonality in recommendations; payment-currency
generalization; BullMQ driver verification (needs a real Redis).
