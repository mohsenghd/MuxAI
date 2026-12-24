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

## VEGA report — adversarial round 3 (Opus 5.6, `claude-opus-5-6`)

- D12 (ORION, HIGH, open): archive an account in a subgroup, take the empty subgroup from under its parent, give the key to a
  new account. `assertMayChangeParent` returns when no live account is below, and `assertNothingStands` reads the archived
  account's groups as they are now, so a used-up limit or a hold on the former parent is not found. The new account serves.
- D13 (ORION, HIGH, open): an account enters a subgroup while that subgroup leaves its parent. `linksOf` reads the links without
  a lock, and each edit alone is allowed; together the account ends outside a used-up limit and serves.
- D14 (VEGA, MEDIUM, fixed): `markDispatched` looked for holds on the groups of the reservation only. An account that joined a
  group after the reservation was sent past a hold on it. It now also checks the groups the account is in at that moment.
- D15 (TERRA, HIGH, being fixed by TERRA during this round): `AllocationsService.close` had the default transaction limit of 15 s. A month that takes longer to add
  up is never closed and the account's later months wait for it. Measured here: 100,000 requests 4.6 s, 250,000 requests
  14.5 s, and a month of 100 requests about 0.1 s.
- Permanent tests: `restructure`, `in-service`, `planning-rates`, `month-close` (all new) and three cases in `idempotency`.
  Red on the committed code: four cases in `restructure` (D12, D13) and one in `month-close` (D15). The last one passes with
  TERRA's uncommitted change; one run at 19:58 local time failed all four `month-close` cases with a revenue of 0, probably on
  a version of `account-usage.service.ts` that was saved again 40 s later. Four later runs passed.
- Runs: 22 files on a fresh database 337 passed, 5 failed (the red cases); `crash`, `paths`, `one-figure` 36 passed;
  `restructure` five more times, the same four red each time; capacity, crash, evasion, idempotency, in-service and
  month-close in one run 236 passed. The whole adversarial folder was not run in one piece.
- `overlap` of `enforcement.test.ts` moved to `overlap.ts` (`Gate`); the tests that use it are unchanged.
- For decision, no red test: the overview counts an account as in service when it has no pool, its pool is paused or its
  connection is off, although no request can reach it (the decided definition does not name these); and after a renewal
  the planning rate of the ended term stays in force, so the margin guard works with the old price until a rate is published.
- Trap: a test of a limit that is lost needs another limit on the account, or `no_quota_defined` refuses for it; a test of a
  key that is taken over needs none, or the account's own usage refuses it.

## VEGA report — re-attack of ORION's fix of D12 and D13 (Opus 5.6, claude-opus-5-6), 2026-12-23

- D12 and D13 hold: the four red cases of `restructure.test.ts` pass, and so do six new variants of D12 (two levels down, own
  used limit, all accounts archived and another used-up parent, reference instead of key in two ways, no way out of the
  archive) and 20 rounds of a new D13 race per run (account, its group, the target group and a new group below it at once).
- D18 (ORION, MEDIUM, open): `assertNothingStands` reads the groups of the account that receives a key or a reference before it
  locks the counters. If that group leaves the limit and the limit is then used up, the take-over still counts the limit as
  kept. The account ends outside the used-up limit with the key and serves.
- D19 (ORION, MEDIUM, open; the leftover (a) ORION named): one edit with a new group and a former reference locks counters in two
  steps and deadlocks with a request on the shared group. Forced: the request is the victim, HTTP 503 for the customer. Under
  load the edit is the victim in every run, HTTP 500. The same load with two separate edits has no deadlock.
- D20 (ORION, LOW, open): a group change looks at the holds of one account of the group only. A hold on another account of the
  group does not stop it, although the rule says that nothing is restructured while a hold is under review.
- Tests: `restructure-races.test.ts` (new, 5 of 7 red on purpose: D18 twice, D19 twice, D20), six cases in `restructure.test.ts`,
  helpers moved to `structure.ts`.
- Runs: `restructure` 13 passed in each of 4 runs; `restructure-races` red in the same cases every time; inventory folder 88
  passed (pool-of-one suite included); identity, enforcement, limits and stale-selection 95 passed. Economics was not touched
  or checked.

## VEGA report — attack on TERRA's P2-11/D15, D16, D17 and ORION's D18, D19, D20 (Opus 5.6, claude-opus-5-6), 2026-12-23

- P2-11/D15 and D17 hold. The new usage query equals the old one on 7,500 generated cases; a refused entry leaves nothing and its
  idempotency key books once later; `lock_timeout` does not leak; other accounts and customers do not wait for a close. The
  overview equals the router in 576 combinations of state and pool place.
- D18, D19, D20 hold, and so does the lock order of a connection move. The old `update` was run once more from a scratch copy: it
  deadlocks, and under load a customer with one source got 503. The new code: no deadlock, every request 200.
