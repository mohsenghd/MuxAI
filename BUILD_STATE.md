# BUILD_STATE

Concise and current. Update after every integration milestone and before context compaction.
Phase 1 (MVP) is complete; its final state file and QA report are archived in
`docs/history/phase1/`. This file tracks Phase 2: the Supply Orchestrator
(`docs/SUPPLY_SPEC.md`) and commercial hardening (`docs/planning/phase2/S08`).

## Clock (Phase 2)

- Phase 2 start: 2026-12-23T08:40:44Z (12:10 Asia/Tehran)
- Hard deadline (start + 24h): 2026-12-24T08:40Z
- Feature freeze (start + 20h): 2026-12-24T04:40Z
- Elapsed at last update: H0:40 (09:20Z). Wave 1 running with six engineers.

## Runtime verification (Phase 2)

- Main session model: Fable 5.2 (claude-fable-5-2), from the session runtime information
- Opus probes: orion with model=opus reported "Opus 5.6, claude-opus-5-6"; vega with model=opus
  reported "Opus 5.6, claude-opus-5-6"
- Sonnet probe: luna with model=sonnet reported "Sonnet 5.6, claude-sonnet-5-6"
- `CLAUDE_CODE_SUBAGENT_MODEL` unset: yes; `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` unset: yes
- Model fallbacks or substitutions observed: none
- Fresh engineer instances are used for Phase 2 (decision): the owner changed every agent
  definition for Phase 2 and the Phase 1 instances run under the old ones; no Phase 1 instance
  was reachable at 08:43Z. Each engineer resumes from `docs/agent-logs/<NAME>.md`.

## Environment

- Windows 11 Enterprise 10.0.26300; Git Bash for tooling, PowerShell 5.1; Node 24.16.0, pnpm 12.25.1,
  git 2.55.0; .NET runtimes 8 and 10; Python 3.14. No Docker, WSL, system PostgreSQL or Redis.
- Data services are project-local: PostgreSQL 18.7 (embedded-postgres binaries, 127.0.0.1:54320,
  `.data/`) and Microsoft Garnet 2.2.14 (127.0.0.1:63790). They were found stopped at 08:43Z and
  were started with `pnpm services:start`. The binaries contain no `pg_dump` / `pg_restore`.
- i7-13620H, 16 threads, 15.6 GB RAM, little of it free: at most six engineers at once, one heavy
  suite at a time, gate runs only while API engineers are idle.
