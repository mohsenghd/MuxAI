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
