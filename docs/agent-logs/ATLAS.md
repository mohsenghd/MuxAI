## ATLAS report - Wave 1 phase 1: jobs, Windows scripts, ops, e2e harness, CI, compose

Work completed:
- pg-boss JobRegistry (`apps/api/src/common/jobs`), worker entrypoint, operator system-health endpoint and MetricsCollector.
- scripts/start.ps1, stop.ps1, verify.ps1; e2e harness (smoke only); tests/perf stub; CI file; compose + Dockerfile.
- Fixed a restart bug in infra/local/services.mjs (reused pg client while PostgreSQL was starting).

Tests executed:
- `vitest run test/ops` on muxai_test_atlas: 11/11 pass. Lint clean on own paths. e2e smoke 8/8.
- start/verify/stop on ports 4140/3120 (test DB): verify 9 pass, 0 fail, 2 skip (no migrations, no reconciliation).
- Clean copy in a path with spaces (own data services on 54390/63890): start, verify, stop -Services, three restart cycles, marker row persisted.
- `pnpm --filter @muxai/api typecheck`: 1 error in identity/api-keys/api-key.service.ts (in progress, not mine).

Not tested: PowerShell 7 (not installed), Docker/compose, CI, actual Garnet download (hash check and unpack tested from the local package).

Known limitations:
- Running from a directory junction breaks `next start` (path doubling). A real spaced path works.
- API and web are force-stopped on Windows; only the worker stops gracefully (stop file).
- Dedupe covers queued jobs only, not running or retry-waiting ones.
- Leftover `.data/atlas space test/` (clean-install copy): deletion was blocked by auto mode; needs owner approval.

Integration requirements:
- common.module.ts: replace the JOB_REGISTRY stub with `jobRegistryProvider` from './jobs/index.ts'.
- main.ts: honour API_HOST (default 127.0.0.1) so the compose api service is reachable.
- TERRA: ledger reconciliation query for verify.ps1.
- Phase 2: seed entry `packages/database/seed/run.mjs`, credentials in `.local/demo-credentials.txt`.

## ATLAS report - Wave 1 phase 2 (items 1-2): demo seed and its tests

Work completed:
- Demo seed through domain services: `apps/api/src/seed.ts`, `domains/ops/seed/**` (one adapter per domain, ordered steps), launcher `packages/database/seed/run.mjs`; start.ps1 now seeds after the build.

Tests executed:
- `vitest run test/ops` (REDIS_KEY_PREFIX=atlas:): see the hand-back for counts; seed.test.ts creates muxai_test_atlas_seed itself.
- Built entrypoint run twice on muxai_test_atlas: 48 requests then 0, same balances.

Known limitations:
- No subscriptions, plans, budgets or reseller credit transfer yet (reseller customer has zero balance).
- No backdating: all history carries the seed run time.
- start.ps1 cannot seed a fresh database until the second migration exists (schema is ahead of `init`).

## ATLAS report - Wave 1 phase 2 (items 3-4 and log redaction)

Work completed:
- verify.ps1: real "migrations applied" (prisma migrate status) and "ledger reconciliation" (apps/api/src/reconcile.ts) checks.
- Test A spec `tests/e2e/specs/startup/startup.spec.ts` (Playwright project "startup").
- worker, seed and reconcile use the redacting PinoNestLogger (`domains/ops/process-logger.ts`), with a captured-output test.

Tests executed (ports 4140/3120, own database muxai_test_atlas):
- start/verify/stop twice: verify 11 passed, 0 failed, 0 skipped both times; Playwright 14/14 on the second run.
- `vitest run test/ops`: 20/20.
- The database was built with `db push` and `init` marked applied (the schema is ahead of the only migration).

Open: seed backlog, docs (item 5), request-ID string match in seed/gateway.adapter.ts.
Update: after migration `wave2` landed, start/verify/Test A/stop were repeated on a database built from migrations only: 11 passed, 0 failed, 0 skipped; startup spec 6/6. The `db push` workaround is no longer needed.

## ATLAS report - seed backlog (plans, seats, budgets, transfer, parties, embeddings)

