# Supply Orchestrator — QA Report (Phase 2)

Owner: ASTRA. Evidence rules are those of `docs/planning/06-acceptance-map.md` and
`docs/planning/phase2/S07-acceptance-map.md`: exact commands, real counts, a test that cannot run
is "Blocked" with the reason, no weakened assertion, no live claim without a live call. Every
supplier integration in this build is synthetic or "Implemented but unverified": no real supplier
and no real AI provider was contacted, and no paid request was made.

Times are UTC on 2026-12-23/24. Phase 2 started at 08:40:44Z.

## 1. Wave 0 — regression baseline (Phase 1 tree, commit d07556f, tag `phase1-final`)

Run by ASTRA at 08:45–08:55Z on the untouched tree, data services running, outputs in
`.local/p2-baseline/`.

| Check | Command | Result |
|---|---|---|
| Typecheck | `pnpm typecheck` | 10 workspace projects, exit 0 |
| Lint | `pnpm lint` | exit 0, no warnings |
| Unit and integration tests | `DATABASE_URL=<fresh muxai_test_astra> REDIS_KEY_PREFIX=astra: pnpm test` | contracts 6, ui 13, billing 47, gateway 216, web 43, api 729 passed + 1 skipped (68 files); 0 failed |
| Build | `pnpm build` | web `next build` and api SWC (208 files), exit 0 |
| Start | `scripts/start.ps1 -SkipInstall` on `muxai_dev` | exit 0, no pending migrations |
| Verify | `scripts/verify.ps1` | 11 passed, 0 failed, 0 skipped |
| End to end | `pnpm --filter @muxai/e2e exec playwright test` | 59 passed, 3 skipped by design, 0 failed |

These counts equal the Phase 1 final counts. They are the floor for Test 16.

## 2. Upgrade fixture

The embedded PostgreSQL binaries contain no `pg_dump`. The fixture is a frozen database copy
`muxai_phase1_baseline` (`CREATE DATABASE … TEMPLATE muxai_dev`, taken at 08:44Z before any
Phase 2 process connected) plus a logical dump of every row and a snapshot
(`.local/phase1-baseline.dump`, `.local/phase1-baseline.snapshot.json`): 55 tables, 833 rows, five
migrations, 5 wallets, 110 ledger transactions, 162 ledger legs summing to 55,226,631,240 nUSD.
Each migration proof clones the frozen copy, applies the Phase 2 migrations and compares the
snapshot (`node .local/phase1-dump.mjs snapshot <db>`).

## 3. Gates

| Gate | Time | Result | Evidence |
|---|---|---|---|
| S-G1 contracts and scaffold | 08:55–09:01Z (H0:20) | Passed | `.local/gates/s-g1/`: typecheck exit 0, lint exit 0, `prisma validate` valid with the four empty supply schema files, tests contracts 6, ui 13, billing 47, gateway 216, web 43, api 729 passed + 1 skipped, build ok. The API boots with `SupplyDomainModule` registered (every API test boots the Nest application). |
| S-G2 vertical slice, Tests 4–6 | 13:48–14:15Z (H5:08–H5:35) | Criteria met; one intermittent failure open | `.local/gates/s-g2/`. Quiet tree, dropped and re-created database from the seven migrations: typecheck, lint, prisma validate, build exit 0; contracts 6, ui 13, synthetic supplier 22, billing 78, gateway 413 (24 files), web 102 (14 files); api 141 files passed, 1 failed, 1 skipped — 1574 passed, 1 failed, 1 skipped. Every Phase 1 test green (floor: api 729 + 1 skipped). Tests 4, 5, 6 (`test/supply/capacity`) green. The one failure: `test/supply/economics/settlement.test.ts` Test 12 hit the 30 s limit (passes alone in 1.7 s, same stall seen at 12:28Z) — returned to TERRA as a stall to explain, not a timeout to raise. Stack: `scripts/start.ps1 -SkipInstall -SkipBuild` on `muxai_dev` holding the Phase 1 demo data: both Phase 2 migrations applied in place, seed idempotent (55 demo requests already present, 4 synthetic accounts added), API 4000, worker, web 3000, synthetic supplier 4500; `scripts/verify.ps1` 16 passed, 0 failed (ledger, procurement, capacity, inventory reconciliations 0). Slice by hand over HTTP (`node .local/p2-slice.mjs`): 16 of 16 — supplier, approved agreement, two accounts with credential, term, quota definition and cost rate, pool, routing; 4 streamed `/v1/chat/completions` served 2/2 by the synthetic supplier; 4 capacity reservations SETTLED/MEASURED; 4 charges of 312,000 nUSD, supplier cost 0 on the requests; 2 purchase expense rows before and after serving; quota windows 2 consumed / 0 reserved each; suspended agreement and never-approved agreement → `no_eligible_route` (HTTP 503), supplier not contacted, nothing charged; capacity invariants zero rows. Browser (operator, en): the Subscriptions table shows 2% short-window usage on both slice accounts, “Measured by MuxAI”, synthetic accounts labelled demo. |

