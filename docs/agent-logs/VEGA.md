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

## VEGA report — Phase 2 Round 2: attacking everyone's work

- Final runs (own database, fresh): `test/supply/capacity` 170 passed (11 files); `test/supply/adversarial` 190 passed,
  2 failed (15 files; both failures are D11, open on purpose); `test/supply/routing` 138 passed. The invariant query
  was corrected after the adversarial run (NULL error code); capacity and `crash.test.ts` (24) were run again after it.
- New suites: `write-ahead`, `evasion`, `identity`, `second-factor` (+ `route-classes.ts`), `one-figure`,
  `stale-selection`, `idempotency`, `capacity/replacement`. `defects.test.ts` holds open defects only.
- Fixed in the engine:
  - A DEGRADED account is not moved to QUOTA_EXHAUSTED: the health probe never set DEGRADED again in the same outage.
  - A new quota definition starts with what its scope already used (`opening-usage.ts`); a definition the supplier called
    used up cannot be archived. Before, archive + create forgot both.
  - `markDispatched` also refuses a non-approved agreement and an account out of service.
  - Hold placement locks the counters of the account and its groups, so a hold and an edit that leaves the group exclude
    each other.
  - A counted estimate is taken also for a failed attempt; the whole hold only when no usage is given.
  - Invariant 4 excludes one case only: FAILED + `abandoned` + no dispatch mark + RESOLVED_BY_OPERATOR + ESTIMATED.
  - Second factor on limits, manual confirmation, reservation resolve and lifting a hold; not on placing one.
- D11, open at that time, closed in the follow-up below (packages/gateway/src/router.ts): supplier cut -> pass the count; caller left or own timeout -> pass null.
- Lock order: reservation row -> quota definitions by ID -> their windows and the counters (account, groups) -> advisory
  lock of holds. `markDispatched` locks only the reservation row and reads agreement, account and holds without a lock.
- Traps: two runs of a suite on a fixed port meet (now a free port and a build folder per process). `NOT (a AND b)` in SQL
  is NULL, not true, when a column is NULL: an exclusion like that hides rows; use `IS NOT TRUE`. A trigger that waits
  inside an UPDATE holds the row lock; to model a sleeping process, stop it in the process, not in the database.

## VEGA report — Phase 2 Round 2 follow-up: state list at dispatch

- Final runs (fresh database): `test/supply/capacity` 170 passed (11 files); `test/supply/adversarial` 206 passed,
  0 failed (14 files). Typecheck of `@muxai/api` and ESLint on the VEGA paths clean.
- `markDispatched` uses a positive list: ACTIVE, LIMITED, EXPIRING, DEGRADED, QUOTA_EXHAUSTED, AWAITING_RESET. Every
  other state refuses. Still one statement, no extra lock. A state added later refuses until it is listed.
- DEGRADED may send: the minimum health of a pool is a preference answered at selection, not a limit of the agreement.
- `stale-selection.test.ts` commits each of the 14 account states between reserve and dispatch. Without the state clause
  7 of them fail (PENDING_SETUP, PENDING_VERIFICATION, READY, MAINTENANCE, EXPIRED, SUSPENDED, DISABLED).
- Second-factor matrix: guarded for transition to ACTIVE (single, bulk) and bulk `enable_routing`; unguarded for READY,
  PENDING_VERIFICATION, MAINTENANCE, SUSPENDED, DISABLED and for disabling routing.
- D11 is closed by NOVA's change. Its two cases moved to `one-figure.test.ts`; `defects.test.ts` is removed, because no
  defect is open. New defects get a new file of that name.
- Deferred until after S-G2: the `limitsInForce` port method.
- Check of the move, asked for by ASTRA: D7 had lost one variant (key shared with an account under ANOTHER agreement, hold
  afterwards). Restored in `identity.test.ts` as 3 more cases (identity 34, adversarial 209 in total). The five suites that
  hold the moved cases, and one-figure, were run again and pass; the whole folder was not run again after it.
- After ASTRA's answers: the mixed run of `one-figure` tolerates an upper bound for `aborted` only; new case in
  `paths.test.ts`: our own timeout in the middle of an answer (whole hold counted, customer pays what arrived). Whole
  adversarial folder run again on a fresh database: 210 passed, 0 failed (14 files).

## VEGA report — contract 0.2.8: inside a transaction only its handle may query

- `limitsInForce(scopes, { transaction })` and `heldCount(accountId, { transaction })`. The first locks the counters of the
  account and its groups, then reads holds, windows and counters through the same handle; it names only scopes against
  which something stands. `readLimitsInForce` is the same without the lock; `lockCountersOf` locks several accounts at once.
- Scan of the capacity area: no query or port call inside a transaction goes through the pool. Scopes are read before,
  account states and events are handled after the commit (`announce`, `refresh`), the audit gets the handle.
- `single-connection.test.ts` runs the whole engine on a pool of ONE connection; the fakes of the other areas ask the
  database as the real ones do, otherwise a call of a port inside a transaction would not be noticed.
- Lock order for an edit of the inventory: its own account row, then the counters. The engine never locks an account row
  and has no foreign key to one, so the two cannot wait for each other.
- Trap: a transaction callback that returns a promise waits for it. Return it in an object to await it after the commit.
- Final runs: `test/supply/capacity` 182 passed, `enforcement.test.ts` 22 passed.

## VEGA report — `unknownUsageAttempts` is one figure (TERRA's rule reviewed)

- The rule is right: attempts without a figure in billing are among those the engine booked at an upper bound, so the
  greater of the two counts names each of them once. `one-figure.test.ts` expects the upper bounds on both screens, exactly.
  Fresh database: 4 passed.
