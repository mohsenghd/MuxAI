# VEGA — agent log

## VEGA report — Phase 2 Wave 1: capacity engine

- Code: `domains/supply/capacity/` (pure: `quota-units`, `window-bounds`; state and every window write: `quota-state`;
  the decision: `admission`; transitions: `capacity-reservations`), sweeper in `jobs/capacity/`, `sql/20-capacity.sql`,
  schema, HTTP section. Port implementation: `CapacityService` (facade).
- Lock order: reservation, definitions by ID (the definition row is the lock of its windows and buckets), counters
  (account, groups), then the advisory lock of enforcement holds. Keep it; nothing may be locked after the last one.
- Decisions beyond S05:
  - holds that crossed a window boundary keep limiting the new window until they settle;
  - `markDispatched` also refuses an expired reservation and one whose scope got an enforcement hold since;
  - an attempt number whose reservation is closed is never reserved again (409 CAPACITY_ATTEMPT_REUSED);
  - a request no limit measures (amount 0 everywhere) is `no_quota_defined`; no current term is `expired`;
  - settle places the holds for AUTHENTICATION / POLICY_RESTRICTION itself; `placeHold` afterwards is idempotent and
    adds the incident ID. A second authentication failure escalates to the narrowest shared scope;
  - exhaustion without any reset time blocks for at most one hour, then one request may try again;
  - a report never raises the allowance above the contract; usage counted after the report's time is added to it.
- The directory is looked up through `ModuleRef` on use (it injects this port: constructor injection would be a cycle).
- Tests: `bash .local/vega-test.sh [--db] test/supply/capacity` -> 126 passed. Invariants run after every test, before
  and after a sweep.
- Mutation check: `.local/vega-mutants.sh` injects one defect at load time (8 defects, all caught).
- Traps: Vitest's module cache (`node_modules/.vitest-cache`) served the first mutant to all later runs, control
  included; the cache must be off when a plugin changes code. Prisma list columns are nullable: without
  `@default([])` a definition matched no model at all.
- Not done (Wave 2): `usage` endpoint, comparison with the synthetic supplier's counters, account state transitions and
  events on exhaustion, pool concurrency (no limit in `CapacityScopes`), resolving RECONCILE by an operator,
  adversarial suite.

## VEGA report — Phase 2 Wave 2: supplier reports, recovery, adversarial suite

- Engine: pool concurrency, account state `QUOTA_EXHAUSTED` both ways (`account-state.service.ts`), quota sync job
  `supply.quota-sync`, operator resolution of RECONCILE, usage report, bulk quota summaries, refusal of secrets in
  operator text (`operator-text.pipe.ts`). `supply-capacity.prisma` is final (new column `upper_bound`; index in
  `sql/20-capacity.sql`).
- Adversarial suite `apps/api/test/supply/adversarial/`: real app and real synthetic supplier (`world.ts`).
  `limits` (Tests 4, 5, 6), `crash` (Test 13), `paths`, `enforcement`, `isolation` (Test 9, H13),
  `expiry-and-reports` (Tests 8, 14), `books-and-secrets`, `defects` (open defects, red on purpose).
- Last full run on a fresh database (adversarial, capacity, isolation, scaffold, routing slice): 279 passed, 3 failed
  (D1, D2, D3). Afterwards one lenient enforcement test moved to `defects` as a second D2 case; those two files
  again: 17 passed, 4 failed (D1, D2, D2, D3).
- Open defects:
  - D1 (gateway/supply/execution.ts, or invariant 4 in S05): a database error in `reserve` leaves a FIXED_CAPACITY
    attempt without a reservation; invariant 4 reports it for ever. No money or capacity is wrong.
  - D2 (inventory/accounts.service.ts `update`): clearing `quotaGroupId` takes an account out of a held or used-up group.
  - D3 (inventory, economics, routing): reasons and notes are stored without the check for secrets.
- Observation: an account the supplier declared exhausted stays out of routing until the sweep after its reset (up to
  `SUPPLY_SWEEP_INTERVAL_SECONDS`), because the router does not route `QUOTA_EXHAUSTED`.
- Material for `docs/QUOTA_MANAGEMENT.md` (all confirmed by ASTRA):
  1. A hold that crosses a window boundary keeps limiting the new window until it is settled.
  2. `markDispatched` is false when the reservation expired or a hold covers its scope: nothing is sent.
  3. The attempt number of a closed reservation is never reserved again (409 CAPACITY_ATTEMPT_REUSED).
  4. `settle` places the hold for AUTHENTICATION and POLICY_RESTRICTION itself; `placeHold` is idempotent.
  5. A second authentication failure while the first is unreviewed holds the narrowest shared scope too.
  6. Exhaustion blocks until the supplier's reset time, else until the window of the definition ends; with neither,
     for at most one hour.
- Traps: capacity suites remove reservations, so their harness also removes FIXED_CAPACITY attempts, or every later
  invariants check in that database fails. A race test that only hopes to hit the moment proves nothing: the first
  hold race let the mutant live; locking `supply_credentials` stops a request between reserve and dispatch.