### Verification log (ASTRA's own runs; fresh `muxai_test_astra` built with `--push`, prefix `astra:`)

| Time (UTC) | What | Command | Result |
|---|---|---|---|
| 09:33 | NOVA Wave 1 (606d3ad) | `pnpm --filter @muxai/gateway test`; `vitest run test/supply/routing`, `test/gateway`, `test/limits` | 313; 42; 127; 22 passed. Code read: agreement gate, eligibility, execution, router and orchestrator diffs, supply-attempts |
| 09:35 | LUNA Wave 1 (0fb2c9c) | `pnpm --filter @muxai/web test`, typecheck, eslint | 49 passed, clean. Browser only against LUNA's mock |
| 09:50 | VEGA Wave 1 (ec151a7) | `vitest run test/supply/capacity` | 6 files, 126 passed (vectors C1–C10, Tests 4–7 automated). Code read: capacity-reservations.service.ts in full |
| 09:52 | SOL Wave 2 (622ad75) | web test, eslint | 63 passed; typecheck failed only in LUNA's in-progress file |
| 09:53 | Vertical slice, in process with every real module and the synthetic supplier over HTTP | `vitest run test/supply/routing/slice.test.ts test/scaffold.test.ts` | 7 passed |
| 10:00–10:05 | TERRA Wave 2 (31757e4) | `pnpm --filter @muxai/billing test`; `vitest run test/supply/economics`; `vitest run test/billing` (fresh database each) | 78; 50; 229 passed (Phase 1 billing count unchanged). Code read: allocations.service.ts |
| 10:06 | ORION Wave 2 inventory | `vitest run test/supply/inventory` | 9 files, 59 passed. An earlier run at 09:44 failed 10 of 54 while ORION and TERRA were mid-edit; not reproducible on the settled tree |
| 10:14–10:16 | NOVA Wave 2 | gateway package; `test/supply/routing`; `test/gateway`; `test/limits` | 367; 115; 127; 22 (limits: one transient 500 in the first run while NOVA was editing the Gemini controller, then 22 twice) |
| 10:11 | ORION hardening H3/H4/H6/H7 (uncommitted) | `test/identity`; `test/isolation test/scaffold.test.ts` | identity 228 tests passed, but `purge-job.test.ts` failed at file level in the full run (passes alone) — open with ORION; isolation + scaffold 53 passed |
| 10:11 | LUNA + SOL Wave 2 (cee49f8) | `pnpm --filter @muxai/web test` | 13 files, 69 passed |
| 10:19 | ATLAS seed, reconcile, monitoring (e911a2f) | `vitest run test/ops` | 6 files, 33 passed (seed idempotent, live mode empty) |
| 10:24 | NOVA H1 + H2 (7bf92b1) | gateway package; `test/gateway`; `test/supply/routing`; `test/limits` | 376; 150; 121; 22 passed. Code read: connection.ts (lookup-time address check, per-request dispatcher, no redirects), idempotency key and fingerprint |
| 10:33–10:37 | ORION Wave 2 + H3/H4/H6/H7 + shutdown fix (4e43957) | `vitest run test/identity`; `vitest run test/supply/inventory` | 23 files, 231 passed; 9 files, 63 passed. Code read: totp.ts, second-factor.service.ts, secrets.ts, csrf.ts diff |
| 10:35 | LUNA Wave 3 (9ea9de2) | web test, ui test, typechecks, eslint | 71; 13 passed; clean. Browser only against LUNA's mock |
| 10:45 | LUNA follow-ups (bf2cd58) | `pnpm --filter @muxai/web test`, typecheck | 74 passed, clean |
| 10:47 | TERRA Wave 3 (50b2c46) | billing package; `vitest run test/billing`; `vitest run test/supply/economics` | 78; 20 files, 240 passed; 9 files, 53 passed |
| 10:52–10:56 | NOVA follow-ups (c86065c) and ATLAS ops metrics + redaction proof (3f2d2d3) | gateway package; `test/gateway`; `test/supply/routing`; `test/limits`; `test/ops`; eslint; typecheck | 405; 153; 123; 22; 8 files, 42 passed (redaction test included); clean. Code read: `packages/gateway/src/secrets.ts` |
| 11:00 | SOL browser pass on real data (a5cebd3) | `pnpm --filter @muxai/web test`, typecheck, eslint | 13 files, 78 passed; clean. SOL's own claims (not re-run by ASTRA): 420 requests on its own stack, 126 browser steps clean in fa/en at 1440 and 375, Test 15 hand recomputation for one account equal to the API to the nano-USD |
| 11:03–11:11 | ORION follow-ups (cf585a5): second factor on terms, renewals and real imports; sequential reads in transactions; margin notifications | `vitest run test/identity test/isolation test/scaffold.test.ts`; `vitest run test/supply/inventory`; eslint | 30 files, 285 passed, no `pg` deprecation warning in the output; 9 files, 63 passed (suite now fails on the warning); clean. Code read: controller guards, `RequireSecondFactor` rule (only a literal `dryRun: true` is exempt) |
| 11:12 | LUNA batch 2 (0e711a0) and SOL null-cost rendering (6eaa23c) | `pnpm --filter @muxai/web test`, typecheck, eslint | 14 files, 88 passed; clean. Code read: `proxy.ts` (no route, public file or rewrite has a dot in its path; dynamic segments are IDs). Browser only against LUNA's mock |
| 11:13–11:24 | VEGA Wave 2 and adversarial suite (f1b568e) | `vitest run test/supply/capacity`; `vitest run test/supply/adversarial`; eslint; prisma validate | 10 files, 159 passed; 8 files, 62 passed and 4 failed — exactly the four reproductions of open defects D1, D2 (two cases), D3 in `defects.test.ts`, red on purpose. Code read: account-state, quota-sync, operator-text pipe, reservations diff (pool load, operator resolution) |
| 11:15 | Migration `20261223111423_phase2_supply` (d9e717f), upgrade proof | `node .local/p2-upgrade.mjs 2` (clone of `muxai_phase1_baseline` → `prisma migrate deploy`); `node .local/p2-upgrade-compare.mjs muxai_test_upgrade_2` | 6 migrations applied; 34 new tables; 5 wallets identical; ledger 162 legs, sum 55,226,631,240 nUSD identical; all 55 Phase 1 tables (828 rows + 5 migration rows) identical row by row on their Phase 1 columns; no column dropped, retyped or made non-null; new columns only on api_keys, billing_settings, gateway_attempts, gateway_providers, gateway_requests, sessions, usage_attempts. Reconciliations on the clone: at the gate |
| 11:16 | SOL margin warnings (2d34964) | web test, typecheck, eslint | 14 files, 91 passed; clean |
| 11:25–11:28 | Phase 1 studio suite on a database built from the six migrations (no push), tree mid-edit | `vitest run test/studio`; `vitest run test/studio/media.test.ts` | 71 passed, 1 skipped, 1 FAILED twice: "keeps the hold for review when the route times out" (TestTimeoutError). Cause: NOVA's uncommitted 5 s cache of route settings (`ConfigCache` in `catalog.service.ts`) does not see the test's direct database edit of the route timeout. Sent to NOVA 11:29Z; the test stays as it is |
| 11:39 | Migration `20261223113825_phase2_supply_credential_identity` (66b4d7f), upgrade proof of both migrations | `node .local/p2-upgrade.mjs 3`; `node .local/p2-upgrade-compare.mjs muxai_test_upgrade_3`; sha256 of both files | 7 migrations applied; 36 new tables; wallets and ledger identical (162 legs, 55,226,631,240 nUSD); 55 Phase 1 tables, 828 rows identical row by row; no column dropped or retyped; first migration file unchanged (e7279d6e…), second 5b36e46a… as ORION reported |
| 11:46 | LUNA batch 3 (a2508cd) | web test, typecheck, eslint | 14 files, 92 passed; clean. Browser only against LUNA's mock; ATLAS's e2e specs not re-run yet |
| 11:55–11:57 | TERRA follow-ups (5ec2ec8): D3, D4, D5, P2-5 cross-check, undispatched-hold sweep test | billing package; `vitest run test/billing`; `vitest run test/supply/economics` on databases built from the seven migrations; eslint | 78; 23 files, 250 passed; 11 files, 66 passed (Test 11 included); clean. Code read: guard list in the billing and economics controllers |
| 12:23–12:28 | ORION: credential identity, D2, D3, D5–D8 (3b7b09f) | `vitest run test/supply/inventory`; `vitest run test/identity` on databases built from the seven migrations; eslint | 12 files, 76 passed; 24 files, 292 passed; clean. Code read: `identity.service.ts` in full (keyed HMAC fingerprints, one advisory lock, stored keys fingerprinted before every comparison, 503 when the identity key cannot be opened, take-over only from an archived holder with nothing standing against it) |
| 12:28–12:56 | First full gate-script run `full-1` (HEAD 3b7b09f + uncommitted tree; TERRA, VEGA, ORION editing during the run — not a gate result) | `bash .local/p2-gate.sh full-1` | typecheck, lint, prisma validate, build: exit 0. contracts 6, ui 13, synthetic supplier 22, billing 78, gateway 24 files 409, web 14 files 96: all passed. api: 124 files passed, 19 failed, 1 skipped; 1488 passed, 41 failed, 21 skipped. No failure in test/gateway, test/supply/routing, test/limits, test/studio, test/ops, test/identity, test/isolation (NOVA’s work committed on this basis, 768db23; the Phase 1 media timeout test passes again). Failures: billing 33 (16 in subscriptions.test.ts: plan create refused `allowedModels.0` as a secret — TERRA’s pipe change in flight), economics, inventory, capacity, adversarial files being edited. |
| 12:58–13:02 | TERRA’s final tree (D9, refused attempts, plan pipe), uncommitted | `vitest run test/billing test/supply/economics test/supply/inventory` on one fresh database | 45 files passed, 3 failed; 404 passed, 5 failed. `billing/pricing/minimum-and-discounts.test.ts` (Phase 1) 3 cases and `supply/economics/margin.test.ts` 1 case: global billing settings left changed by an earlier test file (order-dependent). Returned to TERRA. `supply/inventory/second-factor.test.ts` 1 case: ORION’s edit in flight. |
| 13:02 | LUNA final batch + follow-ups, SOL capacity-comparison block (uncommitted) | `pnpm --filter @muxai/web test`; typecheck; `eslint apps/web/src apps/web/test` | 14 files, 102 passed; clean; clean |
| 13:08 | Reconciliations on the upgraded Phase 1 clone `muxai_test_upgrade_3` (Phase 1 data + both Phase 2 migrations), build of 12:56Z | `node apps/api/dist/reconcile.js ledger procurement capacity inventory` | ledger 0, procurement 0, capacity 0, inventory 0 differences; exit 0 |
| 13:08–13:13 | ORION: activation guard, identity check, shared text rule (9126336) | `vitest run test/supply/inventory test/identity` on a fresh migrated database; eslint on common, inventory and its tests | 36 files, 373 passed; clean |
| 13:15 | NOVA: D11, malformed output, DEGRADED re-check, port-stable test (f6c6871) | `pnpm --filter @muxai/gateway test`, twice | 24 files, 413 passed, both times |
| 13:48–14:10 | Formal gate run S-G2 (HEAD 083e76e + NOVA, VEGA, TERRA work, committed afterwards as f6c6871, a6dd02a, 0aa815f) | `bash .local/p2-gate.sh s-g2` | see Gates: api 1574 passed, 1 failed (Test 12 stall), everything else green |
| 14:10 | Test 12 alone | `vitest run test/supply/economics/settlement.test.ts` on a fresh database | 3 passed in 3.6 s (Test 12 1.7 s). Repeats on the used database fail on doubled totals, as expected of exact totals over an append-only book — not a finding. |
| 14:13–14:15 | Stack and slice | `scripts/start.ps1 -SkipInstall -SkipBuild`; `scripts/verify.ps1`; `node .local/p2-slice.mjs` | start exit 0; verify 16 passed; slice 16 of 16 |

