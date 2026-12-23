# Supply Orchestrator: architecture

The Supply Orchestrator serves models from capacity the platform has already paid for, beside the
metered providers of Phase 1. It was added without rebuilding Phase 1. Requirements:
[SUPPLY_SPEC.md](SUPPLY_SPEC.md). This page describes the code as it is.

**No real supplier is integrated.** The only working capacity source is the synthetic supplier, a
local test fixture. No figure in these documents comes from a real supplier.

## Two resources that never mix

| Customer money | Supplier capacity |
|---|---|
| Wallets, holds, the append-only ledger | Quota windows, capacity reservations |
| Reserve, settle once, release the rest | Reserve, settle once, release or reconcile |
| Never counts supplier units | Never writes the ledger |

A fixed subscription price is an expense recorded once. Serving a request never books it again.

## Domains

All under `apps/api/src/domains/supply`, plus the gateway's side of the request. Each area exports
ports declared in `packages/contracts/src/supply.ts`; no area imports another's services.

| Area | Owns | Port |
|---|---|---|
| `inventory` | suppliers, agreements, plans, accounts, terms, credentials, pools, quota groups, workspace profiles, renewals, import and export | `SupplyDirectoryPort` |
| `capacity` | quota definitions and windows, capacity reservations, enforcement holds, supplier reports, invariants | `SupplyCapacityPort` |
| `routing` | routing policies, decisions, simulator, incidents, source health | `SupplyHealthPort`, `SupplyConnectionPort` |
| `economics` | expenses, cost rates, unit economics, period close, margin breaches, procurement advice | `SupplyCostPort` |
| `domains/gateway/supply` and `packages/gateway/src/supply` | planning, agreement gate, eligibility, strategies, attempts, failure handling | |

Pure rules (agreement gate, eligibility, strategies, hybrid ordering, planning rate, recognition,
allocation) are in `packages/gateway` and `packages/billing` and take time as an argument.

## One request

1. The request is authenticated, rate limited and priced as in Phase 1. The customer's credit is
   held. An `Idempotency-Key`, if sent, is claimed in the same transaction.
2. The planner builds the sources of the model: metered routes, and one entry per account and pool
   membership of capacity routes.
3. Every source passes eligibility: agreement gate, account state, term, pool, dedicated mode,
   capability, quota definition, margin guard. A refused source is recorded with its reason.
4. The survivors are ordered: the pool's strategy inside a pool, the model's hybrid policy between
   supply types.
5. For a capacity source: check the agreement again, reserve capacity, read the credential, mark
   the reservation dispatched. For every source: mark the request dispatched, then call the adapter.
6. The reservation is closed once (settle, release or, after a crash, reconcile). Then the
   customer's hold is settled from the measured usage, as in Phase 1.
7. A supplier refusal places holds or incidents before the request answers, and limits what else
   may be tried (see [ROUTING_ENGINE.md](ROUTING_ENGINE.md)).

The simulator and a policy preview use the same planner in dry mode: nothing is reserved or sent.

## Rules that hold across requests

- **Supply facts are read, not remembered.** Cost rates, the status of an agreement, account, pool and
  term, enforcement holds, quota and capacity are never cached across requests. Model, route and provider
  rows are reused only while one query per request shows that no row changed (no age limit). Routing
  policies, routing weights and rate-limit rules are kept for at most 5 seconds and dropped earlier when
  changed through the application.
- **Inside a database transaction only its handle queries.** A call into another service or port from
  inside a transaction passes the handle or moves before or after it; a second pool connection taken inside
  a transaction can starve the pool. The `single-connection.test.ts` suites (billing and economics,
  gateway, identity, capacity, inventory) run on a pool of one connection, where such a query fails every
  time.
- **One supplier-side account is one MuxAI account.** A supplier key or reference never belongs to two
  subscriptions; keys are remembered as keyed fingerprints
  ([operations.md](operations.md#supplier-accounts-and-their-keys)).
- **A customer's hold is given back automatically only when nothing was provably dispatched.** The request
  is marked right before every adapter call, after the capacity mark; `gateway_requests.dispatched_at` NULL
  proves nothing was sent, on every plan. Billing's sweep releases such holds (`UNDISPATCHED`); it is the
  only automatic release. Anything marked waits for an operator, as does the supplier's capacity
  (`RECONCILE`).
- **What was delivered is booked only when the supplier ended the answer.** A stream the customer or a
  gateway timeout broke off books the whole capacity hold as an estimate; the customer pays for what was
  delivered ([QUOTA_MANAGEMENT.md](QUOTA_MANAGEMENT.md#reservations)).
- **A refused attempt costs nothing** unless the supplier reports usage for it. It does consume capacity.
- **A limit cannot be edited away.** A new quota definition starts with the usage of its scope, and one the
  supplier declared used up cannot be archived before its reset.
- **Sensitive changes need a fresh second factor** from users who have one
  ([operations.md](operations.md#second-factor) has the list).

## Background jobs

They run in the worker (`apps/api/src/worker.ts`) through `JobRegistry` (pg-boss).

| Job | Every | Does |
|---|---|---|
| `supply.capacity-sweep` | `SUPPLY_SWEEP_INTERVAL_SECONDS` (60) | releases or reconciles expired reservations; while any waits for an operator, operators are told once a UTC day (`holds.capacity_waiting`) |
| `supply.quota-sync` | 60 s | asks suppliers that document it for their usage report |
| `supply.health-probe` | 60 s | non-billable connection checks |
| `supply.inventory.identity` | 1 h and at worker start | fingerprints supplier keys that have none; warns about duplicate accounts |
| `supply.inventory.expiry` | 60 s | term expiry and warnings |
| `supply.close-periods` | 1 h | stores the cost allocation of ended UTC months |
| `gateway.close-interrupted` | 60 s | closes requests whose process died: failed if nothing was dispatched, else interrupted with unknown settlement |
| `gateway.retention` | 1 h | expired idempotency keys, old routing decisions |

The System Health screen lists every queue with its last run, waiting jobs and lag.

## Monitoring

`GET /api/admin/system/health` (the screen) and `GET /api/admin/system/metrics` (the same supply
totals and counters, for a monitor) need a platform operator's session. Supply totals: accounts and
how many have quota and concurrency room ("Subscriptions with quota and concurrency room": capacity
only, over the first 500 accounts; whether an account is in service is on the Supply overview, see
[operations.md](operations.md#not-in-service)), the fullest window, requests in flight, open capacity and enforcement
holds, reservations waiting for a figure, sweeper lag, open incidents and the number of differences
of the four reconciliations (repeated at most once a minute). They name no account or customer.
Process counters are per API process and reset on restart. There is no external metrics exporter.

## What is not verified

- No real supplier, and no real AI provider.
- Docker Compose and CI: never run (no Docker or Git host here).
- A multi-host deployment: the design uses database locks and Redis counters, but only one API and
  one worker on one machine were run.
