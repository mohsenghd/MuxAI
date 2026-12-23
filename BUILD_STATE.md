# BUILD_STATE

Concise and current. Update after every integration milestone and before context compaction.
Phase 1 (MVP) is complete; its final state file and QA report are archived in
`docs/history/phase1/`. This file tracks Phase 2: the Supply Orchestrator
(`docs/SUPPLY_SPEC.md`) and commercial hardening (`docs/planning/phase2/S08`).

## Clock (Phase 2)

- Phase 2 start: 2026-12-23T08:40:44Z (12:10 Asia/Tehran)
- Hard deadline (start + 24h): 2026-12-24T08:40Z
- Feature freeze (start + 20h): 2026-12-24T04:40Z
- Elapsed at last update: H0:10 (08:50Z). Wave 0 in progress.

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
| S-G1 contracts and scaffold green | H1:30 | in progress | |
| S-G2 vertical slice, Tests 4 5 6 | H6 | | |
| S-G3 Tests 1–15, Supply UI | H12 | | |
| S-G4 H1 and H2 verified, hardening statuses | H17 | | |
| S-G5 feature freeze, Test 16, upgrade, performance, chaos | H20 | | |
| Final acceptance by ASTRA | H24 | | |

## Regression baseline (Phase 1 tree, commit d07556f, tag `phase1-final`)

Being recorded in Wave 0 (`.local/p2-baseline/`). Phase 1 final counts for comparison:
contracts 6, ui 13, billing 47, gateway 216, web 43, api 729 passed + 1 skipped; Playwright 59
passed, 3 skipped by design; `verify.ps1` 11/0/0.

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
| ORION (opus) | a6db7d4c2fb2ca010 | probe done | idle |
| VEGA (opus) | a209f425a8db23d06 | probe done | idle |
| LUNA (sonnet) | a6c0fe1a4548b597c | probe done | idle |
| NOVA (opus) | — | not started | |
| TERRA (opus) | — | not started | |
| SOL (sonnet) | — | not started | |
| ATLAS (sonnet) | — | not started | |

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

- Baseline run in progress (08:45Z–).

## Next executable actions

1. Finish the baseline (`.local/p2-baseline/summary.txt`), then `start.ps1`, `verify.ps1` and the
   Playwright suite on `muxai_dev`; record counts above; `git tag phase1-final d07556f`.
2. Commit the owner's Phase 2 documents and agent definitions, the archive and this file.
3. Wire `supply.ts` into the contracts index, add the additive changes to `gateway.ts` and
   `ports.ts`, scaffold `apps/api/src/domains/supply` (four area modules), the four schema files
   and `http/supply.ts`; typecheck, lint, test, build; commit; gate S-G1.
4. Launch Wave 1: ORION, VEGA, NOVA, ATLAS, TERRA (tasks per `S03` §4 plus the decisions above);
   LUNA when the inventory DTOs exist.