## 4. Acceptance tests 1–16

Filled in as each test is run by ASTRA.

## 5. Release-candidate gates (S07)

Upgrade · Idempotency (H1) · Upstream pinning (H2) · Chaos · Performance · Leak check · Mode.
Filled in as each is run.

## 6. Defect log (Phase 2)

| # | Found by | Defect | Fix | Verified |
|---|---|---|---|---|
| D11 | VEGA (round 2), measured on the synthetic supplier | Broken-off streams were counted the wrong way round: when the supplier cut the stream after 5 tokens the engine booked the whole hold (20,000 tokens for 5 requests, 25 really used); when the customer left after the first token it booked the delivered count (20) although the supplier counted more (22) and one that keeps generating could count up to max_tokens — a way past a token limit. | Decision 12:40Z (contract 0.2.7): supplier ended it = gateway’s count; customer left or gateway timeout = whole hold as ESTIMATED upper bound. VEGA: engine (`findingOf`). NOVA: `router.ts`, assigned 12:57Z. | Open; `defects.test.ts` D11 (2 cases) |
| D10 | ASTRA (code reading), confirmed by NOVA; VEGA's `write-ahead.test.ts` proves the fix | A process stalled past the interrupted-request deadline could resume in its retry loop and send a new attempt for a request already closed with its customer hold released: the request was checked once, before the first attempt. | NOVA: the request-level write-ahead mark (`dispatching`, conditional on status PENDING) is written right before every adapter call, after the capacity mark; `dispatched_at IS NULL` now proves "nothing sent" on every plan and billing's sweep is the single release path. VEGA: `markDispatched` also refuses when the agreement is no longer APPROVED or the account is suspended, disabled, archived or not routed (a request past the re-check could still leave after a committed suspension; reproduced under 80 parallel requests). | Pending ASTRA's run. VEGA: 29/29, and 21 of 29 fail with the `await` removed (control) |
| D9 | VEGA (round 2) | Medium. A request whose process dies after the supplier answered and the capacity was settled, before billing has a usage record, is counted on the usage screen but missing from account economics, which still says MEASURED, confidence HIGH, 0 unknown attempts (90 vs 45 tokens). | Assigned 12:15Z to TERRA. | Open; `defects.test.ts` D9 |
| E2 | ATLAS (Supply e2e on a real stack) | Incidents screen at 1440 px in English: Resolve on an acknowledged incident is covered by the disabled Acknowledge button and its reason text. Renewal history shows account IDs instead of names. | Assigned 11:31Z to LUNA. | Open; `tests/e2e/specs/supply` (1 failing assertion) |
| E1 | ATLAS (Supply e2e on a real stack) | Routing preview of a pool draft answers 400 with the dialog's default "a model the pool serves" (no `modelId` sent). | Assigned 11:31Z: NOVA picks the default on the server and returns the model used; LUNA shows it. | Open; `tests/e2e/specs/supply` (4 failing assertions) |
| D8 | VEGA (round 2) | Medium. The same `supplierAccountReference` under a second agreement of the same supplier, with a second key, serves while the first account is held. | Assigned 11:30Z to ORION: `(supplierId, supplierAccountReference)` identifies one account. | Open; `defects.test.ts` D8 |
| D7 | VEGA (round 2) | HIGH. The same key is accepted on two accounts; a hold on the first does not stop the second, and an own limit of 2 let the supplier receive 5 requests through both. | Assigned 11:30Z to ORION: a credential belongs to one account, checked by a keyed fingerprint at the door. | Open; `defects.test.ts` D7 |
| D6 | VEGA (round 2) | HIGH. Hold on account A, remove or replace its key, register the same key as account B under another agreement: B serves. The duplicate check saw only keys still stored. | Assigned 11:30Z to ORION: append-only keyed fingerprint history of every credential an account ever had, surviving removal, archiving and key rotation; second additive migration. | Open; `defects.test.ts` D6 |
| D5 | VEGA (round 2) | Decision needed: a workspace admin with a second factor is not asked for it on reseller credit transfers, subscription purchase and renewal, API-key create and rotate. | ASTRA 11:30Z: guard them (H3: optional for workspace admins; once enabled, moving money and creating credentials ask for it). TERRA and ORION. | Open; `defects.test.ts` D5 |
| D4 | VEGA (round 2) | HIGH. An operator with a second factor and an expired proof is not asked for it on provider credential set, provider credit purchases, confirmed balances (gateway admin) and reconciliation hold/usage resolution (billing admin). | Assigned 11:30Z to NOVA and TERRA. | Open; `defects.test.ts` D4 |
| D3 | VEGA (adversarial suite) | A key pasted into an operator free-text field (reason, note, description) is accepted on 8 of 8 tested routes and comes back in account events and the append-only audit log. | Assigned 11:14Z to ORION, TERRA, NOVA with one shared rule (400 `SECRET_NOT_ALLOWED`). | Open; `defects.test.ts` D3 |
| D2 | VEGA (adversarial suite) | HIGH. `PATCH accounts/:id {quotaGroupId: null}` takes an account out of a held or used-up quota group and the next request is served: a way around a supplier limit. | Assigned 11:14Z to ORION: no edit may move an account out from under a limit or enforcement decision in force; same check for agreement, supplier, plan, archive and re-create, import and bulk paths. | Open; `defects.test.ts` D2 (two cases) |
| D1 | VEGA (adversarial suite) | Low. A database error during capacity `reserve` leaves an attempt row without a reservation; invariant 4 of the capacity check reports it for ever. Nothing is sent, held or charged. | Assigned 11:14Z to NOVA. | Open; `defects.test.ts` D1 |
| P2-5 | SOL (real-data browser pass), traced by ASTRA | A supplier answer without a usage report: capacity is settled with the gateway's counted estimate (`router.ts`), the customer is billed on the fallback estimate (`orchestrator.service.ts`), but the stored attempt keeps no usage, so economics counts it as an attempt of unknown usage with 0 tokens. Usage screen and economics disagree (7,852 vs 2,600 tokens for one account); per-1M figures cover only part of the tokens. | Assigned 11:03Z: NOVA stores the settled estimate on the served attempt (source `estimated`) and proves the three figures equal; TERRA proves economics counts it and adds a cross-check with the capacity usage route. | Open |
| P2-4 | ORION, after ASTRA's full identity run reported `purge-job.test.ts` failed at file level | Phase 1 defect in shutdown order: Prisma disconnected while event handlers started by the purge job were still running, the event drain never finished and `app.close()` hung (a production worker could hang the same way on stop). | ORION: jobs stop first, then events drain, then database and Redis close; `test/identity/shutdown.test.ts` covers the order. | ASTRA 10:33Z: `test/identity` 23 files, 231 passed on a fresh database; other domains' suites against the new order run at the gate |
| P2-3 | ATLAS (H9 log redaction test) | A supplier that echoes the account's API key in the error `code` / `type` field got it into `UpstreamError.detail` and the orchestrator's warn line (`upstreamCode()` accepted any short token). Phase 1 code path, reachable with any provider. | NOVA (c86065c): `packages/gateway/src/secrets.ts` — every adapter masks any run of 8+ characters of a credential value (plain and base64 forms) in the error detail on its way out, the router masks again, and a quota key that carries a secret is dropped. | ASTRA 10:56Z: `test/ops` 42 passed including `supply-log-redaction.test.ts`; gateway package 405 |
| P2-2 | ATLAS (chaos a, b) | Phase 1 gap: a request whose API process is killed in flight stayed `PENDING` in `gateway_requests` forever, also after its customer hold was resolved. | NOVA: worker job `gateway.close-interrupted` closes such requests after 4 × the longest route timeout + 10 min as `FAILED/abandoned` (never dispatched) or `INTERRUPTED` with settlement `UNKNOWN` (dispatched); no usage invented, no money or capacity touched. | Pending ASTRA's run |
| P2-1 | ATLAS (git archive copy), confirmed by ASTRA with `git check-ignore -v` | Phase 1 defect: `apps/api/src/common/storage/local-storage.ts` was never in git because the ignore rule `storage/` was not anchored; a fresh clone could not start the API. Phase 1's "start from nothing" check ran in the working tree and could not see it. | `.gitignore` anchored to `/storage/` and `/apps/api/storage/`; file tracked (64bd716). No other ignored source file under apps, packages, tests, infra, scripts. | Tracked file listed by `git ls-files`. A start from a `git archive` copy is added to final acceptance. |