- Requests whose capacity reservation the database ended: another source served them with its own reservation, one contact, one
  charge. Without another source: 503, nothing sent, nothing charged. No request is served without a reservation.
- D21 (TERRA, MEDIUM, open): `POST cost-rates` takes no book lock and fixes `now` before its transaction. A renewal in between
  republishes the old allowance over the rate of the operator.
- D22 (TERRA, MEDIUM, open): after an early renewal a corrected rate published "now" ends when the new term begins; the
  automatic version with the old allowance then replaces it silently.
- D23 (TERRA, LOW/MEDIUM, open): a cheaper term recorded into a gap keeps its rate during the later, dearer term.
- D24 (TERRA, LOW, open, no permanent test): the announcer waits for a close with a pool connection; a close longer than 60 s
  loses the event, and shutdown waits.
- D25 (ORION, LOW, open): the import stores its rows and then writes a summary to the audit log. If that write is the victim of a
  conflict the answer is 409 "Nothing was changed" although the rows exist. The repeat is safe (`ALREADY_EXISTS`).
- D26 (ORION, LOW, open): `POST /api/public/invitations/accept` commits the user and the membership, then opens a session. A
  conflict there says "Nothing was changed; please try again", and the repeat is refused with `INVALID_INVITATION`.
- Tests: `renewals` (D21, D22, D23 red), `conflicts` (D25, D26 red), `connections` (new), `in-service` extended. `faults.ts` ends the
  n-th write of a request with 40P01 and lists what was committed all the same.
- Traps: an account without a quota of its own serves nobody once it leaves its group (`no_quota_defined`).
- Runs: `restructure`, `restructure-races`, `connections`, `conflicts`, `renewals`, `in-service` together, four times: 49 passed and
  the same 5 red each time. Whole `test/supply`, `test/isolation`, the pool-of-one suites and `deletion`, `http-stack` in one run
  on a used database: 862 passed, 10 failed: the 5 red cases, 4 economics cases that need a fresh database (figures exactly
  doubled; 95 of 95 passed on a fresh one) and one case of `one-figure`.
- `one-figure` (own test): "more than 35 attempts" depends on callers that hang up after 30 ms to 400 ms of real time; on a slow
  database 34 were made. Alone it passed 5 of 5. Not changed.

## VEGA report — `one-figure` made independent of machine speed (Opus 5.6, claude-opus-5-6), 2026-12-23

