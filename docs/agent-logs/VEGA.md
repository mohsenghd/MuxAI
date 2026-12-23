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