## 7. Changes to existing tests

No Phase 1 test was deleted or weakened. Adaptations:

- `apps/api/test/gateway/operations.test.ts` "labels every live adapter as unverified": the
  list of live kinds was `PROVIDER_KINDS` without `demo`; Phase 2 adds the fixture kind
  `synthetic_subscription`, which is excluded from the live list in the same way, and the test
  now also asserts that this kind is `demo_only`, has no default base URL and no credential
  fields, and that the live list still has its 12 kinds. Every earlier assertion is unchanged.
- `packages/billing/test/money-guard.test.ts` (TERRA): the scan for floating-point money now also
  covers `apps/api/src/domains/supply/economics` and `supply-economics.prisma`. Nothing removed.
- `apps/api/test/billing/harness.ts` (TERRA): `startHarness` takes an optional extension (extra
  modules and fake ports); called without arguments it behaves as before.
- `apps/api/test/supply/inventory/accounts.test.ts` (ORION, a Phase 2 test): the expiry case calls
  `ExpiryService.run()` because `LifecycleService.expireDue` was replaced; assertions unchanged.
- `apps/web/test/supply-analytics.test.tsx` (SOL, a Phase 2 test): the assertions on the
  browser-side `perMillionTokens` helper went with the helper (the server now owns that figure);
  a test that the server's figure is displayed replaces them.