- Ports: web 3000 / api 4000 / synthetic supplier 4500 (ASTRA's integration runs); engineers'
  ranges in `CLAUDE.md` (VEGA 4150–4159).
- Stack versions: unchanged from Phase 1 (`docs/history/phase1/BUILD_STATE.md`).

## Phase 2 gates

| Gate | Target | Status | Evidence |
|------|--------|--------|----------|
| S-G1 contracts and scaffold green | H1:30 | PASSED at H0:20 (09:01Z) | contracts 0.2.0 (`supply.ts`, `http/supply.ts`), four area modules, four schema files; typecheck, lint, prisma validate, tests (same counts as the baseline), build all green: `.local/gates/s-g1/summary.txt` |
| S-G2 vertical slice, Tests 4 5 6 | H6 | | |
| S-G3 Tests 1–15, Supply UI | H12 | | |
| S-G4 H1 and H2 verified, hardening statuses | H17 | | |
| S-G5 feature freeze, Test 16, upgrade, performance, chaos | H20 | | |
| Final acceptance by ASTRA | H24 | | |

## Regression baseline (Phase 1 tree, commit d07556f, tag `phase1-final`)

Recorded by ASTRA at 08:45–08:55Z on the untouched tree (`.local/p2-baseline/`): typecheck exit 0;
lint exit 0; tests contracts 6, ui 13, billing 47, gateway 216, web 43, api 729 passed + 1 skipped;
build ok; `start.ps1` + `verify.ps1` 11 passed / 0 failed / 0 skipped; Playwright 59 passed, 3
skipped by design, 0 failed. Identical to the Phase 1 final counts. This is the floor for Test 16.

## Upgrade fixture

`pg_dump` does not exist here, so the Phase 1 fixture is:
- `muxai_phase1_baseline`: a frozen copy of the seeded Phase 1 `muxai_dev` (five migrations,
  55 tables, 833 rows), made with `CREATE DATABASE … TEMPLATE` at 08:44Z before anything else
  touched the database. Never connect an application to it. Clone it for each proof:
  `CREATE DATABASE muxai_test_upgrade_<n> TEMPLATE muxai_phase1_baseline`.
- `.local/phase1-baseline.dump`: every row of every table as JSON text plus the snapshot
  (`.local/phase1-baseline.snapshot.json`: row counts, content hashes of the money tables, every
  wallet balance, ledger leg count 162 and sum 55,226,631,240 nUSD).
- `node .local/phase1-dump.mjs snapshot <db>` prints the same snapshot for any database.

## Active agents (Phase 2 instances)

| Name | Agent ID | Current task | Status |
|------|----------|--------------|--------|
| ORION (opus, reported Opus 5.6) | a6db7d4c2fb2ca010 | Wave 1 committed f64472e. Step A + Wave 2 inventory (renewals, warnings, CSV import/export, bulk, Test 1) handed back 09:35Z — NOT yet re-run by ASTRA (tree would not boot while TERRA mid-edit), uncommitted. Now: follow-ups (landed cost on rows, provider-row lock, warning outbox, ARCHIVED pairs) then H6, H7, H4, H3 backend. Migration `phase2_supply` waits for ASTRA's signal (after Wave 2 schemas) | running since 09:36Z |
| VEGA (opus, reported Opus 5.6 at start) | a209f425a8db23d06 | Wave 1 accepted and committed ec151a7 (ASTRA read capacity-reservations.service.ts in full; re-ran test/supply/capacity: 126 passed). Now Wave 2: pool concurrency, QUOTA_EXHAUSTED transitions, usage route, snapshots/stale policy/manual reconciliation, crash recovery (Test 13), Tests 8, 14, then adversarial suite and H13 | running since 09:55Z |
| NOVA (opus, reported Opus 5.6) | a0ae42d4aa5358183 | Wave 1 accepted and committed 606d3ad (ASTRA read gate, eligibility, execution, router, orchestrator, supply-attempts; re-ran gateway 313, supply/routing 42, test/gateway 127, test/limits 22). Now Wave 2: recheck refresh, P2-2 open-request sweep, provider-row lock, twelve strategies, hybrid, policy versions, decisions, simulator, health, incidents, Tests 2, 3, 9, 10 | running since 09:35Z |
| TERRA (opus, reported Opus 5.6) | a834325522ca6c3fc | Wave 1 committed 014cbfe. Wave 2: unit economics, allocation, margin protection, planning, overview, Tests 11, 12, 15 | running since 09:27Z |
| ATLAS (sonnet, reported Sonnet 5.6) | a237a86d734fe6009 | Done: synthetic supplier cb58912, script wiring c4e5f29 (ASTRA to run at S-G2), H12 5f3885c, chaos harness 27ef511 (not re-run by ASTRA yet). Now: supply seed (demo only), reconcile.ts supply checks, supply job monitoring, supply variant of chaos (a), performance harness through supply routing. Scenario (c) and 30-minute soak still wait | running since 09:56Z |
| LUNA (sonnet, reported Sonnet 5.6) | a6c0fe1a4548b597c | Wave 1 UI committed 0fb2c9c (ASTRA re-ran web 49, typecheck, lint; browser seen only against LUNA's mock). Now Wave 2: renewals, bulk, CSV, quota groups, workspace profiles, then routing/simulator/incidents/overview as contracts land | running since 09:36Z |
| SOL (sonnet, reported Sonnet 5.6) | a58759d165d7394e9 | Wave 2 UI committed 622ad75 (ASTRA re-ran web 63, lint; typecheck then failed only in LUNA's in-progress incidents-screen.tsx). Seen by SOL against a real API on its own DB with zero traffic; request-history table and routing charts not seen in a browser. Next: browser pass on seeded data once the seed exists | idle since 09:50Z |

Six engineers are running (NOVA, VEGA, TERRA, ORION, LUNA, ATLAS): the maximum. SOL is idle.
Defect P2-2 (ATLAS chaos): a request killed in flight stays PENDING in `gateway_requests` after
its hold is resolved — assigned to NOVA. Chaos finding: a killed request's customer hold becomes
RECONCILE and stays until an operator decides (by design); chaos scripts release through the
operator API before requiring zero.

## Phase 2 contract decisions (ASTRA; these settle open points in S02–S06)

1. `packages/contracts/src/supply.ts` is normative. Additions to S04: `markDispatched` on the
   capacity port (the Phase 1 `dispatched_at` is per request and set before routing, so vector C8
   needs a per-reservation mark); `reserve` carries `modelId`, `workspaceId`, `holdForMs`;
   `settle` carries `definitiveError` and `quotaSignal`; enforcement holds live in the capacity
   engine (`placeHold`, `liftHold`); `SupplyConnectionPort` (NOVA) lets inventory verify an
   account and refresh quota; `SupplyCostPort.recordTermExpenses` is called by inventory inside
   the transaction that creates a term; `capacityScopes` and `workspaceProfile` on the directory.
2. Failed attempt that reached the supplier: a definitive supplier error before content counts
   1 request plus the input estimate; a timeout, abort or cut stream without usage counts the
   whole hold. Reported usage always wins (refines S05 §4).
3. Enforcement: a policy restriction places a durable hold on the account, its quota groups and
   its agreement. An authentication failure places a durable hold on the account, and for that
   request no other source of the same quota group or agreement is tried; a second
   authentication failure on another account of the same scope while the first is unreviewed
   escalates the hold to the shared scope. Holds are lifted only by an operator.
4. A capacity-type account without any quota definition never routes (`no_quota_defined`).
5. Reservation crossing a window boundary: the hold is removed from the window it was taken on;
   the consumption is counted in the window current at settle time. Never dropped.
6. Late settle of a `RECONCILE` reservation is allowed once and replaces the estimate.
7. Agreement scope: `customerScope` `ANY` or `RESTRICTED` (permitted segments or workspace IDs);
   workspace segment, data tags and dedicated mode are operator-managed supply data
   (`SupplyWorkspaceProfile`); an unclassified workspace fails a restricted agreement.
   `capacitySharing: NONE` requires the account to be dedicated to one workspace; `WITHIN_POOL`
   requires a pool with an explicit workspace list.
8. `AgreementGate.check` is one pure function in `packages/gateway/src/supply/` (NOVA), it
   checks status, approval record and dates itself on every attempt; ASTRA reviews it.
9. One `SupplyCredential` may be referenced by several accounts (enterprise agreements).
   The existing AES-GCM `CredentialVault` is reused through its token, bound to
   `supply-credential:<id>`.
10. HTTP ownership changes to S04 §5: `renewals` (records and upcoming list) is ORION's;
    `overview` is TERRA's and is composed through the ports; `procurement/plan` stays TERRA's.
11. Raw SQL (constraints, triggers) lives flat in `apps/api/src/domains/supply/sql/`, one file per
    owner (`10-inventory.sql`, `20-capacity.sql`, `30-routing.sql`, `40-economics.sql`).
12. TERRA starts with Wave 1 (not at hour 3) so that the first Phase 2 migration contains all
    four supply schema files.
13. New `RouteAttempt` fields are optional (absent = Phase 1 metered route), so every Phase 1
    producer and test keeps compiling unchanged.

## Open decisions and notes for integration (ASTRA)

- DEVIATION from S06 §7 ("one rounding rule for both"), decided 09:25Z: the customer ledger keeps
  its Phase 1 rule (`grossMarginBps` rounds down, "a margin is never overstated", stored per usage
  record); supply unit-economics ratios round half up, as SPEC §14's own example requires (47.83 %,
  91.67 %). Reason: changing a stored financial figure's rule in the tested ledger for a 1 bps
  cosmetic alignment is a regression risk with no benefit. Both rules must be stated in
  `docs/SUBSCRIPTION_ACCOUNTING.md`.
- TERRA rules accepted: a fixed-capacity attempt whose fees are all zero costs exactly 0;
  `INCREMENTAL_USAGE` expenses are refused in term expenses and are only for fees not metered per
  request; a cost-rate version is the account's complete rate card and is replaced, never edited.

- An account stores its own `supplyType` and the provider has `supply_type`: the provider's is
  authoritative for routing; ORION restricts account types to capacity types; check for a
  mismatch at integration.
- ORION's agreement machine has no APPROVED → PENDING_VERIFICATION: the slice uses `suspend` and
  a second never-approved agreement.
- H12 proposes overrides for `effect` and `mysql2` (dev-only, unreachable): try in Wave 3 on a
  quiet tree; not applied now. Embedded PostgreSQL binaries ship no licence texts: readiness item.
- Defect P2-1 (source file ignored by git) fixed in 64bd716; final acceptance starts from a
  `git archive` copy.

- 09:55Z contracts 0.2.1 (0bd1dd8): `CapacityScopes.poolMaxConcurrency` (ORION fills, VEGA enforces
  the limit of the reservation's pool) and `SupplyDirectoryPort.quotaGroupExists`.
- VEGA's behaviours stricter than S05, all confirmed: holds crossing a window boundary keep limiting
  the new window until settled; `markDispatched` is false when the reservation expired or its scope
  got an enforcement hold; a closed attempt number cannot be reserved again; `settle` places the
  AUTHENTICATION / POLICY_RESTRICTION hold itself (NOVA's `placeHold` is idempotent and adds the
  incident); a second authentication failure escalates to the narrowest shared scope; exhaustion
  without any known reset time blocks for at most one hour (a definition's window reset wins).
- `QUOTA_EXHAUSTED` account state is moved in both directions by VEGA's engine after the admission
  block is committed; the block is the source of truth, the state its display.
- Hybrid ordering in Wave 1 is fixed "paid capacity first, then metered"; it becomes the routing
  policy's decision in NOVA's Wave 2 (default unchanged).

## Deviations from the planning pack (still in force from Phase 1)

Project-local data services instead of Docker; no BullMQ on Garnet (pg-boss through
`JobRegistry`); worker is `apps/api/src/worker.ts`; packages export TypeScript source; no
pgvector. Details in `CLAUDE.md` and `docs/history/phase1/BUILD_STATE.md`.

## Known issues carried from Phase 1

- Never exercised: Docker/compose, CI, BullMQ, a reverse proxy, real SMTP, every real AI provider
  (all adapters "Implemented but unverified").
- No idempotency on synchronous `/v1` requests (H1). DNS rebinding against custom upstream hosts
  (H2). No second factor (H3). No key or pepper rotation command (H4). Fixed alert thresholds,
  exchange rate without expiry (H5). Login lockout by e-mail can be triggered by anyone (H6). CSRF
  secret stored in clear; profile edits and workspace switches not audited (H7). CSP allows
  inline script and style (H8).
- Defect 28 (unreproduced): a first-run seed failed twice under load in one engineer's run.
- Shared tree: a full test run while an engineer is mid-edit gives false failures.
- Leftover `.data\atlas space test\` (≈1.8 GB). The owner was asked once and did not answer. Do
  not delete it and do not ask again.
- Phase 1 incidents (exposure of a dev port for a few minutes, a port slip) are described in
  `docs/history/phase1/BUILD_STATE.md`. Every dev server is started with `--hostname 127.0.0.1`.

## Test results (latest run only; history in QA_REPORT.md and docs/SUPPLY_QA_REPORT.md)

- 08:55–09:01Z S-G1 gate on the scaffold: same counts as the baseline, all green.
- Gate script: `bash .local/p2-gate.sh <label> [--push]` (use `--push` until the Phase 2 migration is cut).

## Next executable actions

1. Wave 1 (S03 §4) is being launched: ORION (inventory, migration), VEGA (capacity engine),
   NOVA (sources, gate, strategies, synthetic adapter), TERRA (expenses, recognition, cost rates),
   ATLAS (synthetic supplier server, start.ps1 wiring, seed). LUNA starts when the inventory DTOs
   exist. Record each agent ID in the table above.
2. Review each hand-back by reading the code and re-running its suites; commit per engineer with
   explicit `git add <paths>`.
3. When all four schema files are stable: ORION cuts the Phase 2 migration and proves it on a
   clone of `muxai_phase1_baseline`.
5. Final acceptance must include a start from a `git archive HEAD` copy (defect P2-1: a source
   file was ignored by git in Phase 1 and the working-tree check could not see it).
4. Gate S-G2: run the slice script of S03 §4 by hand over HTTP on 4000/3000/4500, Tests 4, 5, 6,
   baseline counts, both reconciliations zero.