Work completed: five appended seed steps (invoice seller/payee, plan + subscription + seat with 3
subscription-funded requests, workspace/member/API-key caps, reseller transfer of 5 USD, 4 embedding
requests), all through domain services. Credentials file is now per developer stack
(`demo-credentials-<MUXAI_AGENT>.txt`), because seeding another database replaced the main file's keys.
Tests: `REDIS_KEY_PREFIX=atlas: pnpm --filter @muxai/api exec vitest run test/ops` 23 passed (3 files);
ESLint clean on my paths; e2e typecheck clean; start.ps1 0 parse errors. muxai_dev was seeded with the
new steps by ASTRA's own start (observed read-only). My startup Playwright spec was not re-run.
Incident: my upgrade run on muxai_test_atlas overwrote the API keys in `.local/demo-credentials.txt`
from about 04:29:43 to 04:30; restored from a copy taken before the run.

## ATLAS report - phase 3 fixes and item 4 (test K browser suite)

Work completed: seed refuses a credentials file from another database (seen refusing on a recreated
DB); PID/state/log folders per MUXAI_AGENT, start.ps1 fails on a port mismatch instead of printing
wrong URLs; gateway adapter uses `details.reason`; seed.test.ts uses a per-process database and
Redis prefix and asserts a public price for every demo model; browser suite
`tests/e2e/specs/workflows/**` with screenshots.
Tests: `vitest run test/ops` 25 passed; verify.ps1 11/0/0; Playwright full run 54 tests, 46 passed,
8 failed (4 top-up: duplicate hidden text, locator fixed, rerun 4/4; 4 invite: real 400 on
`/api/public/invitations/preview` in the invite page, open, owner LUNA).

## ATLAS report summary — phase 3 items 5-7 (2026-12-23)
- Migrations replace --push; verify.ps1 reads the running stack's database from state; start.ps1 refuses -SkipBuild for a web build made for another API address.
- Perf harness (tests/perf), examples (tests/examples), README (en, fa), docs, compose secrets without defaults (compose untested).
- E2E 54/54 on a fresh private DB with the unmigrated schema diff applied (studio_assistants.max_cost_nano_usd, activity_slots): ORION must add that migration.
- api test/ops 27/27, lint clean; perf clean at 5/20/50 clients.

## ATLAS report summary — first-operator docs (2026-12-23)
- README.md and docs/operations.md: operator:create documented, "Live mode, first start" added, stale "no command" lines removed.
- Ran on muxai_test_atlas with dist-atlas in live mode: create (exit 0), duplicate and missing --additional (exit 1), API login 200. pnpm 12.25.1 passes "--" through, so it is documented without it.

## ATLAS report summary — docs consistency sweep (2026-12-23)
- docs/providers.md regenerated by new scripts/provider-docs.mjs (`node scripts/provider-docs.mjs`).
- README.md, README.fa.md, docs/api-examples: endpoints, video limitation, operator command in Persian, connection check wording.
- start.ps1 in live mode says no demo accounts exist and shows the operator command (state.json records muxaiMode). Tested live, already-running and demo on 4140/3120.

## ATLAS report summary — API reference links (2026-12-23)
- Linked docs/api-reference.md from README.md, README.fa.md and docs/api-examples; operations.md now says what the database stores and that the encryption key also covers batch contents.
- Reported to ASTRA: api-reference says a timed-out request is charged "nothing"; the code holds the credit (PROVIDER_OUTCOME_UNKNOWN).

## ATLAS report summary — mail channel documents (2026-12-23)
- README (en, fa), docs/operations.md (E-mail section, checklist), compose.yaml (MAIL_DRIVER, SMTP_URL, MAIL_FROM), invite.spec.ts skips when /api/meta says smtp, verify.ps1 prints the mail mode.
- invite.spec: 4 passed with none, 4 skipped with smtp; verify.ps1 11/0/0 with smtp; e2e lint and typecheck clean. ASTRA's health.controller.ts line kept.

## ATLAS report summary — held requests and model list (2026-12-23)
- operations.md "Held requests" and financial-rules.md brought in line with holds.service.ts; api-examples shows the current model entry shape, marked as not captured (:4000 does not serve it yet).

## ATLAS report summary — hardening round (2026-12-23)
- Seed: demo plan has all PLAN_TOOLS (untouched old v1 upgraded to v2), "Demo - Starter plan" added without tools. Existing subscriptions keep their version.
- README links, TRUSTED_PROXY_HOPS in operations.md and compose.yaml.
- New e2e specs theme and held-credit. Full suite on a fresh private DB: 59 passed, 3 skipped (held-credit runs in desktop-en only).

## ATLAS report summary — documentation pass after the hardening round (2026-12-23)
- Plan tools, allowance alerts, security headers, provider notifications, live-mode upstream rule, known limitations.
- Dockerfile/compose pass API_PUBLIC_URL to the web build (compose untested). start.ps1 verified: CSP on 3120 allows localhost:4140.
- E2E on a fresh private DB: 59 passed, 3 skipped.