- `apps/api/test/supply/economics` (TERRA, Phase 2 tests): expected objects gained the Wave 2
  fields; the append-only probe row uses amount 0 so the new `period_allocation` reconciliation
  check is not handed an invented allocation.
- `apps/web/test/headers.test.ts` (Phase 1 test, LUNA, H8): the expectation
  `script-src 'self' 'unsafe-inline'` became `script-src 'self'` and an assertion for the
  per-page nonce policy was added. Stricter than before; nothing removed.
- `apps/api/test/isolation` route lists (ORION): the new routes were added; no assertion changed.
- `apps/api/test/billing/settlement/settlement.test.ts` (Phase 1): the helper `record()` reads attempts ordered by position, because the failover case failed once on unordered rows; no assertion changed (TERRA, 5ec2ec8).
- Decided behaviour changes with their Phase 2 tests rewritten (not weakened): credential sharing between accounts is withdrawn (ORION's `credentials.test.ts`, `limits-in-force.test.ts` assert the refusal; VEGA's D6–D8 accept refusal at the door); a request killed before any dispatch mark ends with the customer hold RELEASED instead of RECONCILE (two kill points of VEGA's `crash.test.ts`); TERRA's step-up test uses an alert threshold instead of `taxBps` as its unguarded setting, because tax is now guarded.