- Callers hang up at events, not after milliseconds: the request arrived at the supplier (its HTTP server's own event), the
  supplier accepted it, the caller has read 1 or 10 pieces. The rest of the answer would take minutes. "More than 35 attempts" is
  now: attempts = requests the supplier counted, 12 of them hang-ups, `aborted`, on both accounts; 16 successes, 2 rate limits.
- Runs: 10 of 10 alone; with `test/supply/economics` on a fresh database under 24 busy connections 103 passed; alone
  wholly under that load once (83 s instead of 10 s) passed.

## VEGA report — re-check of ORION, attack on rates by term, remaining conflict sweeps (Opus 5.6, claude-opus-5-6), 2026-12-23

- Closed: D21 to D24 (TERRA), D25 and D26 (ORION).
- D27 (ORION, LOW/MEDIUM, open): `signIn` locks factor or session first, then user and workspace; reset, suspension and deletion
  lock the other way round. Deadlock of about 1 s, one side gets 409, sometimes the protective action.
- D28 (SOL, LOW/MEDIUM, open): `transcribe` and `editImage` store the upload before the job row; a failure there leaves a private
  file that nobody can see or delete.
- D29 (SOL, MEDIUM, open): a conflict at the final `COMPLETE` of a media job ends in FAILED: charged, file stored, not shown.
- D30 (TERRA, MEDIUM, open): `POST cost-rates` gives a later recorded term no version of its own, so that term is served at the
  cost of the cheaper running one (first rate after two terms; correction of the running term).
- D31 (TERRA, LOW/MEDIUM, open): `follow` prices a later term from `supply_terms.landed_cost`, not from the corrected book.
- D32 (TERRA, LOW/MEDIUM, open, accepted limit used to underprice): a rate of a finished term replaces the one of the dearer
  running term, also when it only waited for the book lock across the boundary.
- Tests: `sign-in`, `conflicts-files`, `rates-by-term` (new), `sweep.ts` moved out of `conflicts`. `renewals` line 119 follows the
  rule of 18:12Z (a rate counts from the start of its term).
- Traps: `at()` of `world.ts` reads the wall clock, two calls differ by milliseconds; a clock moved by days ends the session.
- Runs: `rates-by-term` 13 passed, 5 red (D30 x2, D31, D32 x2); `sign-in` 8 passed, 3 red (D27); `conflicts-files` 3 red, or 4 when
  the job sweep hits the final write (D28 x2, D29); `renewals` 10/10; `rates-and-terms` 4/4; `conflicts` 9/9; `planning-rates` 4/4;
  `month-close` 4/4; economics on a fresh database 99/99; six identity files 66/66. Typecheck and ESLint clean.

## VEGA report — re-check of D27 to D32 (Opus 5.6, claude-opus-5-6), 2026-12-23

- D27 to D32 closed. No HIGH finding.
- Residual R1 (ORION, LOW): a user without a workspace joins one between the workspace lock and the user lock of his sign-in, while
  an operator deletes the account: deadlock, and the deletion gets the 409 (4 of 4 forced), not the sign-in. Nothing half
  stored, the repeat works.
- Residual R2 (TERRA, LOW, documented): a fee on a later term that has its own version changes nothing until a rate is published for
  that term; a rate or a term before it does not.
- Tests: `renewals` "the renewal first" now expects the refusal, then publishes for the term it names. New green cases:
  `rates-by-term` 4, `conflicts-files` 2, `sign-in` 6.
- Traps: the function of `Gate` returns NEW, so a gate on DELETE cancels the deletion; `pg_stat_activity` is frozen inside a
  transaction, so watch from another connection.
- Runs: `rates-by-term` 22/22 x3, `renewals` 10/10 x3, `conflicts-files` 13/13 x3, `sign-in` 17/17 x3, `conflicts` 9/9 x2,
  `rates-and-terms` 6/6, `studio/media` 12/12, `lock-order` 3/3 x2, five identity files 56/56.

## VEGA report — reading `COMMERCIAL_READINESS.md` against its evidence (Opus 5.6, claude-opus-5-6), 2026-12-23

- Read only; no test, server or database was used. HEAD bdd0718. List handed to ASTRA; no document of ASTRA's was edited.
- Most misleading: a metered pilot is called ready after H14 to H16, without H17 (no real provider was ever called).
- The software does not enforce the adapter or the acceptance run: any provider kind can carry a capacity account, and a key entered as
  metered supply needs no agreement. An approval is an operator's statement.
- A restore brings back lifted agreements and routing, forgets enforcement holds placed since, and resets counted usage. The
  restore procedure does not say so.
- No notification tells an operator about parked holds.
- Parked holds after a crash are accounted for, not released: section 1 should say so.

## VEGA report — operators are told about parked capacity (Opus 5.6, claude-opus-5-6), 2026-12-24

- `supply.capacity-sweep` ends every run with one aggregate query outside any transaction and publishes
  `holds.waiting_for_operator` (side `capacity`) while reservations are in RECONCILE, also when the sweep itself failed. A failure of
  the count or the publication is a warning only. "Since" is `closed_at`, set when the sweeper parks a reservation.
- `test/supply/capacity/waiting-for-operator.test.ts`: 4 cases, NOT YET RUN (machine reserved). No existing test changed.

## VEGA report — attacks on the enrolment rule for operators and on the daily notice (Opus 5.6, claude-opus-5-6), 2026-12-24

- Written, NOT RUN (machine reserved; ASTRA's go is awaited). Everything below comes from reading the code. Typecheck, ESLint and Prettier
  clean on the three files.
- `operator-enrolment.test.ts` (new), `waiting-holds.test.ts` (new); `second-factor.ts`: `unguarded` also as a function that takes the session
  and the refusal expected. Existing assertions unchanged.
- D33 (ORION, HIGH, by reading): `POST /api/admin/workspaces/:id/admin-invitation` asks for no factor. An operator without one
  invites an address of his own as admin of a customer; that person has no factor and creates a key on the customer's wallet. My own
  `route-classes.ts` had called this route `other`. An admin's `POST invitations` with role ADMIN is the same way around for step-up.
- D34 (ORION, LOW, by reading): the guard asks `mustEnrol` and then `isProven`; a factor reset in between counts as proven.
- D35 (TERRA, LOW, decision): usage records waiting for a decision without a hold are not announced.
- Accepted limit written down as a test: a hold parked after the notice of the day is announced the next UTC day.

## VEGA report — `waiting-holds` follows the decided rule for D35 (Opus 5.6, claude-opus-5-6), 2026-12-24

- Decision by ASTRA: the customer side counts everything on the operator's two reconciliation lists, parked holds and usage without a
  hold whose charge or supplier cost is open; such usage waits since it was recorded.
- Changed by that decision, not weakened: the case on count and oldest date compares with both lists and states a supplier cost where the
  count has to fall (before: the holds list only, released without a cost). The D35 case now asserts the exact count and date too.
- New: a request released without a supplier cost stays counted, once, until its usage is decided. A hold that never got a usage
  record is gone when it is released, also without a cost.
- `beforeEach` also decides open usage. NOT RUN; typecheck, ESLint, Prettier clean.
- `route-classes.ts`: the eight routes ORION guarded for D33 are class `credential` now (two of them by role). NOT RUN.

## VEGA report — `crash` depended on the time of day (Opus 5.6, claude-opus-5-6), 2026-12-23

- ASTRA's reading confirmed: the account has one FIXED window of 86,400 s anchored at 1970, so it ends at midnight UTC. In the six red cases the
  unit was in the window of 23 December (`consumed` 1, `reserved` 0, `counted_window_id` is that window); the test read the window of now
  + 3 h, 24 December. Nothing was lost, the product is right.
- Now each case anchors its window to its own start: recovery in the same window (24 cases) and in the next one (16, every step with
  capacity). Asserted over all windows of the account: the total, no reservation in any, the window the unit was counted in, the moment
  (before the kill for a settlement, during recovery otherwise), and what `availability` says now.
- Proof without touching the clock: the old assertion added to the new file at one time of day: 24 of 24 green in the same window, the
  same six red in the next window.
- `waiting-holds` could see two days shortly before midnight UTC: no case starts there now.
- Run: `crash` 40 of 40 and `waiting-holds` 7 of 7 (21:45 to 21:48Z), typecheck, ESLint, Prettier clean.
- Trap: a clock moved forward and then "the current window" is another window from some hour of the day on.
- `in-service`: the supplier window of "catches up with a quota that came back" is anchored a minute before the case; assertions unchanged. NOT RUN by me.

## VEGA report — read-only review of every route that is not guarded (Opus 5.6, claude-opus-5-6), 2026-12-23

- Read against ASTRA's rule for guarded and open routes. Nothing was run and no other file was edited; every finding is from the code.
- To move, each only for the fields that give something: `PATCH workspaces/current/api-keys/:id` (anything but `name`), `PATCH admin/providers/:id`,
  `admin/routes/:id` and `admin/models/:id` (`enabled: true`; for the provider also its supply type and agreement), pool update, pool member and
  bulk `add_to_pool`, activation of a routing policy; as LOW the workspace supply profile.
- No bypass found: an uncosted route is never served (every customer authorization carries a cost cap), provider options cannot redirect a stored
  key (strict schema, no path option), an approved agreement cannot be edited, there is no e-mail change route.
- Left open after the hardest look: workspace deletion, loosening rate limits and budgets, provider/route/agreement drafts, password change.
- After ASTRA's decision: `route-classes.ts` gets the moved routes with the bodies that trigger the guard and one that does not.

## VEGA report — D36, tests for the eight routes that start something again (Opus 5.6, claude-opus-5-6), 2026-12-24

- `route-classes.ts`: the eight are sensitive now, with the bodies that must ask (odd values too). New `AT_ONCE`: bodies a guarded route must
  take without a proof. Both sweeps (`second-factor`, `operator-enrolment`) run both lists.
- New `restart.test.ts`, four cases that look at served requests and not only at refusals: provider, route and model; pool; bulk against
  single; expired and capped key.
- Missing in my review: `sharedOverflowAllowed: true` on a pool (ORION guards it, in the sweep now) and `dedicatedWorkspaceId` in
  `PATCH accounts/:id`, which is still open and not in the sweep.
- NOT RUN: typecheck, ESLint and Prettier only.

## VEGA report — D36, the four additions and the writers of `provider_routes` (Opus 5.6, claude-opus-5-6), 2026-12-24

- Sweep: `options` of providers and routes, `dedicatedWorkspaceId` of accounts, `incidents/:id/resolve`; beside them what stays open by
  decision (account limits, route priority and concurrency, acknowledge).
- `restart.test.ts`: three more cases, seven in all: reserved capacity (by pool and by account), a model the supplier refused, nothing is
  created switched on.
- My review was wrong about resolving an incident: it does bring an account back for the model it was refused for. NOVA found it.
- Writers of `provider_routes` in the product: the create call and the guarded update, the demo and the synthetic catalog (DEMO mode only,
  conflicts skipped, so a stopped fixture stays off). No import, take-over or restructuring writes it, and no raw SQL.
- NOT RUN: typecheck, ESLint and Prettier only.

## VEGA report — Phase 3 Wave 1, early hand-back: schema, A6, contract proposal (Opus 5.6, claude-opus-5-6), 2026-12-24

- Schema and SQL for the one migration are in place: bundle flag `renews`, `overflowMetered`, `reportToleranceBps`, overflow part of a hold,
  `beyondTolerance`, tables overflow caps, overflow usages, overage controls, balance thresholds. No client was generated.
- D-P3-13: the agreement's `overflowCap` is the ceiling; the AGREEMENT row in `supply_overflow_caps` only counts against it, for its whole
  life. Account and group caps are tighter, have a period and admit nothing after it. Balance reports are TERRA's table; my duplicate is gone.
- `shared-group.test.ts` (A6 on the engine): 100 + 100 under 120, one after another, 200 parallel clients on two engines five times, tokens.
- `CapacityService.overflow` returns an empty map until the tables exist: no cap can be set. The bundle, the gate, the overflow and the
  synchronization are NOT implemented yet; they need the migration and the contract fields of the report.
- Verdict: BLOCK_WHEN_STALE, worst-case reservation and exclusive use do not bound the money when the seller charges automatically and
  reports nothing. Only a stop on the seller's side does (documented, switched on, or a confirmed zero balance).
- Run on a database of the new schema: capacity suites; constraints one by one with `.local/vega-sqlcheck.mjs`. Figures in the hand-back.
- Sources read 2026-12-24: docs.z.ai/api-reference/introduction, docs.z.ai/api-reference/api-code.md.
- Next: implement after migration and contract; route classes of ORION's connection routes when they are registered.

## VEGA report — Phase 3 Wave 1, step 1: the engine (Opus 5.6, claude-opus-5-6), 2026-12-24

- New: `overage-gate.ts` (pure), `overflow.ts` (caps, split, closing), `overage.service.ts` (gate and overflow for other areas). `reserve`,
  `settle`, `release`, the sweeper and availability use them. Invariant 6: overflow caps against overflow usages.
- Lock order: reservation, definitions by ID, counters, enforcement holds, overflow caps by ID (last).
- KNOWN only when the supplier's count is there and nothing of the bundle was left; on the boundary UNKNOWN with the whole metered cost open
  until billing states it. A KNOWN cost can be corrected once (`supply_overflow_corrections`).
- Inside a transaction the gate does not see the seller's reported balance (`latest` takes no transaction); `reserve` does, before every request.
- `route-classes.ts`: connections, attestation, the two read-only POSTs, `confirmAboveBound`.
- Run, one at a time: capacity 226/226 on a fresh database; overflow, concurrency, bundle, books, shared-group five times 60/60;
  slice and contracted 30/30; seven adversarial and economics files 116/116; second-factor and operator-enrolment 36/36; constraints 32, 0 unexpected.
- Traps: two runs on one database give deadlocks and wrong counts (`TRUNCATE` and the schema script take exclusive locks). The runner now
  takes `.local/vega-run.lock`; `node .local/vega-deadlocks.mjs "<since>"` separates such deadlocks in the server log from real ones.
  Do not inject defects into files of the shared tree: it broke a typecheck of ASTRA.
- Next: step 2 (operator routes, one open bundle per limit, caps within the agreement's figure, activation against the real gate), step 3 (synchronization), step 4.

## VEGA report — Phase 3 Wave 1, step 2: operator routes (Opus 5.6, claude-opus-5-6), 2026-12-24

- `overage.controller.ts` with `seller-stops`, `overflow-caps`, `balance-thresholds` and `overage-view` services; bundles through the
  quota-definition routes (`renews`, `overflowMetered`, `reportToleranceBps`), one open bundle per scope, unit and model set.
- Lowering a cap is a route of its own: the second-factor guard sees only the body and cannot tell lowering from raising.
- A withdrawal takes an exclusive advisory lock per account, `reserve` under the gate a shared one, after every row lock; `markDispatched`
  refuses a reservation that is not newer than a withdrawal of its account.
- The gate reads the seller's balance inside a transaction too (`latest(ids, { transaction })`).
- `activation.test.ts`: real inventory routes and real gate; only the seller is replaced.
- Run: capacity 240/240 on a fresh database; second-factor, operator-enrolment, inventory connections, slice, contracted 91/91; after one more
  activation case activation, overage-routes and bundle 33/33; constraints 32, 0 unexpected.
- Next: step 3 (usage and balance synchronization), step 4.

## VEGA report — Phase 3 Wave 1, steps 3 and 4: synchronization and the spec cases (Opus 5.6, claude-opus-5-6), 2026-12-24

- A usage report beyond `reportToleranceBps` gives a row with `beyondTolerance` and `supply.usage_difference`, once while reports go on
  disagreeing. A bundle is never lowered by a report, only by an operator's confirmation.
- Balances: `supply.balance-sync` every 10 minutes for accounts in use, through `fetchBalance` and TERRA's port; `supply.balance_low` once
  per crossing. A figure an operator sets is compared at once.
- Every window says when its last figure came and from whom (`lastSyncSource`), beside `overflowMetered`.
- Step 4: the spec cases were covered by `bundle`, `overflow` and `shared-group`; nothing had to be added.
- Run: capacity 251/251 on a fresh database; second-factor, expiry, enforcement, one-figure, bundle-overflow, slice, contracted 116/116;
  constraints 32, 0 unexpected.
- Next: the attack round.

## VEGA report — Phase 3 attack round, part 1: (a) to (c) (Opus 5.6, claude-opus-5-6), 2026-12-24

- New: `contracted-world.ts` (profile capacity for attacks, books against the seller's own counters), `overflow-money.test.ts`,
  `seller-stop.test.ts`, `one-seller-account.test.ts`.
- (a) nothing found: every write of a request at the end of a bundle failed in turn, every table failed for a whole request, failover both
  ways, 30 clients on two accounts, four operators closing one open split.
- (b) two defects of mine, fixed in `markDispatched`: a confirmation that ran out, or a balance the seller reported after a confirmed zero,
  between the hold and the call did not stop that request.
- (c) open, ORION: one seller account counted twice with a second key when the reference is spelled differently, stands under a second supplier
  record, or was taken off the first account; a `contracted_supplier` row without its connection record is served without the overage gate.
  Seven tests of `one-seller-account.test.ts` fail until that is decided.
- Next: (d) to (h).

## VEGA report — Phase 3 attack round, part 2: (d) to (f) (Opus 5.6, claude-opus-5-6), 2026-12-24

- Known limit: when a result never reaches the engine, the cap keeps the worst case of the request (1720 nano-USD in the test) while billing
  shows its own exposure (900) and the seller billed 500. The engine's figure covers the bill; one figure stands in both books after an
  operator resolves the request. Shown to the operator: `accounts/:id/exposure` has both (`open`, `openExposure`), `accounts/:id/reconciliation`
  is INCOMPLETE with COST_PENDING and the billing figure, `capacity/reservations?state=RECONCILE` lists it with `resolve`. The `service` answer
  does not mention it. Held by `open-split.test.ts`.
- New tests only, no source file changed: `open-split`, `supply-keys` (d), `addresses` (e), `odd-bodies` (f).
- (d) open: a key that is an ordinary provider key first becomes a supply key as well, also when both are entered at once; plan keys
  (`sk-kimi-`, `sk-sp-`) are taken by an `openai_compatible` provider at the vendor's own address; providers can be made and switched on at the
  addresses that our own profiles call interactive only.
- (e) nothing left the process in any attack. Open, low: an agreement takes loopback, private and metadata addresses as approved origins.
- (f) nothing found.
- A test that stores a key must make a new one each run: a key left in the inventory by an earlier run is refused for another reason, and the
  test then passes for nothing.
- Next: (g) and (h).

## VEGA report — Phase 3 attack round, part 3: (g), (h) and late stops (Opus 5.6, claude-opus-5-6), 2026-12-24

- New tests only: `late-stop`, `supply-pages` (g), `spread` (h). `supply-keys` moved to the codes of contracts 0.3.9; with the fixes of
  ORION and NOVA `supply-keys` 11/11, `addresses` 8/8, `one-seller-account` 14/14 pass.
- Open, mine: `markDispatched` does not ask for the pool, the member, the workspace list of the pool, the connection or the mapped model. Six
  stops let every request out that had passed its check: 25 of 25 in the test. The way from the hold to the mark takes 14 to 20 ms for one client and up to
  0.85 s with 60 clients; a request that hangs there can still leave until its hold runs out (659 s of 660 s measured on the test clock).
  Routing off and a removed credential stop it in every tested moment. 20 cases of `late-stop.test.ts` fail until that is fixed.
- Weight 0 is standby: a request on its way still leaves, the next one goes elsewhere.
- (g) nothing found. (h) weights hold within 2 of 100 with 20 clients at once; a preview changes no table and no Redis key.
- Known limit: the reserve of an account is compared by the planner and unknown to the engine. 60 requests planned at the same moment made 58 holds
  of 86 tokens against 2000 open ones: all of the reserve can go. Only the seller's limit ends it.
- A preview takes the most a request can use, so a small bundle lasts longer than it says (22 foreseen, 30 real).
- Next: the fix in `markDispatched`, when ASTRA gives the source back.

## VEGA report — Phase 3: late stop closed, account reserve in the engine (Opus 5.6, claude-opus-5-6), 2026-12-24

- `markDispatched` also refuses, in its one statement: the pool not ACTIVE, the workspace or the model off its list, the pool or the account
  dedicated to another workspace, the member switched off or removed, the connection off, the mapped model off. Weight 0 is no stop.
  Columns of others it reads: `supply_pools` (status, workspaces_restricted, authorized_workspace_ids, models_restricted, model_ids,
  dedicated_workspace_id, shared_overflow_allowed), `supply_pool_members` (pool_id, account_id, enabled), `supply_accounts`
  (dedicated_workspace_id, routing_enabled, state), `gateway_providers` (id, enabled), `provider_routes` (id, enabled).
- What remains: a request whose mark was committed before the stop is in flight.
- Size of the window that was open, from the start of the hold to the mark, on this machine with everything in one process:

  | Clients at once | run 1 median / longest | run 2 | run 3 |
  |---|---|---|---|
  | 1 | 20 / 22 ms | 14 / 23 ms | 20 / 23 ms |
  | 20 | 100 / 154 ms | 92 / 192 ms | 110 / 143 ms |
  | 60 | 484 / 762 ms | 565 / 847 ms | 512 / 779 ms |

  Runs 1 and 2 before the fix, run 3 with it. Two later runs had 537 / 876 ms and 1008 / 1841 ms with 60 clients; other work ran on the
  machine beside them. At worst a hanging request could leave until its hold ran out: 659 s of 660 s, measured on the test clock.
- `keepBack` (contracts 0.3.10, 0.3.11): `reserveRefusal` in `admission.ts`, on the locked counters, against all that the request would take,
  before any overflow is considered; share and amount are each checked. An invalid value is an error (`INVALID_KEEP_BACK`), never no reserve.
- The known limit "a burst can take the whole reserve" of part 3 is closed.
- A database left over from other runs hid nothing here, but Redis keys that run out during a preview had to be told from a trace.

## VEGA report — Phase 3 after gate p3-g1: leftovers, exact witness, author names, engine fix (Opus 5.6, claude-opus-5-6), 2026-12-24

- `World.stop()` closes open overflows (`capacity/leftovers.ts`: clock past every hold, sweep, TERRA's `closeOpenOverflows`), and the capacity
  harness does the same with the whole application before it empties the engine's tables. After every changed file: 0 open.
- `addresses`: a race in the witness, no product defect. The health check calls the active accounts of earlier files at the same address;
  with more of them than idle connections, new sockets opened and counted. Reproduced with 96 such accounts. The old witness also missed requests on
  a connection that was open already. Now every request and socket is attributed to the account under check; the file makes 8 others itself.
- Engine defect found by attacking TERRA's change, fixed: a request sent beyond a limit was closed as NONE when the limit had new room before the
  result was booked (next window, top-up, rolling use aged out). Its cost left the cap. It is UNKNOWN now, with its worst case or measured
  cost open. On a rolling limit this also holds when others only gave capacity back.
- Open, for ASTRA: while others hold the rest of a bundle, a request settles as KNOWN metered; when they then fail, the seller had it on the bundle.
  The caps are never too low by it, the bundle shows too little. `expectOneTruth(…, { atOnce: true })` compares the sum there.
- `createdBy: { userId, name }` on `SellerStopConfirmationDto` and `OverflowCapDto` (there nullable). Web fixtures need it.
- `one-seller-account`: the loser's code is asserted, `REFERENCE_TAKEN`.

## VEGA report — Phase 3, D-P3-17: a split is known only when nothing open can change it (Opus 5.6, claude-opus-5-6), 2026-12-24

- `partOf` in `capacity-reservations.service.ts`: certainly prepaid is what fits beside the holds of others; KNOWN needs a limit that is consumed;
  what lies between is UNKNOWN with its worst case open on the cap. That part is taken off the bundle too, so the bundle never shows more
  than the seller has left. Without that, a bill of 0 for the first request would have let later metered use pass as prepaid, off the cap.
- The request that held the rest is UNKNOWN as well when its use no longer fits beside what was served meanwhile.
- `expectOneTruth`: the bundle check stands again for all callers, `atOnce` is gone, and there are bounds from the other side.
- Reproduced and fixed: use beyond a metered limit by a request without an overflow row was silently prepaid. It is UNKNOWN now.
  Still open: its cost never reaches the cap (no rate, no hold), and the exposure shown is 0.
- Reproduced and fixed: a result that comes after billing closed the request as prepaid opened an exposure nobody could close. The
  decision stands now.
- Open: the estimate of a swept request counts as consumed. A later request can be KNOWN, and the estimate be corrected down afterwards.
- Capacity 279, economics overflow 51, routing/contracted 13, adversarial 505, billing waiting-holds 6, billing package 90: all passed.

## VEGA report — Phase 3, no overflow without a computable worst case (Opus 5.6, claude-opus-5-6), 2026-12-24

- Before: a hybrid account with a cap but no metered rate, or a request with an unpriced dimension, was under no gate and served what fitted.
  Without a cap it was refused, unless the seller's stop was confirmed.
- Now `needsWorstCase` (`overage-gate.ts`): a limit with `overflowMetered`, or a hybrid agreement with a cap, needs a worst case. Without one
  `reserve` answers `overage_uncontrolled`, also for what fits and whatever was confirmed about the seller. `availability` and
  `overageControlGaps` (`NO_SUPPLIER_HARD_STOP`) say the same from the rate card in force.
- Activation and the Service tab do not ask yet for hybrid accounts with a cap (`needsOverageControl`, ORION).
- Still possible without an overflow row: a request already sent when a metered limit is defined for it, or sent before this change.
- KNOWN LIMIT, reproduced: an estimate of a swept request that is corrected down leaves room in the bundle that the seller has not. A dearer
  request after it is taken as prepaid: the seller bills 160, the cap has 100. Pinned in `capacity/unpriced-overflow.test.ts`.
- Capacity 293, routing 183, adversarial 506, waiting-holds 6 (twice), billing package 90: all passed. Economics 150 of 152: two cases
  of `engine-overflow.test.ts` (TERRA) arrange the state that is refused now.

## VEGA report — Phase 3, D-P3-18 and lost requests as open amounts (Opus 5.6, claude-opus-5-6), 2026-12-24

- `overageControlGaps`: `NO_OVERFLOW_RATE` where the metered rate is missing, `NO_SUPPLIER_HARD_STOP` where the authorization or a stop is, both
  where both are.
- D-P3-17 extended (`openEstimates`, `partOf`): what other requests in RECONCILE are counted with may not have been used. A request that takes
  that room is UNKNOWN and counted on the bundle as well, so `consumed` can pass the allowance until the lost one is closed. A newer figure
  of the seller replaces the estimates.
- A request that had a hold or an estimate on the limit itself is never KNOWN metered because others took its room; it is UNKNOWN.
  This was wrong for running requests too: reproduced with two parallel requests, fixed.
- An operator who resolves a lost request that was prepaid opens its cost when its room has been used since (it stayed NONE before).
- The understatement reported before (160 billed, 100 on the cap) is closed: tests for a late result below and at the estimate, both operator
  answers, and 40 random runs against a seller with an order of its own. Once with 400 runs, by hand: passed.
- KNOWN LIMITS: a cost stated in billing for a lost request that still stands as prepaid in the engine does not reach the cap (resolve the
  capacity first); the two ways to a request without an overflow row (see the entry before).
- Changed files 73, capacity 300, adversarial 506: all passed on fresh databases, first run.

## VEGA report — Phase 3, cost after capacity: tests and attack on the guard of billing (Opus 5.6, claude-opus-5-6), 2026-12-24

- `books`: the late result after an operator's decision is still reachable after `NOT_SENT` (RELEASED); arranged that way, with the early 409.
- `overflow-money`: four parallel costs while the capacity is in RECONCILE are four `CAPACITY_IN_RECONCILE`, both books unchanged; then
  the capacity is resolved, and one of four is taken. `waiting-holds`: capacity is decided before billing.
- `leftovers.ts` and `World.stop()` agree with TERRA's `open-overflows.ts`; no change. No route-classes change: the guard answers after the second factor.
- Found in billing, for TERRA: (1) a hold of a request that died before its settlement has no usage record or attempts, so the guard never runs:
  the cost is taken in RECONCILE and the open worst case stays on the cap for good; with `release` the stated cost is booked nowhere.
  (2) A late result between the guard's read and the commit, after `NOT_SENT`, opens a cost nobody can close.
  (3) A cost is taken for a request that is still HELD if it has no overflow row.
- 57 tests in the six files, billing waiting-holds 6: all passed.

## VEGA report — Phase 3, permanent tests for three defects of billing (Opus 5.6, claude-opus-5-6), 2026-12-24

- `crash.test.ts`, last describe: API process killed beyond a bundle, no settlement; a stated cost (settle, release, release without one)
  is refused while the capacity is undecided, then in the books once, on the engine's row and on the cap. Also where the engine had settled itself.
- `books.test.ts`: a late result during billing's transaction waits and leaves the decision; no cost for a request without a rate while HELD.
- `leftovers.ts` sees and closes open rows without a usage attempt (joined by `request_id`), and names what nobody can close.
- New, part of defect 1: `release` without a cost answered 200 and left no usage record, so the open worst case could not be closed.
- Before TERRA's fix: all six tests failed on the defects (the "engine had settled itself" case only after its figures were made to differ).
- On TERRA's fix (file unchanged during the run): crash 44, books 8, overflow-money, open-split and waiting-holds 18: all passed, fresh databases.

## VEGA report — Phase 3, the one failure of the full gate: planning-rates (Opus 5.6, claude-opus-5-6), 2026-12-24

- Cause: `test/studio/contracted-supply.test.ts:307` (SOL) switches off the fixture route of `synthetic-chat-small` and leaves it off. A suite after it
  on the same database gets `no_eligible_route`, reason `disabled`. The order of the files follows their recorded durations, so it changes
  from run to run. Not a product defect.
- Reproduced in two files on one database, same line 133. 150 rounds of the test alone: passed.
- `World.start()` puts the synthetic provider, models and routes in service. `planning-rates` first proves that both models are served, so the
  expected 503 is about the rate; `World.why()` prints the reasons of the newest decision when an answer is not the expected one.
- `restart.test.ts` failed in that order too (it took the first route of the model, the one Studio left behind); it names the fixture route now.
- After contracted-supply on one database: planning-rates 4, restart 7, in-service 6, paths 8: all passed. The whole directory was not run again.
- For SOL: put the route back in `afterAll`.