## ATLAS report summary — operator notifications documentation (2026-12-23)
- docs/operations.md "Provider notifications" matched to platform-notifications.ts and notification.controller.ts. No "four migrations" text in docs or READMEs. Nothing else needed changing.

## ATLAS report summary — intermittent first-run seed failure (2026-12-23)
- NOT reproduced: 83 demo seed runs on emptied or newly recreated `muxai_test_atlas`, no non-zero exit among completed runs
  (seed alone 28; seed started with a booting API+worker 8 + 6; API+worker already running 14; database recreated 16;
  recreated under CPU load 7, the loop was cut by its time limit after run 7; full `start.ps1 -SkipInstall -SkipBuild` 4).
- Not tested: full build immediately before the seed, memory pressure, an instance named `luna`, LUNA's own commands
  (no output of the failure was captured).
- Change: `packages/database/seed/run.mjs` now also appends the seed output to `.data/logs[-agent]/seed.log`, with start and
  exit markers, so the failing step survives a successful second run.
- Scratch scripts and logs: `.data/atlas-seedloop/`.

## ATLAS report summary — backup and restore documentation (2026-12-23, docs only)
- `docs/operations.md`: backup and restore steps written from ASTRA's rehearsal (05:00-05:04Z, not run by me), with its
  results and untested limits; new "Logs" section naming `.data\logs\seed.log`.
- `README.md`: documentation table row now says "Backup and restore". `README.fa.md` does not mention backup; unchanged.
- No code, tests or servers.

## Phase 2, Wave 1 — synthetic supplier (Part A) and script wiring (Part B item 5)

Model: Sonnet 5.6 (claude-sonnet-5-6).

Work completed: `tests/fixtures/synthetic-supplier/` (in-process `startSyntheticSupplier`,
`syntheticControl`, CLI, protocol README; in memory, loopback only, no runtime dependency);
`start.ps1` / `stop.ps1` / `verify.ps1` run and check it in demo mode only.

Tests: package tsc and eslint clean, vitest 22/22; `apps/api` `test/ops` 27/27
(`muxai_test_atlas`); scripts in Windows PowerShell 5.1 on a `git archive` copy with spaces in
the path (`.local/atlas p2 copy`, own PostgreSQL 4146, Garnet 4147, API 4142, web 3120,
supplier 4141): verify 12/0/0 in demo, 11/0/0 in live, 11/1 with the supplier killed, restart
recovers, occupied port moves to 4143, all ports free after `stop.ps1 -Services`.
PowerShell 7 is not installed: not tested.

Found: `.gitignore` `storage/` kept `apps/api/src/common/storage/local-storage.ts` out of git
(fresh clone fails in the seed). Reported to ASTRA.

Open: supply seed (Part B item 6) waits for the inventory services, quota definitions and term
expenses. `tests/fixtures/*` is not in `pnpm-workspace.yaml`. The supplier's accounts and
counters are in memory, so the seed must register accounts on every demo start.

## Phase 2 — H12 dependency audit, licence inventory, SBOM

`docs/security/{dependency-audit.md,licences.md,sbom.cdx.json}`, `scripts/supply-chain.mjs`.
Audit: 0 critical, 2 high (`effect`, `mysql2` under the Prisma CLI, not reachable), 2 moderate
(`minimatch` under `@swc/cli`); `--prod` clean; overrides proposed, not applied. 407 production
packages, 4 flagged; PostgreSQL package ships LGPL-type libraries and no licence texts. SBOM:
CycloneDX 1.7, 811 components. No dependency added.

## Phase 2 — chaos and soak harness (`tests/chaos/`)

(a) kill API mid-stream PASS, (b) kill worker PASS, soak 1 min / 4 clients PASS (570 requests,
0 errors, p95 198 ms), probes 5 passed 0 failed 1 skipped (procurement). (c) written, not run
(needs the isolated copy and ASTRA's signal). Observation for NOVA/TERRA: a request killed in
flight stays `PENDING` / `HELD` in `gateway_requests` even after its reservation is released.
Open: supply variant of (a) after NOVA's routing; procurement probe; 30 minute soak.

## Phase 2 — supply seed, reconciliations, job monitoring, supply chaos and load (2026-12-23)

Model: Sonnet 5.6 (`claude-sonnet-5-6`).

- Demo supply seed (`apps/api/src/domains/ops/seed/supply.ts`, `synthetic-control.ts`, last step of
  `run-seed.ts`): synthetic supplier, plan, approved agreement, 4 accounts in a shared and a
  dedicated pool (`ws_demo_reseller`), quota definitions, cost rates; registers the accounts with the
  synthetic supplier on every run. Skips, with the reason, when the supplier is not running or the
  database has no supply tables.
- Planning rate is 0.10 / 0.01 USD per 1M tokens, not the 0.20 / 0.02 asked: with the default 40%
  target margin the margin guard refused every account.
- `reconcile.ts [ledger|procurement|capacity]`; `verify.ps1` reports the three separately and checks
  that the synthetic accounts are registered (15 checks in demo mode).
- System Health queues: `lastRunAt`, `lagSeconds`, `lastFailedAt`; queues without jobs are listed.
  The screen does not show the new fields yet (apps/web).
- `tests/chaos/kill-api-midstream.mjs --supply`, procurement probe wired, `PERF_SUPPLY=1` load.
- Verified: `test/ops` 33/33; supply chaos (a) probes 6/0/0; supply load 5/20/50 short run clean;
  in the isolated copy (with a throwaway migration there only) start, verify 15/0, stop, start,
  verify 15/0, stop.
- A seed run against another stack's synthetic supplier replaces that stack's account secrets:
  tests and harnesses always set their own `SYNTHETIC_SUPPLIER_URL`.

## ATLAS report — Phase 2: supply documentation, H9, H14 upkeep, README and API docs (2026-12-23)

Model: Sonnet 5.6 (`claude-sonnet-5-6`).

- Docs: `docs/SUPPLY_ARCHITECTURE.md`, `SUPPLIER_INTEGRATION.md`, `SUBSCRIPTION_ACCOUNTING.md` (includes the two
  rounding rules and the demo planning rates with their reason), `ROUTING_ENGINE.md`, `QUOTA_MANAGEMENT.md`;
  `operations.md` (keys, second factor, three reconciliations, supply how-tos, chaos/soak, Blocked table);
  README, README.fa, `api-reference.md` (Idempotency-Key, INTERRUPTED/UNKNOWN). The supply how-tos were not walked
  through in a browser.
- H9: `supply` totals on `/api/admin/system/health` and new `/api/admin/system/metrics`
  (`ops/supply-metrics.service.ts`); tests `test/ops/supply-metrics.test.ts`, `supply-log-redaction.test.ts`.
  The redaction test found a supplier key reaching the log when returned as the error `code`; NOVA fixed it and
  added account, pool and capacity reservation to the attempt log lines.
- H14: compose and CI updated (CI database renamed to `muxai_test_ci`); both Blocked, never run.
- Run: `test/ops` 8 files, 42 passed (`--push` database `muxai_test_atlas`); api typecheck and eslint on my paths
  clean; `reconcile.js` and `rotate-keys.js credentials --check | api-keys` against an empty private database, exit 0;
  Idempotency-Key example over HTTP on port 4140.
- Waiting: chaos (c), soak, recorded performance runs, H10 rehearsals, e2e specs; re-run `supply-chain.mjs`.

## ATLAS report — Phase 2: recovery procedure, Supply e2e suite, Idempotency-Key chaos, supply chain (2026-12-23)

Model: Sonnet 5.6 (`claude-sonnet-5-6`).

- `operations.md`: recovery of a sole locked-out operator (`create-operator --additional`, then reset), run over
  HTTP on a private database; README and README.fa corrected.
- E2E: `tests/e2e/supply-stack.mjs` (private stack, synthetic supplier, ports 4141/4142/3122),
  `playwright.supply.config.ts`, `specs/supply/`. 13 tests x fa/en x 1440/375: 47 passed, 5 failed. Both
  failures are product defects, not weakened: (1) pool-draft preview with the default model choice answers 400
  (all four projects); (2) Incidents at 1440 LTR, the disabled Acknowledge button covers Resolve (desktop-en).
  The Phase 1 browser suite was not re-run (its config now ignores `supply/**`; screenshot folder is overridable).
- Chaos: `tests/chaos/kill-api-idempotency.mjs` PASS (6 probes), one supplier dispatch, nothing charged.
- Supply chain regenerated: 408 production packages (undici now production), 4 flagged licences, 811 SBOM
  components; `pnpm audit` 4 advisories (dev paths), `--prod` none.
- Waiting: chaos (c), soak, recorded performance runs, H10 rehearsals.

## ATLAS report — Phase 2: documentation and upkeep while the tree is busy (2026-12-23)

Model: Sonnet 5.6 (`claude-sonnet-5-6`).

- `docs/api-reference.md`: idempotency refusals, response headers and key reuse as in `http/gateway.ts`.
- `docs/QUOTA_MANAGEMENT.md`: pool concurrency, RECONCILE outcomes, `supply.quota-sync`, `QUOTA_EXHAUSTED` as display.
- `docs/operations.md`, `docs/SUPPLY_ARCHITECTURE.md`: second factor list from the decorators in the working tree,
  no caching of supply facts, automatic hold release only when nothing was dispatched.
- Left out until in the code: second factor on API key create/rotate, provider credentials, credit purchases;
  credential fingerprint history.
- `tests/chaos/README.md`: measured durations and which scenarios belong in the release gate.
- `compose.yaml` (retention variable, comments), `ci.yml` (comment). Both still Blocked: never run.
- No suites run (documentation only). Prettier: parses both YAML files; QUOTA and chaos README formatted;
  the other three documents and `compose.yaml` were unformatted at HEAD and were not reformatted.

## ATLAS report — Phase 2: inventory reconciliation, supplier-account docs, dispatch mark (2026-12-23)

Model: Sonnet 5.6 (`claude-sonnet-5-6`).

- Fourth reconciliation `inventory` (`IdentityService.check()`): `reconcile.ts`, `verify.ps1`, supply metrics,
  `http/ops.ts`; "could not run" (exit 2, `null` in metrics) when the identity key cannot be opened.
- Docs: one supplier-side account = one account, takeover, refusals, lost encryption key, hourly job
  (operations, SUPPLY_ARCHITECTURE, SUPPLIER_INTEGRATION, new `docs/security/supplier-credentials.md`);
  second-factor list; dispatch mark and single automatic release (`releaseAbandoned` removed);
  cache statement corrected.
- Chaos: every scenario kills after dispatch, so expectations are unchanged; no chaos script was run.
- `test/ops` 8 files, 43 passed; api typecheck and eslint on my paths clean; `reconcile.js inventory` exit 0 and,
  with an unopenable identity key in the private database, exit 2; `verify.ps1` (Windows PowerShell 5.1, no stack
  running) shows the new line PASS and FAIL. PowerShell 7 is not on PATH: not run.

## ATLAS report — Phase 2: documentation of the latest decisions (2026-12-23)

Model: Sonnet 5.6 (`claude-sonnet-5-6`). Docs only; no tests, no servers.

- operations.md: lost identity key procedure as rehearsed by ORION; second-factor table with limits, holds and
  ACTIVE transition; unreadable credentials now reported by the `inventory` check.
- QUOTA_MANAGEMENT.md, SUPPLY_ARCHITECTURE.md, api-reference.md: broken-off streams (0.2.7), limit edit rules.
- SUBSCRIPTION_ACCOUNTING.md: refused attempts, `capacityComparison`.

## ATLAS report — Phase 2 verification, Phase A (2026-12-23, HEAD 8fcbe43)

Model: Sonnet 5.6 (`claude-sonnet-5-6`).

- Supply e2e: first run 46 passed, 6 failed (4 pool preview: the spec previewed an empty pool, which the server
  now refuses by design; 2 `ERR_NETWORK_CHANGED`). Spec changed to assert the refusal, then preview with a
  member; second run 52 passed.
- Phase 1 browser suite on a fresh database: 59 passed, 3 skipped, 0 failed; `verify.ps1` 16/0/0.
- Chaos: midstream, midstream `--supply`, before-dispatch (new), kill-worker, kill-worker `--supply`,
  restart-data (now with its own PostgreSQL and Garnet): all PASS, 8 probes each, four reconciliations 0.
- H10: `tests/chaos/h10-rehearsal.mjs` PASS (backup/restore, wrong key, both key rotations); Phase 1 upgrade
  rehearsed on `muxai_test_upgrade_atlas`, 54 tables identical on Phase 1 columns, reconciliations 0.
- `supply-stack.mjs` now applies migrations instead of `db push`.
- Not run: the Idempotency-Key scenario (harness changed since its last run), soak, performance (Phase B).

## ATLAS report — documentation after round-3 fixes (no processes)

Model: Sonnet 5.6 (claude-sonnet-5-6). Operations guide: ANALYZE after restore/upgrade/bulk load (commands
not yet run), renewal procedure and its three notifications, SUPPLY_EXPENSES_BUSY, CONCURRENT_CHANGE, not
in service reasons, System Health figure. API reference: the two 409 codes of /api. SUPPLY_ARCHITECTURE:
System Health wording. compose comment (job list, ANALYZE); ci.yml: prisma validate step, timeout 30 to
60 min, max_connections note. Nothing executed apart from a text-editing script; no tests.

## ATLAS report — Phase B, soak (interim)

Model: Sonnet 5.6 (claude-sonnet-5-6). `node tests/chaos/soak.mjs --supply --minutes 30 --clients 5 --name atlas --skip-build`
PASS: 25,880 requests, 0 refused, 0 failed, p50 86 ms, p95 150 ms, 0 open holds on both sides, probes 8/8, four
reconciliations 0. API RSS 312 to 648 MiB (peak sample 717), worker 270 to 155. No warn/error log lines.
Performance runs wait for ASTRA's go.

## ATLAS report — Phase B, performance, audit, README

Model: Sonnet 5.6 (claude-sonnet-5-6). Six runs through supply routing (`.local/atlas-runs/perf.ps1 -Pool 1`, then
`-Pool 10 -SkipBuild`: fresh muxai_test_atlas_perf, start.ps1 4142/3122, supplier 4141, tests/perf/pool.mjs,
run.mjs with PERF_SUPPLY=1 PERF_DURATION_SECONDS=60, stop.ps1), build of cd9d8a1. 1 account: 39.2 / 39.8 /
39.8 req/s at 5/20/50 clients, errors 0 / 0 / 4 (503, concurrency 32). 10 accounts: 36.4 / 38.9 / 37.8 req/s,
0 errors. Reconciliations 0 after each. docs/performance.md and tests/perf/README.md rewritten for Phase 2.
Audit commands re-run, unchanged.

## ATLAS report — documentation for D33 and the waiting-hold count

Model: Sonnet 5.6 (claude-sonnet-5-6). Docs only, nothing run: the eight newly guarded actions
(operations.md table and "not asked" text, api-reference.md routes), recovery step 2, and what the
customer-side daily notification counts (operations.md "Held requests").

## ATLAS report — documentation for D36

Model: Sonnet 5.6 (claude-sonnet-5-6). Docs only, nothing run: the guarding rule, the new actions in the
operations.md table, open-by-decision list, live-mode first-start steps 4 and 5, api-reference.md routes.
Also corrected: API keys are a workspace admin's, not "any member's".

## ATLAS report — Supply browser suite on ce67674

Model: Sonnet 5.6 (claude-sonnet-5-6). `node tests/e2e/supply-stack.mjs` (fresh build, database
muxai_test_atlas, ports 4141/4142/3122): 52 passed, 0 failed, 0 skipped, 13 per project, exit 0 (4.7 min).
Output: .local/atlas-runs/supply-e2e-final.log. No spec or product file changed.

## ATLAS report — Persian README and open-by-decision actions

Model: Sonnet 5.6 (claude-sonnet-5-6). Docs only, nothing run. README.fa.md brought in line with
README.md (sections reordered, documents table, developing section, supply and second-factor text,
limitations); operations.md and api-reference.md name the actions left open and the pool-member case.

## ATLAS report — Phase 3 Wave 1: contracted fixture and live smoke command

Model: Sonnet 5.6 (claude-sonnet-5-6). Fixture: "contracted" mode under `/contracted/v1` (wire:
tests/fixtures/synthetic-supplier/README.md), `src/contracted.ts`, `test/contracted.test.ts`.
Live smoke: tests/live-smoke (`pnpm smoke:live`, refuses by default), tests in
apps/api/test/ops/live-smoke.test.ts. Fixture 34 tests passed, smoke 30 passed, typecheck of the
fixture and eslint of my files clean. apps/api typecheck failed in capacity and inventory files
of other owners (work in progress). No seller called, nothing spent. Open: the demo seed step for
a contracted connection waits for the connection service (ORION) and adapter and profile (NOVA).

Follow-up: the profile registry export changed (`supplierProfiles(mode)`); the command asks for the
live list through `tests/live-smoke/registry.ts`. 30 smoke tests passed; `pnpm smoke:live` refuses, exit 2.

## ATLAS report — Phase 3 Wave 2, part 1: provider matrix and integration guide

Model: Sonnet 5.6 (claude-sonnet-5-6). New docs/PROVIDER_MATRIX.md; docs/SUPPLIER_INTEGRATION.md
rewritten for Phase 3. GLM profile rows and the contracted fixture profile are "pending NOVA".
Parts not committed are marked "(in progress)". `pnpm --filter @muxai/gateway test`: 457 passed,
1 failed (provider-matrix check on `contracted_supplier`, no source). Found: without a free check
(Z.ai, Alibaba) only an operator's manual PENDING_VERIFICATION -> READY moves an account on.

## ATLAS report — Phase 3 Wave 2: D-P3-16 and amended D-P3-6 in the documents, journeys, seed

Model: Sonnet 5.6 (claude-sonnet-5-6). SUPPLIER_INTEGRATION.md and PROVIDER_MATRIX.md updated.
Written, not run: tests/e2e/specs/supply/connections.spec.ts (3 journeys, 4 projects) and the seeded
contracted connection in apps/api/src/domains/ops/seed/supply.ts (switched off, mapping off, no
account; skipped while the database has no `supply_connections` table: no migration yet).
The wizard has no way to point a SYNTHETIC profile at another port than 4500; the journey sets the
address with PATCH.

Address note: TODO(ORION) comments mark the fixture address step in the journey and the seed.

Filled the GLM and contracted-fixture rows of PROVIDER_MATRIX.md from the committed gateway package; Providers refusals added to SUPPLIER_INTEGRATION.md. Docs only.

## ATLAS report — Phase 3: agreement wording, live smoke through MuxAI's adapter

Model: Sonnet 5.6 (claude-sonnet-5-6). PROVIDER_MATRIX.md and SUPPLIER_INTEGRATION.md now say that
the owner reports agreements, none is entered as an agreement record, and no seller specification
was given; "Contract" column "None entered". `tests/live-smoke` calls through the gateway adapter in
live mode (contracted adapter, or the metered `zai`/`moonshot` one with `adapterPath: provider`),
runs a documented free check first, and keeps every earlier refusal and the budget.
`vitest run test/ops/live-smoke.test.ts`: 46 passed (adapter real, `upstreamFetch` and DNS faked).
`@muxai/api` typecheck and eslint clean. `pnpm smoke:live` without environment: exit 2. No seller
was called.

## ATLAS report — Phase 3: first run of the connection journeys and the seeded connection

Model: Sonnet 5.6 (claude-sonnet-5-6). Removed the fixture-address steps (server takes
SYNTHETIC_SUPPLIER_URL); added a no-horizontal-overflow check to the journeys. Private stack
(muxai_test_atlas, API 4142, fixture 4141, web 3122). `connections.spec.ts`, four projects:
10 passed, 2 failed (mobile-fa, mobile-en bundle journey). Cause, LUNA: the "Quotas of {name}"
button in `connection-screen.tsx` does not wrap (81 px overflow fa, 108 px en); in fa the
credential button cannot be clicked. Seed: ran three times, one seeded connection, off, no account.
First stack start failed on a web type error in `test/studio/model-unavailable.test.tsx` that was
being edited at the time; it passed minutes later. Full e2e suites not run.

## ATLAS report — Phase 3: connection journeys after LUNA's fixes; restriction fault in the fixture

Model: Sonnet 5.6 (claude-sonnet-5-6). Spec now asserts three blocking gaps with remedies (the
test's agreement leaves exclusive use unrecorded; with it recorded there are two) and the account's
"Overage control" section (route answered 200). Private stack, four projects: 8 passed, 4 failed,
0 skipped. Every bundle journey completes at 1440 and 375 px in fa and en without overflow; the four
fail only on `MISSING_MESSAGE: supply-connections.exposure.reading` (LUNA, `service-panel.tsx:215`).
Contracted fixture: new `policyRestriction` switch; fixture tests 35 passed, gateway
`contracted.test.ts` 14 passed.

## ATLAS report — operator runbook and connection journeys (written, not run)

Model: Sonnet 5.6, `claude-sonnet-5-6`.

- `docs/RUNBOOK.fa.md`: new one-page Persian operator runbook, twelve steps from registration to the
  live smoke. Written from the routes and screens; says at the top that nothing is verified live.
- `tests/e2e/specs/supply/journeys.spec.ts`: (a) bundle-only to a served `/v1` request, (b) hybrid
  whose request crosses the bundle, (c) `REFERENCE_MISSING`. Shared wizard steps moved to
  `connection-steps.ts`. `supply-stack.mjs`: ten prepared workspaces and four more 2FA operators.
- Seed unchanged: no seeded profile account was added.
- Run: prettier, `eslint tests/e2e` (clean), `pnpm --filter @muxai/e2e typecheck` (clean),
  `playwright test --config playwright.supply.config.ts --list` (24 tests in the two connection
  specs), message keys checked in en and fa. NOT run: no server, no browser, on instruction.

## ATLAS report — supply documents brought up to the tree

Model: Sonnet 5.6, `claude-sonnet-5-6`.

- `docs/QUOTA_MANAGEMENT.md`: bundle counts never lowered by a seller report, where a figure came
  from, differences and `supply.usage_difference`, the balance job and thresholds.
- `docs/SUPPLIER_INTEGRATION.md`, `docs/PROVIDER_MATRIX.md`: "in progress" and "not committed" marks
  removed after checking the code; reference rule and D-P3-16 added; test counts removed.
- `docs/RUNBOOK.fa.md` step 5: the Service tab's synchronization wording.
- Run: read of the code named; no test, server or browser run.

## ATLAS report — Phase 3 hand-off documents

Model: Sonnet 5.6, `claude-sonnet-5-6`.

- `SUPPLIER_INTEGRATION.md`: refusal codes and route reasons, reference comparison, drain causes,
  unknown split and its screen, known limits.
- `QUOTA_MANAGEMENT.md`: reserves, late stops with the measured window.
- `PROVIDER_MATRIX.md`: capability table by family, suites, link to limits.
- `COMMERCIAL_READINESS.md`: Phase 3 section (8). `RUNBOOK.fa.md`: modes, margin refusal, stating a cost.
- Documents only: no test, stack or browser run.

## ATLAS report — documents after D-P3-17

Model: Sonnet 5.6, `claude-sonnet-5-6`.

- `QUOTA_MANAGEMENT`, `SUPPLIER_INTEGRATION`, `PROVIDER_MATRIX`, `RUNBOOK.fa`,
  `COMMERCIAL_READINESS` section 8: the UNKNOWN split rules of D-P3-17, closing an attempt the engine
  held as prepaid, confirmation author, browser pass passed. One wording on plan keys corrected.
- The ten statements were checked by reading code; no test, build or stack run.

## ATLAS report — documents for D-P3-18

Model: Sonnet 5.6, `claude-sonnet-5-6`.

- `QUOTA_MANAGEMENT`, `SUPPLIER_INTEGRATION`, `PROVIDER_MATRIX`, `COMMERCIAL_READINESS` section 8,
  `RUNBOOK.fa`: no overflow without a worst case (`NO_OVERFLOW_RATE`), lost requests counted as
  open, capacity resolve before stating a cost, known limits.
- Open: the billing refusal during RECONCILE (TERRA), marked `TO CONFIRM` in two places of the
  English documents and one in the runbook.
- Documents only: no test, build or stack run.

## ATLAS report — the billing refusal during RECONCILE

Model: Sonnet 5.6, `claude-sonnet-5-6`.

- The `TO CONFIRM (TERRA)` marks in `QUOTA_MANAGEMENT`, `SUPPLIER_INTEGRATION` and `RUNBOOK.fa`
  replaced by `CAPACITY_IN_RECONCILE` and the place to resolve it; order added to `operations.md`;
  the "not shown in advance" limit added to `COMMERCIAL_READINESS` section 8.
- Confirmed by reading `sideOfEngine`; no test, build or stack run.

## ATLAS report — the browser journeys, first real runs (2026-12-24, Sonnet 5.6, `claude-sonnet-5-6`)
Results (own stacks, own database `muxai_test_atlas`, ports 4140-4142, 3120, 3122, all stopped):
- `supply/journeys.spec.ts` 16 passed (4.3m, after eight failing runs); `supply/connections.spec.ts`
  12 passed (34s); whole `specs/supply` 80 passed, 0 failed, 0 skipped (10.5m; first run 79/1);
  Phase 1 `playwright.config.ts` 59 passed, 3 skipped, 0 failed (1.9m).
Spec defects fixed: term reference read as a secret; dedicated pool without the workspace profile;
Persian digit in a label; new console hybrid journey needed a rate under the customer price (margin
guard), a cost within the held worst case, and the first accounts read finished before adding one;
`supply.spec.ts` consumption test now searches for its account (list is paged by name).
Product findings (LUNA, not fixed): connection page does not re-read accounts when one is saved while
the first read is in flight, and says "none yet" while loading; `ارز 1` / `موجودی 1` carry a Latin digit.
Documents: RUNBOOK.fa step on dedication (workspace profile), COMMERCIAL_READINESS §8, PROVIDER_MATRIX.


## ATLAS — follow-up after LUNA's fixes (Sonnet 5.6, `claude-sonnet-5-6`)
journeys.spec.ts: line number in the locale's digits; accounts-read workaround removed. Typecheck and eslint
clean; no stack, build or e2e run yet (step B).
